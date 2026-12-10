import type { LocalizedScanResult, RiskLevel } from '../types.js';
import { AGENT_LABELS } from '../types.js';
import { sanitizeForTerminal } from './terminal.js';

/**
 * Markdown 形式のレポート。GitHub Actions のジョブの概要（$GITHUB_STEP_SUMMARY）やプルリクエストのコメント向け。
 * 設定ファイル由来の文字列は、表の崩れ・HTML の埋め込み・メンションの通知が起きないように無害化する。
 */

const LABELS = {
  ja: {
    title: 'AgentScope セキュリティレポート',
    target: '対象',
    level: '重要度',
    count: '件数',
    rule: 'ルール',
    finding: '内容',
    location: '場所',
    setting: '設定値',
    none: '既知の検査に当てはまる設定はありませんでした（安全を保証するものではありません）。',
    findings: '検出',
    suppressed: (n: number, file: string) => `除外した検出（${n} 件、${file} による）`,
    reason: '除外の理由',
    unused: (idx: string) => `どの検出にも当てはまらなかった除外項目: ${idx}`,
    unparsed: (n: number) => `解析できなかった項目が ${n} 件あります（詳細はテキスト出力または JSON 出力を確認してください）。`,
    originally: (l: string) => `（本来は ${l}）`,
    stats: (f: number, r: number, m: number) => `設定ファイル ${f} 件 / 権限ルール ${r} 件 / MCP サーバー ${m} 件`,
  },
  en: {
    title: 'AgentScope Security Report',
    target: 'Target',
    level: 'Level',
    count: 'Count',
    rule: 'Rule',
    finding: 'Finding',
    location: 'Location',
    setting: 'Setting',
    none: 'No settings matched the known checks (this does not guarantee the setup is safe).',
    findings: 'Findings',
    suppressed: (n: number, file: string) => `Suppressed findings (${n}, by ${file})`,
    reason: 'Reason',
    unused: (idx: string) => `Ignore entries that matched no finding: ${idx}`,
    unparsed: (n: number) => `${n} item(s) could not be analyzed (see the text or JSON output for details).`,
    originally: (l: string) => ` (originally ${l})`,
    stats: (f: number, r: number, m: number) => `${f} config file(s) / ${r} permission rule(s) / ${m} MCP server(s)`,
  },
};

const ICON: Record<RiskLevel, string> = { HIGH: '🔴', MEDIUM: '🟠', LOW: '🔵', INFO: '⚪' };

/** 表のセルに入れる文字列。制御文字を見える形にし、Markdown・HTML として解釈される文字を無害化する */
export function mdCell(s: string): string {
  return sanitizeForTerminal(s)
    .replace(/[\\`*_{}[\]()#+!|<>~]/g, (ch) => `\\${ch}`)
    .replace(/&/g, '&amp;')
    .replace(/@/g, '@​');
}

/** インラインコードに入れる文字列（バッククォートを含む場合は外側を長くする） */
function mdCode(s: string): string {
  const v = sanitizeForTerminal(s).replace(/\|/g, '\\|');
  const ticks = '`'.repeat(Math.max(...[...v.matchAll(/`+/g)].map((m) => m[0].length), 0) + 1);
  return `${ticks} ${v} ${ticks}`;
}

export function renderMarkdown(result: LocalizedScanResult): string {
  const L = LABELS[result.lang];
  const out: string[] = [];
  const s = result.summary;
  out.push(`## ${L.title}`, '');
  out.push(`${L.target}: ${mdCode(result.target)}  `);
  out.push(`${result.agents.map((a) => AGENT_LABELS[a]).join(', ')} — ${L.stats(s.files, s.rules, s.mcpServers)}`, '');

  out.push(`| ${L.level} | ${L.count} |`, '| --- | ---: |');
  for (const lv of ['HIGH', 'MEDIUM', 'LOW', 'INFO'] as const) out.push(`| ${ICON[lv]} ${lv} | ${s.findings[lv]} |`);
  out.push('');

  if (result.findings.length === 0) {
    out.push(L.none, '');
  } else {
    out.push(`### ${L.findings}`, '', `| ${L.level} | ${L.rule} | ${L.finding} | ${L.location} | ${L.setting} |`, '| --- | --- | --- | --- | --- |');
    for (const f of result.findings) {
      const level = `${ICON[f.level]} ${f.level}${f.originalLevel ? mdCell(L.originally(f.originalLevel)) : ''}`;
      const loc = mdCode(`${f.file}${f.line !== undefined ? `:${f.line}` : ''} ${f.pointer}`);
      out.push(`| ${level} | ${f.ruleId} | ${mdCell(f.title)} | ${loc} | ${f.evidence ? mdCode(f.evidence) : ''} |`);
    }
    out.push('');
  }

  if (result.ignoreFile && (result.suppressed.length > 0 || result.ignoreFile.unused.length > 0)) {
    out.push(`### ${mdCell(L.suppressed(result.suppressed.length, result.ignoreFile.file))}`, '');
    if (result.suppressed.length > 0) {
      out.push(`| ${L.rule} | ${L.location} | ${L.setting} | ${L.reason} |`, '| --- | --- | --- | --- |');
      for (const f of result.suppressed) {
        out.push(`| ${f.ruleId} | ${mdCode(`${f.file} ${f.pointer}`)} | ${f.evidence ? mdCode(f.evidence) : ''} | ${mdCell(f.suppression.reason)} |`);
      }
      out.push('');
    }
    if (result.ignoreFile.unused.length > 0) out.push(L.unused(result.ignoreFile.unused.map((i) => `ignore[${i}]`).join(', ')), '');
  }

  const notParsed = result.unparsed.length + result.files.filter((f) => f.status !== 'parsed').length;
  if (notParsed > 0) out.push(`> ${L.unparsed(notParsed)}`, '');
  out.push(`<sub>${mdCell(result.disclaimer)}</sub>`, '');
  return out.join('\n');
}
