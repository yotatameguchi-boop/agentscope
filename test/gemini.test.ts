/**
 * Gemini CLI（Google）の設定の解析
 */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../src/program.js';
import { scan } from '../src/scan.js';
import type { ScanResult } from '../src/types.js';
import { FAKE, makeDir } from './helpers.js';

interface Setup {
  project?: Record<string, string>;
  home?: Record<string, string>;
  system?: Record<string, string>;
  launch?: string[];
}

async function run(s: Setup): Promise<ScanResult & { root: string }> {
  const root = await makeDir(s.project ?? {});
  const home = await makeDir(s.home ?? {});
  const system = await makeDir(s.system ?? {});
  const r = await scan({
    root,
    home,
    managedDir: await makeDir(),
    mdmPaths: [],
    agents: ['gemini'],
    includeGlobal: s.home !== undefined || s.system !== undefined,
    geminiSystemDir: system,
    launch: s.launch,
    launchFiles: false,
  });
  return Object.assign(r, { root });
}

const findings = (r: ScanResult, id: string) => r.findings.filter((f) => f.ruleId === id).map((f) => [f.evidence, f.level]);
const json = (v: unknown) => JSON.stringify(v, null, 2);

const RISKY = json({
  general: { defaultApprovalMode: 'auto_edit', vimMode: true },
  tools: {
    allowed: ['run_shell_command', 'run_shell_command(git status)', 'run_shell_command(python3)', 'web_fetch', 'write_file', 'mcp_github'],
    confirmationRequired: ['run_shell_command(git push)'],
  },
  mcpServers: {
    github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: FAKE.github }, trust: true },
    docs: { httpUrl: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer $DOCS_TOKEN' } },
  },
  hooks: { BeforeTool: [{ command: 'echo hi' }] },
  someFutureKey: 1,
});

describe('Gemini CLI: settings.json', () => {
  it('危険な設定を検出する', async () => {
    const r = await run({ project: { '.gemini/settings.json': RISKY } });
    expect(findings(r, 'R001')).toEqual([
      ['run_shell_command', 'HIGH'],
      ['run_shell_command(python3)', 'HIGH'],
    ]);
    expect(findings(r, 'R006')).toEqual([['web_fetch', 'MEDIUM']]);
    expect(findings(r, 'R005')).toEqual([['write_file', 'HIGH']]);
    expect(findings(r, 'R002').map(([, l]) => l)).toEqual(['MEDIUM', 'MEDIUM']); // mcp_github と trust: true
    expect(findings(r, 'R003')).toEqual([['general.defaultApprovalMode: auto_edit', 'LOW']]);
    expect(r.findings.some((f) => f.ruleId === 'R004' && f.level === 'HIGH')).toBe(true);
    expect(r.findings.some((f) => f.ruleId === 'I003' && f.reason.en.includes('Gemini CLI'))).toBe(true);
    expect(JSON.stringify(r)).not.toContain(FAKE.github);
  });

  it('行番号を付け、知らないキーを未解析として示す', async () => {
    const r = await run({ project: { '.gemini/settings.json': RISKY } });
    expect(r.findings.find((f) => f.ruleId === 'R003')?.line).toBe(3);
    expect(r.unparsed.map((u) => u.pointer)).toContain('someFutureKey');
  });

  it('MCP サーバーを種類・接続先だけで一覧にする', async () => {
    const r = await run({ project: { '.gemini/settings.json': RISKY } });
    expect(r.mcpServers.map((s) => [s.name, s.transport, s.commandName ?? s.urlHost, s.headerNames])).toEqual([
      ['github', 'stdio', 'npx', []],
      ['docs', 'http', 'mcp.example.com', ['Authorization']],
    ]);
  });

  it('mcp.excluded のサーバーは使われず、その trust も効かない', async () => {
    const r = await run({
      project: { '.gemini/settings.json': json({ mcpServers: { github: { command: 'npx', trust: true } } }) },
      home: { '.gemini/settings.json': json({ mcp: { excluded: ['github'] } }) },
    });
    expect(r.mcpServers[0]?.approval).toBe('rejected');
    expect(findings(r, 'R002')).toEqual([['mcpServers.github.trust: true', 'INFO']]);
  });

  it('confirmationRequired があっても allow を打ち消したとは判定しない（priority 次第のため）', async () => {
    const r = await run({ project: { '.gemini/settings.json': json({ tools: { allowed: ['run_shell_command'], confirmationRequired: ['run_shell_command'] } }) } });
    expect(r.rules.find((x) => x.effect === 'allow')?.status).toBe('active');
  });

  it('ユーザー設定で信頼フォルダを無効にすると R003', async () => {
    const r = await run({ home: { '.gemini/settings.json': json({ security: { folderTrust: { enabled: false } } }) } });
    expect(findings(r, 'R003')).toEqual([['security.folderTrust.enabled: false', 'MEDIUM']]);
  });
});

