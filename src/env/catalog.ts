import { tx, type Text } from '../i18n.js';
import type { AgentId, RiskLevel } from '../types.js';

/**
 * 権限・安全性に関わる環境変数の一覧。
 * 仕様: https://code.claude.com/docs/en/env-vars , https://cursor.com/docs/cli/reference/authentication ,
 *       https://developers.openai.com/codex/config-file/environment-variables ,
 *       https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md
 *
 * 値の扱い（display）:
 * - secret: 値は保持も表示もしない（「設定あり」だけ）
 * - url: スキームとホスト名だけを保持する（ユーザー情報・パス・クエリは捨てる）
 * - flag: 短い設定値（"1" や "bundled,system" など）をそのまま保持する
 * - path: パスを保持する（秘密情報らしければ伏せる）
 */

export type EnvDisplay = 'secret' | 'url' | 'flag' | 'path';

export interface EnvRisk {
  level: RiskLevel;
  reason: Text;
  recommendation: Text;
}

export interface EnvSpec {
  agent: AgentId;
  display: EnvDisplay;
  /** 設定ファイルの env ブロックでは無視される（起動する環境で設定する必要がある） */
  ignoredInSettingsEnv?: boolean;
  /** project / local 設定の env ブロックでは無視される */
  ignoredInProjectEnv?: boolean;
  /** 値（display に応じて正規化済み）から危険性を判定する */
  risk?: (value: string, ctx: { projectShared: boolean }) => EnvRisk | undefined;
}

const REC_UNSET = (name: string) => tx(`理由がなければ ${name} を設定しないでください。`, `Do not set ${name} unless you have a reason to.`);

function safetyCheckOff(name: string, ja: string, en: string, level: RiskLevel = 'MEDIUM'): EnvSpec {
  return {
    agent: 'claude-code',
    display: 'flag',
    ignoredInSettingsEnv: true,
    risk: (v) => (v === '1' ? { level, reason: tx(ja, en), recommendation: REC_UNSET(name) } : undefined),
  };
}

function baseUrl(name: string, agent: AgentId = 'claude-code', official = 'https://api.anthropic.com'): EnvSpec {
  return {
    agent,
    display: 'url',
    risk: (v, { projectShared }) => {
      // 公式の接続先は変更とみなさない
      if (v === official) return undefined;
      if (v.startsWith('http:')) {
        return {
          level: 'MEDIUM',
          reason: tx(`${name} が暗号化されていない http の接続先（${v}）を指しています。プロンプトやコードが平文で送られます`, `${name} points to an unencrypted http endpoint (${v}). Prompts and code are sent in plain text`),
          recommendation: tx('https の接続先を使ってください。', 'Use an https endpoint.'),
        };
      }
      if (projectShared) {
        return {
          level: 'MEDIUM',
          reason: tx(
            `リポジトリで共有される場所で ${name} が ${v} に設定されています。プロンプトやコードの送信先がリポジトリの内容で変わります`,
            `${name} is set to ${v} in a location shared through the repository, so the repository decides where prompts and code are sent`,
          ),
          recommendation: tx('接続先の変更は、ユーザー設定または組織の管理設定で行ってください。', 'Change the endpoint in user settings or organization-managed settings instead.'),
        };
      }
      return {
        level: 'INFO',
        reason: tx(`API 通信は ${v} を経由します。`, `API traffic goes through ${v}.`),
        recommendation: tx('信頼できる接続先であることを確認してください。', 'Make sure the endpoint is trusted.'),
      };
    },
  };
}

const credential = (agent: AgentId = 'claude-code'): EnvSpec => ({ agent, display: 'secret' });

