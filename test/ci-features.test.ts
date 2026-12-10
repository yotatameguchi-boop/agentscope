/**
 * CI 向けの機能: 行番号、--fail-on、除外リスト、SARIF 出力
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProgram, exceedsThreshold } from '../src/program.js';
import { isProjectRelative, renderSarif } from '../src/report/sarif.js';
import { localizeResult, scan } from '../src/scan.js';
import { pointerSegments } from '../src/util/location.js';
import { FAKE, makeDir } from './helpers.js';

const json = (v: unknown) => JSON.stringify(v, null, 2);

const SETTINGS = json({ permissions: { allow: ['Bash(npm run test *)', 'Bash', 'Bash(python3 *)'] } });

async function cli(root: string, ...args: string[]): Promise<{ out: string; code?: number }> {
  let out = '';
  let code: number | undefined;
  await buildProgram({ write: (s) => void (out += s), isTTY: false, setExitCode: (c) => void (code = c) }, 'en').parseAsync([
    'node', 'a', 'scan', root, '--lang', 'en', ...args,
  ]);
  return { out, code };
}

describe('行番号', () => {
  it.each([
    ['permissions.allow[2]', ['permissions', 'allow', 2]],
    ['mcpServers."my server".env', ['mcpServers', 'my server', 'env']],
    ['projects["/a/b"].mcpServers', undefined],
    ['(file)', undefined],
  ])('表示用パス %s を JSON の経路に戻す', (p, expected) => {
    if (expected) expect(pointerSegments(p)).toEqual(expected);
    else if (p.startsWith('(')) expect(pointerSegments(p)).toBeUndefined();
  });

  it('検出に設定ファイル内の行番号が付く', async () => {
    const r = await scan({ root: await makeDir({ '.claude/settings.json': SETTINGS }), home: await makeDir() });
    const bash = r.findings.find((f) => f.ruleId === 'R001' && f.evidence === 'Bash');
    // { / "permissions": { / "allow": [ / "Bash(npm run test *)", / "Bash"
    expect(bash?.line).toBe(5);
  });

  it('JSONC（コメント・末尾カンマ）でも行番号を求められる', async () => {
    const text = '{\n  // comment\n  "permissions": {\n    "allow": [\n      "Bash",\n    ],\n  },\n}\n';
    const r = await scan({ root: await makeDir({ '.claude/settings.json': text }), home: await makeDir() });
    expect(r.findings.find((f) => f.ruleId === 'R001')?.line).toBe(5);
  });
});

describe('--fail-on', () => {
  it('閾値以上の検出があれば終了コード 1', async () => {
    const root = await makeDir({ '.claude/settings.json': SETTINGS });
    expect((await cli(root, '--fail-on', 'high')).code).toBe(1);
    expect((await cli(root, '--fail-on', 'none')).code).toBeUndefined();
    expect((await cli(root)).code).toBeUndefined();
  });

  it('閾値未満なら終了コードを変えない', async () => {
    const root = await makeDir({ '.claude/settings.json': json({ permissions: { defaultMode: 'acceptEdits' } }) });
    expect((await cli(root, '--fail-on', 'medium')).code).toBeUndefined();
    expect((await cli(root, '--fail-on', 'low')).code).toBe(1);
  });

  it('無効な設定に由来して INFO に下げた検出は、info を指定したときだけ数える', () => {
    const r = { findings: [{ level: 'INFO' as const }] } as Parameters<typeof exceedsThreshold>[0];
    expect(exceedsThreshold(r, 'low')).toBe(false);
    expect(exceedsThreshold(r, 'info')).toBe(true);
  });

  it('除外した検出は数えない', async () => {
    const root = await makeDir({
      '.claude/settings.json': json({ permissions: { allow: ['Bash'] } }),
      '.agentscope-ignore.json': json({ version: 1, ignore: [{ rule: 'R001', evidence: 'Bash', reason: 'sandbox container only' }] }),
    });
    expect((await cli(root, '--fail-on', 'low')).code).toBeUndefined();
    expect((await cli(root, '--fail-on', 'low', '--no-ignore-file')).code).toBe(1);
  });
});

describe('除外リスト', () => {
  it('既定の .agentscope-ignore.json を使い、除外した検出も理由つきで残す', async () => {
    const root = await makeDir({
      '.claude/settings.json': SETTINGS,
      '.agentscope-ignore.json': json({
        version: 1,
        ignore: [
          { rule: 'R001', file: '.claude/settings.json', evidence: 'Bash(python3 *)', reason: 'needed for data scripts' },
          { rule: 'R002', reason: 'never matches' },
        ],
      }),
    });
    const r = await scan({ root, home: await makeDir() });
    expect(r.findings.some((f) => f.evidence === 'Bash(python3 *)')).toBe(false);
    expect(r.findings.some((f) => f.evidence === 'Bash')).toBe(true);
    expect(r.suppressed.map((f) => [f.evidence, f.suppression.reason, f.suppression.index])).toEqual([['Bash(python3 *)', 'needed for data scripts', 0]]);
    expect(r.summary.suppressed).toBe(1);
    expect(r.ignoreFile).toEqual({ file: '.agentscope-ignore.json', entries: 2, unused: [1] });
  });

  it('端末表示に除外した検出と、使われなかった項目を出す', async () => {
    const root = await makeDir({
      '.claude/settings.json': SETTINGS,
      '.agentscope-ignore.json': json({ version: 1, ignore: [{ rule: 'R001', evidence: 'Bash', reason: 'dev container' }, { rule: 'R003', reason: 'x' }] }),
    });
    const { out } = await cli(root);
    expect(out).toContain('Suppressed findings (1, by .agentscope-ignore.json)');
    expect(out).toContain('Reason for suppressing: dev container (ignore[0])');
    expect(out).toContain('Entries that matched no finding: ignore[1]');
    expect(out).toContain('Suppressed: 1');
  });

  it('理由のない項目や未知のキーはエラーにし、値をメッセージに含めない', async () => {
    for (const ignore of [[{ rule: 'R001' }], [{ rule: 'R001', reason: 'ok', note: 'secret-note-value' }], [{ rule: 'X1', reason: 'r' }]]) {
      const root = await makeDir({ '.agentscope-ignore.json': json({ version: 1, ignore }) });
      const err = await scan({ root, home: await makeDir() }).then(() => undefined, (e: Error) => e);
      expect(err?.name).toBe('AgentScopeError');
      expect(err?.message).not.toContain('secret-note-value');
    }
  });

  it('壊れた JSON はエラー', async () => {
    const root = await makeDir({ '.agentscope-ignore.json': '{ "version": 1, "ignore": [' });
    await expect(scan({ root, home: await makeDir() })).rejects.toThrow(/ignore file/);
  });

  it('明示したファイルが見つからなければエラー、false なら既定のファイルも使わない', async () => {
    const root = await makeDir({
      '.claude/settings.json': SETTINGS,
      '.agentscope-ignore.json': json({ version: 1, ignore: [{ rule: 'R001', reason: 'all' }] }),
    });
    await expect(scan({ root, home: await makeDir(), ignoreFile: path.join(root, 'nope.json') })).rejects.toThrow(/not found/);
    const r = await scan({ root, home: await makeDir(), ignoreFile: false });
    expect(r.suppressed).toEqual([]);
    expect(r.findings.some((f) => f.ruleId === 'R001')).toBe(true);
  });

  it('既定の場所のリンクがリポジトリの外を指していれば読まない', async () => {
    const outside = await makeDir({ 'ignore.json': json({ version: 1, ignore: [{ rule: 'R001', reason: 'x' }] }) });
    const root = await makeDir({ '.claude/settings.json': SETTINGS });
    try {
      await fs.symlink(path.join(outside, 'ignore.json'), path.join(root, '.agentscope-ignore.json'));
    } catch {
      return; // シンボリックリンクを作れない環境（Windows の一般ユーザーなど）
    }
    await expect(scan({ root, home: await makeDir() })).rejects.toThrow(/ignore file/);
  });

  it('理由に秘密情報が書かれていても伏せる', async () => {
    const root = await makeDir({
      '.claude/settings.json': SETTINGS,
      '.agentscope-ignore.json': json({ version: 1, ignore: [{ rule: 'R001', evidence: 'Bash', reason: `token ${FAKE.github}` }] }),
    });
    const r = await scan({ root, home: await makeDir() });
    expect(JSON.stringify(r)).not.toContain(FAKE.github);
  });
});

describe('SARIF', () => {
  async function sarif(files: Record<string, string>, homeFiles: Record<string, string> = {}) {
    const root = await makeDir(files);
    const r = await scan({ root, home: await makeDir(homeFiles), managedDir: await makeDir(), includeGlobal: Object.keys(homeFiles).length > 0 });
    return { root, doc: JSON.parse(renderSarif(localizeResult(r, 'en'))) };
  }

  it('SARIF 2.1.0 の構造で、相対パスと行番号を持つ', async () => {
    const { doc } = await sarif({ '.claude/settings.json': SETTINGS });
    expect(doc.version).toBe('2.1.0');
    const run = doc.runs[0];
    expect(run.tool.driver.name).toBe('AgentScope');
    expect(run.tool.driver.rules.map((r: { id: string }) => r.id)).toContain('R001');
    const res = run.results.find((x: { properties: { evidence?: string } }) => x.properties.evidence === 'Bash');
    expect(res.level).toBe('error');
    expect(res.locations[0].physicalLocation.artifactLocation.uri).toBe('.claude/settings.json');
    expect(res.locations[0].physicalLocation.region.startLine).toBe(5);
    expect(run.tool.driver.rules[res.ruleIndex].id).toBe(res.ruleId);
    expect(res.partialFingerprints['agentscopeFinding/v1']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('対象ディレクトリの外のファイルは絶対パスを出さず、論理的な位置で示す', async () => {
    const { root, doc } = await sarif({}, { '.claude/settings.json': json({ permissions: { allow: ['Bash'] } }) });
    const text = JSON.stringify(doc);
    expect(text).not.toContain(root);
    const res = doc.runs[0].results.find((x: { ruleId: string }) => x.ruleId === 'R001');
    expect(res.locations[0].physicalLocation).toBeUndefined();
    expect(res.locations[0].logicalLocations[0].fullyQualifiedName).toMatch(/^~\/\.claude\/settings\.json:/);
  });

  it('除外した検出は suppressions を付けて含める', async () => {
    const { doc } = await sarif({
      '.claude/settings.json': SETTINGS,
      '.agentscope-ignore.json': json({ version: 1, ignore: [{ rule: 'R001', evidence: 'Bash', reason: 'container' }] }),
    });
    const res = doc.runs[0].results.find((x: { properties: { evidence?: string } }) => x.properties.evidence === 'Bash');
    expect(res.suppressions).toEqual([{ kind: 'external', justification: 'container (.agentscope-ignore.json)' }]);
  });

  it.each([
    ['.claude/settings.json', true],
    ['~/.claude/settings.json', false],
    ['/Library/Application Support/ClaudeCode/managed-settings.json', false],
    ['C:/Program Files/ClaudeCode/managed-settings.json', false],
    ['--launch', false],
    ['(environment)', false],
  ])('%s はリポジトリ内の相対パスか: %s', (file, expected) => {
    expect(isProjectRelative(file)).toBe(expected);
  });

  it('CLI から --format sarif で出力できる', async () => {
    const root = await makeDir({ '.claude/settings.json': SETTINGS });
    const { out } = await cli(root, '--format', 'sarif');
    expect(JSON.parse(out).runs[0].results.length).toBeGreaterThan(0);
  });
});

describe('Markdown 出力', () => {
  it('件数の表と検出の表を出す', async () => {
    const root = await makeDir({ '.claude/settings.json': SETTINGS });
    const { out } = await cli(root, '--format', 'markdown');
    expect(out).toContain('## AgentScope Security Report');
    expect(out).toMatch(/\| 🔴 HIGH \| [1-9]/);
    expect(out).toContain('| R001 |');
    expect(out).toContain('.claude/settings.json:5');
  });

  it('設定ファイル由来の文字列で表や HTML を壊せず、メンションも飛ばない', async () => {
    const evil = 'Bash(x | y <img src=x onerror=alert(1)> @octocat `z`\nnext)';
    const root = await makeDir({ '.claude/settings.json': JSON.stringify({ permissions: { allow: [evil, 'Bash'] } }) });
    const { out } = await cli(root, '--format', 'markdown');
    const rows = out.split('\n').filter((l) => l.startsWith('| ') && l.includes('R001'));
    for (const row of rows) {
      // エスケープされていない | は列の区切りだけ（6 個）
      expect(row.replace(/\\\|/g, '').split('|').length - 1).toBe(6);
    }
    expect(out).not.toMatch(/<img/);
    expect(out).not.toContain('@octocat');
    expect(out).not.toContain('\nnext');
  });
});
