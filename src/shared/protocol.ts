// Custom requests/notifications shared by the client and the language server.
// Positions and ranges use LSP conventions (0-based line/character).

export interface Pos { line: number; character: number }
export interface Rng { start: Pos; end: Pos }
export interface Loc { uri: string; range: Rng }

export const LintStatusNotification = 'sv/lintStatus';
export interface LintStatus {
  state: 'idle' | 'running' | 'done' | 'error' | 'disabled';
  errors: number;
  warnings: number;
  mode: 'project' | 'file' | 'none';
  message?: string;
  durationMs?: number;
  /** set with state 'error' when the configured verilator executable does not exist */
  notFound?: { path: string };
}

export const IndexStatusNotification = 'sv/indexStatus';
export interface IndexStatus {
  state: 'indexing' | 'ready';
  files: number;
  durationMs?: number;
  hasUvm: boolean;
}

// ---- Class members pane --------------------------------------------------
export const ClassInfoRequest = 'sv/classInfo';
export interface ClassInfoParams { uri?: string; position?: Pos; className?: string; inherited: boolean }

export type MemberKind = 'property' | 'constraint' | 'function' | 'task' | 'typedef' | 'covergroup' | 'parameter' | 'macro';
export interface MemberInfo {
  name: string;
  kind: MemberKind;
  detail: string;
  quals: string[];
  loc: Loc;
  owner: string;
  inherited: boolean;
}
export interface ClassInfo {
  name: string;
  loc: Loc;
  detail: string;
  extendsText?: string;
  extendsLoc?: Loc;
  chain: string[];
  members: MemberInfo[];
}

// ---- UVM environment hierarchy pane -----------------------------------------
export const UvmHierarchyRequest = 'sv/uvmHierarchy';
export interface UvmHierarchyParams { uri?: string; position?: Pos; className?: string }

export type UvmKind = 'test' | 'env' | 'agent' | 'driver' | 'monitor' | 'sequencer' | 'scoreboard' | 'subscriber' | 'component' | 'unknown';
export interface UvmNode {
  inst: string;
  typeName: string;
  declType?: string;
  kind: UvmKind;
  creationLoc?: Loc;
  declLoc?: Loc;
  classLoc?: Loc;
  notCreated?: boolean;
  conditional?: boolean;
  array?: boolean;
  namePattern?: string;
  dynamicName?: boolean;
  overriddenFrom?: string;
  recursive?: boolean;
  unresolved?: boolean;
  children: UvmNode[];
}
export interface UvmHierarchyResult { root?: UvmNode; message?: string; uvmIndexed: boolean }

export const UvmTopRequest = 'sv/uvmTop';
export interface UvmTopResult { preferred?: string; candidates: { name: string; loc: Loc }[] }

export const ReindexRequest = 'sv/reindex';
export const LintNowRequest = 'sv/lintNow';