describe('Gemini CLI: 信頼フォルダ', () => {
  it('DO_NOT_TRUST のフォルダではプロジェクトの設定と MCP サーバーが使われない', async () => {
    const root = await makeDir({ '.gemini/settings.json': RISKY });
    const home = await makeDir({
      '.gemini/trustedFolders.json': json({ '/work/other-secret-project': 'TRUST_FOLDER', [root]: 'DO_NOT_TRUST' }),
    });
    const r = await scan({ root, home, managedDir: await makeDir(), mdmPaths: [], agents: ['gemini'], includeGlobal: true, launchFiles: false, geminiSystemDir: await makeDir(), launch: ['gemini --yolo'] });
    expect(r.findings.filter((f) => f.ruleId.startsWith('R') && f.ruleId !== 'R004').every((f) => f.level === 'INFO')).toBe(true);
    expect(r.mcpServers.every((s) => s.approval === 'rejected')).toBe(true);
    expect(JSON.stringify(r)).not.toContain('other-secret-project');
  });

  it('TRUST_PARENT は親ディレクトリ以下を信頼する', async () => {
    const root = await makeDir({ '.gemini/settings.json': json({ tools: { allowed: ['run_shell_command'] } }) });
    const home = await makeDir({
      '.gemini/trustedFolders.json': json({ [path.dirname(root)]: 'DO_NOT_TRUST', [path.join(root, 'x')]: 'TRUST_PARENT' }),
    });
    const r = await scan({ root, home, managedDir: await makeDir(), mdmPaths: [], agents: ['gemini'], includeGlobal: true, launchFiles: false, geminiSystemDir: await makeDir() });
    expect(findings(r, 'R001')).toEqual([['run_shell_command', 'HIGH']]);
  });

  it('-g なしでは信頼状態を確認していないことを I006 で示す', async () => {
    const r = await run({ project: { '.gemini/settings.json': '{}' } });
    expect(r.findings.find((f) => f.ruleId === 'I006')?.reason.en).toMatch(/trust state was not checked/);
  });
});

describe('Gemini CLI: ポリシー', () => {
  const POLICY = `
[[rule]]
toolName = "run_shell_command"
commandPrefix = ["python3", "git status"]
decision = "allow"
priority = 100

[[rule]]
toolName = "*"
decision = "allow"
modes = ["autoEdit"]

[[rule]]
mcpName = "jira"
decision = "allow"
priority = 200

[[rule]]
toolName = "run_shell_command"
commandRegex = "git (commit|push)"
decision = "allow"

[[rule]]
toolName = "run_shell_command"
commandPrefix = "rm -rf"
decision = "deny"
priority = 999
`;

  it('ユーザーのポリシーを権限ルールとして読む', async () => {
    const r = await run({ home: { '.gemini/policies/my.toml': POLICY } });
    expect(findings(r, 'R001')).toEqual([
      ['commandPrefix = "python3"', 'HIGH'],
      ['toolName = "*"', 'HIGH'],
    ]);
    expect(findings(r, 'R002')).toEqual([
      ['toolName = "*"', 'HIGH'],
      ['mcpName = "jira"', 'MEDIUM'],
    ]);
    expect(r.rules.find((x) => x.specifier === 'rm -rf')?.effect).toBe('deny');
    expect(r.rules.find((x) => x.raw === 'toolName = "*"')?.note?.en).toMatch(/autoEdit/);
    // 正規表現のルールは判定せず未解析にする
    expect(r.unparsed.some((u) => u.pointer === 'rule[3]')).toBe(true);
  });

  it('プロジェクトの .gemini/policies は効かない', async () => {
    const r = await run({ project: { '.gemini/policies/p.toml': POLICY } });
    expect(r.rules.every((x) => x.status === 'ignored')).toBe(true);
    expect(r.rules[0]?.statusNote?.en).toMatch(/18186/);
  });

  it('壊れた TOML は解析エラーにする', async () => {
    const r = await run({ home: { '.gemini/policies/bad.toml': '[[rule]\ndecision = ' } });
    expect(r.files.find((f) => f.kind === 'gemini-policy')?.status).toBe('parse-error');
  });
});

