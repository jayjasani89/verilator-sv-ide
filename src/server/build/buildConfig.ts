// Parses the project build file (.vlint/default.build) or a plain .f filelist into
// a flat list of Verilator arguments plus the source files / include dirs the indexer needs.
import * as fs from 'fs';
import * as path from 'path';

export interface BuildConfig {
  root: string;
  /** build file or filelist that produced this config; undefined in single-file mode */
  source?: string;
  /** arguments passed to verilator (file paths absolute) */
  args: string[];
  files: string[];
  incdirs: string[];
  libdirs: string[];
  defines: Record<string, string>;
  top?: string;
  testName?: string;
  errors: string[];
  /** every build file / filelist read, for change watching */
  readFiles: string[];
}

export const SOURCE_EXT = /\.(sv|svh|v|vh|svi|svp|vlt)$/i;
// Options that consume the next token as their value.
const VALUE_OPTS = new Set([
  '--top-module', '--top', '-y', '-v', '--prefix', '--x-assign', '--x-initial', '--timescale', '--timescale-override',
  '--default-language', '--language', '--error-limit', '--unroll-count', '--unroll-stmts', '--mod-prefix',
  '--bbox-sys', '--waiver-output', '--hierarchical-block', '--pipe-filter', '--relative-cfuncs', '--comp-limit-members',
  '--output-split', '--output-split-cfuncs', '--threads', '--max-num-width', '--trace-depth', '--trace-max-array', '--trace-max-width',
  '-o', '--Mdir', '-CFLAGS', '-LDFLAGS', '-MAKEFLAGS', '-j', '--build-jobs', '--compiler', '--make', '--exe',
]);
// Options that matter only for building/running, not for linting.
const DROP_FLAGS = new Set(['--cc', '--sc', '--exe', '--build', '--binary', '--main', '--lint-only', '--json-only', '--xml-only', '--dpi-hdr-only', '--E', '-E']);
const DROP_VALUE_OPTS = new Set(['-o', '--Mdir', '-CFLAGS', '-LDFLAGS', '-MAKEFLAGS', '-j', '--build-jobs', '--compiler', '--make']);

function expandEnv(s: string, env: NodeJS.ProcessEnv): string {
  return s
    .replace(/\$\{(\w+)\}/g, (_, v) => env[v] ?? '')
    .replace(/\$\((\w+)\)/g, (_, v) => env[v] ?? '')
    .replace(/\$(\w+)/g, (_, v) => env[v] ?? '');
}

/** Split a build file / filelist into tokens: strips // # and block comments, honours quotes. */
export function tokenize(text: string): string[] {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  const out: string[] = [];
  for (const rawLine of noBlock.split(/\r?\n/)) {
    let line = rawLine;
    const slash = line.search(/(^|\s)\/\//);
    if (slash >= 0) line = line.slice(0, slash);
    if (/^\s*#/.test(line)) continue;
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3]);
  }
  return out;
}

export function parseBuild(file: string, root: string, env: NodeJS.ProcessEnv = process.env): BuildConfig {
  const cfg: BuildConfig = {
    root, source: file, args: [], files: [], incdirs: [], libdirs: [], defines: {}, errors: [], readFiles: [],
  };
  readInto(cfg, file, root, env, 0);
  // Unique include dirs, in order.
  cfg.incdirs = [...new Set(cfg.incdirs)];
  return cfg;
}

