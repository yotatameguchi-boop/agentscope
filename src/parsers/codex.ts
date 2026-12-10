import type { McpServer, ParsedConfig, PermissionRule, RuleEffect } from '../types.js';
import { isPlainObject } from '../util/jsonc.js';
import { joinPointer } from '../util/pointer.js';
import { redactIfSecret, redactName, scanForSecrets } from '../util/secrets.js';
import { tx, type Text } from '../i18n.js';
import { commandNameOf, emptyParsed, hostOf, MSG, unparsed, type ParseContext } from './common.js';

/**
 * OpenAI Codex CLI の設定パーサー。
 * 仕様（2026-12-10 確認。developers.openai.com/codex は learn.chatgpt.com に転送される）:
 * - 設定: https://developers.openai.com/codex/config-reference
 * - 承認とサンドボックス: https://developers.openai.com/codex/agent-approvals-security , /codex/sandboxing
 * - ルール: https://developers.openai.com/codex/agent-configuration/rules
 * - 管理設定: https://developers.openai.com/codex/enterprise/managed-configuration
 *
 * 権限モデル:
 * - sandbox_mode（read-only / workspace-write / danger-full-access）でコマンドの実行範囲を決め、
 *   approval_policy（on-request / never / granular）で承認を求めるかを決める
 * - ~/.codex/rules/*.rules の prefix_rule で、コマンドの前方一致ごとに allow / prompt / forbidden を決める（複数一致は厳しい方）
 * - プロジェクトの .codex/ は「信頼済み」のプロジェクトでだけ読み込まれる
 */

export interface CodexParsed extends ParsedConfig {
  /** ユーザー設定の [projects."<path>"] trust_level のうち、対象ディレクトリのもの */
  projectTrust?: 'trusted' | 'untrusted';
}

const empty = (): CodexParsed => ({ ...emptyParsed() });

/** 権限・実行・通信に関わらない既知のキー。未解析としても表示しない */
const IGNORED_KEYS = new Set([
  'model', 'model_reasoning_effort', 'model_reasoning_summary', 'model_verbosity', 'model_context_window',
  'model_auto_compact_token_limit', 'model_supports_reasoning_summaries', 'review_model', 'file_opener', 'history', 'log_dir',
  'sqlite_home', 'tui', 'hide_agent_reasoning', 'show_raw_agent_reasoning', 'disable_response_storage', 'project_doc_max_bytes',
  'project_doc_fallback_filenames', 'check_for_update_on_startup', 'windows_wsl_setup_acknowledged', 'forced_login_method',
  'forced_chatgpt_workspace_id', 'preferred_auth_method', 'notice', 'personality', 'instructions', 'developer_instructions',
  'model_instructions_file', 'experimental_instructions_file', 'cli_auth_credentials_store', 'mcp_oauth_credentials_store',
]);

/** プロジェクトの .codex/config.toml では無視されるキー（公式ドキュメントの記載） */
const PROJECT_IGNORED_KEYS = new Set([
  'openai_base_url', 'chatgpt_base_url', 'apps_mcp_product_sku', 'model_provider', 'model_providers', 'notify', 'profile', 'profiles',
  'experimental_realtime_ws_base_url', 'otel',
]);

/** 内容を解析しないが、権限・実行・通信に関わるキー */
const UNANALYZED: Record<string, Text> = {
  permissions: tx('権限プロファイル（[permissions.<name>]）の中身は解析しません', 'Permission profiles ([permissions.<name>]) are not analyzed'),
  profile: tx('プロファイル（--profile で選んだ設定）は解析しません', 'Profiles (selected with --profile) are not analyzed'),
  profiles: tx('プロファイル（--profile で選んだ設定）は解析しません', 'Profiles (selected with --profile) are not analyzed'),
  model_providers: tx('モデルの接続先（model_providers）は解析しません', 'Model providers are not analyzed'),
  model_provider: tx('モデルの接続先（model_provider）は解析しません', 'The model provider is not analyzed'),
  openai_base_url: tx('API の接続先は解析しません', 'The API endpoint is not analyzed'),
  chatgpt_base_url: tx('API の接続先は解析しません', 'The API endpoint is not analyzed'),
  notify: tx('通知コマンド（自動で実行される）は解析しません', 'The notify command (run automatically) is not analyzed'),
  hooks: tx('フック（自動で実行されるコマンド）は解析しません', 'Hooks (automatically executed commands) are not analyzed'),
  features: tx('機能フラグ（features）は解析しません。network_proxy の dangerously_* は通信の制限を弱めます', 'Feature flags are not analyzed. dangerously_* options of network_proxy weaken network restrictions'),
  apps: tx('アプリ（コネクタ）の承認設定は解析しません', 'App (connector) approval settings are not analyzed'),
  otel: tx('テレメトリの送信先は解析しません', 'Telemetry destinations are not analyzed'),
  auto_review: tx('自動レビューの方針は解析しません', 'The auto review policy is not analyzed'),
};