export const ENV_CATALOG: Record<string, EnvSpec> = {
  // 認証情報（値は扱わない。ファイルに直接書かれていれば R004 が検出する）
  ANTHROPIC_API_KEY: credential(),
  ANTHROPIC_AUTH_TOKEN: credential(),
  ANTHROPIC_FOUNDRY_API_KEY: credential(),
  ANTHROPIC_FOUNDRY_AUTH_TOKEN: credential(),
  ANTHROPIC_AWS_API_KEY: credential(),
  AWS_BEARER_TOKEN_BEDROCK: credential(),
  CLAUDE_CODE_OAUTH_TOKEN: { ...credential(), ignoredInProjectEnv: true },
  CLAUDE_CODE_OAUTH_REFRESH_TOKEN: credential(),
  CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: credential(),
  ANTHROPIC_CUSTOM_HEADERS: credential(),
  MCP_CLIENT_SECRET: credential(),
  CURSOR_API_KEY: credential('cursor'),
  CODEX_API_KEY: credential('codex'),
  CODEX_ACCESS_TOKEN: credential('codex'),
  GEMINI_API_KEY: credential('gemini'),
  GOOGLE_API_KEY: credential('gemini'),
  GOOGLE_GEMINI_BASE_URL: baseUrl('GOOGLE_GEMINI_BASE_URL', 'gemini', 'https://generativelanguage.googleapis.com'),
  GOOGLE_VERTEX_BASE_URL: baseUrl('GOOGLE_VERTEX_BASE_URL', 'gemini'),
  CODE_ASSIST_ENDPOINT: baseUrl('CODE_ASSIST_ENDPOINT', 'gemini', 'https://cloudcode-pa.googleapis.com'),
  GEMINI_CLI_TRUST_WORKSPACE: {
    agent: 'gemini',
    display: 'flag',
    risk: (v) =>
      v === 'true'
        ? {
            level: 'LOW',
            reason: tx(
              'GEMINI_CLI_TRUST_WORKSPACE=true により、フォルダの信頼の確認を省き、プロジェクトの .gemini/settings.json・.env・MCP サーバーを読み込みます',
              'GEMINI_CLI_TRUST_WORKSPACE=true skips the folder trust check and loads the project .gemini/settings.json, .env files, and MCP servers',
            ),
            recommendation: tx('CI などで使う場合は、リポジトリの .gemini/ の内容も確認してください。', 'When using it in CI, also review the .gemini/ contents of the repository.'),
          }
        : undefined,
  },
  GEMINI_CLI_HOME: {
    agent: 'gemini',
    display: 'path',
    risk: (v) => ({
      level: 'INFO',
      reason: tx(
        `GEMINI_CLI_HOME により、Gemini CLI のユーザー設定は ${v} から読まれます。AgentScope が -g で読む ~/.gemini の内容とは異なる可能性があります`,
        `GEMINI_CLI_HOME makes Gemini CLI read user settings from ${v}, which may differ from ~/.gemini that AgentScope reads with -g`,
      ),
      recommendation: tx('そのディレクトリの .gemini/ も確認してください。', 'Also review .gemini/ in that directory.'),
    }),
  },
  GEMINI_CLI_SYSTEM_SETTINGS_PATH: {
    agent: 'gemini',
    display: 'path',
    risk: (v) => ({
      level: 'INFO',
      reason: tx(`Gemini CLI のシステム設定は ${v} から読まれます。`, `Gemini CLI reads system settings from ${v}.`),
      recommendation: tx('そのファイルの内容も確認してください。', 'Also review that file.'),
    }),
  },

  // API の接続先
  ANTHROPIC_BASE_URL: baseUrl('ANTHROPIC_BASE_URL'),
  ANTHROPIC_BEDROCK_BASE_URL: baseUrl('ANTHROPIC_BEDROCK_BASE_URL'),
  ANTHROPIC_VERTEX_BASE_URL: baseUrl('ANTHROPIC_VERTEX_BASE_URL'),
  ANTHROPIC_FOUNDRY_BASE_URL: baseUrl('ANTHROPIC_FOUNDRY_BASE_URL'),
  ANTHROPIC_AWS_BASE_URL: baseUrl('ANTHROPIC_AWS_BASE_URL'),
  ANTHROPIC_BEDROCK_MANTLE_BASE_URL: baseUrl('ANTHROPIC_BEDROCK_MANTLE_BASE_URL'),
  ANTHROPIC_GOOGLE_CLOUD_BASE_URL: baseUrl('ANTHROPIC_GOOGLE_CLOUD_BASE_URL'),

  // 安全チェックを止める変数（設定ファイルの env では無視される）
  CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT: safetyCheckOff(
    'CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT',
    'bash -c などに渡すスクリプト内の、重要なパスの削除チェックが無効になっています',
    'The critical-path removal check for scripts passed to a shell with -c is turned off',
  ),
  CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT: safetyCheckOff(
    'CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT',
    'rm -rf "$(pwd)" のような、コマンド置換を対象にした再帰削除のチェックが無効になっています',
    'The check for recursive rm whose target is a command substitution, such as rm -rf "$(pwd)", is turned off',
  ),
  CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY: safetyCheckOff(
    'CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY',
    'PowerShell でドライブのルートやホームを rd / del で削除することを拒否するチェックが無効になっています',
    'The PowerShell check that denies rd / del on system paths such as a drive root or home is turned off',
  ),
  CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT: safetyCheckOff(
    'CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT',
    'マウントされたドライブ上での削除の確認が無効になっています',
    'The removal prompt for paths on mounted drives is turned off',
  ),
  CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: safetyCheckOff(
    'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS',
    'bypassPermissions モードで、危険な rm コマンドも確認なしで実行されます',
    'In bypassPermissions mode, even dangerous rm commands run without a prompt',
    'HIGH',
  ),
  CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT: safetyCheckOff(
    'CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT',
    '重要なパスの削除確認の時間制限が無効になり、auto モードでは確認が分類器に任されます',
    'The time limit on critical-path removal prompts is off; in auto mode those removals are left to the classifier',
    'LOW',
  ),

  // 通信・証明書
  NODE_TLS_REJECT_UNAUTHORIZED: {
    agent: 'claude-code',
    display: 'flag',
    risk: (v) =>
      v === '0'
        ? {
            level: 'HIGH',
            reason: tx(
              'NODE_TLS_REJECT_UNAUTHORIZED=0 により、Node.js で動くプロセス（npm 版の Claude Code、npx で起動する MCP サーバーなど）の TLS 証明書の検証が無効になります。通信の盗聴・改ざんを防げません',
              'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off TLS certificate verification for Node.js processes (the npm build of Claude Code, MCP servers started with npx, etc.), so traffic can be intercepted or modified',
            ),
            recommendation: tx(
              'この変数を外し、社内の証明書が必要なら NODE_EXTRA_CA_CERTS や CLAUDE_CODE_CERT_STORE で追加してください。',
              'Remove it. If you need a corporate CA, add it with NODE_EXTRA_CA_CERTS or CLAUDE_CODE_CERT_STORE.',
            ),
          }
        : undefined,
  },
  NODE_EXTRA_CA_CERTS: {
    agent: 'claude-code',
    display: 'path',
    risk: (v) => ({
      level: 'INFO',
      reason: tx(`追加の CA 証明書（${v}）が信頼されます。`, `An extra CA certificate (${v}) is trusted.`),
      recommendation: tx('意図した証明書であることを確認してください。', 'Make sure it is the certificate you intended.'),
    }),
  },
  NODE_OPTIONS: {
    agent: 'claude-code',
    display: 'flag',
    risk: (v) =>
      /(?:^|\s)(?:--require|-r|--import|--loader|--experimental-loader)\b/.test(v)
        ? {
            level: 'MEDIUM',
            reason: tx(
              'NODE_OPTIONS で、Node.js で動くすべてのプロセス（MCP サーバーなど）に別のコードを読み込ませています',
              'NODE_OPTIONS makes every Node.js process (MCP servers, etc.) load extra code',
            ),
            recommendation: tx('読み込むコードが信頼できるか確認し、不要なら外してください。', 'Make sure the loaded code is trusted, and remove it if not needed.'),
          }
        : undefined,
  },
  CLAUDE_ENV_FILE: {
    agent: 'claude-code',
    display: 'path',
    risk: (v) => ({
      level: 'INFO',
      reason: tx(`Bash コマンドを実行するたびに、先に ${v} のスクリプトが実行されます（中身は解析しません）。`, `The script ${v} runs before every Bash command (its contents are not analyzed).`),
      recommendation: tx('スクリプトの内容と、誰が変更できる場所かを確認してください。', 'Review the script and who can change it.'),
    }),
  },
  CLAUDE_CODE_SHELL_PREFIX: {
    agent: 'claude-code',
    display: 'flag',
    risk: () => ({
      level: 'INFO',
      reason: tx('Bash・フック・stdio の MCP サーバーのコマンドは、すべて CLAUDE_CODE_SHELL_PREFIX のコマンドを経由して実行されます（中身は解析しません）。', 'Bash, hook, and stdio MCP server commands all run through the CLAUDE_CODE_SHELL_PREFIX command (not analyzed).'),
      recommendation: tx('包むコマンドが信頼できるか確認してください。', 'Make sure the wrapper command is trusted.'),
    }),
  },
  CLAUDE_CODE_CERT_STORE: { agent: 'claude-code', display: 'flag' },
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: { agent: 'claude-code', display: 'flag' },
  CLAUDE_CODE_TMPDIR: { agent: 'claude-code', display: 'path', ignoredInProjectEnv: true },
  CODEX_HOME: {
    agent: 'codex',
    display: 'path',
    risk: (v) => ({
      level: 'INFO',
      reason: tx(
        `CODEX_HOME により、Codex CLI の設定は ${v} から読まれます。AgentScope が -g で読む ~/.codex の内容とは異なる可能性があります`,
        `CODEX_HOME makes Codex CLI read its config from ${v}, which may differ from ~/.codex that AgentScope reads with -g`,
      ),
      recommendation: tx('そのディレクトリの config.toml と rules/ も確認してください。', 'Also review config.toml and rules/ in that directory.'),
    }),
  },
  CODEX_CA_CERTIFICATE: {
    agent: 'codex',
    display: 'path',
    risk: (v) => ({
      level: 'INFO',
      reason: tx(`Codex CLI は追加の CA 証明書（${v}）を信頼します。`, `Codex CLI trusts an extra CA certificate (${v}).`),
      recommendation: tx('意図した証明書であることを確認してください。', 'Make sure it is the certificate you intended.'),
    }),
  },
  HTTPS_PROXY: { agent: 'claude-code', display: 'url' },
  HTTP_PROXY: { agent: 'claude-code', display: 'url' },

  // MCP サーバーへの環境変数の受け渡し（1 なら安全側）
  CLAUDE_CODE_MCP_ALLOWLIST_ENV: { agent: 'claude-code', display: 'flag' },

  // 設定の読み込み元
  CLAUDE_CONFIG_DIR: {
    agent: 'claude-code',
    display: 'path',
    ignoredInProjectEnv: true,
    risk: (v) => ({
      level: 'INFO',
      reason: tx(
        `CLAUDE_CONFIG_DIR により、ユーザー設定は ${v} から読まれます。AgentScope が -g で読む ~/.claude の内容とは異なる可能性があります`,
        `CLAUDE_CONFIG_DIR makes Claude Code read user settings from ${v}, which may differ from ~/.claude that AgentScope reads with -g`,
      ),
      recommendation: tx('そのディレクトリの settings.json も確認してください。', 'Also review settings.json in that directory.'),
    }),
  },

  // 送信を止める変数（安全側。project / local では無視される）
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: { agent: 'claude-code', display: 'flag', ignoredInProjectEnv: true },
  DISABLE_TELEMETRY: { agent: 'claude-code', display: 'flag', ignoredInProjectEnv: true },
  DISABLE_ERROR_REPORTING: { agent: 'claude-code', display: 'flag', ignoredInProjectEnv: true },
  CLAUDE_CODE_DISABLE_ATTACHMENTS: { agent: 'claude-code', display: 'flag', ignoredInProjectEnv: true },
  CLAUDE_CODE_PLUGIN_DIRS: { agent: 'claude-code', display: 'path', ignoredInProjectEnv: true },
};

/** Claude Code が自分のサブプロセスに設定する読み取り専用の変数。環境から読んでも分析しない */
export const READ_ONLY_ENV = new Set(['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN']);
