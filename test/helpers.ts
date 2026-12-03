import * as fs from 'fs';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { SvParser } from '../src/server/index/parser';
import { WorkspaceIndex } from '../src/server/index/workspaceIndex';
import { Resolver } from '../src/server/index/resolver';
import type { Pos } from '../src/shared/protocol';

export const ROOT = path.resolve(__dirname, '..');
export const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'uvm_mini');

export async function loadFixture(dir = FIXTURE) {
  const parser = new SvParser();
  await parser.init(
    path.join(ROOT, 'node_modules/web-tree-sitter/web-tree-sitter.wasm'),
    path.join(ROOT, 'node_modules/tree-sitter-systemverilog/tree-sitter-systemverilog.wasm'),
  );
  const idx = new WorkspaceIndex(parser);
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return e.name.startsWith('.') ? [] : walk(p);
      return /\.(sv|svh|v|vh)$/.test(e.name) ? [p] : [];
    });
  for (const f of walk(dir)) idx.updateFile(URI.file(f).toString(), fs.readFileSync(f, 'utf8'));
  return { idx, resolver: new Resolver(idx), parser };
}

export function uriOf(rel: string, dir = FIXTURE): string {
  return URI.file(path.join(dir, rel)).toString();
}

/** Position of the `nth` occurrence of `needle` on the line containing `lineNeedle`, offset by `delta` chars. */
export function find(text: string, needle: string, opts: { nth?: number; delta?: number; after?: string } = {}): Pos {
  let from = opts.after ? text.indexOf(opts.after) : 0;
  if (from < 0) throw new Error(`anchor not found: ${opts.after}`);
  let idx = -1;
  for (let i = 0; i <= (opts.nth ?? 0); i++) {
    idx = text.indexOf(needle, from);
    if (idx < 0) throw new Error(`needle not found: ${needle}`);
    from = idx + 1;
  }
  const off = idx + (opts.delta ?? 1);
  const before = text.slice(0, off);
  const line = before.split('\n').length - 1;
  return { line, character: off - before.lastIndexOf('\n') - 1 };
}
