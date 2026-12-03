import * as vscode from 'vscode';
import type { Loc } from '../shared/protocol';

export const SV_LANGS = new Set(['systemverilog', 'verilog']);

export function isSvEditor(e: vscode.TextEditor | undefined): e is vscode.TextEditor {
  return !!e && SV_LANGS.has(e.document.languageId);
}

export function toRange(l: Loc): vscode.Range {
  return new vscode.Range(l.range.start.line, l.range.start.character, l.range.end.line, l.range.end.character);
}

/** Open a location in the editor (adds an entry to the Go Back / Go Forward history). */
export async function openLoc(l: Loc | undefined): Promise<void> {
  if (!l) return;
  const r = toRange(l);
  await vscode.window.showTextDocument(vscode.Uri.parse(l.uri), { selection: new vscode.Range(r.start, r.start), preserveFocus: false });
}

export function openCommand(l: Loc | undefined, title = 'Open'): vscode.Command | undefined {
  return l ? { command: 'svIde.openLoc', title, arguments: [l] } : undefined;
}

export function debounce<T extends unknown[]>(fn: (...a: T) => void, ms: number): (...a: T) => void {
  let t: NodeJS.Timeout | undefined;
  return (...a: T) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}
