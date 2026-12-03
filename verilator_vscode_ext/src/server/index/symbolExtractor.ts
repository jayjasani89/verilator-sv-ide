// Turns a tree-sitter SystemVerilog CST into the symbol model used for navigation,
// outline, class members and UVM elaboration. Written defensively: unknown or ERROR
// nodes are walked through, so partially written code still yields symbols.
import type { Node, Tree } from 'web-tree-sitter';
import type { Rng } from '../../shared/protocol';
import type { ClassParam, Creation, FileIndex, IncludeRef, Override, Sym, SymKind } from './types';

const IDENT_TYPES = new Set(['simple_identifier', 'escaped_identifier']);

// Node types that never contain declarations; skipping them keeps extraction fast.
const SKIP_TYPES = new Set([
  'expression', 'constant_expression', 'primary', 'constant_primary', 'list_of_arguments', 'hierarchical_identifier',
  'one_line_comment', 'block_comment', 'comment', 'string_literal', 'quoted_string', 'primary_literal',
  'event_control', 'delay_control', 'cond_predicate', 'assignment_pattern', 'concatenation',
]);

function rng(n: Node): Rng {
  return {
    start: { line: n.startPosition.row, character: n.startPosition.column },
    end: { line: n.endPosition.row, character: n.endPosition.column },
  };
}

function kids(n: Node): Node[] {
  return n.children.filter((c): c is Node => !!c);
}

function named(n: Node): Node[] {
  return n.namedChildren.filter((c): c is Node => !!c);
}

function childOfType(n: Node, ...types: string[]): Node | undefined {
  return named(n).find((c) => types.includes(c.type));
}

function childrenOfType(n: Node, ...types: string[]): Node[] {
  return named(n).filter((c) => types.includes(c.type));
}

function identChild(n: Node): Node | undefined {
  return named(n).find((c) => IDENT_TYPES.has(c.type));
}

function identChildren(n: Node): Node[] {
  return named(n).filter((c) => IDENT_TYPES.has(c.type));
}

/** depth-first search for the first descendant of one of the given types */
function findDesc(n: Node, types: Set<string>, maxDepth = 12): Node | undefined {
  if (maxDepth < 0) return undefined;
  for (const c of named(n)) {
    if (types.has(c.type)) return c;
    const r = findDesc(c, types, maxDepth - 1);
    if (r) return r;
  }
  return undefined;
}

function findAllDesc(n: Node, type: string, out: Node[] = [], maxDepth = 16): Node[] {
  if (maxDepth < 0) return out;
  for (const c of named(n)) {
    if (c.type === type) out.push(c);
    else findAllDesc(c, type, out, maxDepth - 1);
  }
  return out;
}

