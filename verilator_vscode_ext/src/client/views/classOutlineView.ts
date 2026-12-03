// "SV Class Members" pane: the class at the cursor with its properties, constraints, methods...
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { ClassInfoRequest, type ClassInfo, type ClassInfoParams, type MemberInfo, type MemberKind } from '../../shared/protocol';
import { debounce, isSvEditor, openCommand } from '../util';

const GROUPS: { kind: MemberKind; label: string; icon: string }[] = [
  { kind: 'parameter', label: 'Parameters', icon: 'symbol-type-parameter' },
  { kind: 'macro', label: 'UVM Macros', icon: 'symbol-key' },
  { kind: 'typedef', label: 'Typedefs', icon: 'symbol-enum' },
  { kind: 'property', label: 'Properties', icon: 'symbol-field' },
  { kind: 'constraint', label: 'Constraints', icon: 'symbol-property' },
  { kind: 'covergroup', label: 'Covergroups', icon: 'symbol-event' },
  { kind: 'function', label: 'Functions', icon: 'symbol-method' },
  { kind: 'task', label: 'Tasks', icon: 'symbol-function' },
];

type Node =
  | { type: 'class'; info: ClassInfo }
  | { type: 'extends'; info: ClassInfo }
  | { type: 'group'; kind: MemberKind; label: string; icon: string; members: MemberInfo[] }
  | { type: 'member'; m: MemberInfo; icon: string }
  | { type: 'message'; text: string };

function memberIcon(m: MemberInfo, base: string): vscode.ThemeIcon {
  const color = m.inherited ? new vscode.ThemeColor('disabledForeground')
    : m.quals.includes('local') ? new vscode.ThemeColor('charts.red')
      : m.quals.includes('protected') ? new vscode.ThemeColor('charts.yellow') : undefined;
  return new vscode.ThemeIcon(base, color);
}

export class ClassMembersView implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private info: ClassInfo | null = null;
  private message = 'Place the cursor inside a class.';
  private showInherited = false;
  private forcedClass: string | undefined;
  private lastKey = '';
  private view: vscode.TreeView<Node> | undefined;

  constructor(private readonly client: LanguageClient) {}

  register(ctx: vscode.ExtensionContext) {
    this.view = vscode.window.createTreeView('svIde.classMembers', { treeDataProvider: this, showCollapseAll: true });
    const upd = debounce(() => void this.update(), 300);
    ctx.subscriptions.push(
      this.view,
      vscode.window.onDidChangeActiveTextEditor(() => { this.forcedClass = undefined; upd(); }),
      vscode.window.onDidChangeTextEditorSelection((e) => { if (isSvEditor(e.textEditor)) { this.forcedClass = undefined; upd(); } }),
      vscode.commands.registerCommand('svIde.members.showInherited', () => this.setInherited(true)),
      vscode.commands.registerCommand('svIde.members.hideInherited', () => this.setInherited(false)),
      vscode.commands.registerCommand('svIde.members.refresh', () => { this.lastKey = ''; void this.update(); }),
      this.view.onDidChangeVisibility(() => upd()),
    );
    void vscode.commands.executeCommand('setContext', 'svIde.showInherited', false);
  }

  private setInherited(v: boolean) {
    this.showInherited = v;
    void vscode.commands.executeCommand('setContext', 'svIde.showInherited', v);
    this.lastKey = '';
    void this.update();
  }

  async showClass(name: string) {
    this.forcedClass = name;
    this.lastKey = '';
    await this.update();
  }

  /** Refresh after the index changed. */
  refresh() {
    this.lastKey = '';
    void this.update();
  }

  async update() {
    if (this.view && !this.view.visible) return;
    const ed = vscode.window.activeTextEditor;
    let params: ClassInfoParams;
    if (this.forcedClass) params = { className: this.forcedClass, inherited: this.showInherited };
    else if (isSvEditor(ed)) {
      const p = ed.selection.active;
      params = { uri: ed.document.uri.toString(), position: { line: p.line, character: p.character }, inherited: this.showInherited };
    } else return;
    try {
      const info = await this.client.sendRequest<ClassInfo | null>(ClassInfoRequest, params);
      const key = JSON.stringify(info);
      if (key === this.lastKey) return;
      this.lastKey = key;
      this.info = info;
      this.message = info ? '' : 'No class in this file.';
      if (this.view) this.view.description = info ? info.name : undefined;
      this.emitter.fire(undefined);
    } catch {
      /* server not ready */
    }
  }

  getChildren(n?: Node): Node[] {
    if (!n) {
      if (!this.info) return [{ type: 'message', text: this.message }];
      const out: Node[] = [{ type: 'class', info: this.info }];
      if (this.info.extendsText) out.push({ type: 'extends', info: this.info });
      for (const g of GROUPS) {
        const members = this.info.members.filter((m) => m.kind === g.kind);
        if (members.length) out.push({ type: 'group', kind: g.kind, label: g.label, icon: g.icon, members });
      }
      return out;
    }
    if (n.type === 'group') return n.members.map((m) => ({ type: 'member', m, icon: n.icon }));
    return [];
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.type) {
      case 'message': {
        const it = new vscode.TreeItem(n.text);
        it.iconPath = new vscode.ThemeIcon('info');
        return it;
      }
      case 'class': {
        const it = new vscode.TreeItem(n.info.name);
        it.iconPath = new vscode.ThemeIcon('symbol-class');
        it.description = n.info.chain.length > 1 ? n.info.chain.slice(1).join(' → ') : undefined;
        it.tooltip = n.info.detail;
        it.command = openCommand(n.info.loc);
        return it;
      }
      case 'extends': {
        const it = new vscode.TreeItem(`extends ${n.info.extendsText}`);
        it.iconPath = new vscode.ThemeIcon('type-hierarchy-super');
        it.tooltip = n.info.extendsLoc ? 'Open base class' : 'Base class not indexed';
        it.command = openCommand(n.info.extendsLoc);
        return it;
      }
      case 'group': {
        const it = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Expanded);
        it.description = String(n.members.length);
        it.iconPath = new vscode.ThemeIcon(n.icon);
        return it;
      }
      case 'member': {
        const m = n.m;
        const it = new vscode.TreeItem(m.name);
        const quals = m.quals.filter((q) => q !== 'extern').join(' ');
        const parts: string[] = [];
        if (quals) parts.push(quals);
        if (m.kind === 'property' || m.kind === 'parameter') parts.push(m.detail.replace(new RegExp(`\\b${m.name}\\b.*$`), '').replace(quals, '').trim());
        if (m.inherited) parts.push(`↑ ${m.owner}`);
        it.description = parts.filter(Boolean).join('  ');
        it.tooltip = new vscode.MarkdownString().appendCodeblock(m.detail, 'systemverilog').appendMarkdown(m.inherited ? `\n\nInherited from \`${m.owner}\`` : '');
        it.iconPath = memberIcon(m, n.icon);
        it.command = openCommand(m.loc);
        return it;
      }
    }
  }
}