export function parseCodexConfig(ctx: ParseContext, toml: unknown, rootKeys: string[] = []): CodexParsed {
  const out = empty();
  if (!isPlainObject(toml)) {
    out.unparsed.push(unparsed(ctx, '', MSG.rootNotObject));
    return out;
  }
  // [projects."<path>"] には利用者のディレクトリ名が並ぶため、秘密情報の検査はするが、対象ディレクトリ以外は表示しない
  out.secretHits.push(...scanForSecrets(toml, 'codex', ctx.file));
  const setting = (key: string, value: string | Text, pointer: string) => {
    const shown = typeof value === 'string' ? redactIfSecret(value) : value;
    out.settings.push({ agent: 'codex', scope: ctx.scope, key, value: shown, source: { file: ctx.file, pointer }, status: 'active' });
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'boolean' || typeof v === 'number' ? String(v) : undefined);

  for (const [key, value] of Object.entries(toml)) {
    const ptr = joinPointer('', key);
    if (ctx.scope === 'project' && PROJECT_IGNORED_KEYS.has(key)) {
      out.unparsed.push(unparsed(ctx, ptr, tx('このキーはプロジェクトの .codex/config.toml では無視されます', 'This key is ignored in a project .codex/config.toml')));
      continue;
    }
    switch (key) {
      case 'approval_policy':
        if (typeof value === 'string') setting(key, value, ptr);
        else if (isPlainObject(value) && isPlainObject(value.granular)) {
          setting(key, 'granular', ptr);
          for (const [k, v] of Object.entries(value.granular)) {
            const s = str(v);
            if (s !== undefined) setting(`approval_policy.granular.${k}`, s, joinPointer(joinPointer(ptr, 'granular'), k));
          }
        } else out.unparsed.push(unparsed(ctx, ptr, tx('approval_policy の形式を解釈できません', 'Cannot interpret approval_policy')));
        break;
      case 'sandbox_mode':
      case 'default_permissions':
      case 'approvals_reviewer':
      case 'web_search':
      case 'allow_login_shell':
        if (str(value) !== undefined) setting(key, str(value)!, ptr);
        else out.unparsed.push(unparsed(ctx, ptr, MSG.notString));
        break;
      case 'sandbox_workspace_write':
        if (!isPlainObject(value)) {
          out.unparsed.push(unparsed(ctx, ptr, MSG.notObject));
          break;
        }
        if (value.network_access !== undefined) setting('sandbox_workspace_write.network_access', str(value.network_access) ?? '?', joinPointer(ptr, 'network_access'));
        if (Array.isArray(value.writable_roots)) {
          value.writable_roots.forEach((r, i) => {
            if (typeof r === 'string') setting('sandbox_workspace_write.writable_roots', r, joinPointer(joinPointer(ptr, 'writable_roots'), i));
          });
        }
        break;
      case 'shell_environment_policy':
        if (!isPlainObject(value)) {
          out.unparsed.push(unparsed(ctx, ptr, MSG.notObject));
          break;
        }
        for (const k of ['inherit', 'ignore_default_excludes'] as const) {
          if (value[k] !== undefined && str(value[k]) !== undefined) setting(`shell_environment_policy.${k}`, str(value[k])!, joinPointer(ptr, k));
        }
        break;
      case 'mcp_servers':
        out.mcpServers.push(...parseCodexMcpServers(ctx, value, ptr, out, setting));
        break;
      case 'projects': {
        // 対象ディレクトリの信頼状態だけを取り出す（他のプロジェクトのパスは出さない）
        if (ctx.scope !== 'user' || !isPlainObject(value)) break;
        const k = rootKeys.find((r) => isPlainObject(value[r]));
        const level = k !== undefined ? (value[k] as Record<string, unknown>).trust_level : undefined;
        if (level === 'trusted' || level === 'untrusted') out.projectTrust = level;
        break;
      }
      default:
        if (IGNORED_KEYS.has(key)) break;
        if (key === 'notify') setting('notify', tx('設定あり（コマンドは表示しません）', 'set (command not shown)'), ptr);
        out.unparsed.push(unparsed(ctx, ptr, UNANALYZED[key] ?? tx('AgentScope が知らない設定キーです', 'Setting key not known to AgentScope')));
    }
  }
  return out;
}

