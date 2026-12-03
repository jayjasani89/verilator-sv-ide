// "UVM Environment Hierarchy" pane: component instance tree below the selected class.
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import {
  UvmHierarchyRequest, UvmTopRequest,
  type UvmHierarchyParams, type UvmHierarchyResult, type UvmKind, type UvmNode, type UvmTopResult,
} from '../../shared/protocol';
import { debounce, isSvEditor, openCommand, openLoc } from '../util';

const ICONS: Record<UvmKind, string> = {
  test: 'beaker', env: 'globe', agent: 'person', driver: 'arrow-right', monitor: 'eye', sequencer: 'list-ordered',
  scoreboard: 'checklist', subscriber: 'mail', component: 'symbol-class', unknown: 'question',
};

type Item = { type: 'node'; node: UvmNode } | { type: 'message'; text: string; icon: string };

export class UvmHierarchyView implements vscode.TreeDataProvider<Item> {
  private readonly emitter = new vscode.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private result: UvmHierarchyResult | undefined;
  private pinned: string | undefined;
  private lastKey = '';
  private view: vscode.TreeView<Item> | undefined;

  constructor(private readonly client: LanguageClient, private readonly showMembers: (cls: string) => Promise<void>) {}

  register(ctx: vscode.ExtensionContext) {
    this.view = vscode.window.createTreeView('svIde.uvmHierarchy', { treeDataProvider: this, showCollapseAll: true });
    const upd = debounce(() => void this.update(), 400);
    ctx.subscriptions.push(
      this.view,
      vscode.window.onDidChangeActiveTextEditor(() => upd()),
      vscode.window.onDidChangeTextEditorSelection((e) => { if (isSvEditor(e.textEditor) && !this.pinned) upd(); }),
      this.view.onDidChangeVisibility(() => upd()),
      vscode.commands.registerCommand('svIde.uvm.pin', () => this.pin()),
      vscode.commands.registerCommand('svIde.uvm.unpin', () => this.setPinned(undefined)),
      vscode.commands.registerCommand('svIde.uvm.top', () => this.top()),
      vscode.commands.registerCommand('svIde.uvm.refresh', () => this.refresh()),
      vscode.commands.registerCommand('svIde.uvm.gotoClass', (it: Item) => it?.type === 'node' && openLoc(it.node.classLoc)),
      vscode.commands.registerCommand('svIde.uvm.gotoCreation', (it: Item) => it?.type === 'node' && openLoc(it.node.creationLoc ?? it.node.declLoc)),
      vscode.commands.registerCommand('svIde.uvm.showMembers', async (it: Item) => {
        if (it?.type !== 'node') return;
        await vscode.commands.executeCommand('svIde.classMembers.focus');
        await this.showMembers(it.node.typeName.replace(/\s*#.*$/, ''));
      }),
    );
    void vscode.commands.executeCommand('setContext', 'svIde.uvmPinned', false);
  }

  refresh() {
    this.lastKey = '';
    void this.update();
  }

  private setPinned(name: string | undefined) {
    this.pinned = name;
    void vscode.commands.executeCommand('setContext', 'svIde.uvmPinned', !!name);
    if (this.view) this.view.description = name ? `📌 ${name}` : undefined;
    this.refresh();
  }

  private pin() {
    const root = this.result?.root;
    if (root) this.setPinned(root.typeName.replace(/\s*#.*$/, ''));
  }

  private async top() {
    const r = await this.client.sendRequest<UvmTopResult>(UvmTopRequest, {});
    let name = r.preferred;
    if (!name || r.candidates.length > 1) {
      const pick = await vscode.window.showQuickPick(
        r.candidates.map((c) => ({ label: c.name, description: c.name === r.preferred ? 'run_test / +UVM_TESTNAME' : undefined })),
        { placeHolder: r.candidates.length ? 'Select the UVM test to elaborate' : 'No class extending uvm_test found' },
      );
      name = pick?.label;
    }
    if (name) this.setPinned(name);
  }

  async update() {
    if (this.view && !this.view.visible) return;
    let params: UvmHierarchyParams;
    const ed = vscode.window.activeTextEditor;
    if (this.pinned) params = { className: this.pinned };
    else if (isSvEditor(ed)) {
      const p = ed.selection.active;
      params = { uri: ed.document.uri.toString(), position: { line: p.line, character: p.character } };
    } else return;
    try {
      const res = await this.client.sendRequest<UvmHierarchyResult>(UvmHierarchyRequest, params);
      const key = JSON.stringify(res);
      if (key === this.lastKey) return;
      this.lastKey = key;
      this.result = res;
      this.emitter.fire(undefined);
    } catch {
      /* server not ready */
    }
  }

  getChildren(it?: Item): Item[] {
    if (!it) {
      const out: Item[] = [];
      if (this.result && !this.result.uvmIndexed) {
        out.push({ type: 'message', icon: 'warning', text: 'UVM library not indexed: add uvm_pkg sources to .vlint/default.build' });
      }
      if (this.result?.root) out.push({ type: 'node', node: this.result.root });
      else out.push({ type: 'message', icon: 'info', text: this.result?.message ?? 'Place the cursor in a UVM component class, or press Top.' });
      return out;
    }
    return it.type === 'node' ? it.node.children.map((node) => ({ type: 'node', node })) : [];
  }

  getTreeItem(it: Item): vscode.TreeItem {
    if (it.type === 'message') {
      const ti = new vscode.TreeItem(it.text);
      ti.iconPath = new vscode.ThemeIcon(it.icon);
      return ti;
    }
    const n = it.node;
    const ti = new vscode.TreeItem(n.inst, n.children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    const tags: string[] = [];
    if (n.overriddenFrom) tags.push(`override of ${n.overriddenFrom}`);
    if (n.namePattern) tags.push(`"${n.namePattern}"`);
    if (n.conditional) tags.push('conditional');
    if (n.notCreated) tags.push('not created');
    if (n.dynamicName) tags.push('dynamic name');
    if (n.recursive) tags.push('recursive');
    ti.description = `${n.typeName}${tags.length ? `  [${tags.join(', ')}]` : ''}`;
    const color = n.notCreated ? new vscode.ThemeColor('disabledForeground') : n.overriddenFrom ? new vscode.ThemeColor('charts.orange') : undefined;
    ti.iconPath = new vscode.ThemeIcon(ICONS[n.kind] ?? 'symbol-class', color);
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${n.inst}** : \`${n.typeName}\` (${n.kind})`);
    if (n.declType) md.appendMarkdown(`\n\nDeclared as \`${n.declType}\``);
    if (n.overriddenFrom) md.appendMarkdown(`\n\nFactory override: \`${n.overriddenFrom}\` → \`${n.typeName}\``);
    if (n.conditional) md.appendMarkdown('\n\nCreated inside an `if`/`case`.');
    if (n.notCreated) md.appendMarkdown('\n\nNo `create()`/`new()` found for this handle.');
    if (n.unresolved) md.appendMarkdown('\n\nClass not found in the index.');
    ti.tooltip = md;
    ti.contextValue = 'uvmNode';
    ti.command = openCommand(n.creationLoc ?? n.declLoc ?? n.classLoc);
    return ti;
  }
}
