// End-to-end: drives the bundled language server (dist/server.js) over stdio like VS Code does.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import { FIXTURE, ROOT, find } from './helpers';
import type { ClassInfo, IndexStatus, LintStatus, UvmHierarchyResult } from '../src/shared/protocol';

let proc: ChildProcess;
let conn: MessageConnection;
const diags = new Map<string, { severity?: number; message: string; range: { start: { line: number } } }[]>();
const statusWaiters: ((s: LintStatus) => void)[] = [];
let indexReady: Promise<IndexStatus>;

const uri = (rel: string) => URI.file(path.join(FIXTURE, rel)).toString();
const text = (rel: string) => fs.readFileSync(path.join(FIXTURE, rel), 'utf8');
const nextLint = (pred: (s: LintStatus) => boolean) => new Promise<LintStatus>((res) => {
  const w = (s: LintStatus) => { if (pred(s)) res(s); else statusWaiters.push(w); };
  statusWaiters.push(w);
});

describe('language server (bundled)', { timeout: 60_000 }, () => {
  before(async () => {
    assert.ok(fs.existsSync(path.join(ROOT, 'dist/server.js')), 'run `npm run build` first');
    proc = spawn(process.execPath, [path.join(ROOT, 'dist/server.js'), '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
    conn = createMessageConnection(new StreamMessageReader(proc.stdout!), new StreamMessageWriter(proc.stdin!));
    conn.onRequest('workspace/configuration', () => [{}]);
    conn.onRequest('window/workDoneProgress/create', () => null);
    conn.onRequest('client/registerCapability', () => null);
    conn.onNotification('window/logMessage', () => {});
    conn.onNotification('$/progress', () => {});
    conn.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: never[] }) => diags.set(p.uri, p.diagnostics));
    conn.onNotification('sv/lintStatus', (s: LintStatus) => { const ws = statusWaiters.splice(0); ws.forEach((w) => w(s)); });
    indexReady = new Promise((res) => conn.onNotification('sv/indexStatus', (s: IndexStatus) => { if (s.state === 'ready') res(s); }));
    conn.listen();
    const firstLint = nextLint((s) => s.state === 'done');
    await conn.sendRequest('initialize', {
      processId: process.pid, rootUri: URI.file(FIXTURE).toString(),
      workspaceFolders: [{ uri: URI.file(FIXTURE).toString(), name: 'uvm_mini' }],
      capabilities: { window: { workDoneProgress: true }, workspace: { configuration: true } },
    });
    conn.sendNotification('initialized', {});
    const st = await indexReady;
    assert.ok(st.files >= 13 && st.hasUvm, JSON.stringify(st));
    await firstLint;
  }, { timeout: 30_000 });

  after(async () => {
    await conn.sendRequest('shutdown');
    conn.sendNotification('exit');
    conn.dispose();
    proc.kill();
  }, { timeout: 10_000 });

  it('publishes project lint warnings on startup', () => {
    const item = diags.get(uri('tb/my_item.svh')) ?? [];
    assert.ok(item.some((d) => /not driven/.test(d.message)), JSON.stringify(item));
  });

  it('go to definition through a parameterised base (req.convert2string)', async () => {
    const t = text('tb/my_driver.svh');
    conn.sendNotification('textDocument/didOpen', { textDocument: { uri: uri('tb/my_driver.svh'), languageId: 'systemverilog', version: 1, text: t } });
    const res = await conn.sendRequest<{ uri: string; range: { start: { line: number } } }[]>('textDocument/definition', {
      textDocument: { uri: uri('tb/my_driver.svh') }, position: find(t, 'convert2string'),
    });
    assert.equal(path.basename(URI.parse(res[0].uri).fsPath), 'my_item.svh');
    assert.equal(res[0].range.start.line, 10);
  });

  it('hover shows the declaration', async () => {
    const t = text('tb/my_driver.svh');
    const h = await conn.sendRequest<{ contents: { value: string } }>('textDocument/hover', {
      textDocument: { uri: uri('tb/my_driver.svh') }, position: find(t, 'seq_item_port.get'),
    });
    assert.match(h.contents.value, /uvm_seq_item_pull_port #\(REQ, RSP\) seq_item_port/);
  });

  it('outline lists class members', async () => {
    const syms = await conn.sendRequest<{ name: string; children?: { name: string }[] }[]>('textDocument/documentSymbol', { textDocument: { uri: uri('tb/my_driver.svh') } });
    const cls = syms.find((s) => s.name === 'my_driver')!;
    assert.deepEqual(cls.children!.map((c) => c.name), ['`uvm_component_utils', 'cfg', 'n_sent', 'new', 'run_phase', 'drive_item']);
    assert.ok(syms.some((s) => s.name === 'my_driver::run_phase'));
  });

  it('class members pane (with inherited members)', async () => {
    const info = await conn.sendRequest<ClassInfo>('sv/classInfo', { uri: uri('tb/my_driver.svh'), position: { line: 5, character: 4 }, inherited: true });
    assert.equal(info.name, 'my_driver');
    assert.equal(info.extendsText, 'uvm_driver #(my_item)');
    const names = info.members.map((m) => `${m.name}${m.inherited ? '^' + m.owner : ''}`);
    for (const n of ['cfg', 'run_phase', 'seq_item_port^uvm_driver', 'req^uvm_driver', 'get_full_name^uvm_component']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('new^uvm_driver'), 'constructor overridden by own new()');
    const rp = info.members.find((m) => m.name === 'run_phase')!;
    assert.equal(rp.loc.range.start.line, 15, 'extern method jumps to its body');
  });

  it('UVM environment hierarchy pane', async () => {
    const res = await conn.sendRequest<UvmHierarchyResult>('sv/uvmHierarchy', { className: 'my_test' });
    assert.equal(res.root!.inst, 'uvm_test_top');
    assert.equal(res.root!.children[0].inst, 'env');
    const top = await conn.sendRequest<{ preferred: string }>('sv/uvmTop', {});
    assert.equal(top.preferred, 'my_test');
    const obj = await conn.sendRequest<UvmHierarchyResult>('sv/uvmHierarchy', { className: 'my_cfg' });
    assert.match(obj.message!, /not a uvm_component/);
  });

  it('type hierarchy (supertypes / subtypes)', async () => {
    const t = text('tb/my_driver.svh');
    const items = await conn.sendRequest<{ name: string }[]>('textDocument/prepareTypeHierarchy', { textDocument: { uri: uri('tb/my_driver.svh') }, position: find(t, 'my_driver extends') });
    const sup = await conn.sendRequest<{ name: string }[]>('typeHierarchy/supertypes', { item: items[0] });
    const sub = await conn.sendRequest<{ name: string }[]>('typeHierarchy/subtypes', { item: items[0] });
    assert.deepEqual([sup[0].name, sub[0].name], ['uvm_driver', 'my_err_driver']);
  });

  it('find references', async () => {
    const t = text('tb/my_cfg.svh');
    const refs = await conn.sendRequest<{ uri: string }[]>('textDocument/references', {
      textDocument: { uri: uri('tb/my_cfg.svh') }, position: find(t, 'num_agents'), context: { includeDeclaration: true },
    });
    assert.equal(refs.length, 3); // declaration + 2 uses in my_env
  });

  it('lints unsaved edits while typing', async () => {
    const t = text('tb/my_driver.svh');
    const done = nextLint((s) => s.state === 'done' && s.errors > 0);
    conn.sendNotification('textDocument/didChange', {
      textDocument: { uri: uri('tb/my_driver.svh'), version: 2 },
      contentChanges: [{ text: t.replace('n_sent++;', 'n_sent++ = ;') }],
    });
    const st = await done;
    assert.ok(st.errors >= 1);
    const d = diags.get(uri('tb/my_driver.svh')) ?? [];
    assert.ok(d.some((x) => x.severity === 1 && x.range.start.line === 28), JSON.stringify(d));
    // the file on disk was not touched
    assert.ok(text('tb/my_driver.svh').includes('n_sent++;'));
  });
});
