// Language server: Verilator lint diagnostics + tree-sitter based navigation for SystemVerilog/UVM.
import * as fs from 'fs';
import * as path from 'path';
import {
  createConnection, ProposedFeatures, TextDocuments, TextDocumentSyncKind, FileChangeType,
  type InitializeParams, type InitializeResult, type Location,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI } from 'vscode-uri';
import {
  ClassInfoRequest, IndexStatusNotification, LintNowRequest, LintStatusNotification, ReindexRequest,
  UvmHierarchyRequest, UvmTopRequest,
  type ClassInfo, type ClassInfoParams, type IndexStatus, type LintStatus, type UvmHierarchyParams,
  type UvmHierarchyResult, type UvmTopResult,
} from '../shared/protocol';
import { loadBuildConfig, SOURCE_EXT, type BuildConfig } from './build/buildConfig';
import { VerilatorRunner, type LintSettings } from './lint/verilatorRunner';
import { SvParser } from './index/parser';
import { WorkspaceIndex } from './index/workspaceIndex';
import { Resolver } from './index/resolver';
import { UvmElaborator } from './index/uvmElaborator';
import * as F from './features/features';

interface Settings extends LintSettings {
  buildFile: string;
  filelist: string;
  index: { extensions: string[]; excludeDirs: string[]; maxFiles: number };
}

const DEFAULTS: Settings = {
  path: 'verilator', extraArgs: ['-Wall'], onType: true, debounceMs: 1500, waivers: [],
  buildFile: '.vlint/default.build', filelist: '',
  index: { extensions: ['.sv', '.svh', '.v', '.vh', '.svi', '.svp'], excludeDirs: ['node_modules', '.git', 'obj_dir', '.vlint'], maxFiles: 5000 },
};

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const parser = new SvParser();
const index = new WorkspaceIndex(parser);
const resolver = new Resolver(index);
const elaborator = new UvmElaborator(resolver);

let root: string | undefined;
let settings: Settings = DEFAULTS;
let buildConfig: BuildConfig | undefined;
let ready = false;
const dirty = new Set<string>();
/** document version matching the file on disk (set on open and save) */
const diskVersion = new Map<string, number>();
const indexedVersion = new Map<string, number>();
const pendingIndex = new Map<string, NodeJS.Timeout>();
let indexNotifyTimer: NodeJS.Timeout | undefined;

const log = (m: string) => connection.console.log(m);

const runner = new VerilatorRunner({
  root: () => root,
  config: () => buildConfig,
  settings: () => settings,
  dirtyDocs: () => [...dirty].map((u) => documents.get(u)).filter((d): d is TextDocument => !!d)
    .map((d) => ({ fsPath: URI.parse(d.uri).fsPath, text: d.getText() })),
  publish: (uri, diagnostics) => void connection.sendDiagnostics({ uri, diagnostics }),
  status: (s: LintStatus) => void connection.sendNotification(LintStatusNotification, s),
  log,
});

connection.onInitialize((params: InitializeParams): InitializeResult => {
  const folder = params.workspaceFolders?.[0]?.uri ?? params.rootUri ?? undefined;
  root = folder ? URI.parse(folder).fsPath : undefined;
  return {
    capabilities: {
      textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental, save: { includeText: false } },
      definitionProvider: true,
      referencesProvider: true,
      hoverProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      documentLinkProvider: { resolveProvider: false },
      typeHierarchyProvider: true,
      codeActionProvider: { codeActionKinds: ['quickfix'] },
    },
  };
});

async function loadSettings(): Promise<void> {
  const s = (await connection.workspace.getConfiguration('verilatorLint')) ?? {};
  settings = {
    ...DEFAULTS,
    ...s,
    index: { ...DEFAULTS.index, ...(s.index ?? {}) },
  };
}

function loadConfig(): void {
  buildConfig = root ? loadBuildConfig(root, settings.buildFile, settings.filelist) : undefined;
  index.incdirs = buildConfig?.incdirs ?? [];
  if (buildConfig) {
    log(`[build] ${buildConfig.source}: ${buildConfig.files.length} source file(s), ${buildConfig.incdirs.length} include dir(s)`);
    for (const e of buildConfig.errors) log(`[build] ${e}`);
  } else {
    log('[build] no build file found: single-file lint mode');
  }
}

function collectFiles(): string[] {
  const exts = new Set(settings.index.extensions.map((e) => e.toLowerCase()));
  const exclude = new Set(settings.index.excludeDirs);
  const out = new Set<string>();
  const max = settings.index.maxFiles;
  const walk = (dir: string, recursive: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= max) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (recursive && !exclude.has(e.name) && !e.name.startsWith('.')) walk(p, true);
      } else if (exts.has(path.extname(e.name).toLowerCase())) out.add(p);
    }
  };
  for (const f of buildConfig?.files ?? []) out.add(path.resolve(f));
  for (const d of [...(buildConfig?.incdirs ?? []), ...(buildConfig?.libdirs ?? [])]) walk(d, false);
  if (root) walk(root, true);
  return [...out].slice(0, max);
}

