import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { LanguageClient, TransportKind, type LanguageClientOptions, type ServerOptions } from 'vscode-languageclient/node';
import {
  IndexStatusNotification, LintNowRequest, LintStatusNotification, ReindexRequest,
  type IndexStatus, type LintStatus, type Loc,
} from '../shared/protocol';
import { DEFAULT_BUILD_TEMPLATE } from '../server/build/buildConfig';
import { ClassMembersView } from './views/classOutlineView';
import { UvmHierarchyView } from './views/uvmHierarchyView';
import { isSvEditor, openLoc } from './util';

let client: LanguageClient | undefined;

export async function activate(ctx: vscode.ExtensionContext) {
  const serverModule = ctx.asAbsolutePath(path.join('dist', 'server.js'));
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: { module: serverModule, transport: TransportKind.ipc, options: { execArgv: ['--nolazy', '--inspect=6011'] } },
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'systemverilog' },
      { scheme: 'file', language: 'verilog' },
    ],
    synchronize: {
      configurationSection: 'verilatorLint',
      fileEvents: vscode.workspace.createFileSystemWatcher('**/*.{sv,svh,v,vh,svi,svp,f,build}'),
    },
    outputChannelName: 'Verilator SV IDE',
  };
  client = new LanguageClient('verilatorSvIde', 'Verilator SV IDE', serverOptions, clientOptions);

  // ---- status bar ----------------------------------------------------------------
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.text = '$(loading~spin) Verilator';
  status.command = 'workbench.actions.view.problems';
  status.show();
  let indexText = '';
  const setLint = (s: LintStatus) => {
    const mode = s.mode === 'file' ? ' (file)' : '';
    if (s.state === 'running') status.text = `$(sync~spin) Verilator${mode}`;
    else if (s.state === 'error') status.text = '$(error) Verilator';
    else if (s.state === 'idle' || s.state === 'disabled') status.text = '$(circle-slash) Verilator';
    else if (s.errors) status.text = `$(error) Verilator: ${s.errors}  $(warning) ${s.warnings}`;
    else if (s.warnings) status.text = `$(warning) Verilator: ${s.warnings}`;
    else status.text = `$(check) Verilator${mode}`;
    status.tooltip = [
      s.message ?? (s.mode === 'project' ? 'Project lint (.vlint/default.build)' : s.mode === 'file' ? 'Single-file lint (no build file)' : ''),
      s.durationMs !== undefined ? `Last run: ${s.durationMs} ms` : '',
      indexText,
      'Click to open Problems',
    ].filter(Boolean).join('\n');
    status.backgroundColor = s.errors || s.state === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
  };

  const members = new ClassMembersView(client);
  const uvm = new UvmHierarchyView(client, (cls) => members.showClass(cls));

  ctx.subscriptions.push(
    status,
    vscode.commands.registerCommand('svIde.openLoc', (l: Loc) => openLoc(l)),
    vscode.commands.registerCommand('svIde.lintNow', () => {
      const ed = vscode.window.activeTextEditor;
      return client?.sendRequest(LintNowRequest, { uri: isSvEditor(ed) ? ed.document.uri.toString() : undefined });
    }),
    vscode.commands.registerCommand('svIde.reindex', () => client?.sendRequest(ReindexRequest, {})),
    vscode.commands.registerCommand('svIde.createBuildFile', createBuildFile),
    vscode.commands.registerCommand('svIde.addWaiver', async (code: string) => {
      const cfg = vscode.workspace.getConfiguration('verilatorLint');
      const list = cfg.get<string[]>('waivers', []);
      if (!list.includes(code)) await cfg.update('waivers', [...list, code], vscode.ConfigurationTarget.Workspace);
    }),
  );

  members.register(ctx);
  uvm.register(ctx);

  await client.start();
  client.onNotification(LintStatusNotification, setLint);
  client.onNotification(IndexStatusNotification, (s: IndexStatus) => {
    indexText = s.state === 'indexing' ? 'Indexing…' : `Indexed ${s.files} file(s)${s.durationMs !== undefined ? ` in ${s.durationMs} ms` : ''}${s.hasUvm ? '' : ' · uvm_pkg not found'}`;
    if (s.state === 'ready') {
      members.refresh();
      uvm.refresh();
    }
  });
}

async function createBuildFile() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showErrorMessage('Open a folder first.');
    return;
  }
  const rel = vscode.workspace.getConfiguration('verilatorLint').get<string>('buildFile', '.vlint/default.build');
  const file = path.isAbsolute(rel) ? rel : path.join(folder.uri.fsPath, rel);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Pre-fill with any filelist found at the top of the workspace.
    const fl = fs.readdirSync(folder.uri.fsPath).filter((f) => f.endsWith('.f'));
    const extra = fl.length ? `-f ${fl[0]}\n` : '';
    fs.writeFileSync(file, DEFAULT_BUILD_TEMPLATE + extra);
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}

export function deactivate(): Thenable<void> | undefined {
  return client?.stop();
}
