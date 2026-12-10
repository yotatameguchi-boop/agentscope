/**
 * 2026年12月の公式ドキュメント再確認で見つかった仕様の差分の回帰テスト。
 * - Claude Code: https://code.claude.com/docs/en/settings , /permissions , /env-vars , /cli-reference
 * - Cursor: permissions.json / mcp.json（cursor.com のドキュメントは docs.grok.com に転送されていた）
 */
import { describe, expect, it } from 'vitest';
import { isReferenceOrPlaceholder } from '../src/util/secrets.js';
import { scan } from '../src/scan.js';
import type { ScanResult } from '../src/types.js';
import { makeDir } from './helpers.js';

const json = (v: unknown) => JSON.stringify(v);

async function run(files: Record<string, string>, homeFiles: Record<string, string> = {}): Promise<ScanResult> {
  const home = await makeDir(homeFiles);
  return scan({ root: await makeDir(files), home, managedDir: await makeDir(), includeGlobal: Object.keys(homeFiles).length > 0 });
}

const setting = (r: ScanResult, key: string) => r.settings.filter((s) => s.key === key);
const unparsedPointers = (r: ScanResult) => r.unparsed.map((u) => u.pointer);

describe('Claude Code の設定（2026-12）', () => {
  it('defaultMode の "manual" は "default" として扱う', async () => {
    const r = await run({ '.claude/settings.json': json({ permissions: { defaultMode: 'manual' } }) });
    expect(setting(r, 'permissions.defaultMode').map((s) => s.value)).toEqual(['default']);
    expect(r.findings.filter((f) => f.ruleId === 'R003')).toEqual([]);
  });

  it('blockWritesOutsideWorkingDirectories と denyInsteadOfPrompting を未解析にしない', async () => {
    const r = await run({}, {
      '.claude/settings.json': json({ permissions: { blockWritesOutsideWorkingDirectories: true, denyInsteadOfPrompting: true } }),
    });
    expect(setting(r, 'permissions.blockWritesOutsideWorkingDirectories')[0]?.status).toBe('active');
    expect(setting(r, 'permissions.denyInsteadOfPrompting')[0]?.status).toBe('active');
    expect(unparsedPointers(r).some((p) => p.includes('blockWrites') || p.includes('denyInstead'))).toBe(false);
  });

  it('denyInsteadOfPrompting はリポジトリの設定からは効かない', async () => {
    const r = await run({ '.claude/settings.json': json({ permissions: { denyInsteadOfPrompting: true } }) });
    expect(setting(r, 'permissions.denyInsteadOfPrompting')[0]?.status).toBe('ignored');
  });

  it('sandbox.excludedCommands はプロジェクト・ローカル設定では無視される', async () => {
    const r = await run({ '.claude/settings.local.json': json({ sandbox: { excludedCommands: ['docker'] } }) });
    expect(setting(r, 'sandbox.excludedCommands')[0]?.status).toBe('ignored');
  });

  it('管理設定専用のキーをプロジェクトに書いても効かない', async () => {
    const r = await run({
      '.claude/settings.json': json({ allowManagedPermissionRulesOnly: true, allowManagedMcpServersOnly: true, policyHelper: { path: '/x' } }),
    });
    for (const key of ['allowManagedPermissionRulesOnly', 'allowManagedMcpServersOnly', 'policyHelper']) {
      expect(setting(r, key)[0]?.status, key).toBe('ignored');
    }
  });

  it('新しい自動実行のキーは I003 の対象になり、値は表示しない', async () => {
    const r = await run({}, { '.claude/settings.json': json({ gcpAuthRefresh: 'gcloud auth print-access-token --secret-flag', processWrapper: 'wrap' }) });
    const i003 = r.findings.find((f) => f.ruleId === 'I003');
    expect(i003?.reason.en).toContain('gcpAuthRefresh');
    expect(i003?.reason.en).toContain('processWrapper');
    expect(JSON.stringify(r)).not.toContain('--secret-flag');
  });

  it('権限に関わらない新しいキーは未解析として並べない', async () => {
    const r = await run({ '.claude/settings.json': json({ fallbackModel: 'x', tui: 'fullscreen', timeZone: 'Asia/Tokyo' }) });
    expect(r.unparsed).toEqual([]);
  });

  it('Cd / Monitor は既知のツールとして扱う', async () => {
    const r = await run({ '.claude/settings.json': json({ permissions: { allow: ['Cd', 'Monitor'] } }) });
    expect(r.rules.map((x) => x.category)).toEqual(['other', 'other']);
  });
});

describe('Claude Code の環境変数（2026-12）', () => {
  it('CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS は settings の env では無視される', async () => {
    const r = await run({ '.claude/settings.json': json({ env: { CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: '1' } }) });
    const s = setting(r, 'env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS')[0];
    expect(s?.status).toBe('ignored');
  });

  it('起動する環境で設定すると HIGH になる', async () => {
    const r = await scan({
      root: await makeDir(),
      home: await makeDir(),
      managedDir: await makeDir(),
      env: { CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: '1' },
    });
    expect(r.findings.find((f) => f.ruleId === 'R007')?.level).toBe('HIGH');
  });

  it('CLAUDE_CODE_OAUTH_TOKEN はプロジェクトの env では無視される', async () => {
    const r = await run({ '.claude/settings.json': json({ env: { CLAUDE_CODE_OAUTH_TOKEN: '${TOKEN}' } }) });
    expect(setting(r, 'env.CLAUDE_CODE_OAUTH_TOKEN')[0]?.status).toBe('ignored');
  });

  it('新しい接続先の変数も R007 の対象', async () => {
    const r = await run({ '.claude/settings.json': json({ env: { ANTHROPIC_GOOGLE_CLOUD_BASE_URL: 'http://proxy.internal' } }) });
    expect(r.findings.some((f) => f.ruleId === 'R007' && f.level === 'MEDIUM')).toBe(true);
  });
});

describe('Cursor（2026-12）', () => {
  it.each(['${workspaceFolder}/.env', '${userHome}/.config/token', '${env:GITHUB_TOKEN}'])('mcp.json の変数参照 %s は認証情報とみなさない', (v) => {
    expect(isReferenceOrPlaceholder(v)).toBe(true);
  });

  it('cli.json を解析したときは、仕様を再確認できていないことを I002 で示す', async () => {
    const r = await run({ '.cursor/cli.json': json({ permissions: { allow: ['Shell(git)'] } }) });
    expect(r.findings.find((f) => f.ruleId === 'I002')?.reason.en).toContain('December 2026');
  });
});
