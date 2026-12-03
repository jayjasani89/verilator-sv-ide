import * as path from 'path';
import { URI } from 'vscode-uri';
import type { SvParser } from './parser';
import { extractFile } from './symbolExtractor';
import type { FileIndex, Sym } from './types';

/** Global symbol tables built from every indexed file. Updated incrementally per file. */
export class WorkspaceIndex {
  readonly files = new Map<string, FileIndex>();
  private byName = new Map<string, Sym[]>();
  private macroMap = new Map<string, Sym[]>();
  private outOfClass = new Map<string, Sym[]>();
  private subclassMap = new Map<string, Sym[]>();
  private byBase = new Map<string, Set<string>>();
  /** bumped on every change; used to invalidate caches */
  version = 0;
  incdirs: string[] = [];

  constructor(private readonly parser: SvParser) {}

  updateFile(uri: string, text: string): FileIndex | undefined {
    const tree = this.parser.parse(text);
    if (!tree) return undefined;
    let fi: FileIndex;
    try {
      fi = extractFile(tree, text, uri, URI.parse(uri).fsPath);
    } finally {
      tree.delete();
    }
    this.removeFile(uri, false);
    this.files.set(uri, fi);
    this.register(fi);
    this.version++;
    return fi;
  }

  removeFile(uri: string, bump = true): void {
    const old = this.files.get(uri);
    if (!old) return;
    this.files.delete(uri);
    const drop = (m: Map<string, Sym[]>) => {
      for (const [k, list] of m) {
        const kept = list.filter((s) => s.uri !== uri);
        if (kept.length) m.set(k, kept); else m.delete(k);
      }
    };
    drop(this.byName);
    drop(this.macroMap);
    drop(this.outOfClass);
    drop(this.subclassMap);
    const base = path.basename(old.fsPath);
    this.byBase.get(base)?.delete(uri);
    if (bump) this.version++;
  }

  private push(m: Map<string, Sym[]>, key: string, s: Sym) {
    const l = m.get(key);
    if (l) l.push(s); else m.set(key, [s]);
  }

  private register(fi: FileIndex) {
    const base = path.basename(fi.fsPath);
    if (!this.byBase.has(base)) this.byBase.set(base, new Set());
    this.byBase.get(base)!.add(fi.uri);
    for (const m of fi.macros) this.push(this.macroMap, m.name, m);
    const visit = (s: Sym, inPackage: boolean) => {
      if ((s.kind === 'function' || s.kind === 'task' || s.kind === 'constructor') && s.classScope) {
        this.push(this.outOfClass, `${s.classScope}::${s.name}`, s);
        return;
      }
      this.push(this.byName, s.name, s);
      if (s.kind === 'class' && s.extendsName) this.push(this.subclassMap, s.extendsName, s);
      if (s.kind === 'typedef') for (const c of s.children) if (c.kind === 'enum_member') this.push(this.byName, c.name, c);
      if (s.kind === 'package') for (const c of s.children) visit(c, true);
      void inPackage;
    };
    for (const s of fi.symbols) visit(s, false);
  }

  getFile(uri: string): FileIndex | undefined {
    return this.files.get(uri);
  }

  global(name: string): Sym[] {
    return this.byName.get(name) ?? [];
  }

  classes(name: string): Sym[] {
    return this.global(name).filter((s) => s.kind === 'class');
  }

  macros(name: string): Sym[] {
    return this.macroMap.get(name) ?? [];
  }

  impls(className: string, method: string): Sym[] {
    return this.outOfClass.get(`${className}::${method}`) ?? [];
  }

  implsOfClass(className: string): Sym[] {
    const out: Sym[] = [];
    for (const [k, v] of this.outOfClass) if (k.startsWith(className + '::')) out.push(...v);
    return out;
  }

  subclasses(name: string): Sym[] {
    return this.subclassMap.get(name) ?? [];
  }

  allClasses(): Sym[] {
    const out: Sym[] = [];
    for (const list of this.byName.values()) for (const s of list) if (s.kind === 'class') out.push(s);
    return out;
  }

  allSymbols(): Iterable<Sym> {
    const self = this;
    return (function* () {
      for (const fi of self.files.values()) {
        const stack = [...fi.symbols];
        while (stack.length) {
          const s = stack.pop()!;
          yield s;
          if (s.kind === 'package' || s.kind === 'class' || s.kind === 'module' || s.kind === 'interface' || s.kind === 'program') stack.push(...s.children);
        }
      }
    })();
  }

  hasUvm(): boolean {
    return this.classes('uvm_component').length > 0;
  }

  /** Resolve an `include path: relative to the including file, then include dirs, then any indexed file with that name. */
  resolveInclude(fromUri: string | undefined, inc: string): FileIndex | undefined {
    const cands: string[] = [];
    if (fromUri) cands.push(path.resolve(path.dirname(URI.parse(fromUri).fsPath), inc));
    for (const d of this.incdirs) cands.push(path.resolve(d, inc));
    for (const c of cands) {
      const fi = this.files.get(URI.file(c).toString());
      if (fi) return fi;
    }
    const byBase = this.byBase.get(path.basename(inc));
    if (byBase) {
      for (const u of byBase) {
        const fi = this.files.get(u);
        if (fi && fi.fsPath.endsWith(inc.replace(/\\/g, '/'))) return fi;
      }
      const first = byBase.values().next();
      if (!first.done) return this.files.get(first.value);
    }
    return undefined;
  }
}