function parseCodexMcpServers(
  ctx: ParseContext,
  servers: unknown,
  pointer: string,
  out: ParsedConfig,
  setting: (key: string, value: string | Text, pointer: string) => void,
): McpServer[] {
  if (!isPlainObject(servers)) {
    out.unparsed.push(unparsed(ctx, pointer, MSG.notMcpObject));
    return [];
  }
  const result: McpServer[] = [];
  for (const [name, def] of Object.entries(servers)) {
    const ptr = joinPointer(pointer, name);
    if (!isPlainObject(def)) {
      out.unparsed.push(unparsed(ctx, ptr, MSG.notMcpObject));
      continue;
    }
    const headers = [
      ...(isPlainObject(def.http_headers) ? Object.keys(def.http_headers) : []),
      ...(isPlainObject(def.env_http_headers) ? Object.keys(def.env_http_headers) : []),
    ];
    const server: McpServer = {
      agent: 'codex',
      scope: ctx.scope,
      name: redactName(name),
      transport: typeof def.command === 'string' ? 'stdio' : typeof def.url === 'string' ? 'http' : 'unknown',
      envNames: [
        ...(isPlainObject(def.env) ? Object.keys(def.env) : []),
        ...(Array.isArray(def.env_vars) ? def.env_vars.filter((v): v is string => typeof v === 'string') : []),
      ].map(redactName).sort(),
      headerNames: headers.map(redactName).sort(),
      approval: 'not-required',
      approvalNote:
        ctx.scope === 'project'
          ? tx('信頼済みのプロジェクトでだけ読み込まれ、起動時の承認はありません', 'Loaded only for trusted projects, with no approval at startup')
          : tx('設定ファイルに書かれたサーバーは承認なしで起動されます', 'Servers in the config file start without approval'),
      source: { file: ctx.file, pointer: ptr },
      toolPermissions: 'unknown',
    };
    if (def.enabled === false) {
      server.approval = 'rejected';
      server.approvalNote = tx('enabled = false で無効化されています', 'Disabled with enabled = false');
    }
    if (typeof def.command === 'string') server.commandName = commandNameOf(def.command);
    if (typeof def.url === 'string') server.urlHost = hostOf(def.url);
    if (def.http_headers_helper !== undefined) {
      out.unparsed.push(unparsed(ctx, joinPointer(ptr, 'http_headers_helper'), tx('ヘッダー生成コマンドは実行・解析しません', 'Header helper commands are neither executed nor analyzed')));
    }
    if (typeof def.default_tools_approval_mode === 'string') {
      setting('mcp_servers.default_tools_approval_mode', def.default_tools_approval_mode, joinPointer(ptr, 'default_tools_approval_mode'));
      if (def.default_tools_approval_mode !== 'prompt') {
        out.unparsed.push(unparsed(ctx, joinPointer(ptr, 'default_tools_approval_mode'), tx(
          'ツールの承認モードの各値（auto / writes / approve）の意味を公式ドキュメントで確認できなかったため、自動承認かどうかは判定していません',
          'The meaning of each tool approval mode (auto / writes / approve) could not be confirmed in the official documentation, so auto-approval is not assessed',
        )));
      }
    }
    if (isPlainObject(def.tools)) {
      out.unparsed.push(unparsed(ctx, joinPointer(ptr, 'tools'), tx('ツールごとの承認設定は解析しません', 'Per-tool approval settings are not analyzed')));
    }
    result.push(server);
  }
  return result;
}