function sendIndexStatus(state: IndexStatus['state'], durationMs?: number) {
  void connection.sendNotification(IndexStatusNotification, { state, files: index.files.size, durationMs, hasUvm: index.hasUvm() } satisfies IndexStatus);
}

async function indexWorkspace(): Promise<void> {
  const started = Date.now();
  sendIndexStatus('indexing');
  const files = collectFiles();
  const progress = await connection.window.createWorkDoneProgress();
  progress.begin('Indexing SystemVerilog', 0, `${files.length} files`, false);
  const seen = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const uri = URI.file(f).toString();
    seen.add(uri);
    if (documents.get(uri)) {
      indexDocument(uri);
    } else {
      try {
        index.updateFile(uri, fs.readFileSync(f, 'utf8'));
      } catch (e) {
        log(`[index] ${f}: ${(e as Error).message}`);
      }
    }
    if (i % 25 === 0) {
      progress.report(Math.round((i / files.length) * 100), path.basename(f));
      await new Promise((r) => setImmediate(r));
    }
  }
  // Drop files that are no longer part of the workspace (unless open).
  for (const uri of [...index.files.keys()]) if (!seen.has(uri) && !documents.get(uri)) index.removeFile(uri);
  progress.done();
  const durationMs = Date.now() - started;
  log(`[index] ${index.files.size} file(s) in ${durationMs} ms${index.hasUvm() ? '' : ' (uvm_pkg not found)'}`);
  sendIndexStatus('ready', durationMs);
}

function isSvDoc(uri: string): boolean {
  return SOURCE_EXT.test(URI.parse(uri).fsPath) && !uri.endsWith('.vlt');
}

/** Bring the index up to date with an open document (synchronously). */
function indexDocument(uri: string): void {
  const doc = documents.get(uri);
  if (!doc || !ready || !isSvDoc(uri)) return;
  if (indexedVersion.get(uri) === doc.version) return;
  index.updateFile(uri, doc.getText());
  indexedVersion.set(uri, doc.version);
}

function scheduleIndex(uri: string): void {
  const t = pendingIndex.get(uri);
  if (t) clearTimeout(t);
  pendingIndex.set(uri, setTimeout(() => {
    pendingIndex.delete(uri);
    indexDocument(uri);
    if (indexNotifyTimer) clearTimeout(indexNotifyTimer);
    indexNotifyTimer = setTimeout(() => sendIndexStatus('ready'), 300);
  }, 250));
}

function fileFor(uri: string) {
  indexDocument(uri);
  let fi = index.getFile(uri);
  if (!fi && ready) {
    const doc = documents.get(uri);
    if (doc) fi = index.updateFile(uri, doc.getText());
  }
  return fi;
}

connection.onInitialized(async () => {
  const dist = __dirname;
  await parser.init(path.join(dist, 'web-tree-sitter.wasm'), path.join(dist, 'tree-sitter-systemverilog.wasm'));
  await loadSettings();
  loadConfig();
  ready = true;
  await indexWorkspace();
  runner.schedule('open', documents.all()[0]?.uri);
});

connection.onDidChangeConfiguration(async () => {
  const oldIndex = JSON.stringify(settings.index);
  await loadSettings();
  loadConfig();
  if (JSON.stringify(settings.index) !== oldIndex) await indexWorkspace();
  runner.schedule('config');
});

// ---- documents ----------------------------------------------------------------
documents.onDidOpen((e) => {
  diskVersion.set(e.document.uri, e.document.version);
  if (!isSvDoc(e.document.uri)) return;
  if (ready) indexDocument(e.document.uri);
  runner.schedule('open', e.document.uri);
});
documents.onDidChangeContent((e) => {
  if (!isSvDoc(e.document.uri)) return;
  if (diskVersion.get(e.document.uri) !== e.document.version) dirty.add(e.document.uri);
  if (!ready) return;
  scheduleIndex(e.document.uri);
  if (dirty.has(e.document.uri)) runner.schedule('type', e.document.uri);
});
documents.onDidSave((e) => {
  dirty.delete(e.document.uri);
  diskVersion.set(e.document.uri, e.document.version);
  if (buildConfig?.readFiles.includes(URI.parse(e.document.uri).fsPath)) {
    loadConfig();
    void indexWorkspace();
  }
  if (isSvDoc(e.document.uri) || buildConfig) runner.schedule('save', e.document.uri);
});
documents.onDidClose((e) => {
  const uri = e.document.uri;
  const wasDirty = dirty.delete(uri);
  indexedVersion.delete(uri);
  diskVersion.delete(uri);
  if (!isSvDoc(uri)) return;
  const p = URI.parse(uri).fsPath;
  if (wasDirty) {
    // unsaved edits were discarded: back to the on-disk content
    if (fs.existsSync(p)) index.updateFile(uri, fs.readFileSync(p, 'utf8')); else index.removeFile(uri);
    runner.schedule('save');
  }
});

