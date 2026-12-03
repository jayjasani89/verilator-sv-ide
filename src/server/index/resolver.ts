// Scope and type resolution: the core of go-to-definition, hover and references.
// Navigation works on a textual "chain" at the cursor (a.b[i].c(), pkg::x, T::type_id::create)
// combined with the scopes from the symbol tree.
import type { Pos } from '../../shared/protocol';
import type { FileIndex, Sym } from './types';
import { METHOD_KINDS, SCOPE_KINDS } from './types';
import type { WorkspaceIndex } from './workspaceIndex';

export type Subst = Map<string, string>;
export interface Hit { sym: Sym; owner?: Sym; subst?: Subst }

export interface ChainElem { name: string; sep?: '.' | '::'; start: number; end: number }
export interface Chain { elems: ChainElem[]; macro: boolean; portConn: boolean }

const ID_CHAR = /[A-Za-z0-9_$]/;
const ID_START = /[A-Za-z_]/;

export function offsetAt(text: string, pos: Pos): number {
  let line = 0;
  let i = 0;
  while (line < pos.line && i < text.length) {
    const nl = text.indexOf('\n', i);
    if (nl < 0) return text.length;
    i = nl + 1;
    line++;
  }
  return Math.min(i + pos.character, text.length);
}

export function positionAt(text: string, offset: number): Pos {
  let line = 0;
  let last = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) { line++; last = i + 1; }
  }
  return { line, character: offset - last };
}

export function wordRangeAt(text: string, offset: number): { start: number; end: number } | undefined {
  let s = offset;
  let e = offset;
  while (s > 0 && ID_CHAR.test(text[s - 1])) s--;
  while (e < text.length && ID_CHAR.test(text[e])) e++;
  if (s === e) return undefined;
  if (!ID_START.test(text[s])) return undefined;
  return { start: s, end: e };
}

function skipWsBack(text: string, i: number): number {
  while (i >= 0 && /\s/.test(text[i])) i--;
  return i;
}