// ---- .rules（Starlark の prefix_rule） ------------------------------------------

const DECISION: Record<string, RuleEffect> = { allow: 'allow', prompt: 'ask', forbidden: 'deny' };
/** 1つの prefix_rule から展開する組み合わせの上限（["a", ["b", "c"]] → "a b", "a c"） */
const MAX_EXPANSION = 32;
const MAX_RULE_FILE_CHARS = 1_000_000;

type Tok = { t: 'str'; v: string } | { t: 'sym'; v: string } | { t: 'id'; v: string };

/** Starlark のごく一部（文字列・識別子・記号）だけを字句解析する。コメントは捨てる */
function tokenize(src: string): Array<Tok & { line: number }> | undefined {
  const out: Array<Tok & { line: number }> = [];
  let line = 1;
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '\n') {
      line++;
      i++;
    } else if (/\s/.test(c)) i++;
    else if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '"' || c === "'") {
      // 三重引用符には対応しない（解析できない項目として扱う）
      if (src.startsWith(c.repeat(3), i)) return undefined;
      let j = i + 1;
      let v = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\n') return undefined;
        if (src[j] === '\\') {
          const n = src[j + 1];
          v += n === 'n' ? '\n' : n === 't' ? '\t' : (n ?? '');
          j += 2;
        } else v += src[j++];
      }
      if (j >= src.length) return undefined;
      out.push({ t: 'str', v, line });
      i = j + 1;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < src.length && /\w/.test(src[j]!)) j++;
      out.push({ t: 'id', v: src.slice(i, j), line });
      i = j;
    } else {
      out.push({ t: 'sym', v: c, line });
      i++;
    }
  }
  return out;
}

type Value = string | Value[];

