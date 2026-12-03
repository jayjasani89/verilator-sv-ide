import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { URI } from 'vscode-uri';
import type { Diagnostic } from 'vscode-languageserver';
import { loadBuildConfig } from '../src/server/build/buildConfig';
import { parseSarif, parseText, repairSarif } from '../src/server/lint/sarifParser';
import { VerilatorRunner } from '../src/server/lint/verilatorRunner';
import type { LintStatus } from '../src/shared/protocol';
import { FIXTURE } from './helpers';

const hasVerilator = (() => { try { execFileSync('verilator', ['--version']); return true; } catch { return false; } })();

describe('Verilator diagnostics', () => {
  it('repairs the SARIF written by Verilator 5.x', () => {
    const broken = '{"runs":[{"tool":{"driver":{"rules":[]}}            "invocations":[], "results":[]}]}';
    assert.doesNotThrow(() => JSON.parse(repairSarif(broken)));
  });

  it('parses plain text output as a fallback', () => {
    const p = parseText("%Warning-UNUSEDSIGNAL: a/b.sv:3:7: Signal is not used: 'x'\n%Error: c.sv:10:1: syntax error\n%Error: Cannot find file containing module: 'foo'\n", '/w', (p) => path.resolve('/w', p));
    assert.equal(p.byFile.get('/w/a/b.sv')![0].code, 'UNUSEDSIGNAL');
    assert.equal(p.byFile.get('/w/c.sv')![0].range.start.line, 9);
    assert.equal(p.global.length, 1);
  });

  it('runs verilator on the fixture project and publishes SARIF diagnostics', { skip: !hasVerilator }, async () => {
    const cfg = loadBuildConfig(FIXTURE, '.vlint/default.build', '')!;
    const published = new Map<string, Diagnostic[]>();
    let last: LintStatus | undefined;
    const runner = new VerilatorRunner({
      root: () => FIXTURE, config: () => cfg,
      settings: () => ({ path: 'verilator', extraArgs: ['-Wall'], onType: true, debounceMs: 100, waivers: [] }),
      dirtyDocs: () => [], publish: (u, d) => published.set(u, d), status: (s) => { last = s; }, log: () => {},
    });
    await runner.run('manual');
    assert.equal(last?.state, 'done');
    assert.equal(last?.errors, 0);
    assert.ok((last?.warnings ?? 0) > 0);
    const item = published.get(URI.file(path.join(FIXTURE, 'tb/my_item.svh')).toString())!;
    assert.ok(item.some((d) => d.code === 'UNDRIVEN' && d.range.start.line === 2 && d.codeDescription?.href.includes('UNDRIVEN')));

    // An unsaved buffer with a syntax error is linted through the shadow copy and mapped back to the real file.
    const real = path.join(FIXTURE, 'tb/my_scoreboard.svh');
    const text = fs.readFileSync(real, 'utf8').replace('n_checked++;', 'n_checked++ ;; int = ;');
    const runner2 = new VerilatorRunner({
      root: () => FIXTURE, config: () => cfg,
      settings: () => ({ path: 'verilator', extraArgs: ['-Wall'], onType: true, debounceMs: 100, waivers: ['UNUSEDSIGNAL'] }),
      dirtyDocs: () => [{ fsPath: real, text }], publish: (u, d) => published.set(u, d), status: (s) => { last = s; }, log: () => {},
    });
    await runner2.run('type');
    const sb = published.get(URI.file(real).toString())!;
    assert.ok(sb.some((d) => d.severity === 1 && d.range.start.line === 9), JSON.stringify(sb));
    assert.ok(last!.errors >= 1);
    runner.dispose();
    runner2.dispose();
  });

  it('reports a missing verilator once and stops automatic runs until the path changes', async () => {
    const cfg = loadBuildConfig(FIXTURE, '.vlint/default.build', '')!;
    let exe = path.join(os.tmpdir(), 'no-such-dir', 'verilator');
    const states: LintStatus[] = [];
    const runner = new VerilatorRunner({
      root: () => FIXTURE, config: () => cfg,
      settings: () => ({ path: exe, extraArgs: [], onType: true, debounceMs: 10, waivers: [] }),
      dirtyDocs: () => [], publish: () => {}, status: (s) => { states.push(s); }, log: () => {},
    });
    const settle = () => new Promise((r) => setTimeout(r, 400));

    await runner.run('open');
    const last = states.at(-1)!;
    assert.equal(last.state, 'error');
    assert.deepEqual(last.notFound, { path: exe });

    // Saves, typing and config reloads with the same path do not start verilator again.
    const n = states.length;
    runner.schedule('save');
    runner.schedule('type');
    runner.schedule('config');
    await settle();
    assert.equal(states.length, n);

    // "Lint Project Now" always tries again.
    await runner.run('manual');
    assert.ok(states.length > n);
    assert.ok(states.at(-1)!.notFound);

    // A new path is tried automatically.
    exe = path.join(os.tmpdir(), 'other-dir', 'verilator');
    const m = states.length;
    runner.schedule('config');
    await settle();
    assert.ok(states.length > m);
    assert.deepEqual(states.at(-1)!.notFound, { path: exe });
    runner.dispose();
  });

  it('parses SARIF produced by verilator for a single file', { skip: !hasVerilator }, () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'svl-')));
    const f = path.join(dir, 't.sv');
    fs.writeFileSync(f, 'module t(input logic a, output logic [3:0] o);\n  assign o = 8\'hff;\nendmodule\n');
    const out = path.join(dir, 'o.sarif');
    try { execFileSync('verilator', ['--lint-only', '-Wall', '-Wno-fatal', '--diagnostics-sarif', '--diagnostics-sarif-output', out, f], { stdio: 'pipe' }); } catch { /* exit code */ }
    const p = parseSarif(fs.readFileSync(out, 'utf8'));
    const codes = p.byFile.get(f)!.map((d) => d.code).sort();
    assert.deepEqual(codes, ['UNUSEDSIGNAL', 'WIDTHTRUNC']);
  });
});