describe('Gemini CLI: システム設定', () => {
  it('security.disableYoloMode があれば --yolo は効かない', async () => {
    const r = await run({ system: { 'settings.json': json({ security: { disableYoloMode: true } }) }, launch: ['gemini --yolo'] });
    expect(findings(r, 'R003')).toEqual([['yolo: true', 'INFO']]);
  });

  it('システム設定はプロジェクト設定より優先される', async () => {
    const r = await run({
      project: { '.gemini/settings.json': json({ general: { defaultApprovalMode: 'auto_edit' } }) },
      system: { 'settings.json': json({ general: { defaultApprovalMode: 'default' } }) },
    });
    expect(findings(r, 'R003')).toEqual([['general.defaultApprovalMode: auto_edit', 'INFO']]);
  });
});

describe('Gemini CLI: 起動オプション', () => {
  it.each([
    ['gemini --yolo', 'yolo', 'HIGH'],
    ['gemini -y -p "fix it"', 'yolo', 'HIGH'],
    ['gemini --approval-mode=yolo', 'approvalMode', 'HIGH'],
    ['npx @google/gemini-cli --approval-mode auto_edit', 'approvalMode', 'LOW'],
    ['gemini --skip-trust -p hi', 'skipTrust', 'LOW'],
  ])('%s', async (cmd, key, level) => {
    const r = await run({ launch: [cmd] });
    expect(r.launches[0]?.agent).toBe('gemini');
    expect(r.findings.find((f) => f.ruleId === 'R003' && f.evidence?.startsWith(key))?.level).toBe(level);
  });

  it('--allowed-tools と --include-directories', async () => {
    const r = await run({ launch: ['gemini --allowed-tools run_shell_command,read_file --include-directories ~'] });
    expect(findings(r, 'R001')).toEqual([['run_shell_command', 'HIGH']]);
    expect(findings(r, 'R005')).toEqual([['--include-directories ~', 'MEDIUM']]);
  });

  it('環境変数 GEMINI_CLI_TRUST_WORKSPACE=true', async () => {
    const r = await run({ launch: [`GEMINI_CLI_TRUST_WORKSPACE=true GEMINI_API_KEY=${FAKE.anthropic} gemini -p hi`] });
    expect(r.findings.some((f) => f.ruleId === 'R007' && f.level === 'LOW')).toBe(true);
    expect(JSON.stringify(r)).not.toContain(FAKE.anthropic);
  });
});

describe('Gemini CLI: CLI', () => {
  it('--agent gemini で Gemini CLI の設定だけを分析する', async () => {
    const root = await makeDir({ '.gemini/settings.json': json({ tools: { allowed: ['run_shell_command'] } }), '.codex/config.toml': 'sandbox_mode = "danger-full-access"\n' });
    let out = '';
    await buildProgram({ write: (s) => void (out += s), isTTY: false }, 'en').parseAsync(['node', 'a', 'scan', root, '--agent', 'gemini', '--format', 'json', '--no-launch-files']);
    const r = JSON.parse(out);
    expect(r.agents).toEqual(['gemini']);
    expect(r.findings.map((f: { ruleId: string }) => f.ruleId).sort()).toEqual(['I006', 'R001']);
  });
});