function matchBack(text: string, i: number): number {
  const close = text[i];
  const open = close === ')' ? '(' : close === ']' ? '[' : '{';
  let depth = 0;
  for (; i >= 0; i--) {
    if (text[i] === close) depth++;
    else if (text[i] === open) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function identBack(text: string, i: number): { name: string; start: number; end: number } | undefined {
  const end = i + 1;
  while (i >= 0 && ID_CHAR.test(text[i])) i--;
  const start = i + 1;
  if (start >= end || !ID_START.test(text[start])) return undefined;
  return { name: text.slice(start, end), start, end };
}

/** Extract the access chain ending at the word under the cursor. */
export function chainAt(text: string, offset: number): Chain | undefined {
  const w = wordRangeAt(text, offset);
  if (!w) return undefined;
  const elems: ChainElem[] = [{ name: text.slice(w.start, w.end), start: w.start, end: w.end }];
  if (w.start > 0 && text[w.start - 1] === '`') return { elems, macro: true, portConn: false };
  let i = skipWsBack(text, w.start - 1);
  let portConn = false;
  for (let guard = 0; guard < 32 && i >= 0; guard++) {
    let sep: '.' | '::';
    let j: number;
    if (text[i] === '.') {
      sep = '.';
      j = skipWsBack(text, i - 1);
      while (j >= 0 && (text[j] === ')' || text[j] === ']')) {
        const m = matchBack(text, j);
        if (m < 0) break;
        j = skipWsBack(text, m - 1);
      }
    } else if (text[i] === ':' && text[i - 1] === ':') {
      sep = '::';
      j = skipWsBack(text, i - 2);
      if (text[j] === ')') {
        const m = matchBack(text, j);
        if (m >= 0) {
          j = skipWsBack(text, m - 1);
          if (text[j] === '#') j = skipWsBack(text, j - 1);
        }
      }
    } else break;
    const id = identBack(text, j);
    if (!id) {
      if (sep === '.' && elems.length === 1) portConn = true;
      break;
    }
    elems[0].sep = sep;
    elems.unshift({ name: id.name, start: id.start, end: id.end });
    i = skipWsBack(text, id.start - 1);
  }
  return { elems, macro: false, portConn };
}

function contains(r: { start: Pos; end: Pos }, p: Pos): boolean {
  if (p.line < r.start.line || p.line > r.end.line) return false;
  if (p.line === r.start.line && p.character < r.start.character) return false;
  if (p.line === r.end.line && p.character > r.end.character) return false;
  return true;
}

export function parseTypeText(t: string): { name?: string; scope?: string; args?: string[] } {
  const m = /^\s*(?:([A-Za-z_]\w*)\s*::\s*)?([A-Za-z_]\w*)\s*(?:#\s*\(([\s\S]*)\))?\s*$/.exec(t);
  if (!m) return {};
  return { scope: m[1], name: m[2], args: m[3] !== undefined ? splitTop(m[3]) : undefined };
}

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function applySubst(text: string, subst?: Subst): string {
  if (!subst || subst.size === 0) return text;
  return text.replace(/[A-Za-z_]\w*/g, (w) => subst.get(w) ?? w);
}

const TYPE_KINDS = new Set(['class', 'package', 'typedef', 'interface', 'module', 'program', 'typeparam']);
const VALUE_KINDS = new Set(['variable', 'net', 'port', 'argument', 'field', 'function', 'instance', 'parameter', 'enum_member']);

export class Resolver {
  constructor(readonly idx: WorkspaceIndex) {}

  fileOf(s: Sym): FileIndex | undefined {
    return this.idx.getFile(s.uri);
  }

  /** Scopes containing the position, outermost first. */
  scopesAt(file: FileIndex, pos: Pos): Sym[] {
    const out: Sym[] = [];
    let level = file.symbols;
    for (;;) {
      const s = level.find((c) => SCOPE_KINDS.has(c.kind) && contains(c.range, pos));
      if (!s) break;
      out.push(s);
      level = s.children;
    }
    return out;
  }

  enclosingClass(file: FileIndex, pos: Pos): Sym | undefined {
    const scopes = this.scopesAt(file, pos);
    for (let i = scopes.length - 1; i >= 0; i--) {
      const s = scopes[i];
      if (s.kind === 'class') return s;
      if (METHOD_KINDS.has(s.kind) && s.classScope) return this.findClass(s.classScope, file);
    }
    return undefined;
  }

  /** Class symbols of a name, preferring ones visible from `file`. */
  findClass(name: string, file?: FileIndex): Sym | undefined {
    const list = this.idx.classes(name);
    if (list.length <= 1 || !file) return list[0];
    return list.find((c) => c.uri === file.uri) ?? list[0];
  }

  /** Bind class parameters to actual arguments. */
  bindParams(cls: Sym, args?: string[], outer?: Subst): Subst {
    const subst: Subst = new Map();
    const params = cls.params ?? [];
    const named = new Map<string, string>();
    const positional: string[] = [];
    for (const a of args ?? []) {
      const m = /^\s*\.?([A-Za-z_]\w*)\s*[=(]\s*([\s\S]*?)\)?\s*$/.exec(a);
      if (a.trim().startsWith('.') && m) named.set(m[1], m[2]);
      else if (/^[A-Za-z_]\w*=/.test(a)) named.set(a.split('=')[0], a.slice(a.indexOf('=') + 1));
      else positional.push(a);
    }
    params.forEach((p, i) => {
      let v = named.get(p.name) ?? positional[i];
      if (v !== undefined) v = applySubst(v, outer);
      else if (p.def !== undefined) v = applySubst(p.def, subst);
      if (v !== undefined && v !== p.name) subst.set(p.name, v);
    });
    return subst;
  }

  /** Resolve a type name to a container symbol (class, interface, struct/enum typedef, package). */
  resolveType(name: string, opts: { file?: FileIndex; pos?: Pos; owner?: Sym; subst?: Subst; scope?: string; args?: string[] }, depth = 0): Hit | undefined {
    if (depth > 12) return undefined;
    if (opts.subst?.has(name)) {
      const t = parseTypeText(opts.subst.get(name)!);
      if (!t.name || t.name === name) return undefined;
      return this.resolveType(t.name, { file: opts.file, scope: t.scope, args: t.args }, depth + 1);
    }
    let cand: Sym | undefined;
    // pkg::type
    if (opts.scope) {
      const pkg = this.idx.global(opts.scope).find((s) => s.kind === 'package');
      if (pkg) cand = this.findInPackage(pkg, name).find((s) => TYPE_KINDS.has(s.kind) && !s.forward);
      if (!cand) {
        const cls = this.findClass(opts.scope, opts.file);
        if (cls) cand = this.findInClass(cls, undefined, name).map((h) => h.sym).find((s) => TYPE_KINDS.has(s.kind));
      }
    }
    // typedef / type parameter in the owning class chain
    if (!cand && opts.owner) {
      const h = this.findInClass(opts.owner, opts.subst, name).find((x) => x.sym.kind === 'typedef' || x.sym.kind === 'typeparam');
      if (h) {
        if (h.subst?.has(name)) return this.resolveType(name, { file: opts.file, subst: h.subst }, depth + 1);
        cand = h.sym;
      }
    }
    if (!cand && opts.file && opts.pos) {
      cand = this.lookupFirst(name, opts.file, opts.pos, true).map((h) => h.sym).find((s) => TYPE_KINDS.has(s.kind) && !s.forward);
    }
    if (!cand) {
      const g = this.idx.global(name).filter((s) => TYPE_KINDS.has(s.kind) && !s.forward);
      cand = g.find((s) => s.kind === 'class') ?? g.find((s) => s.kind === 'typedef') ?? g[0];
    }
    if (!cand) return undefined;
    if (cand.kind === 'class') return { sym: cand, subst: this.bindParams(cand, opts.args) };
    if (cand.kind === 'typedef' || cand.kind === 'typeparam') {
      if (cand.children.length) return { sym: cand };
      if (cand.typeName && cand.typeName !== cand.name) {
        const owner = this.ownerClass(cand);
        return this.resolveType(cand.typeName, { file: this.fileOf(cand), owner, scope: cand.typeScope, args: cand.typeArgs }, depth + 1);
      }
      return { sym: cand };
    }
    return { sym: cand };
  }

  ownerClass(s: Sym): Sym | undefined {
    let p = s.parent;
    while (p) {
      if (p.kind === 'class') return p;
      if (METHOD_KINDS.has(p.kind) && p.classScope) return this.findClass(p.classScope, this.fileOf(p));
      p = p.parent;
    }
    return undefined;
  }

  parentOf(cls: Sym, subst?: Subst): Hit | undefined {
    if (!cls.extendsName) return undefined;
    const args = cls.extendsArgs?.map((a) => applySubst(a, subst));
    const h = this.resolveType(cls.extendsName, { file: this.fileOf(cls), scope: cls.extendsScope, args });
    if (h && h.sym.kind === 'class' && h.sym !== cls) return h;
    return undefined;
  }

  /** Class chain starting with the class itself. */
  classChain(cls: Sym, subst?: Subst): Hit[] {
    const out: Hit[] = [{ sym: cls, subst }];
    const seen = new Set<Sym>([cls]);
    let cur: Hit | undefined = { sym: cls, subst };
    while ((cur = this.parentOf(cur.sym, cur.subst)) && !seen.has(cur.sym)) {
      seen.add(cur.sym);
      out.push(cur);
    }
    return out;
  }

  /** Names of the class chain, including unresolved bases (for UVM kind detection without the library). */
  chainNames(cls: Sym): string[] {
    const chain = this.classChain(cls);
    const names = chain.map((h) => h.sym.name);
    const last = chain[chain.length - 1].sym;
    if (last.extendsName && !names.includes(last.extendsName)) names.push(last.extendsName);
    return names;
  }

  findInClass(cls: Sym, subst: Subst | undefined, name: string): Hit[] {
    for (const h of this.classChain(cls, subst)) {
      const hits: Hit[] = [];
      for (const c of h.sym.children) {
        if (c.name === name && c.kind !== 'argument') hits.push({ sym: c, owner: h.sym, subst: h.subst });
        if (c.kind === 'typedef') for (const e of c.children) if (e.kind === 'enum_member' && e.name === name) hits.push({ sym: e, owner: h.sym, subst: h.subst });
      }
      if (hits.length) return hits;
    }
    return [];
  }

  findInPackage(pkg: Sym, name: string): Sym[] {
    const out: Sym[] = [];
    for (const c of pkg.children) {
      if (c.name === name && !c.classScope) out.push(c);
      if (c.kind === 'typedef') for (const e of c.children) if (e.kind === 'enum_member' && e.name === name) out.push(e);
    }
    if (out.length) return out;
    // classes `include-d into the package body
    const visited = new Set<string>();
    const fromFile = (fi: FileIndex | undefined) => {
      if (!fi || visited.has(fi.uri)) return;
      visited.add(fi.uri);
      for (const s of fi.symbols) if (s.name === name && !s.classScope) out.push(s);
      for (const inc of fi.includes) fromFile(this.idx.resolveInclude(fi.uri, inc.path));
    };
    for (const inc of pkg.includes ?? []) fromFile(this.idx.resolveInclude(pkg.uri, inc));
    return out;
  }

  private findInScope(scope: Sym, name: string): Sym[] {
    const out: Sym[] = [];
    for (const c of scope.children) {
      if (c.name === name && !c.classScope) out.push(c);
      if (c.kind === 'typedef') for (const e of c.children) if (e.kind === 'enum_member' && e.name === name) out.push(e);
    }
    return out;
  }

  /** Resolve the first element of a chain using lexical scopes, imports and the global table. */
  lookupFirst(name: string, file: FileIndex, pos: Pos, preferType: boolean): Hit[] {
    if (name === 'this' || name === 'super') {
      const cls = this.enclosingClass(file, pos);
      if (!cls) return [];
      if (name === 'this') return [{ sym: cls }];
      const p = this.parentOf(cls);
      return p ? [p] : [];
    }
    const pick = (hits: Hit[]): Hit[] => {
      if (!preferType) return hits;
      const types = hits.filter((h) => TYPE_KINDS.has(h.sym.kind));
      return types.length ? types : hits;
    };
    const scopes = this.scopesAt(file, pos);
    for (let i = scopes.length - 1; i >= 0; i--) {
      const sc = scopes[i];
      if (sc.kind === 'class') {
        const hits = this.findInClass(sc, undefined, name);
        if (hits.length && (!preferType || hits.some((h) => TYPE_KINDS.has(h.sym.kind)))) return pick(hits);
        continue;
      }
      const local = this.findInScope(sc, name).filter((s) => !preferType || TYPE_KINDS.has(s.kind));
      if (local.length) return local.map((s) => ({ sym: s, owner: METHOD_KINDS.has(sc.kind) ? this.ownerClass(s) : undefined }));
      if (METHOD_KINDS.has(sc.kind) && sc.classScope) {
        const cls = this.findClass(sc.classScope, file);
        if (cls) {
          const hits = this.findInClass(cls, undefined, name);
          if (hits.length && (!preferType || hits.some((h) => TYPE_KINDS.has(h.sym.kind)))) return pick(hits);
        }
      }
      for (const imp of sc.imports ?? []) {
        const pkg = this.idx.global(imp).find((s) => s.kind === 'package');
        if (pkg) {
          const hits = this.findInPackage(pkg, name);
          if (hits.length) return pick(hits.map((s) => ({ sym: s })));
        }
      }
    }
    const top = this.findInScope({ children: file.symbols } as Sym, name);
    if (top.length) return pick(top.map((s) => ({ sym: s })));
    for (const imp of file.imports) {
      const pkg = this.idx.global(imp).find((s) => s.kind === 'package');
      if (pkg) {
        const hits = this.findInPackage(pkg, name);
        if (hits.length) return pick(hits.map((s) => ({ sym: s })));
      }
    }
    const g = this.idx.global(name);
    const real = g.filter((s) => !s.forward);
    return pick((real.length ? real : g).map((s) => ({ sym: s })));
  }

  /** The container (class, package, struct, interface) a value or type symbol gives access to. */
  containerOf(h: Hit, viaScope: boolean): Hit | undefined {
    const s = h.sym;
    switch (s.kind) {
      case 'class':
      case 'package':
        return h;
      case 'interface':
      case 'module':
      case 'program':
        return h;
      case 'constructor':
        return h.owner ? { sym: h.owner, subst: h.subst } : undefined;
      case 'typedef':
      case 'typeparam':
        if (s.children.length && s.kind === 'typedef') return h;
        if (h.subst?.has(s.name)) return this.resolveType(s.name, { subst: h.subst });
        return s.typeName ? this.resolveType(s.typeName, { file: this.fileOf(s), owner: this.ownerClass(s), scope: s.typeScope, args: s.typeArgs }) : undefined;
      default:
        if (!VALUE_KINDS.has(s.kind) || !s.typeName) return undefined;
        if (viaScope && s.kind !== 'variable') return undefined;
        return this.resolveType(s.typeName, {
          file: this.fileOf(s), owner: h.owner ?? this.ownerClass(s), subst: h.subst, scope: s.typeScope,
          args: s.typeArgs?.map((a) => applySubst(a, h.subst)),
        });
    }
  }

  memberLookup(container: Hit, name: string): Hit[] {
    const c = container.sym;
    if (c.kind === 'class') return this.findInClass(c, container.subst, name);
    if (c.kind === 'package') return this.findInPackage(c, name).map((s) => ({ sym: s }));
    return this.findInScope(c, name).map((s) => ({ sym: s, owner: container.sym.kind === 'class' ? container.sym : undefined }));
  }

  /** Factory registry class for `T::type_id::<name>`. */
  private registryLookup(cls: Hit, name: string): Hit[] {
    const isComp = this.chainNames(cls.sym).includes('uvm_component');
    const reg = this.findClass(isComp ? 'uvm_component_registry' : 'uvm_object_registry');
    if (!reg) return [];
    return this.findInClass(reg, this.bindParams(reg, [cls.sym.name]), name);
  }

  resolveChain(chain: Chain, file: FileIndex, pos: Pos): Hit[] {
    const els = chain.elems;
    let hits = this.lookupFirst(els[0].name, file, pos, els[1]?.sep === '::');
    let typeIdOf: Hit | undefined;
    for (let k = 1; k < els.length; k++) {
      const cur = hits[0];
      if (!cur && !typeIdOf) return [];
      const name = els[k].name;
      if (typeIdOf) {
        const r = this.registryLookup(typeIdOf, name);
        if (k === els.length - 1) return r;
        // create()/get() return the registered type
        hits = [typeIdOf];
        typeIdOf = undefined;
        continue;
      }
      if (name === 'type_id' && cur.sym.kind === 'class') {
        const direct = this.findInClass(cur.sym, cur.subst, 'type_id');
        if (!direct.length) {
          typeIdOf = cur;
          if (k === els.length - 1) return [cur];
          continue;
        }
      }
      const container = this.containerOf(cur, els[k].sep === '::');
      if (!container) return [];
      hits = this.memberLookup(container, name);
      if (!hits.length) return [];
    }
    return hits;
  }

  /** Locations to jump to for a resolved hit (implementation first for extern prototypes). */
  expandTargets(hits: Hit[], file: FileIndex): Sym[] {
    const out: Sym[] = [];
    for (const h of hits) {
      const s = h.sym;
      if (s.kind === 'typedef' && s.forward) {
        const real = this.idx.classes(s.name);
        if (real.length) { out.push(...real); continue; }
      }
      if (METHOD_KINDS.has(s.kind) && s.isPrototype) {
        const owner = h.owner ?? this.ownerClass(s);
        if (owner) out.push(...this.idx.impls(owner.name, s.name));
      }
      out.push(s);
    }
    void file;
    return [...new Set(out)];
  }

  /** Main entry for go-to-definition. */
  definition(file: FileIndex, pos: Pos): Sym[] {
    const offset = offsetAt(file.text, pos);
    const ch = chainAt(file.text, offset);
    if (!ch) return [];
    if (ch.macro) return this.idx.macros(ch.elems[0].name);
    if (ch.portConn) {
      const inst = this.instanceAt(file, pos);
      if (inst?.typeName) {
        const mod = this.idx.global(inst.typeName).find((s) => s.kind === 'module' || s.kind === 'interface' || s.kind === 'program');
        if (mod) return mod.children.filter((c) => c.name === ch.elems[0].name && (c.kind === 'port' || c.kind === 'parameter'));
      }
      return [];
    }
    const hits = this.resolveChain(ch, file, pos);
    let targets = this.expandTargets(hits, file);
    // Do not offer the declaration the cursor is already on when there are other targets.
    const others = targets.filter((t) => !(t.uri === file.uri && contains(t.sel, pos)));
    if (others.length) targets = others;
    return targets;
  }

  private instanceAt(file: FileIndex, pos: Pos): Sym | undefined {
    const scopes = this.scopesAt(file, pos);
    const sc = scopes[scopes.length - 1];
    return sc?.children.find((c) => c.kind === 'instance' && contains(c.range, pos));
  }

  /** The class at the cursor: a class name under the cursor, else the enclosing class. */
  classAt(file: FileIndex, pos: Pos): Sym | undefined {
    const defs = this.definition(file, pos).filter((s) => s.kind === 'class');
    if (defs.length) return defs[0];
    return this.enclosingClass(file, pos);
  }
}