function readInto(cfg: BuildConfig, file: string, cwd: string, env: NodeJS.ProcessEnv, depth: number) {
  if (depth > 16) { cfg.errors.push(`filelist nesting too deep at ${file}`); return; }
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    cfg.errors.push(`cannot read ${file}: ${(e as Error).message}`);
    return;
  }
  cfg.readFiles.push(file);
  const fileDir = path.dirname(file);
  // `-f` paths resolve relative to the project root (Verilator: current directory); `-F` relative to the filelist.
  const toks = tokenize(text).map((t) => expandEnv(t, env));
  const abs = (p: string, base: string) => (path.isAbsolute(p) ? p : path.resolve(base, p));
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const next = () => toks[++i];
    if (t === '-f' || t === '-F') {
      const v = next();
      if (v) {
        const nested = abs(v, t === '-F' ? fileDir : cwd);
        readInto(cfg, nested, t === '-F' ? path.dirname(nested) : cwd, env, depth + 1);
      }
      continue;
    }
    if (t.startsWith('+incdir+')) {
      for (const d of t.slice(8).split('+').filter(Boolean)) {
        const a = abs(d, cwd);
        cfg.incdirs.push(a);
        cfg.args.push(`+incdir+${a}`);
      }
      continue;
    }
    if (t.startsWith('-I') && t.length > 2) {
      const a = abs(t.slice(2), cwd);
      cfg.incdirs.push(a);
      cfg.args.push(`-I${a}`);
      continue;
    }
    if (t === '-I') {
      const v = next();
      if (v) { const a = abs(v, cwd); cfg.incdirs.push(a); cfg.args.push(`-I${a}`); }
      continue;
    }
    if (t.startsWith('+define+')) {
      for (const d of t.slice(8).split('+').filter(Boolean)) {
        const [k, ...v] = d.split('=');
        cfg.defines[k] = v.join('=');
      }
      cfg.args.push(t);
      continue;
    }
    if (t.startsWith('-D') && t.length > 2) {
      const [k, ...v] = t.slice(2).split('=');
      cfg.defines[k] = v.join('=');
      cfg.args.push(t);
      continue;
    }
    if (/^\+UVM_TESTNAME=/.test(t)) { cfg.testName = t.split('=')[1]; continue; }
    if (t === '-y') {
      const v = next();
      if (v) { const a = abs(v, cwd); cfg.libdirs.push(a); cfg.args.push('-y', a); }
      continue;
    }
    if (t === '-v') {
      const v = next();
      if (v) { const a = abs(v, cwd); cfg.files.push(a); cfg.args.push('-v', a); }
      continue;
    }
    if (t === '--top-module' || t === '--top') {
      const v = next();
      if (v) { cfg.top = v; cfg.args.push(t, v); }
      continue;
    }
    if (DROP_FLAGS.has(t)) continue;
    if (DROP_VALUE_OPTS.has(t)) { next(); continue; }
    if (t.startsWith('-') || (t.startsWith('+') && !t.startsWith('+libext+'))) {
      cfg.args.push(t);
      if (VALUE_OPTS.has(t)) { const v = next(); if (v !== undefined) cfg.args.push(v); }
      continue;
    }
    if (t.startsWith('+libext+')) { cfg.args.push(t); continue; }
    if (/\.(c|cc|cpp|cxx|h|hpp|o|a|so)$/i.test(t)) continue; // C++ sources for --exe builds
    const a = abs(t, cwd);
    cfg.files.push(a);
    cfg.args.push(a);
  }
}

/** Find the build configuration for a workspace: build file, then fallback filelist. */
export function loadBuildConfig(root: string, buildFile: string, filelist: string): BuildConfig | undefined {
  const bf = path.isAbsolute(buildFile) ? buildFile : path.join(root, buildFile);
  if (buildFile && fs.existsSync(bf)) return parseBuild(bf, root);
  if (filelist) {
    const fl = path.isAbsolute(filelist) ? filelist : path.join(root, filelist);
    if (fs.existsSync(fl)) {
      // A bare filelist is treated like a build file containing `-f <filelist>`.
      const cfg = parseBuild(fl, root);
      cfg.source = fl;
      return cfg;
    }
  }
  return undefined;
}

export const DEFAULT_BUILD_TEMPLATE = `# Verilator arguments used for live linting (one or more per line, # or // comments).
# Paths are relative to the workspace root. Environment variables: \${VAR}.
#
# Include dirs and defines
# +incdir+\${UVM_HOME}/src
# +define+UVM_NO_DPI
#
# Source files or a filelist
# -f sim/files.f
#
# Top module (avoids MULTITOP warnings)
# --top-module tb_top
#
# UVM test used by the UVM Environment Hierarchy "Top" button (not passed to Verilator)
# +UVM_TESTNAME=my_test
--timing
-Wno-DECLFILENAME
`;
