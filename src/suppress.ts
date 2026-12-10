import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { tx, type Text } from './i18n.js';
import type { Finding } from './types.js';

/**
 * 除外リスト（.agentscope-ignore.json）。
 * 「承知の上で許可している」検出を黙らせるためのもの。除外した検出も件数と理由は必ず出力に残す
 * （リポジトリに除外リストを置くだけで危険な設定を隠せてしまわないように）。
 *
 * {
 *   "version": 1,
 *   "ignore": [
 *     { "rule": "R001", "file": ".claude/settings.json", "evidence": "Bash(npm *)", "reason": "npm スクリプトは CI でも使うため" }
 *   ]
 * }
 */

export const DEFAULT_IGNORE_FILE = '.agentscope-ignore.json';

const Entry = z
  .object({
    rule: z.string().regex(/^[RI]\d{3}$/),
    file: z.string().min(1).optional(),
    pointer: z.string().min(1).optional(),
    evidence: z.string().min(1).optional(),
    reason: z.string().trim().min(1),
  })
  .strict();

const IgnoreFileSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1),
    ignore: z.array(Entry),
  })
  .strict();

export type IgnoreEntry = z.infer<typeof Entry>;

export interface Suppression {
  /** 除外リストのファイル（表示用パス） */
  file: string;
  /** 除外リスト内の位置（0 始まり） */
  index: number;
  reason: string;
}

export type SuppressedFinding = Finding & { suppression: Suppression };

/** 除外リストの読み込みエラー。設定値（理由の文字列など）はメッセージに含めない */
export class IgnoreFileError extends Error {
  constructor(readonly text: Text) {
    super(text.en);
    this.name = 'IgnoreFileError';
  }
}

export function parseIgnoreFile(text: string, displayPath: string): IgnoreEntry[] {
  const errors: ParseError[] = [];
  const json: unknown = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const e = errors[0]!;
    throw new IgnoreFileError(
      tx(
        `除外リスト ${displayPath} を JSON として読めません（${printParseErrorCode(e.error)}、位置 ${e.offset}）`,
        `Cannot parse the ignore file ${displayPath} as JSON (${printParseErrorCode(e.error)} at offset ${e.offset})`,
      ),
    );
  }
  const r = IgnoreFileSchema.safeParse(json);
  if (!r.success) {
    // 値は出さず、どこが違うかだけを示す
    const issue = r.error.issues[0]!;
    const where = issue.path.length ? issue.path.join('.') : '(root)';
    throw new IgnoreFileError(
      tx(
        `除外リスト ${displayPath} の形式が正しくありません（${where}）。各項目には rule と reason が必要で、使えるキーは rule / file / pointer / evidence / reason です`,
        `The ignore file ${displayPath} is not valid (${where}). Each entry needs rule and reason; allowed keys are rule / file / pointer / evidence / reason`,
      ),
    );
  }
  return r.data.ignore;
}

function matches(f: Finding, e: IgnoreEntry): boolean {
  if (f.ruleId !== e.rule) return false;
  if (e.file !== undefined && f.file !== e.file) return false;
  if (e.pointer !== undefined && f.pointer !== e.pointer) return false;
  if (e.evidence !== undefined && f.evidence !== e.evidence) return false;
  return true;
}

export function applySuppressions(
  findings: Finding[],
  entries: IgnoreEntry[],
  file: string,
): { kept: Finding[]; suppressed: SuppressedFinding[]; unused: number[] } {
  const used = new Set<number>();
  const kept: Finding[] = [];
  const suppressed: SuppressedFinding[] = [];
  for (const f of findings) {
    const index = entries.findIndex((e) => matches(f, e));
    if (index === -1) {
      kept.push(f);
      continue;
    }
    used.add(index);
    suppressed.push({ ...f, suppression: { file, index, reason: entries[index]!.reason } });
  }
  const unused = entries.map((_, i) => i).filter((i) => !used.has(i));
  return { kept, suppressed, unused };
}
