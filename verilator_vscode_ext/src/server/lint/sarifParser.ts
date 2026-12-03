// Converts Verilator diagnostics (SARIF, or plain stderr as a fallback) into LSP diagnostics.
import { URI } from 'vscode-uri';
import { DiagnosticSeverity, type Diagnostic, type DiagnosticRelatedInformation } from 'vscode-languageserver';

export interface FileDiagnostics { fsPath: string; diags: Diagnostic[] }
export interface ParsedDiagnostics {
  byFile: Map<string, Diagnostic[]>;
  /** messages without a source location (e.g. "Cannot find file") */
  global: { severity: DiagnosticSeverity; message: string; code?: string }[];
}

export const SOURCE = 'verilator';

/** Verilator 5.x writes `}` directly followed by `"invocations"` (missing comma). Repair before JSON.parse. */
export function repairSarif(text: string): string {
  return text.replace(/}(\s*)"invocations"/g, '},$1"invocations"');
}

function severity(level: string | undefined): DiagnosticSeverity {
  switch (level) {
    case 'error': return DiagnosticSeverity.Error;
    case 'warning': return DiagnosticSeverity.Warning;
    case 'note': return DiagnosticSeverity.Information;
    default: return DiagnosticSeverity.Warning;
  }
}

/** First line(s) of the message without Verilator's boilerplate notes. */
function cleanMessage(text: string): string {
  const lines = text.split('\n').map((l) => l.trim());
  const kept = lines.filter((l, i) => i === 0 || !/^\.\.\.\s*(For warning description|Use "|See the manual|note: In file included|note: In instance)/.test(l));
  return kept.filter(Boolean).join('\n');
}

function add(map: Map<string, Diagnostic[]>, fsPath: string, d: Diagnostic) {
  const l = map.get(fsPath);
  if (l) {
    if (!l.some((x) => x.message === d.message && x.range.start.line === d.range.start.line && x.range.start.character === d.range.start.character)) l.push(d);
  } else map.set(fsPath, [d]);
}

function uriToPath(u: string): string {
  try {
    return u.startsWith('file:') ? URI.parse(u).fsPath : u;
  } catch {
    return u;
  }
}

interface SarifRegion { startLine?: number; startColumn?: number; endLine?: number; endColumn?: number }
interface SarifLocation { physicalLocation?: { artifactLocation?: { uri?: string }; region?: SarifRegion }; message?: { text?: string } }
interface SarifResult { ruleId?: string; level?: string; message?: { text?: string }; locations?: SarifLocation[]; relatedLocations?: SarifLocation[] }

function toRange(r: SarifRegion | undefined) {
  const sl = Math.max(0, (r?.startLine ?? 1) - 1);
  const sc = Math.max(0, (r?.startColumn ?? 1) - 1);
  const el = Math.max(sl, (r?.endLine ?? r?.startLine ?? 1) - 1);
  let ec = Math.max(0, (r?.endColumn ?? (r?.startColumn ?? 1) + 1) - 1);
  if (el === sl && ec <= sc) ec = sc + 1;
  return { start: { line: sl, character: sc }, end: { line: el, character: ec } };
}

export function parseSarif(text: string, mapPath: (p: string) => string = (p) => p): ParsedDiagnostics {
  const out: ParsedDiagnostics = { byFile: new Map(), global: [] };
  const doc = JSON.parse(repairSarif(text));
  for (const run of doc.runs ?? []) {
    const helpUris = new Map<string, string>();
    for (const rule of run.tool?.driver?.rules ?? []) if (rule.id && rule.helpUri) helpUris.set(rule.id, rule.helpUri);
    for (const res of (run.results ?? []) as SarifResult[]) {
      const msg = cleanMessage(res.message?.text ?? '');
      if (/^Exiting due to \d+/.test(msg)) continue;
      const loc = res.locations?.[0]?.physicalLocation;
      const fileUri = loc?.artifactLocation?.uri;
      if (!fileUri) {
        out.global.push({ severity: severity(res.level), message: msg, code: res.ruleId });
        continue;
      }
      const related: DiagnosticRelatedInformation[] = [];
      for (const rl of res.relatedLocations ?? []) {
        const ru = rl.physicalLocation?.artifactLocation?.uri;
        if (!ru) continue;
        related.push({
          location: { uri: URI.file(mapPath(uriToPath(ru))).toString(), range: toRange(rl.physicalLocation?.region) },
          message: cleanMessage(rl.message?.text ?? '').split('\n')[0].replace(/^\.\.\.\s*/, '') || 'related',
        });
      }
      const d: Diagnostic = {
        severity: severity(res.level),
        range: toRange(loc?.region),
        message: msg,
        source: SOURCE,
        code: res.ruleId,
        codeDescription: res.ruleId && helpUris.get(res.ruleId) ? { href: helpUris.get(res.ruleId)! } : undefined,
        relatedInformation: related.length ? related : undefined,
      };
      add(out.byFile, mapPath(uriToPath(fileUri)), d);
    }
  }
  return out;
}

/** Fallback: `%Error-CODE: file:line:col: message` lines from stderr. */
export function parseText(stderr: string, cwd: string, mapPath: (p: string) => string = (p) => p, resolvePath: (p: string) => string = (p) => p): ParsedDiagnostics {
  const out: ParsedDiagnostics = { byFile: new Map(), global: [] };
  const re = /^%(Error|Warning)(?:-([A-Z0-9_]+))?:\s*(?:([^:\n]+?):(\d+):(?:(\d+):)?\s*)?(.*)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr))) {
    const [, lvl, code, file, line, col, message] = m;
    if (/^Exiting due to/.test(message)) continue;
    const sev = lvl === 'Error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning;
    if (!file) { out.global.push({ severity: sev, message, code }); continue; }
    const l = Math.max(0, +line - 1);
    const c = Math.max(0, (col ? +col : 1) - 1);
    add(out.byFile, mapPath(resolvePath(file)), {
      severity: sev, range: { start: { line: l, character: c }, end: { line: l, character: c + 1 } },
      message, source: SOURCE, code,
    });
  }
  void cwd;
  return out;
}