connection.onDidChangeWatchedFiles(async (e) => {
  let configChanged = false;
  for (const ch of e.changes) {
    const p = URI.parse(ch.uri).fsPath;
    if (buildConfig?.readFiles.includes(p) || p.endsWith(settings.buildFile.replace(/\//g, path.sep))) configChanged = true;
    if (!isSvDoc(ch.uri) || documents.get(ch.uri)) continue;
    if (ch.type === FileChangeType.Deleted) index.removeFile(ch.uri);
    else {
      try { index.updateFile(ch.uri, fs.readFileSync(p, 'utf8')); } catch { /* ignore */ }
    }
  }
  if (configChanged) {
    loadConfig();
    await indexWorkspace();
    runner.schedule('config');
  } else {
    sendIndexStatus('ready');
  }
});

// ---- language features -----------------------------------------------------------
const toLoc = (s: { uri: string; sel: Location['range'] }): Location => ({ uri: s.uri, range: s.sel });

connection.onDefinition((p) => {
  const fi = fileFor(p.textDocument.uri);
  if (!fi) return null;
  const inc = F.includeDefinition(resolver, fi, p.position);
  if (inc) return inc;
  return resolver.definition(fi, p.position).map(toLoc);
});

connection.onReferences((p) => {
  const fi = fileFor(p.textDocument.uri);
  if (!fi) return [];
  for (const d of documents.all()) indexDocument(d.uri);
  return F.references(resolver, fi, p.position, p.context.includeDeclaration);
});

connection.onHover((p) => {
  const fi = fileFor(p.textDocument.uri);
  return fi ? F.hover(resolver, fi, p.position) ?? null : null;
});

connection.onDocumentSymbol((p) => {
  const fi = fileFor(p.textDocument.uri);
  return fi ? F.documentSymbols(fi) : [];
});

connection.onWorkspaceSymbol((p) => F.workspaceSymbols(resolver, p.query));

connection.onDocumentLinks((p) => {
  const fi = fileFor(p.textDocument.uri);
  return fi ? F.documentLinks(resolver, fi) : [];
});

connection.languages.typeHierarchy.onPrepare((p) => {
  const fi = fileFor(p.textDocument.uri);
  return fi ? F.prepareTypeHierarchy(resolver, fi, p.position) : null;
});
connection.languages.typeHierarchy.onSupertypes((p) => {
  const cls = F.findClassForItem(resolver, p.item);
  const parent = cls ? resolver.parentOf(cls) : undefined;
  return parent ? [F.typeItem(parent.sym)] : [];
});
connection.languages.typeHierarchy.onSubtypes((p) => {
  const cls = F.findClassForItem(resolver, p.item);
  return cls ? index.subclasses(cls.name).map(F.typeItem) : [];
});

connection.onCodeAction((p) => {
  const doc = documents.get(p.textDocument.uri);
  if (!doc) return [];
  return F.waiverActions(p.textDocument.uri, doc.getText(), p.context.diagnostics);
});

// ---- custom requests ----------------------------------------------------------------
connection.onRequest(ClassInfoRequest, (p: ClassInfoParams): ClassInfo | null => {
  let cls;
  if (p.className) cls = resolver.findClass(p.className);
  else if (p.uri && p.position) {
    const fi = fileFor(p.uri);
    if (fi) cls = resolver.enclosingClass(fi, p.position) ?? firstClass(fi.symbols);
  }
  return cls ? F.classInfo(resolver, cls, p.inherited) : null;
});

function firstClass(syms: import('./index/types').Sym[]): import('./index/types').Sym | undefined {
  for (const s of syms) {
    if (s.kind === 'class') return s;
    if (s.kind === 'package') {
      const c = firstClass(s.children);
      if (c) return c;
    }
  }
  return undefined;
}

connection.onRequest(UvmHierarchyRequest, (p: UvmHierarchyParams): UvmHierarchyResult => {
  const uvmIndexed = index.hasUvm();
  let cls;
  if (p.className) cls = resolver.findClass(p.className);
  else if (p.uri && p.position) {
    const fi = fileFor(p.uri);
    if (fi) cls = resolver.enclosingClass(fi, p.position) ?? firstClass(fi.symbols);
  }
  if (!cls) return { message: 'Place the cursor in a UVM component class, or press Top.', uvmIndexed };
  if (!elaborator.kindOf(cls)) {
    return { message: `${cls.name} is not a uvm_component (${resolver.chainNames(cls).join(' → ')}).`, uvmIndexed };
  }
  return { root: elaborator.elaborate(cls), uvmIndexed };
});

connection.onRequest(UvmTopRequest, (): UvmTopResult => {
  const top = elaborator.findTop(buildConfig?.testName);
  return { preferred: top.preferred, candidates: top.candidates.map((c) => ({ name: c.name, loc: { uri: c.uri, range: c.sel } })) };
});

connection.onRequest(ReindexRequest, async () => {
  loadConfig();
  await indexWorkspace();
});

connection.onRequest(LintNowRequest, async (p: { uri?: string }) => {
  await runner.run('manual', p?.uri);
});

connection.onShutdown(() => runner.dispose());

documents.listen(connection);
connection.listen();