export function parseCodexRules(ctx: ParseContext, text: string): ParsedConfig {
  const out = emptyParsed();
  const bad = (pointer: string, reason: Text) => out.unparsed.push(unparsed(ctx, pointer, reason));
  if (text.length > MAX_RULE_FILE_CHARS) {
    bad('(file)', tx('ファイルが大きすぎるため解析しません', 'The file is too large to analyze'));
    return out;
  }
  const toks = tokenize(text);
  if (!toks) {
    bad('(file)', tx('ルールファイルを解釈できません（対応していない文字列の書き方があります）', 'Cannot interpret the rules file (it uses unsupported string syntax)'));
    return out;
  }
  let i = 0;
  let n = 0;
  const peek = () => toks[i];
  const parseValue = (): Value | undefined => {
    const tk = toks[i];
    if (!tk) return undefined;
    if (tk.t === 'str') {
      i++;
      return tk.v;
    }
    if (tk.t === 'sym' && tk.v === '[') {
      i++;
      const items: Value[] = [];
      while (toks[i] && !(toks[i]!.t === 'sym' && toks[i]!.v === ']')) {
        const v = parseValue();
        if (v === undefined) return undefined;
        items.push(v);
        if (toks[i]?.t === 'sym' && toks[i]!.v === ',') i++;
      }
      if (!toks[i]) return undefined;
      i++;
      return items;
    }
    return undefined;
  };
  /** 値を読み飛ばす（match / not_match / justification など、解析に使わない引数） */
  const skipValue = () => {
    let depth = 0;
    while (toks[i]) {
      const tk = toks[i]!;
      if (tk.t === 'sym' && (tk.v === '[' || tk.v === '(' || tk.v === '{')) depth++;
      else if (tk.t === 'sym' && (tk.v === ']' || tk.v === ')' || tk.v === '}')) {
        if (depth === 0) return;
        depth--;
      } else if (tk.t === 'sym' && tk.v === ',' && depth === 0) return;
      i++;
    }
  };

  while (i < toks.length) {
    const tk = peek()!;
    if (!(tk.t === 'id' && tk.v === 'prefix_rule' && toks[i + 1]?.t === 'sym' && toks[i + 1]!.v === '(')) {
      bad(`line ${tk.line}`, tx('prefix_rule 以外の記述は解析しません', 'Statements other than prefix_rule are not analyzed'));
      // 次の行まで読み飛ばす
      const line = tk.line;
      while (toks[i] && toks[i]!.line === line) i++;
      continue;
    }
    const line = tk.line;
    const pointer = `prefix_rule[${n++}] (line ${line})`;
    i += 2;
    let pattern: Value | undefined;
    let decision: string | undefined = 'allow';
    let ok = true;
    while (toks[i] && !(toks[i]!.t === 'sym' && toks[i]!.v === ')')) {
      const name = toks[i]!;
      if (name.t !== 'id' || !(toks[i + 1]?.t === 'sym' && toks[i + 1]!.v === '=')) {
        ok = false;
        break;
      }
      i += 2;
      if (name.v === 'pattern') pattern = parseValue();
      else if (name.v === 'decision') {
        const v = parseValue();
        decision = typeof v === 'string' ? v : undefined;
      } else skipValue();
      if (toks[i]?.t === 'sym' && toks[i]!.v === ',') i++;
    }
    // 閉じ括弧まで進める
    while (toks[i] && !(toks[i]!.t === 'sym' && toks[i]!.v === ')')) i++;
    i++;

    const effect = decision !== undefined ? DECISION[decision] : undefined;
    const alternatives = ok && Array.isArray(pattern) ? expand(pattern) : undefined;
    if (!effect || !alternatives || alternatives.length === 0) {
      bad(pointer, tx('pattern と decision を解釈できないため、このルールは解析していません', 'Cannot interpret pattern or decision, so this rule was not analyzed'));
      continue;
    }
    for (const words of alternatives) {
      const spec = words.join(' ');
      const rule: PermissionRule = {
        agent: 'codex',
        scope: ctx.scope,
        effect,
        category: 'command',
        tool: 'Shell',
        specifier: redactIfSecret(spec),
        raw: redactIfSecret(`prefix_rule(${JSON.stringify(words)}, ${decision})`),
        nativeKind: `codex.prefix_rule.${decision}`,
        source: { file: ctx.file, pointer },
        status: 'active',
      };
      out.rules.push(rule);
    }
  }
  return out;
}

/** pattern の各位置の候補を展開する。上限を超えたら undefined */
function expand(pattern: Value[]): string[][] | undefined {
  let acc: string[][] = [[]];
  for (const pos of pattern) {
    const choices = typeof pos === 'string' ? [pos] : pos.every((x): x is string => typeof x === 'string') ? pos : undefined;
    if (!choices || choices.length === 0) return undefined;
    acc = acc.flatMap((prefix) => choices.map((c) => [...prefix, c]));
    if (acc.length > MAX_EXPANSION) return undefined;
  }
  return acc;
}

// ---- requirements.toml（管理者が配布する制約） -----------------------------------

const REQUIREMENT_LISTS = ['allowed_approval_policies', 'allowed_sandbox_modes', 'allowed_web_search_modes', 'allowed_approvals_reviewers', 'allowed_permission_profiles'];

export function parseCodexRequirements(ctx: ParseContext, toml: unknown): ParsedConfig {
  const out = emptyParsed();
  if (!isPlainObject(toml)) {
    out.unparsed.push(unparsed(ctx, '', MSG.rootNotObject));
    return out;
  }
  out.secretHits.push(...scanForSecrets(toml, 'codex', ctx.file));
  for (const [key, value] of Object.entries(toml)) {
    const ptr = joinPointer('', key);
    if (REQUIREMENT_LISTS.includes(key) && Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      out.settings.push({
        agent: 'codex',
        scope: 'managed',
        key: `requirements.${key}`,
        value: (value as string[]).join(', ') || tx('(なし)', '(none)'),
        source: { file: ctx.file, pointer: ptr },
        status: 'active',
      });
      continue;
    }
    out.unparsed.push(unparsed(ctx, ptr, tx('この制約は解析しません', 'This requirement is not analyzed')));
  }
  return out;
}
