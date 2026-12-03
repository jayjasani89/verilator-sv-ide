// Runs `verilator --lint-only` (single-flight, debounced) and publishes diagnostics.
// Unsaved editor buffers are written to a shadow directory so they are checked too.
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { DiagnosticSeverity, type Diagnostic } from 'vscode-languageserver';
import type { LintStatus } from '../../shared/protocol';
import type { BuildConfig } from '../build/buildConfig';
import { parseSarif, parseText, SOURCE, type ParsedDiagnostics } from './sarifParser';

export interface LintSettings {
  path: string;
  extraArgs: string[];
  onType: boolean;
  debounceMs: number;
  waivers: string[];
}

export interface DirtyDoc { fsPath: string; text: string }
export type Trigger = 'save' | 'type' | 'open' | 'manual' | 'config';

export interface RunnerDeps {
  root: () => string | undefined;
  config: () => BuildConfig | undefined;
  settings: () => LintSettings;
  dirtyDocs: () => DirtyDoc[];
  publish: (uri: string, diags: Diagnostic[]) => void;
  status: (s: LintStatus) => void;
  log: (msg: string) => void;
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const SINGLE_FILE_EXT = /\.(sv|v)$/i;
const TIMEOUT_MS = 120_000;

export class VerilatorRunner {
  private timer: NodeJS.Timeout | undefined;
  private child: ChildProcess | undefined;
  private runId = 0;
  private published = new Map<string, Set<string>>();
  private pendingUri: string | undefined;
  /** the verilatorLint.path that failed with ENOENT; automatic runs stay off until it changes */
  private missingPath: string | undefined;
  private readonly tmpRoot = path.join(realpath(os.tmpdir()), 'verilator-sv-ide', String(process.pid));

  constructor(private readonly deps: RunnerDeps) {}

