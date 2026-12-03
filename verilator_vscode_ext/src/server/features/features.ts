// LSP feature handlers built on the index + resolver.
import {
  CodeActionKind, SymbolKind, type CodeAction, type Diagnostic, type DocumentLink, type DocumentSymbol,
  type Hover, type Location, type SymbolInformation, type TypeHierarchyItem,
} from 'vscode-languageserver';
import { URI } from 'vscode-uri';
import type { ClassInfo, MemberInfo, MemberKind, Pos } from '../../shared/protocol';
import { chainAt, offsetAt, wordRangeAt, type Resolver } from '../index/resolver';
import type { FileIndex, Sym, SymKind } from '../index/types';
import { METHOD_KINDS } from '../index/types';

const LSP_KIND: Record<SymKind, SymbolKind> = {
  package: SymbolKind.Package, class: SymbolKind.Class, module: SymbolKind.Module, interface: SymbolKind.Interface,
  program: SymbolKind.Module, function: SymbolKind.Function, task: SymbolKind.Method, constructor: SymbolKind.Constructor,
  variable: SymbolKind.Field, net: SymbolKind.Variable, parameter: SymbolKind.Constant, typeparam: SymbolKind.TypeParameter,
  typedef: SymbolKind.TypeParameter, enum_member: SymbolKind.EnumMember, field: SymbolKind.Field, constraint: SymbolKind.Property,
  covergroup: SymbolKind.Event, port: SymbolKind.Variable, argument: SymbolKind.Variable, macro: SymbolKind.Constant,
  modport: SymbolKind.Interface, instance: SymbolKind.Object, uvm_macro: SymbolKind.Key,
};

export function loc(s: Sym): Location {
  return { uri: s.uri, range: s.sel };
}

// ---- Outline -------------------------------------------------------------------
function docSymbol(s: Sym): DocumentSymbol | undefined {
  if (s.kind === 'argument' || (s.kind === 'typedef' && s.forward)) return undefined;
  const inMethod = METHOD_KINDS.has(s.kind);
  const children = inMethod ? [] : s.children.map(docSymbol).filter((x): x is DocumentSymbol => !!x);
  let kind = LSP_KIND[s.kind];
  if (s.kind === 'typedef' && s.children.some((c) => c.kind === 'enum_member')) kind = SymbolKind.Enum;
  if (s.kind === 'typedef' && s.children.some((c) => c.kind === 'field')) kind = SymbolKind.Struct;
  let name = s.classScope ? `${s.classScope}::${s.name}` : s.name;
  if (s.kind === 'uvm_macro') name = '`' + s.name;
  const detail = s.kind === 'class' ? (s.extendsText ? `extends ${s.extendsText}` : '')
    : s.typeText ?? (METHOD_KINDS.has(s.kind) ? s.quals.join(' ') : '');
  return {
    name: name || '<anonymous>',
    detail,
    kind,
    range: s.range,
    selectionRange: s.sel.start.line >= s.range.start.line ? s.sel : s.range,
    children,
  };
}

export function documentSymbols(fi: FileIndex): DocumentSymbol[] {
  const syms = fi.symbols.map(docSymbol).filter((x): x is DocumentSymbol => !!x);
  for (const m of fi.macros) syms.push({ name: '`' + m.name, kind: SymbolKind.Constant, range: m.range, selectionRange: m.sel, detail: 'macro' });
  return syms;
}

// ---- Workspace symbols -----------------------------------------------------------
export function workspaceSymbols(r: Resolver, query: string): SymbolInformation[] {
  const q = query.toLowerCase();
  const out: SymbolInformation[] = [];
  const match = (name: string) => {
    if (!q) return true;
    const n = name.toLowerCase();
    if (n.includes(q)) return true;
    let i = 0;
    for (const ch of n) if (ch === q[i]) i++;
    return i === q.length;
  };
  for (const s of r.idx.allSymbols()) {
    if (out.length >= 1000) break;
    if (s.kind === 'argument' || s.kind === 'uvm_macro' || s.forward) continue;
    if (!match(s.name)) continue;
    out.push({
      name: s.classScope ? `${s.classScope}::${s.name}` : s.name,
      kind: LSP_KIND[s.kind],
      location: loc(s),
      containerName: s.parent?.name,
    });
  }
  return out;
}

