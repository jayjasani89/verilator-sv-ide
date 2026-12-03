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
  const setPathCommand: vscode.Command = { title: 'Set verilatorLint.path', command: 'workbench.action.openSettings', arguments: ['verilatorLint.path'] };
  const warnedPaths = new Set<string>();
  const setLint = (s: LintStatus) => {
    status.command = s.notFound ? setPathCommand : 'workbench.actions.view.problems';
    if (s.notFound) void warnVerilatorMissing(ctx, s.notFound.path, warnedPaths);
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
      s.notFound ? 'Click to set verilatorLint.path' : 'Click to open Problems',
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

const INSTALL_URL = 'https://verilator.org/guide/latest/install.html';
const SUPPRESS_KEY = 'verilatorMissing.dontShowAgain';

/** Tells the user once per session (and per configured path) that Verilator could not be found. */
async function warnVerilatorMissing(ctx: vscode.ExtensionContext, exe: string, warned: Set<string>): Promise<void> {
  if (warned.has(exe) || ctx.globalState.get<boolean>(SUPPRESS_KEY)) return;
  warned.add(exe);
  const setPath = 'Set Path…';
  const install = 'How to Install';
  const never = "Don't Show Again";
  const pick = await vscode.window.showWarningMessage(
    `Verilator was not found ("${exe}"), so SystemVerilog linting is off. Navigation, Class Members and the UVM hierarchy still work. ` +
      'Install Verilator, or set verilatorLint.path to its executable.',
    setPath, install, never,
  );
  if (pick === setPath) await vscode.commands.executeCommand('workbench.action.openSettings', 'verilatorLint.path');
  else if (pick === install) await vscode.env.openExternal(vscode.Uri.parse(INSTALL_URL));
  else if (pick === never) await ctx.globalState.update(SUPPRESS_KEY, true);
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