  schedule(trigger: Trigger, uri?: string): void {
    const s = this.deps.settings();
    // Verilator was not found at this path: retrying on every keystroke would only fail again.
    // A manual run ("Lint Project Now") or a new path tries again.
    if (this.missingPath !== undefined && this.missingPath === s.path) return;
    if (trigger === 'type' && !s.onType) return;
    // A project run already covers every file: opening another file changes nothing.
    if (trigger === 'open' && this.deps.config() && this.published.has('project')) return;
    if (uri) this.pendingUri = uri;
    const delay = trigger === 'type' ? Math.max(200, s.debounceMs) : 150;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run(trigger, this.pendingUri);
    }, delay);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.child?.kill();
    fs.rmSync(this.tmpRoot, { recursive: true, force: true });
  }

  async run(trigger: Trigger, uri?: string): Promise<void> {
    const id = ++this.runId;
    if (this.child) {
      this.child.kill();
      this.child = undefined;
    }
    const root = this.deps.root();
    const cfg = this.deps.config();
    const settings = this.deps.settings();
    let target: string;
    let mode: LintStatus['mode'];
    let baseArgs: string[];
    let sourceFiles: string[];
    const cwd = root ?? (uri ? path.dirname(URI.parse(uri).fsPath) : process.cwd());

    if (cfg) {
      mode = 'project';
      target = 'project';
      baseArgs = cfg.args;
      sourceFiles = cfg.files;
    } else {
      const fsPath = uri ? URI.parse(uri).fsPath : undefined;
      if (!fsPath || !SINGLE_FILE_EXT.test(fsPath)) {
        this.deps.status({ state: 'idle', errors: 0, warnings: 0, mode: 'none', message: 'No .vlint/default.build: open a .sv/.v file or create a build file' });
        return;
      }
      mode = 'file';
      target = uri!;
      baseArgs = [`-I${path.dirname(fsPath)}`, '--timing', fsPath];
      sourceFiles = [fsPath];
    }

    // Shadow copies of unsaved buffers.
    const runDir = path.join(this.tmpRoot, `run${id}`);
    const shadowToReal = new Map<string, string>();
    const args = [...baseArgs];
    const preArgs: string[] = [];
    const dirty = this.deps.dirtyDocs();
    if (dirty.length) {
      const incDir = path.join(runDir, 'inc');
      fs.mkdirSync(incDir, { recursive: true });
      const sourceSet = new Set(sourceFiles.map((f) => path.resolve(f)));
      let n = 0;
      let needInc = false;
      for (const d of dirty) {
        const real = path.resolve(d.fsPath);
        if (sourceSet.has(real)) {
          const dir = path.join(runDir, `src${n++}`);
          fs.mkdirSync(dir, { recursive: true });
          const shadow = path.join(dir, path.basename(real));
          fs.writeFileSync(shadow, d.text);
          shadowToReal.set(shadow, real);
          for (let i = 0; i < args.length; i++) if (path.resolve(cwd, args[i]) === real) args[i] = shadow;
          preArgs.push(`-I${path.dirname(real)}`); // keep relative `include lookups working
        } else {
          const shadow = path.join(incDir, path.basename(real));
          fs.writeFileSync(shadow, d.text);
          shadowToReal.set(shadow, real);
          needInc = true;
        }
      }
      if (needInc) preArgs.unshift(`-I${incDir}`);
    }
    fs.mkdirSync(runDir, { recursive: true });
    const sarifPath = path.join(runDir, 'diag.sarif');
    const waivers = settings.waivers.filter(Boolean).map((w) => `-Wno-${w.replace(/^-?Wno-/, '')}`);
    const fullArgs = [
      '--lint-only', '-Wno-fatal', '--quiet-stats',
      '--diagnostics-sarif', '--diagnostics-sarif-output', sarifPath,
      ...settings.extraArgs, ...preArgs, ...args, ...waivers,
    ];

    this.deps.status({ state: 'running', errors: 0, warnings: 0, mode });
    const started = Date.now();
    this.deps.log(`[lint] (${trigger}) ${settings.path} ${fullArgs.join(' ')}`);

    const result = await new Promise<{ code: number | null; stderr: string; spawnError?: Error }>((resolve) => {
      let stderr = '';
      let child: ChildProcess;
      try {
        child = spawn(settings.path, fullArgs, { cwd });
      } catch (e) {
        resolve({ code: null, stderr: '', spawnError: e as Error });
        return;
      }
      this.child = child;
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
      child.stderr?.on('data', (b) => { stderr += b.toString(); });
      child.stdout?.on('data', (b) => { stderr += b.toString(); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stderr, spawnError: e }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
    });
    if (id !== this.runId) {
      fs.rmSync(runDir, { recursive: true, force: true });
      return; // superseded by a newer run
    }
    this.child = undefined;

    if (result.spawnError) {
      const notFound = (result.spawnError as NodeJS.ErrnoException).code === 'ENOENT';
      const msg = notFound
        ? `verilator not found ("${settings.path}"). Install Verilator or set verilatorLint.path. Linting is paused until the path changes or "Lint Project Now" is run.`
        : `verilator failed to start: ${result.spawnError.message}`;
      this.missingPath = notFound ? settings.path : undefined;
      this.deps.status({ state: 'error', errors: 0, warnings: 0, mode, message: msg, notFound: notFound ? { path: settings.path } : undefined });
      this.deps.log(msg);
      fs.rmSync(runDir, { recursive: true, force: true });
      return;
    }
    this.missingPath = undefined;

    // Verilator reports real paths; map them back to shadow originals and to the (possibly symlinked) workspace path.
    const realCwd = realpath(cwd);
    const mapPath = (p: string) => {
      let abs = path.resolve(cwd, p);
      const shadow = shadowToReal.get(abs);
      if (shadow) return shadow;
      if (realCwd !== cwd && abs.startsWith(realCwd + path.sep)) abs = cwd + abs.slice(realCwd.length);
      return abs;
    };
    let parsed: ParsedDiagnostics;
    try {
      parsed = parseSarif(fs.readFileSync(sarifPath, 'utf8'), mapPath);
    } catch (e) {
      this.deps.log(`[lint] SARIF unavailable (${(e as Error).message}); parsing text output`);
      parsed = parseText(result.stderr, cwd, mapPath);
    }
    fs.rmSync(runDir, { recursive: true, force: true });

    // Messages without a location go on the build file (project) or the linted file.
    if (parsed.global.length) {
      const anchor = mode === 'project' ? cfg?.source : URI.parse(target).fsPath;
      if (anchor) {
        for (const g of parsed.global) {
          const list = parsed.byFile.get(anchor) ?? [];
          list.push({ severity: g.severity, message: g.message, code: g.code, source: SOURCE, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } });
          parsed.byFile.set(anchor, list);
        }
      }
    }

    let errors = 0;
    let warnings = 0;
    const now = new Set<string>();
    for (const [fsPath, diags] of parsed.byFile) {
      const u = URI.file(fsPath).toString();
      now.add(u);
      for (const d of diags) {
        if (d.severity === DiagnosticSeverity.Error) errors++;
        else if (d.severity === DiagnosticSeverity.Warning) warnings++;
      }
      this.deps.publish(u, diags);
    }
    for (const u of this.published.get(target) ?? []) if (!now.has(u)) this.deps.publish(u, []);
    this.published.set(target, now);
    // A project run supersedes single-file results (and vice versa).
    for (const [t, uris] of [...this.published]) {
      if (t === target) continue;
      if ((mode === 'project') !== (t === 'project')) {
        for (const u of uris) if (!now.has(u)) this.deps.publish(u, []);
        this.published.delete(t);
      }
    }
    const durationMs = Date.now() - started;
    this.deps.log(`[lint] done in ${durationMs} ms: ${errors} error(s), ${warnings} warning(s), exit ${result.code}`);
    this.deps.status({ state: 'done', errors, warnings, mode, durationMs });
  }
}