// ---- Hover -------------------------------------------------------------------------
export function hover(r: Resolver, fi: FileIndex, pos: Pos): Hover | undefined {
  const targets = r.definition(fi, pos);
  if (!targets.length) return undefined;
  const s = targets.find((t) => !t.isPrototype) ?? targets[0];
  const proto = targets.find((t) => t.isPrototype);
  const head = (proto ?? s).detail || `${s.kind} ${s.name}`;
  const owner = r.ownerClass(s) ?? (s.parent?.kind === 'package' || s.parent?.kind === 'module' || s.parent?.kind === 'interface' ? s.parent : undefined);
  const lines = ['```systemverilog', head, '```'];
  const where: string[] = [];
  if (s.kind === 'class') {
    const chain = r.chainNames(s);
    if (chain.length > 1) where.push(`Hierarchy: ${chain.join(' → ')}`);
  }
  if (owner) where.push(`${owner.kind} \`${owner.name}\``);
  where.push(`[${shortPath(s.uri)}:${s.sel.start.line + 1}](${s.uri}#L${s.sel.start.line + 1})`);
  lines.push(where.join(' · '));
  return { contents: { kind: 'markdown', value: lines.join('\n') } };
}

function shortPath(uri: string): string {
  const p = URI.parse(uri).fsPath.split(/[\\/]/);
  return p.slice(-2).join('/');
}

// ---- References ----------------------------------------------------------------------
export function references(r: Resolver, fi: FileIndex, pos: Pos, includeDecl: boolean): Location[] {
  const off = offsetAt(fi.text, pos);
  const w = wordRangeAt(fi.text, off);
  if (!w) return [];
  const word = fi.text.slice(w.start, w.end);
  const targets = new Set(r.definition(fi, pos).map((s) => `${s.uri}#${s.sel.start.line}:${s.sel.start.character}`));
  if (!targets.size) return [];
  const out: Location[] = [];
  const re = new RegExp(`(?<![\\w$\`])${word.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
  let budget = 5000;
  for (const f of r.idx.files.values()) {
    if (!f.text.includes(word)) continue;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let lineStart = 0;
    let line = 0;
    let scanned = 0;
    while ((m = re.exec(f.text)) && budget-- > 0) {
      for (; scanned < m.index; scanned++) if (f.text.charCodeAt(scanned) === 10) { line++; lineStart = scanned + 1; }
      const lineText = f.text.slice(lineStart, f.text.indexOf('\n', lineStart) >>> 0);
      const col = m.index - lineStart;
      const commentAt = lineText.indexOf('//');
      if (commentAt >= 0 && commentAt < col) continue;
      const p = { line, character: col };
      const range = { start: p, end: { line, character: col + word.length } };
      if (targets.has(`${f.uri}#${line}:${col}`)) {
        if (includeDecl) out.push({ uri: f.uri, range });
        continue;
      }
      const defs = r.definition(f, p);
      if (defs.some((s) => targets.has(`${s.uri}#${s.sel.start.line}:${s.sel.start.character}`))) out.push({ uri: f.uri, range });
    }
  }
  return out;
}

// ---- Include links ---------------------------------------------------------------------
export function documentLinks(r: Resolver, fi: FileIndex): DocumentLink[] {
  const out: DocumentLink[] = [];
  for (const inc of fi.includes) {
    const target = r.idx.resolveInclude(fi.uri, inc.path);
    if (target) out.push({ range: inc.range, target: target.uri, tooltip: target.fsPath });
  }
  return out;
}

export function includeDefinition(r: Resolver, fi: FileIndex, pos: Pos): Location[] | undefined {
  for (const inc of fi.includes) {
    const rg = inc.range;
    if (pos.line === rg.start.line && pos.character >= rg.start.character && pos.character <= rg.end.character) {
      const target = r.idx.resolveInclude(fi.uri, inc.path);
      return target ? [{ uri: target.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }] : [];
    }
  }
  return undefined;
}

