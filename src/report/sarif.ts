import { createHash } from 'node:crypto';
import { SECURITY_RULES } from '../rules/index.js';
import type { Lang } from '../i18n.js';
import type { LocalizedScanResult, RiskLevel } from '../types.js';

/**
 * SARIF 2.1.0 形式の出力。GitHub の Code scanning などにそのまま取り込める。
 * https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html
 *
 * - 対象ディレクトリ内のファイルだけを physicalLocation（相対パス）で示す。
 *   ユーザー設定（~/...）・管理設定・起動オプション・環境変数は論理的な位置として示す（絶対パスは出さない）
 * - 除外リストで除外した検出も、suppressions を付けて含める
 */

const LEVEL: Record<RiskLevel, 'error' | 'warning' | 'note'> = { HIGH: 'error', MEDIUM: 'warning', LOW: 'note', INFO: 'note' };

const INFORMATION_URI = 'https://github.com/yotatameguchi-boop/agentscope';

/** 対象ディレクトリ内の相対パスかどうか（~/、絶対パス、--launch、(environment) などを除く） */
export function isProjectRelative(file: string): boolean {
  return file !== '.' && !/^(?:~|--launch|\(|\/|[A-Za-z]:)/.test(file);
}

function fingerprint(...parts: Array<string | undefined>): string {
  return createHash('sha256').update(parts.map((p) => p ?? '').join('\u0000')).digest('hex');
}

type Localized = LocalizedScanResult['findings'][number];

export function renderSarif(result: LocalizedScanResult): string {
  const lang: Lang = result.lang;
  const rules = SECURITY_RULES.map((r) => ({
    id: r.id,
    name: r.id,
    shortDescription: { text: r.title[lang] },
    fullDescription: { text: r.description[lang] },
    help: { text: r.description[lang] },
    defaultConfiguration: { level: r.id.startsWith('I') ? 'note' : 'warning' },
    properties: { tags: ['security'] },
  }));
  const ruleIndex = new Map(rules.map((r, i) => [r.id, i]));

  const toResult = (f: Localized, suppression?: { reason: string; file: string }) => {
    const message = [f.reason, f.effectNote, f.recommendation].filter(Boolean).join('\n\n');
    const location = isProjectRelative(f.file)
      ? {
          physicalLocation: {
            artifactLocation: { uri: f.file, uriBaseId: '%SRCROOT%' },
            ...(f.line !== undefined ? { region: { startLine: f.line } } : {}),
          },
          logicalLocations: [{ fullyQualifiedName: f.pointer, kind: 'member' }],
        }
      : { logicalLocations: [{ fullyQualifiedName: `${f.file}:${f.pointer}`, kind: 'member' }] };
    return {
      ruleId: f.ruleId,
      ruleIndex: ruleIndex.get(f.ruleId),
      level: LEVEL[f.level],
      message: { text: message },
      locations: [location],
      partialFingerprints: { 'agentscopeFinding/v1': fingerprint(f.ruleId, f.file, f.pointer, f.evidence) },
      ...(suppression ? { suppressions: [{ kind: 'external', justification: `${suppression.reason} (${suppression.file})` }] } : {}),
      properties: {
        agentscopeLevel: f.level,
        ...(f.originalLevel ? { originalLevel: f.originalLevel } : {}),
        agent: f.agent,
        file: f.file,
        pointer: f.pointer,
        ...(f.evidence !== undefined ? { evidence: f.evidence } : {}),
      },
    };
  };

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: { driver: { name: 'AgentScope', version: result.tool.version, informationUri: INFORMATION_URI, rules } },
        results: [...result.findings.map((f) => toResult(f)), ...result.suppressed.map((f) => toResult(f, f.suppression))],
        invocations: [{ executionSuccessful: true }],
        properties: { disclaimer: result.disclaimer, unparsed: result.unparsed.length },
      },
    ],
  };
  return JSON.stringify(sarif, null, 2) + '\n';
}
