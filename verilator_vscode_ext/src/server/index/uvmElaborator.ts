// Static elaboration of the UVM component tree below a class (verification hierarchy view):
// component members + their type_id::create()/new() calls in the class and its ancestors,
// with factory type/instance overrides applied.
import type { Loc, UvmKind, UvmNode } from '../../shared/protocol';
import type { Resolver, Subst } from './resolver';
import type { Creation, Override, Sym } from './types';
import { METHOD_KINDS } from './types';

const KIND_BY_BASE: [string, UvmKind][] = [
  ['uvm_test', 'test'],
  ['uvm_env', 'env'],
  ['uvm_agent', 'agent'],
  ['uvm_driver', 'driver'],
  ['uvm_push_driver', 'driver'],
  ['uvm_monitor', 'monitor'],
  ['uvm_sequencer', 'sequencer'],
  ['uvm_push_sequencer', 'sequencer'],
  ['uvm_sequencer_param_base', 'sequencer'],
  ['uvm_sequencer_base', 'sequencer'],
  ['uvm_scoreboard', 'scoreboard'],
  ['uvm_subscriber', 'subscriber'],
  ['uvm_component', 'component'],
];

interface Member { sym: Sym; owner: Sym; subst?: Subst }
interface OverrideCtx { type: Map<string, string>; inst: { pattern: RegExp; original: string; replacement: string }[] }