// ---- Type hierarchy ----------------------------------------------------------------------
export function typeItem(s: Sym): TypeHierarchyItem {
  return {
    name: s.name,
    kind: SymbolKind.Class,
    detail: s.extendsText ? `extends ${s.extendsText}` : undefined,
    uri: s.uri,
    range: s.range,
    selectionRange: s.sel,
    data: { name: s.name, uri: s.uri },
  };
}

export function findClassForItem(r: Resolver, item: TypeHierarchyItem): Sym | undefined {
  const d = item.data as { name: string; uri: string } | undefined;
  const name = d?.name ?? item.name;
  return r.idx.classes(name).find((c) => c.uri === (d?.uri ?? item.uri)) ?? r.idx.classes(name)[0];
}

export function prepareTypeHierarchy(r: Resolver, fi: FileIndex, pos: Pos): TypeHierarchyItem[] | null {
  const cls = r.classAt(fi, pos);
  return cls ? [typeItem(cls)] : null;
}

// ---- Class members pane ----------------------------------------------------------------------
const MEMBER_KIND: Partial<Record<SymKind, MemberKind>> = {
  variable: 'property', constraint: 'constraint', function: 'function', constructor: 'function', task: 'task',
  typedef: 'typedef', covergroup: 'covergroup', parameter: 'parameter', typeparam: 'parameter', uvm_macro: 'macro',
};

export function classInfo(r: Resolver, cls: Sym, inherited: boolean): ClassInfo {
  const chain = r.classChain(cls);
  const members: MemberInfo[] = [];
  const seen = new Set<string>();
  chain.forEach((h, i) => {
    if (i > 0 && !inherited) return;
    for (const c of h.sym.children) {
      const kind = MEMBER_KIND[c.kind];
      if (!kind || (c.kind === 'typedef' && c.forward)) continue;
      const key = `${kind}:${c.name}`;
      if (i > 0 && (seen.has(key) || c.quals.includes('local'))) continue; // overridden or not visible
      seen.add(key);
      // Prefer the out-of-class body as the jump target for extern methods.
      const impl = c.isPrototype ? r.idx.impls(h.sym.name, c.name)[0] : undefined;
      members.push({
        name: c.kind === 'uvm_macro' ? '`' + c.name : c.name,
        kind,
        detail: c.detail,
        quals: c.quals,
        loc: loc(impl ?? c),
        owner: h.sym.name,
        inherited: i > 0,
      });
    }
  });
  const parent = chain[1]?.sym;
  return {
    name: cls.name,
    loc: loc(cls),
    detail: cls.detail,
    extendsText: cls.extendsText,
    extendsLoc: parent ? loc(parent) : undefined,
    chain: r.chainNames(cls),
    members,
  };
}

// ---- Quick fixes ----------------------------------------------------------------------------
export function waiverActions(uri: string, text: string, diags: Diagnostic[]): CodeAction[] {
  const out: CodeAction[] = [];
  const lines = text.split('\n');
  for (const d of diags) {
    if (d.source !== 'verilator' || !d.code) continue;
    const code = String(d.code);
    const line = d.range.start.line;
    const indent = (lines[line] ?? '').match(/^\s*/)?.[0] ?? '';
    out.push({
      title: `Suppress ${code} on this line (verilator lint_off)`,
      kind: CodeActionKind.QuickFix,
      diagnostics: [d],
      edit: {
        changes: {
          [uri]: [
            { range: { start: { line, character: 0 }, end: { line, character: 0 } }, newText: `${indent}/* verilator lint_off ${code} */\n` },
            { range: { start: { line: line + 1, character: 0 }, end: { line: line + 1, character: 0 } }, newText: `${indent}/* verilator lint_on ${code} */\n` },
          ],
        },
      },
    });
    out.push({
      title: `Suppress ${code} in the whole project (verilatorLint.waivers)`,
      kind: CodeActionKind.QuickFix,
      diagnostics: [d],
      command: { title: 'Add waiver', command: 'svIde.addWaiver', arguments: [code] },
    });
  }
  return out;
}

export { chainAt };
