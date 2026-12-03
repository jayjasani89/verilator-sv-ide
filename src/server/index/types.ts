import type { Rng } from '../../shared/protocol';

export type SymKind =
  | 'package' | 'class' | 'module' | 'interface' | 'program'
  | 'function' | 'task' | 'constructor'
  | 'variable' | 'net' | 'parameter' | 'typeparam' | 'typedef' | 'enum_member' | 'field'
  | 'constraint' | 'covergroup' | 'port' | 'argument' | 'macro' | 'modport' | 'instance' | 'uvm_macro';

export const SCOPE_KINDS = new Set<SymKind>([
  'package', 'class', 'module', 'interface', 'program', 'function', 'task', 'constructor', 'covergroup',
]);
export const METHOD_KINDS = new Set<SymKind>(['function', 'task', 'constructor']);

/** A component/object creation found inside a method body. */
export interface Creation {
  lhs: string;            // assigned variable (base identifier)
  lhsIndexed: boolean;    // agents[i] = ...
  typeName?: string;      // T in T::type_id::create(...); undefined for new(...)
  viaNew: boolean;
  nameArg: string;        // first argument text
  hasParentThis: boolean; // second argument is `this`
  conditional: boolean;   // inside if/case
  inLoop: boolean;        // inside for/foreach/while/repeat
  range: Rng;
}

/** A factory override call found inside a method body. */
export interface Override {
  kind: 'type' | 'inst';
  original: string;
  replacement: string;
  path?: string;          // inst overrides
  range: Rng;
}

export interface ClassParam { name: string; isType: boolean; def?: string }

export interface Sym {
  name: string;
  kind: SymKind;
  uri: string;
  range: Rng;
  sel: Rng;
  detail: string;
  quals: string[];
  children: Sym[];
  parent?: Sym;
  /** base type identifier of a declaration (last identifier of the data type), or return type of a function */
  typeName?: string;
  /** package/class scope of the type, e.g. `pkg` in `pkg::t` */
  typeScope?: string;
  /** actual parameters of a parameterised type: uvm_driver #(my_item) -> ['my_item'] */
  typeArgs?: string[];
  typeText?: string;
  dims?: string;
  // classes
  extendsName?: string;
  extendsScope?: string;
  extendsArgs?: string[];
  extendsText?: string;
  params?: ClassParam[];
  isVirtualClass?: boolean;
  // scopes
  imports?: string[];
  includes?: string[];
  // methods
  classScope?: string;      // out-of-class body: function cls::name
  isPrototype?: boolean;    // extern / pure virtual prototype
  creations?: Creation[];
  overrides?: Override[];
  // typedefs
  forward?: boolean;        // typedef class X;
}

export interface IncludeRef { path: string; range: Rng }

export interface FileIndex {
  uri: string;
  fsPath: string;
  text: string;
  symbols: Sym[];
  includes: IncludeRef[];
  macros: Sym[];
  /** top-level `import pkg::*` in the compilation unit */
  imports: string[];
  /** run_test("x") calls */
  runTests: string[];
  hasError: boolean;
}