function loc(s: Sym): Loc {
  return { uri: s.uri, range: s.sel };
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`);
}

export class UvmElaborator {
  private maxDepth = 24;

  constructor(private readonly r: Resolver) {}

  /** UVM kind of a class, or undefined if it is not a uvm_component. */
  kindOf(cls: Sym | undefined, fallbackName?: string): UvmKind | undefined {
    const names = cls ? this.r.chainNames(cls) : fallbackName ? [fallbackName] : [];
    for (const n of names) {
      const k = KIND_BY_BASE.find(([base]) => base === n);
      if (k) return k[1];
    }
    return undefined;
  }

  private classByName(name: string, from?: Sym): Sym | undefined {
    return this.r.findClass(name, from ? this.r.fileOf(from) : undefined);
  }

  /** Methods of a class, including out-of-class bodies (extern). */
  private methodsOf(cls: Sym): Sym[] {
    const own = cls.children.filter((c) => METHOD_KINDS.has(c.kind));
    return [...own, ...this.r.idx.implsOfClass(cls.name)];
  }

  private collect(cls: Sym, subst?: Subst) {
    const chain = this.r.classChain(cls, subst).reverse(); // base first
    const members = new Map<string, Member>();
    const creations = new Map<string, { c: Creation; method: Sym }>();
    const overrides: { o: Override; method: Sym }[] = [];
    for (const h of chain) {
      // Handles declared inside the UVM library itself (m_parent, m_children, ...) are internals, not sub-components.
      const libraryClass = h.sym.name.startsWith('uvm_');
      for (const c of h.sym.children) {
        if (libraryClass) continue;
        if (c.kind === 'variable' && !members.has(c.name)) members.set(c.name, { sym: c, owner: h.sym, subst: h.subst });
      }
      for (const m of this.methodsOf(h.sym)) {
        for (const c of m.creations ?? []) creations.set(c.lhs, { c, method: m }); // derived class wins
        for (const o of m.overrides ?? []) overrides.push({ o, method: m });
      }
    }
    return { members, creations, overrides };
  }

  private applyOverrides(typeName: string, path: string, ctx: OverrideCtx): string {
    for (const io of ctx.inst) {
      if (io.original === typeName && io.pattern.test(path)) return io.replacement;
    }
    let t = typeName;
    const seen = new Set<string>();
    while (ctx.type.has(t) && !seen.has(t)) {
      seen.add(t);
      t = ctx.type.get(t)!;
    }
    return t;
  }

  private instName(arg: string, fallback: string): { name: string; pattern?: string; dynamic?: boolean } {
    const a = arg.trim();
    const lit = /^"([^"]*)"$/.exec(a);
    if (lit) return { name: lit[1] };
    const fmt = /^\$sformatf\s*\(\s*"([^"]*)"/.exec(a);
    if (fmt) return { name: fallback, pattern: fmt[1], dynamic: true };
    return { name: fallback, dynamic: true };
  }

  elaborate(root: Sym): UvmNode {
    const rootKind = this.kindOf(root) ?? 'unknown';
    const inst = rootKind === 'test' ? 'uvm_test_top' : root.name;
    const node: UvmNode = {
      inst, typeName: root.name, kind: rootKind, classLoc: loc(root), declLoc: loc(root), children: [],
    };
    const ctx: OverrideCtx = { type: new Map(), inst: [] };
    this.expand(node, root, undefined, '', [root.name], ctx, 0);
    return node;
  }

  private expand(node: UvmNode, cls: Sym, subst: Subst | undefined, path: string, stack: string[], parentCtx: OverrideCtx, depth: number) {
    if (depth > this.maxDepth) return;
    const { members, creations, overrides } = this.collect(cls, subst);
    // overrides registered by this component affect its own subtree
    const ctx: OverrideCtx = { type: new Map(parentCtx.type), inst: [...parentCtx.inst] };
    for (const { o } of overrides) {
      if (o.kind === 'type') ctx.type.set(o.original, o.replacement);
      else if (o.path !== undefined) {
        const rel = path ? `${path}.${o.path}` : o.path;
        ctx.inst.push({ pattern: globToRegExp(rel), original: o.original, replacement: o.replacement });
        ctx.inst.push({ pattern: globToRegExp(o.path.replace(/^uvm_test_top\./, '')), original: o.original, replacement: o.replacement });
      }
    }
    for (const [name, m] of members) {
      const cr = creations.get(name);
      const declTypeHit = m.sym.typeName
        ? this.r.resolveType(m.sym.typeName, { file: this.r.fileOf(m.sym), owner: m.owner, subst: m.subst, scope: m.sym.typeScope, args: m.sym.typeArgs })
        : undefined;
      const declCls = declTypeHit?.sym.kind === 'class' ? declTypeHit.sym : undefined;
      const declName = declCls?.name ?? m.sym.typeName ?? '?';
      let createdName = cr?.c.typeName ?? declName;
      const createdCls0 = cr?.c.typeName ? this.classByName(cr.c.typeName, cr.method) : declCls;
      const isComponent =
        this.kindOf(createdCls0, createdName) !== undefined ||
        this.kindOf(declCls, declName) !== undefined ||
        (!!cr && cr.c.hasParentThis && !cr.c.viaNew);
      if (!isComponent) continue;

      const isArray = !!m.sym.dims || !!cr?.c.lhsIndexed;
      const n = this.instName(cr?.c.nameArg ?? `"${name}"`, isArray ? `${name}[*]` : name);
      const instName = n.dynamic && !n.pattern && !isArray ? '<dynamic>' : n.name;
      const childPath = path ? `${path}.${n.pattern ? n.pattern.replace(/%\d*\w/g, '*') : instName}` : n.pattern ? n.pattern.replace(/%\d*\w/g, '*') : instName;
      const finalName = this.applyOverrides(createdName, childPath, ctx);
      const overridden = finalName !== createdName ? createdName : undefined;
      createdName = finalName;
      // type resolution of the actual (possibly overridden) type
      let cls2: Sym | undefined;
      let subst2: Subst | undefined;
      if (overridden || cr?.c.typeName) {
        cls2 = this.classByName(createdName, cr?.method ?? m.sym);
        subst2 = cls2 ? this.r.bindParams(cls2) : undefined;
      } else if (declTypeHit?.sym.kind === 'class') {
        cls2 = declTypeHit.sym;
        subst2 = declTypeHit.subst;
      }
      const typeLabel = cls2
        ? cls2.params?.length && m.sym.typeName && !overridden && !cr?.c.typeName
          ? (m.sym.typeText ?? cls2.name)
          : cls2.name
        : createdName;
      const child: UvmNode = {
        inst: instName,
        typeName: typeLabel,
        declType: declName !== createdName ? declName : undefined,
        kind: this.kindOf(cls2, createdName) ?? 'component',
        creationLoc: cr ? { uri: cr.method.uri, range: cr.c.range } : undefined,
        declLoc: loc(m.sym),
        classLoc: cls2 ? loc(cls2) : undefined,
        notCreated: !cr || undefined,
        conditional: cr?.c.conditional || undefined,
        array: isArray || undefined,
        namePattern: n.pattern,
        dynamicName: (n.dynamic && !n.pattern) || undefined,
        overriddenFrom: overridden,
        unresolved: !cls2 || undefined,
        children: [],
      };
      node.children.push(child);
      if (!cls2 || !cr) continue;
      if (stack.includes(cls2.name)) {
        child.recursive = true;
        continue;
      }
      this.expand(child, cls2, subst2, childPath, [...stack, cls2.name], ctx, depth + 1);
    }
  }

  /** Candidate tests: run_test("x"), +UVM_TESTNAME, then classes extending uvm_test. */
  findTop(testName?: string): { preferred?: string; candidates: Sym[] } {
    const named = new Set<string>();
    if (testName) named.add(testName);
    for (const fi of this.r.idx.files.values()) for (const t of fi.runTests) named.add(t);
    const tests = this.r.idx.allClasses().filter((c) => !c.isVirtualClass && this.r.chainNames(c).includes('uvm_test') && c.name !== 'uvm_test');
    const preferred = [...named].find((n) => this.r.idx.classes(n).length) ?? (tests.length === 1 ? tests[0].name : undefined);
    return { preferred, candidates: tests };
  }
}
