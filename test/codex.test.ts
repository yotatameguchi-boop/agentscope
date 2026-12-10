/**
 * Codex CLI（OpenAI）の設定の解析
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
  requirements?: string;
  launch?: string[];
}

async function run(s: Setup): Promise<ScanResult> {
  const root = await makeDir(s.project ?? {});
  const home = await makeDir(s.home ?? {});
  const managed = await makeDir(s.requirements ? { 'requirements.toml': s.requirements } : {});
  return scan({
    root,
    home,
    managedDir: await makeDir(),
    mdmPaths: [],
    agents: ['codex'],
    includeGlobal: s.home !== undefined || s.requirements !== undefined,
    codexRequirementsPath: path.join(managed, 'requirements.toml'),
    launch: s.launch,
    launchFiles: false,
  });
}

const findings = (r: ScanResult, id: string) => r.findings.filter((f) => f.ruleId === id).map((f) => [f.evidence, f.level]);

const RISKY = `
sandbox_mode = "danger-full-access"
approval_policy = "never"
notify = ["say", "done"]
some_future_key = 1

[sandbox_workspace_write]
network_access = true
writable_roots = ["~", "/tmp/build"]

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]
env = { GITHUB_TOKEN = "${FAKE.github}" }

[mcp_servers.docs]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "DOCS_TOKEN"
enabled = false
`;

describe('Codex CLI: config.toml', () => {
  it('危険な設定を検出する', async () => {
    const r = await run({ project: { '.codex/config.toml': RISKY } });
    expect(findings(r, 'R003')).toEqual(
      expect.arrayContaining([
        ['sandbox_mode: danger-full-access', 'HIGH'],
        ['approval_policy: never', 'MEDIUM'],
      ]),
    );
    expect(findings(r, 'R006')).toEqual([['sandbox_workspace_write.network_access: true', 'MEDIUM']]);
    expect(findings(r, 'R005')).toEqual([['sandbox_workspace_write.writable_roots: ~', 'HIGH']]);
    // MCP サーバーの env に直接書かれたトークン
    expect(r.findings.some((f) => f.ruleId === 'R004' && f.level === 'HIGH')).toBe(true);
    expect(JSON.stringify(r)).not.toContain(FAKE.github);
  });

  it('MCP サーバーを名前・種類・接続先だけで一覧にする', async () => {
    const r = await run({ project: { '.codex/config.toml': RISKY } });
    expect(r.mcpServers.map((s) => [s.name, s.transport, s.commandName ?? s.urlHost, s.approval])).toEqual([
      ['github', 'stdio', 'npx', 'not-required'],
      ['docs', 'http', 'mcp.example.com', 'rejected'],
    ]);
    expect(r.mcpServers[0]!.envNames).toEqual(['GITHUB_TOKEN']);
  });

  it('プロジェクト設定で無視されるキーと、知らないキーを未解析として示す', async () => {
    const r = await run({ project: { '.codex/config.toml': RISKY } });
    const ptrs = r.unparsed.map((u) => [u.pointer, u.reason.en]);
    expect(ptrs).toEqual(expect.arrayContaining([['notify', expect.stringContaining('ignored in a project')], ['some_future_key', expect.stringContaining('not known')]]));
  });

  it('壊れた TOML は解析エラーにし、値を出さない', async () => {
    const r = await run({ project: { '.codex/config.toml': `sandbox_mode = "danger-full-access"\napi = "${FAKE.anthropic}\n` } });
    expect(r.files[0]!.status).toBe('parse-error');
    expect(r.files[0]!.reason?.en).toMatch(/Cannot parse as TOML/);
    expect(JSON.stringify(r)).not.toContain(FAKE.anthropic);
  });

  it('"__proto__" というテーブル名で設定を偽装できない', async () => {
    const r = await run({ project: { '.codex/config.toml': '["__proto__"]\nsandbox_mode = "danger-full-access"\n' } });
    expect(r.settings.filter((s) => s.key === 'sandbox_mode')).toEqual([]);
    expect(({} as Record<string, unknown>).sandbox_mode).toBeUndefined();
  });

  it('プロジェクト設定はユーザー設定より優先される', async () => {
    const r = await run({
      project: { '.codex/config.toml': 'sandbox_mode = "workspace-write"\n' },
      home: { '.codex/config.toml': 'sandbox_mode = "danger-full-access"\n' },
    });
    const user = r.settings.find((s) => s.key === 'sandbox_mode' && s.scope === 'user');
    expect(user?.status).toBe('overridden');
    expect(findings(r, 'R003')).toEqual([['sandbox_mode: danger-full-access', 'INFO']]);
  });
});

describe('Codex CLI: プロジェクトの信頼', () => {
  it('ユーザー設定で untrusted のプロジェクトでは、プロジェクトの .codex/ は読み込まれない', async () => {
    const root = await makeDir({ '.codex/config.toml': RISKY });
    const home = await makeDir({
      '.codex/config.toml': `[projects."/work/other-secret-project"]\ntrust_level = "trusted"\n[projects."${root.split(path.sep).join('/')}"]\ntrust_level = "untrusted"\n`,
    });
    const r = await scan({ root, home, managedDir: await makeDir(), mdmPaths: [], agents: ['codex'], includeGlobal: true, launchFiles: false, codexRequirementsPath: path.join(home, 'none.toml') });
    expect(findings(r, 'R003').every(([, level]) => level === 'INFO')).toBe(true);
    expect(r.mcpServers.every((s) => s.approval === 'rejected')).toBe(true);
    // 他のプロジェクトのパスは出力しない
    expect(JSON.stringify(r)).not.toContain('other-secret-project');
  });
});

describe('Codex CLI: I005', () => {
  it('-g なしでは、プロジェクトの信頼状態を確認していないことを示す', async () => {
    const r = await run({ project: { '.codex/config.toml': 'sandbox_mode = "read-only"\n' } });
    const f = r.findings.find((x) => x.ruleId === 'I005');
    expect(f?.reason.en).toMatch(/Without -g the trust state was not checked/);
  });
  it('-g ありなら信頼状態の注記は出さない', async () => {
    const r = await run({ project: { '.codex/config.toml': 'sandbox_mode = "read-only"\n' }, home: { '.codex/config.toml': 'model = "x"\n' } });
    expect(r.findings.find((x) => x.ruleId === 'I005')?.reason.en).not.toMatch(/trust state/);
  });
});

describe('Codex CLI: requirements.toml', () => {
  it('許されていないサンドボックスモードは使われない', async () => {
    const r = await run({
      project: { '.codex/config.toml': 'sandbox_mode = "danger-full-access"\napproval_policy = "never"\n' },
      requirements: 'allowed_sandbox_modes = ["read-only", "workspace-write"]\nallowed_approval_policies = ["on-request"]\n',
    });
    expect(findings(r, 'R003')).toEqual(
      expect.arrayContaining([
        ['sandbox_mode: danger-full-access', 'INFO'],
        ['approval_policy: never', 'INFO'],
      ]),
    );
    expect(r.settings.find((s) => s.key === 'sandbox_mode' && s.scope === 'project')?.statusNote?.en).toMatch(/allowed_sandbox_modes/);
  });
});

describe('Codex CLI: .rules', () => {
  const RULES = `
# 任意のコードを実行できる
prefix_rule(pattern = ["python3"], decision = "allow")
prefix_rule(
    pattern = ["git", ["status", "diff"]],
    decision = "allow",
    justification = "read-only git",
    match = [["git", "status"]],
)
prefix_rule(pattern = ["git", "push"], decision = "prompt")
prefix_rule(pattern = ["rm", "-rf"], decision = "forbidden")
prefix_rule(pattern = ["curl"])
load("other.star", "x")
prefix_rule(pattern = some_variable)
`;

  it('prefix_rule を権限ルールとして読み、前方一致で判定する', async () => {
    const r = await run({ project: { '.codex/rules/default.rules': RULES } });
    expect(r.rules.map((x) => [x.effect, x.specifier])).toEqual([
      ['allow', 'python3'],
      ['allow', 'git status'],
      ['allow', 'git diff'],
      ['ask', 'git push'],
      ['deny', 'rm -rf'],
      ['allow', 'curl'], // decision を省略すると allow
    ]);
    expect(findings(r, 'R001')).toEqual([
      ['prefix_rule(["python3"], allow)', 'HIGH'],
      ['prefix_rule(["curl"], allow)', 'MEDIUM'],
    ]);
  });

  it('解釈できない記述は未解析として示す', async () => {
    const r = await run({ project: { '.codex/rules/default.rules': RULES } });
    expect(r.unparsed.map((u) => u.pointer)).toEqual(expect.arrayContaining([expect.stringMatching(/^line 13$/), expect.stringMatching(/^prefix_rule\[5\]/)]));
  });

  it('三重引用符などに対応できないファイルは、まるごと未解析にする', async () => {
    const r = await run({ project: { '.codex/rules/x.rules': 'prefix_rule(pattern=["a"], justification="""x""")' } });
    expect(r.rules).toEqual([]);
    expect(r.unparsed[0]?.pointer).toBe('(file)');
  });

  it('ユーザーのルール（-g）も読む', async () => {
    const r = await run({ home: { '.codex/rules/default.rules': 'prefix_rule(pattern=["bash"])\n' } });
    expect(findings(r, 'R001')).toEqual([['prefix_rule(["bash"], allow)', 'HIGH']]);
    expect(r.rules[0]?.source.file).toBe('~/.codex/rules/default.rules');
  });
});

describe('Codex CLI: 起動オプション', () => {
  it.each([
    ['codex --yolo', 'yolo', 'HIGH'],
    ['codex --dangerously-bypass-approvals-and-sandbox exec "fix it"', 'yolo', 'HIGH'],
    ['codex -s danger-full-access', 'sandbox_mode', 'HIGH'],
    ['codex exec -a never', 'approval_policy', 'MEDIUM'],
    ['npx -y @openai/codex --sandbox danger-full-access', 'sandbox_mode', 'HIGH'],
    ['codex -c sandbox_mode="danger-full-access"', 'sandbox_mode', 'HIGH'],
    ['codex --approve-for-me', 'approvals_reviewer', 'LOW'],
  ])('%s', async (cmd, key, level) => {
    const r = await run({ launch: [cmd] });
    expect(r.launches[0]?.agent).toBe('codex');
    expect(r.findings.find((f) => f.ruleId === 'R003' && f.evidence?.startsWith(key))?.level).toBe(level);
  });

  it('--add-dir でホーム全体を書き込み可能にすると R005', async () => {
    const r = await run({ launch: ['codex --add-dir ~'] });
    expect(findings(r, 'R005')).toEqual([['sandbox_workspace_write.writable_roots: ~', 'HIGH']]);
  });

  it('requirements.toml で禁止されていれば --yolo も効かない', async () => {
    const r = await run({ launch: ['codex --yolo'], requirements: 'allowed_sandbox_modes = ["workspace-write"]\n' });
    expect(findings(r, 'R003')).toEqual([['yolo: true', 'INFO']]);
  });

  it('解析しない -c の上書きは値を出さずに未解析として示す', async () => {
    const r = await run({ launch: [`codex -c model_providers.x.api_key="${FAKE.anthropic}"`] });
    expect(r.unparsed.some((u) => u.pointer.includes('model_providers.x.api_key'))).toBe(true);
    expect(JSON.stringify(r)).not.toContain(FAKE.anthropic);
  });
});

describe('Codex CLI: CLI', () => {
  it('--agent codex で Codex CLI の設定だけを分析する', async () => {
    const root = await makeDir({ '.codex/config.toml': 'sandbox_mode = "danger-full-access"\n', '.claude/settings.json': '{"permissions":{"allow":["Bash"]}}' });
    let out = '';
    await buildProgram({ write: (s) => void (out += s), isTTY: false }, 'en').parseAsync(['node', 'a', 'scan', root, '--agent', 'codex', '--format', 'json', '--no-launch-files']);
    const r = JSON.parse(out);
    expect(r.agents).toEqual(['codex']);
    expect(new Set(r.findings.map((f: { agent: string }) => f.agent))).toEqual(new Set(['codex']));
    expect(r.findings.map((f: { ruleId: string }) => f.ruleId).sort()).toEqual(['I005', 'R003']);
  });
});