export function collapse(s: string, max = 240): string {
  const t = s.replace(/\/\/[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Split an argument list text by top-level commas. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let inStr = false;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      cur += ch;
      if (ch === '\\') { cur += s[++i] ?? ''; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

interface TypeInfo { typeName?: string; typeScope?: string; typeArgs?: string[]; typeText?: string }

function paramArgs(pva: Node | undefined): string[] | undefined {
  if (!pva) return undefined;
  const list = childOfType(pva, 'list_of_parameter_value_assignments') ?? pva;
  const out: string[] = [];
  for (const c of named(list)) {
    if (c.type === 'ordered_parameter_assignment') out.push(collapse(c.text));
    else if (c.type === 'named_parameter_assignment') {
      const id = identChild(c);
      const v = named(c).find((x) => x !== id);
      out.push(`${id?.text ?? ''}=${v ? collapse(v.text) : ''}`);
    }
  }
  if (out.length === 0) {
    // `#(my_item)` without a list node
    const inner = pva.text.replace(/^#\s*\(/, '').replace(/\)\s*$/, '');
    if (inner.trim()) out.push(...splitArgs(inner));
  }
  return out;
}

const TYPE_WRAPPERS = new Set([
  'data_type_or_implicit', 'data_type_or_void', 'variable_port_type', 'net_port_type', 'var_data_type',
  'data_type_or_incomplete_class_scoped_type', 'function_data_type_or_implicit', 'function_data_type',
]);

function typeInfo(n: Node | undefined): TypeInfo {
  if (!n) return {};
  let t: Node | undefined = n;
  for (let guard = 0; t && TYPE_WRAPPERS.has(t.type) && guard < 6; guard++) {
    t = named(t)[0];
  }
  if (!t) return { typeText: collapse(n.text) };
  const typeText = collapse(n.text);
  const classType = t.type === 'class_type' ? t : childOfType(t, 'class_type');
  const holder = classType ?? t;
  const ids = identChildren(holder);
  if (ids.length === 0) {
    // ps_type_identifier / package_scope etc.
    const scope = childOfType(holder, 'package_scope', 'class_scope');
    const inner = findDesc(holder, IDENT_TYPES, 3);
    if (inner && !scope) return { typeName: inner.text, typeText };
    if (inner && scope) {
      const sid = findDesc(scope, IDENT_TYPES, 4);
      return { typeName: inner.text !== sid?.text ? inner.text : undefined, typeScope: sid?.text, typeText };
    }
    return { typeText };
  }
  const scope = childOfType(holder, 'package_scope', 'class_scope');
  let typeScope = scope ? findDesc(scope, IDENT_TYPES, 4)?.text : undefined;
  const typeName = ids[ids.length - 1].text;
  if (!typeScope && ids.length > 1) typeScope = ids[ids.length - 2].text;
  const typeArgs = paramArgs(childOfType(holder, 'parameter_value_assignment'));
  return { typeName, typeScope, typeArgs, typeText };
}

const CREATE_RE =
  /^\s*(?:this\s*\.\s*)?([A-Za-z_]\w*)\s*(\[[^\]]*\])?\s*=\s*(?:(?:[A-Za-z_]\w*\s*::\s*)?([A-Za-z_]\w*)\s*(?:#\s*\([^;]*?\)\s*)?::\s*type_id\s*::\s*create|(new))\s*\(([\s\S]*)\)\s*;?\s*$/;

const T = '(?:[A-Za-z_]\\w*\\s*::\\s*)?([A-Za-z_]\\w*)(?:\\s*#\\s*\\([^)]*\\))?';
const GT = `${T}\\s*::\\s*get_type\\s*\\(\\s*\\)`;
const OVERRIDE_RES: { re: RegExp; make: (m: RegExpExecArray) => Omit<Override, 'range'> }[] = [
  { re: new RegExp(`set_type_override_by_type\\s*\\(\\s*${GT}\\s*,\\s*${GT}`), make: (m) => ({ kind: 'type', original: m[1], replacement: m[2] }) },
  { re: new RegExp(`${T}\\s*::\\s*type_id\\s*::\\s*set_type_override\\s*\\(\\s*${GT}`), make: (m) => ({ kind: 'type', original: m[1], replacement: m[2] }) },
  { re: /set_type_override_by_name\s*\(\s*"([^"]+)"\s*,\s*"([^"]+)"/, make: (m) => ({ kind: 'type', original: m[1], replacement: m[2] }) },
  { re: new RegExp(`set_inst_override_by_type\\s*\\(\\s*("[^"]*"|[^,]+?)\\s*,\\s*${GT}\\s*,\\s*${GT}`), make: (m) => ({ kind: 'inst', path: unquote(m[1]), original: m[2], replacement: m[3] }) },
  { re: new RegExp(`${T}\\s*::\\s*type_id\\s*::\\s*set_inst_override\\s*\\(\\s*${GT}\\s*,\\s*("[^"]*")`), make: (m) => ({ kind: 'inst', original: m[1], replacement: m[2], path: unquote(m[3]) }) },
  { re: /set_inst_override_by_name\s*\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*"([^"]*)"/, make: (m) => ({ kind: 'inst', original: m[1], replacement: m[2], path: m[3] }) },
];

function unquote(s: string): string {
  const t = s.trim();
  return t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

interface Ctx {
  method?: Sym;
  cond: boolean;
  loop: boolean;
  /** package/module/class whose imports/includes are being collected */
  scope?: Sym;
}

class Extractor {
  readonly includes: IncludeRef[] = [];
  readonly macros: Sym[] = [];
  readonly fileImports: string[] = [];
  private lineStarts: number[] | undefined;

  constructor(private readonly uri: string, private readonly text: string) {}

  private posAt(offset: number) {
    if (!this.lineStarts) {
      this.lineStarts = [0];
      for (let i = 0; i < this.text.length; i++) if (this.text.charCodeAt(i) === 10) this.lineStarts.push(i + 1);
    }
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo, character: offset - this.lineStarts[lo] };
  }

  private mk(name: string, kind: SymKind, node: Node, selNode: Node | undefined, parent: Sym | undefined, extra: Partial<Sym> = {}): Sym {
    const s: Sym = {
      name, kind, uri: this.uri, range: rng(node), sel: rng(selNode ?? node), detail: '', quals: [], children: [], parent,
      ...extra,
    };
    return s;
  }

  private add(parent: Sym | undefined, out: Sym[], s: Sym) {
    if (parent) parent.children.push(s); else out.push(s);
  }

  walk(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx): void {
    switch (n.type) {
      case 'package_declaration': return this.pkg(n, parent, out);
      case 'class_declaration':
      case 'interface_class_declaration': return this.cls(n, parent, out, ctx);
      case 'module_declaration':
      case 'interface_declaration':
      case 'program_declaration': return this.design(n, parent, out);
      case 'class_property': return this.classProperty(n, parent, out, ctx);
      case 'data_declaration': return this.dataDecl(n, parent, out, ctx, []);
      case 'type_declaration': return this.typeDecl(n, parent, out, ctx);
      case 'net_declaration': return this.netDecl(n, parent, out);
      case 'class_method': return this.classMethod(n, parent, out, ctx);
      case 'function_declaration':
      case 'task_declaration':
      case 'class_constructor_declaration':
      case 'function_prototype':
      case 'task_prototype':
      case 'class_constructor_prototype':
      case 'dpi_import_export':
        return this.method(n, parent, out, ctx, []);
      case 'constraint_declaration':
      case 'constraint_prototype': {
        const id = identChild(n);
        if (id) {
          const s = this.mk(id.text, 'constraint', n, id, parent, { detail: collapse(n.text.split('{')[0]) });
          this.add(parent, out, s);
        }
        return;
      }
      case 'covergroup_declaration': {
        const id = identChild(n);
        if (id) this.add(parent, out, this.mk(id.text, 'covergroup', n, id, parent, { detail: `covergroup ${id.text}` }));
        return;
      }
      case 'package_import_declaration': {
        for (const item of findAllDesc(n, 'package_import_item')) {
          const id = identChild(item);
          if (!id) continue;
          if (ctx.scope) (ctx.scope.imports ??= []).push(id.text);
          else this.fileImports.push(id.text);
        }
        return;
      }
      case 'include_compiler_directive': {
        const q = findDesc(n, new Set(['quoted_string', 'system_lib_string']), 3);
        if (q) {
          const p = q.text.replace(/^["<]|[">]$/g, '');
          this.includes.push({ path: p, range: rng(q) });
          if (ctx.scope) (ctx.scope.includes ??= []).push(p);
        }
        return;
      }
      case 'text_macro_definition': {
        const nameNode = childOfType(n, 'text_macro_name');
        const id = nameNode ? identChild(nameNode) : identChild(n);
        if (id) {
          this.macros.push(this.mk(id.text, 'macro', n, id, undefined, { detail: collapse('`define ' + n.text.replace(/^\s*`define\s+/, ''), 160) }));
        }
        return;
      }
      case 'text_macro_usage': {
        if (parent?.kind === 'class' && !ctx.method) {
          const id = identChild(n);
          if (id && id.text.startsWith('uvm_')) {
            parent.children.push(this.mk(id.text, 'uvm_macro', n, id, parent, { detail: collapse(n.text, 120) }));
          }
        }
        return;
      }
      case 'module_instantiation':
      case 'interface_instantiation':
      case 'program_instantiation':
      case 'checker_instantiation': {
        const t = identChild(n);
        for (const hi of childrenOfType(n, 'hierarchical_instance')) {
          const noi = childOfType(hi, 'name_of_instance');
          const id = noi ? identChild(noi) : undefined;
          if (!id) continue;
          this.add(parent, out, this.mk(id.text, 'instance', hi, id, parent, {
            typeName: t?.text, typeText: t?.text, detail: `${t?.text ?? ''} ${id.text}`,
          }));
        }
        return;
      }
      case 'modport_declaration': {
        for (const item of childrenOfType(n, 'modport_item')) {
          const id = identChild(item);
          if (id) this.add(parent, out, this.mk(id.text, 'modport', item, id, parent, { detail: collapse('modport ' + item.text, 160) }));
        }
        return;
      }
      case 'parameter_declaration':
      case 'local_parameter_declaration':
        return this.paramDecl(n, parent, out);
      case 'genvar_declaration': {
        for (const id of findAllDesc(n, 'simple_identifier')) {
          this.add(parent, out, this.mk(id.text, 'variable', n, id, parent, { detail: `genvar ${id.text}`, typeText: 'genvar' }));
        }
        return;
      }
      case 'ansi_port_declaration':
        return this.ansiPort(n, parent, out);
      case 'port_declaration':
      case 'input_declaration':
      case 'output_declaration':
      case 'inout_declaration':
      case 'ref_declaration':
      case 'tf_port_declaration': {
        const kind: SymKind = n.type === 'tf_port_declaration' ? 'argument' : 'port';
        const ti = typeInfo(findDesc(n, new Set(['data_type_or_implicit', 'data_type', 'net_port_type', 'variable_port_type', 'implicit_data_type']), 3));
        for (const list of [
          ...findAllDesc(n, 'list_of_port_identifiers'), ...findAllDesc(n, 'list_of_variable_identifiers'),
          ...findAllDesc(n, 'list_of_variable_port_identifiers'), ...findAllDesc(n, 'list_of_tf_variable_identifiers'),
        ]) {
          for (const id of identChildren(list)) {
            const s = this.mk(id.text, kind, n, id, parent, { ...ti, detail: collapse(n.text.replace(/;\s*$/, ''), 160) });
            this.add(parent, out, s);
          }
        }
        return;
      }
      case 'for_variable_declaration': {
        const ti = typeInfo(childOfType(n, 'data_type'));
        const id = identChild(n);
        if (id) this.add(parent, out, this.mk(id.text, 'variable', n, id, parent, { ...ti, detail: `${ti.typeText ?? ''} ${id.text}`.trim() }));
        return;
      }
      case 'blocking_assignment':
      case 'nonblocking_assignment':
        if (ctx.method) this.creation(n, ctx);
        return;
      case 'subroutine_call_statement':
        if (ctx.method) this.override(n, ctx);
        return;
      case 'conditional_statement':
      case 'case_statement':
      case 'randcase_statement':
        for (const c of named(n)) this.walk(c, parent, out, { ...ctx, cond: true });
        return;
      case 'loop_statement':
        for (const c of named(n)) this.walk(c, parent, out, { ...ctx, loop: true });
        return;
      case 'ERROR': {
        // Recover covergroups, which the grammar does not always accept.
        const re = /\bcovergroup\s+([A-Za-z_]\w*)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(n.text))) {
          const off = n.startIndex + m.index + m[0].length - m[1].length;
          const start = this.posAt(off);
          const end = { line: start.line, character: start.character + m[1].length };
          const s: Sym = { name: m[1], kind: 'covergroup', uri: this.uri, range: { start, end }, sel: { start, end }, detail: `covergroup ${m[1]}`, quals: [], children: [], parent };
          this.add(parent, out, s);
        }
        break;
      }
      default:
        if (SKIP_TYPES.has(n.type) || n.type.endsWith('_expression')) return;
    }
    for (const c of named(n)) this.walk(c, parent, out, ctx);
  }

  private pkg(n: Node, parent: Sym | undefined, out: Sym[]) {
    const id = identChild(n);
    const s = this.mk(id?.text ?? '<package>', 'package', n, id, parent, { detail: `package ${id?.text ?? ''}` });
    this.add(parent, out, s);
    for (const c of named(n)) if (c !== id) this.walk(c, s, out, { cond: false, loop: false, scope: s });
  }

  private cls(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx) {
    const id = identChild(n);
    const header = n.text.slice(0, Math.max(0, n.text.indexOf(';')));
    const s = this.mk(id?.text ?? '<class>', 'class', n, id, parent, {
      detail: collapse(header, 200),
      isVirtualClass: /^\s*virtual\b/.test(n.text),
    });
    // extends
    let afterExtends = false;
    for (const c of kids(n)) {
      if (!c.isNamed && c.type === 'extends') { afterExtends = true; continue; }
      if (afterExtends && c.type === 'class_type') {
        const ti = typeInfo(c);
        s.extendsName = ti.typeName;
        s.extendsScope = ti.typeScope;
        s.extendsArgs = ti.typeArgs;
        s.extendsText = collapse(c.text);
        break;
      }
    }
    // parameters
    const ppl = childOfType(n, 'parameter_port_list');
    if (ppl) s.params = this.classParams(ppl, s);
    this.add(parent, out, s);
    for (const c of named(n)) {
      if (c === id || c.type === 'class_type' || c.type === 'parameter_port_list') continue;
      this.walk(c, s, out, { cond: false, loop: false, scope: s });
    }
    void ctx;
  }

  private classParams(ppl: Node, cls: Sym): ClassParam[] {
    const params: ClassParam[] = [];
    for (const decl of named(ppl)) {
      const typeAssigns = findAllDesc(decl, 'type_assignment');
      if (typeAssigns.length) {
        for (const ta of typeAssigns) {
          const id = identChild(ta);
          if (!id) continue;
          const def = named(ta).find((x) => x !== id);
          params.push({ name: id.text, isType: true, def: def ? collapse(def.text) : undefined });
          cls.children.push(this.mk(id.text, 'typeparam', ta, id, cls, { detail: `type ${collapse(ta.text)}`, typeText: def?.text, ...typeInfo(def) }));
        }
        continue;
      }
      const isTypeKw = /^\s*(parameter\s+)?type\b/.test(decl.text);
      for (const pa of findAllDesc(decl, 'param_assignment')) {
        const id = identChild(pa);
        if (!id) continue;
        const def = named(pa).find((x) => x !== id);
        params.push({ name: id.text, isType: isTypeKw, def: def ? collapse(def.text) : undefined });
        cls.children.push(this.mk(id.text, isTypeKw ? 'typeparam' : 'parameter', pa, id, cls, { detail: `parameter ${collapse(decl.text)}` }));
      }
      if (!findAllDesc(decl, 'param_assignment').length && isTypeKw) {
        // `type T` without default
        const id = findDesc(decl, IDENT_TYPES, 4);
        if (id) {
          params.push({ name: id.text, isType: true });
          cls.children.push(this.mk(id.text, 'typeparam', decl, id, cls, { detail: collapse(decl.text) }));
        }
      }
    }
    return params;
  }

  private design(n: Node, parent: Sym | undefined, out: Sym[]) {
    const kind: SymKind = n.type === 'module_declaration' ? 'module' : n.type === 'interface_declaration' ? 'interface' : 'program';
    const header = named(n).find((c) => c.type.endsWith('_header'));
    const id = header ? identChild(header) : identChild(n);
    const s = this.mk(id?.text ?? `<${kind}>`, kind, n, id, parent, { detail: collapse(`${kind} ${id?.text ?? ''}`) });
    this.add(parent, out, s);
    const ctx: Ctx = { cond: false, loop: false, scope: s };
    if (header) {
      for (const c of named(header)) {
        if (c === id) continue;
        if (c.type === 'parameter_port_list') {
          for (const pa of [...findAllDesc(c, 'param_assignment'), ...findAllDesc(c, 'type_assignment')]) {
            const pid = identChild(pa);
            if (pid) s.children.push(this.mk(pid.text, 'parameter', pa, pid, s, { detail: `parameter ${collapse(pa.text)}` }));
          }
        } else {
          this.walk(c, s, out, ctx);
        }
      }
    }
    for (const c of named(n)) if (c !== header && c !== id) this.walk(c, s, out, ctx);
  }

  private ansiPort(n: Node, parent: Sym | undefined, out: Sym[]) {
    const ids = identChildren(n);
    const id = ids[ids.length - 1];
    if (!id) return;
    const header = named(n).find((c) => c.type.endsWith('_header'));
    let ti: TypeInfo = {};
    if (header?.type === 'interface_port_header') {
      const hid = findDesc(header, IDENT_TYPES, 3);
      ti = { typeName: hid?.text, typeText: collapse(header.text) };
    } else if (header) {
      ti = typeInfo(findDesc(header, new Set(['data_type', 'class_type', 'data_type_or_implicit', 'implicit_data_type']), 4));
    } else if (ids.length > 1) {
      ti = { typeName: ids[0].text, typeText: ids[0].text };
    }
    const dims = named(n).filter((c) => /dimension/.test(c.type)).map((c) => c.text).join('');
    this.add(parent, out, this.mk(id.text, 'port', n, id, parent, { ...ti, dims: dims || undefined, detail: collapse(n.text, 160) }));
  }

  private classProperty(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx) {
    const quals = named(n)
      .filter((c) => c.type === 'class_item_qualifier' || c.type === 'random_qualifier' || c.type === 'property_qualifier')
      .map((c) => c.text.trim());
    if (/^\s*const\b/.test(n.text)) quals.push('const');
    const dd = childOfType(n, 'data_declaration');
    if (dd) return this.dataDecl(dd, parent, out, ctx, quals);
    for (const c of named(n)) this.walk(c, parent, out, ctx);
  }

  private dataDecl(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx, quals: string[]) {
    const td = childOfType(n, 'type_declaration', 'net_type_declaration');
    if (td) return this.typeDecl(td, parent, out, ctx);
    const imp = childOfType(n, 'package_import_declaration');
    if (imp) return this.walk(imp, parent, out, ctx);
    const prefix = n.text.match(/^\s*((?:(?:const|var|static|automatic|rand|randc|local|protected)\s+)*)/)?.[1] ?? '';
    const allQuals = [...quals, ...prefix.split(/\s+/).filter(Boolean)];
    const tnode = childOfType(n, 'data_type_or_implicit', 'data_type');
    const ti = typeInfo(tnode);
    const list = childOfType(n, 'list_of_variable_decl_assignments');
    if (!list) return;
    for (const vda of childrenOfType(list, 'variable_decl_assignment')) {
      const id = identChild(vda);
      if (!id) continue;
      const dims = named(vda).filter((c) => /dimension/.test(c.type)).map((c) => c.text).join('');
      const kind: SymKind = parent && (parent.kind === 'function' || parent.kind === 'task' || parent.kind === 'constructor') ? 'variable' : 'variable';
      const q = [...new Set(allQuals)];
      const detail = collapse(`${q.join(' ')} ${ti.typeText ?? ''} ${id.text}${dims}`);
      this.add(parent, out, this.mk(id.text, kind, n, id, parent, { ...ti, quals: q, dims: dims || undefined, detail }));
    }
    // Declarations with initialisers may contain creations: my_env e = my_env::type_id::create(...)
    void ctx;
  }

  private typeDecl(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx) {
    const ids = identChildren(n);
    const id = ids[ids.length - 1];
    if (!id) return;
    const dt = childOfType(n, 'data_type', 'class_type');
    const forward = !dt && /^\s*typedef\s+(?:interface\s+)?class\b/.test(n.text);
    const ti = dt ? typeInfo(dt) : {};
    const s = this.mk(id.text, 'typedef', n, id, parent, { ...ti, forward, detail: collapse(n.text.replace(/;\s*$/, ''), 200) });
    if (dt) {
      for (const en of findAllDesc(dt, 'enum_name_declaration', [], 4)) {
        const eid = identChild(en);
        if (eid) s.children.push(this.mk(eid.text, 'enum_member', en, eid, s, { detail: `${id.text}::${eid.text}` }));
      }
      for (const mem of findAllDesc(dt, 'struct_union_member', [], 4)) {
        const mti = typeInfo(childOfType(mem, 'data_type_or_void', 'data_type'));
        for (const vda of findAllDesc(mem, 'variable_decl_assignment', [], 3)) {
          const fid = identChild(vda);
          if (fid) s.children.push(this.mk(fid.text, 'field', vda, fid, s, { ...mti, detail: `${mti.typeText ?? ''} ${fid.text}`.trim() }));
        }
      }
    }
    this.add(parent, out, s);
    void ctx;
  }

  private netDecl(n: Node, parent: Sym | undefined, out: Sym[]) {
    const ti = typeInfo(childOfType(n, 'data_type_or_implicit', 'data_type', 'implicit_data_type'));
    const netType = childOfType(n, 'net_type')?.text ?? '';
    for (const nda of findAllDesc(n, 'net_decl_assignment', [], 3)) {
      const id = identChild(nda);
      if (id) this.add(parent, out, this.mk(id.text, 'net', n, id, parent, { ...ti, detail: collapse(`${netType} ${ti.typeText ?? ''} ${id.text}`) }));
    }
  }

  private paramDecl(n: Node, parent: Sym | undefined, out: Sym[]) {
    for (const pa of [...findAllDesc(n, 'param_assignment', [], 4), ...findAllDesc(n, 'type_assignment', [], 4)]) {
      const id = identChild(pa);
      if (id) this.add(parent, out, this.mk(id.text, 'parameter', pa, id, parent, { detail: collapse(n.text.replace(/;\s*$/, ''), 160) }));
    }
  }

  private classMethod(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx) {
    const quals = named(n).filter((c) => c.type === 'method_qualifier' || c.type === 'class_item_qualifier').map((c) => c.text.trim());
    const prefix = n.text.match(/^\s*((?:(?:extern|pure|virtual|static|local|protected)\s+)*)/)?.[1] ?? '';
    for (const q of prefix.split(/\s+/)) if (q && !quals.includes(q)) quals.push(q);
    const inner = named(n).find((c) => /(function|task|constructor)_(declaration|prototype)$/.test(c.type) || c.type === 'method_prototype');
    if (inner) return this.method(inner, parent, out, ctx, quals, n);
    for (const c of named(n)) this.walk(c, parent, out, ctx);
  }

  private method(n: Node, parent: Sym | undefined, out: Sym[], ctx: Ctx, quals: string[], outer?: Node) {
    const body = childOfType(n, 'function_body_declaration', 'task_body_declaration') ?? n;
    const isTask = /task/.test(n.type) || /^\s*(?:\w+\s+)*task\b/.test(n.text);
    const isCtor = /constructor/.test(n.type);
    let name = 'new';
    let id: Node | undefined;
    let classScope: string | undefined;
    if (!isCtor) {
      id = identChild(body);
      name = id?.text ?? '<method>';
      const cs = childOfType(body, 'class_scope');
      if (cs) classScope = findDesc(cs, IDENT_TYPES, 4)?.text;
    } else {
      const cs = childOfType(body, 'class_scope');
      if (cs) classScope = findDesc(cs, IDENT_TYPES, 4)?.text;
      id = undefined;
    }
    if (!isCtor && !id) {
      for (const c of named(n)) this.walk(c, parent, out, ctx);
      return;
    }
    const isPrototype = /_prototype$/.test(n.type) || quals.includes('extern') || quals.includes('pure');
    const whole = outer ?? n;
    const headerEnd = whole.text.indexOf(';');
    const header = collapse(headerEnd >= 0 ? whole.text.slice(0, headerEnd) : whole.text.split('\n')[0], 220);
    const ret = typeInfo(childOfType(body, 'data_type_or_void', 'function_data_type_or_implicit', 'data_type_or_implicit'));
    const kind: SymKind = isCtor ? 'constructor' : isTask ? 'task' : 'function';
    // constructor name selection: the `new` keyword token
    let sel: Node | undefined = id;
    if (isCtor) sel = kids(body).find((c) => c.type === 'new') ?? kids(n).find((c) => c.type === 'new');
    const s = this.mk(name, kind, whole, sel ?? n, parent, {
      quals, isPrototype, classScope, detail: header,
      typeName: isCtor ? undefined : ret.typeName, typeScope: ret.typeScope, typeArgs: ret.typeArgs, typeText: ret.typeText,
    });
    this.add(parent, out, s);
    const mctx: Ctx = { method: s, cond: false, loop: false, scope: ctx.scope };
    for (const c of named(body)) {
      if (c === id) continue;
      if (c.type === 'tf_port_list' || c.type === 'class_constructor_arg_list') {
        for (const item of findAllDesc(c, 'tf_port_item', [], 3)) {
          const aid = identChild(item);
          if (!aid) continue;
          const ati = typeInfo(childOfType(item, 'data_type_or_implicit', 'data_type'));
          s.children.push(this.mk(aid.text, 'argument', item, aid, s, { ...ati, detail: collapse(item.text) }));
        }
        continue;
      }
      if (c.type === 'data_type_or_void' || c.type === 'class_scope') continue;
      this.walk(c, s, out, mctx);
    }
  }

  private creation(n: Node, ctx: Ctx) {
    const m = CREATE_RE.exec(n.text);
    if (!m) return;
    const args = splitArgs(m[5]);
    (ctx.method!.creations ??= []).push({
      lhs: m[1],
      lhsIndexed: !!m[2],
      typeName: m[3],
      viaNew: !!m[4],
      nameArg: args[0] ?? '',
      hasParentThis: (args[1] ?? '').trim() === 'this',
      conditional: ctx.cond,
      inLoop: ctx.loop,
      range: rng(n),
    });
  }

  private override(n: Node, ctx: Ctx) {
    const text = n.text;
    for (const { re, make } of OVERRIDE_RES) {
      const m = re.exec(text);
      if (m) {
        (ctx.method!.overrides ??= []).push({ ...make(m), range: rng(n) });
        return;
      }
    }
  }
}

export function extractFile(tree: Tree, text: string, uri: string, fsPath: string): FileIndex {
  const ex = new Extractor(uri, text);
  const symbols: Sym[] = [];
  const root = tree.rootNode;
  for (const c of named(root)) ex.walk(c, undefined, symbols, { cond: false, loop: false });
  const runTests: string[] = [];
  const re = /\brun_test\s*\(\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) runTests.push(m[1]);
  return {
    uri, fsPath, text, symbols,
    includes: ex.includes, macros: ex.macros, imports: ex.fileImports, runTests,
    hasError: root.hasError,
  };
}
