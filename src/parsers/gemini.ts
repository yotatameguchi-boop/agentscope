import path from 'node:path';
import type { McpServer, ParsedConfig, PermissionRule, RuleCategory, RuleEffect } from '../types.js';
import { isPlainObject } from '../util/jsonc.js';
import { joinPointer } from '../util/pointer.js';
import { redactIfSecret, redactName, scanForSecrets } from '../util/secrets.js';
import { tx, type Text } from '../i18n.js';
import { commandNameOf, emptyParsed, hostOf, MSG, stringArray, unparsed, type ParseContext } from './common.js';

/**
 * Google Gemini CLI の設定パーサー。
 * 仕様（2026-12-10 確認、v0.73.0。github.com/google-gemini/gemini-cli の docs/ と packages/）:
 * - 設定: docs/reference/configuration.md（settings.json は JSON。コメント可）
 * - ポリシー: docs/reference/policy-engine.md（~/.gemini/policies/*.toml。プロジェクトの .gemini/policies は現在効かない）
 * - 信頼フォルダ: docs/cli/trusted-folders.md と packages/core/src/utils/trust.ts
 *   （security.folderTrust.enabled の既定は true。ドキュメントの一部に「既定で無効」とあるが、実装は true）
 *
 * 権限モデル:
 * - 承認モード（default / auto_edit / plan / yolo。yolo は起動オプションでだけ選べる）
 * - tools.allowed（確認なしで実行するツール）、tools.confirmationRequired（必ず確認）、tools.exclude（除外、非推奨）
 * - ポリシーエンジン（allow / deny / ask_user。priority の高いルールが勝つ）
 * - 信頼されていないフォルダでは、プロジェクトの settings.json・.env・MCP サーバーが読み込まれず、自動承認も無効になる
 */

export interface GeminiParsed extends ParsedConfig {
  /** ~/.gemini/trustedFolders.json から求めた、対象ディレクトリの信頼状態 */
  folderTrust?: 'trusted' | 'untrusted' | 'undecided';
}

/** 権限・実行・通信に関わらない既知のトップレベルのキー。未解析としても表示しない */
const IGNORED_TOP = new Set([
  '$schema', 'output', 'ui', 'ide', 'privacy', 'billing', 'model', 'modelConfigs', 'context', 'useWriteTodos', 'skills',
  'hooksConfig', 'contextManagement', 'telemetry',
]);

/** general の中で権限に関わるキー（それ以外は無視する） */
const SHELL_TOOL = 'run_shell_command';
const WRITE_TOOLS = new Set(['write_file', 'replace']);
const READ_TOOLS = new Set(['read_file', 'read_many_files', 'glob', 'grep_search', 'list_directory']);

/** 自動で実行されるコマンドを設定するキー（I003 で存在だけを示す） */
export const GEMINI_AUTO_EXEC_KEYS = new Set(['hooks', 'tools.discoveryCommand', 'tools.callCommand', 'mcp.serverCommand']);

/** ツール名（と括弧内の指定）を共通形式のカテゴリに変換する */
function categorize(tool: string): { category: RuleCategory; tool: string } {
  if (tool === SHELL_TOOL) return { category: 'command', tool: 'Shell' };
  if (WRITE_TOOLS.has(tool)) return { category: 'file-write', tool };
  if (READ_TOOLS.has(tool)) return { category: 'file-read', tool };
  if (tool === 'web_fetch') return { category: 'network', tool: 'WebFetch' };
  if (tool.startsWith('mcp_')) return { category: 'mcp', tool };
  return { category: 'other', tool };
}

/** tools.allowed などの1項目（"run_shell_command(git)" / "write_file" / "mcp_server_tool"）を権限ルールにする */
export function toolEntryRule(ctx: ParseContext, entry: string, effect: RuleEffect, nativeKind: string, pointer: string): PermissionRule {
  const m = /^([\w.-]+)\s*(?:\((.*)\))?$/s.exec(entry.trim());
  const name = m?.[1] ?? entry.trim();
  const spec = m?.[2]?.trim();
  const { category, tool } = m ? categorize(name) : { category: 'unknown' as RuleCategory, tool: entry };
  const rule: PermissionRule = {
    agent: 'gemini',
    scope: ctx.scope,
    effect,
    category,
    tool,
    raw: redactIfSecret(entry),
    nativeKind,
    source: { file: ctx.file, pointer },
    status: 'active',
  };
  if (category === 'mcp') {
    // mcp_<server>_<tool>。サーバー名は最初の "_" までと解釈される（公式ドキュメントの記載）
    const rest = name.slice('mcp_'.length);
    const sep = rest.indexOf('_');
    rule.specifier = redactIfSecret(sep === -1 ? `${rest}:*` : `${rest.slice(0, sep)}:${rest.slice(sep + 1)}`);
  } else if (spec !== undefined && spec !== '') rule.specifier = redactIfSecret(spec);
  return rule;
}

export function parseGeminiSettings(ctx: ParseContext, json: unknown): GeminiParsed {
  const out: GeminiParsed = emptyParsed();
  if (!isPlainObject(json)) {
    out.unparsed.push(unparsed(ctx, '', MSG.rootNotObject));
    return out;
  }
  out.secretHits.push(...scanForSecrets(json, 'gemini', ctx.file));
  const setting = (key: string, value: string | Text, pointer: string) => {
    const shown = typeof value === 'string' ? redactIfSecret(value) : value;
    out.settings.push({ agent: 'gemini', scope: ctx.scope, key, value: shown, source: { file: ctx.file, pointer }, status: 'active' });
  };
  const scalar = (v: unknown) => (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' ? String(v) : undefined);
  const hidden = tx('設定あり（コマンドは表示しません）', 'set (command not shown)');

  for (const [key, value] of Object.entries(json)) {
    const ptr = joinPointer('', key);
    if (IGNORED_TOP.has(key)) continue;
    switch (key) {
      case 'general': {
        if (!isPlainObject(value)) break;
        const mode = value.defaultApprovalMode;
        if (mode !== undefined) {
          if (typeof mode === 'string') setting('general.defaultApprovalMode', mode, joinPointer(ptr, 'defaultApprovalMode'));
          else out.unparsed.push(unparsed(ctx, joinPointer(ptr, 'defaultApprovalMode'), MSG.notString));
        }
        break;
      }
      case 'tools': {
        if (!isPlainObject(value)) {
          out.unparsed.push(unparsed(ctx, ptr, MSG.notObject));
          break;
        }
        const lists: Array<[string, RuleEffect, string]> = [
          ['allowed', 'allow', 'gemini.tools.allowed'],
          ['confirmationRequired', 'ask', 'gemini.tools.confirmationRequired'],
          ['exclude', 'deny', 'gemini.tools.exclude'],
        ];
        for (const [k, effect, kind] of lists) {
          for (const item of stringArray(ctx, value[k], joinPointer(ptr, k), out)) out.rules.push(toolEntryRule(ctx, item.value, effect, kind, item.pointer));
        }
        if (value.sandbox !== undefined) setting('tools.sandbox', scalar(value.sandbox) ?? '?', joinPointer(ptr, 'sandbox'));
        if (value.sandboxNetworkAccess !== undefined) setting('tools.sandboxNetworkAccess', scalar(value.sandboxNetworkAccess) ?? '?', joinPointer(ptr, 'sandboxNetworkAccess'));
        for (const item of stringArray(ctx, value.sandboxAllowedPaths, joinPointer(ptr, 'sandboxAllowedPaths'), out)) setting('tools.sandboxAllowedPaths', item.value, item.pointer);
        for (const k of ['discoveryCommand', 'callCommand'] as const) {
          if (value[k] !== undefined) setting(`tools.${k}`, hidden, joinPointer(ptr, k));
        }
        break;
      }
      case 'mcp': {
        if (!isPlainObject(value)) break;
        if (value.serverCommand !== undefined) setting('mcp.serverCommand', hidden, joinPointer(ptr, 'serverCommand'));
        for (const k of ['allowed', 'excluded'] as const) {
          for (const item of stringArray(ctx, value[k], joinPointer(ptr, k), out)) setting(`mcp.${k}`, redactName(item.value), item.pointer);
        }
        break;
      }
      case 'security': {
        if (!isPlainObject(value)) break;
        for (const k of ['disableYoloMode', 'disableAlwaysAllow', 'enablePermanentToolApproval', 'autoAddToPolicyByDefault', 'toolSandboxing'] as const) {
          if (value[k] !== undefined) setting(`security.${k}`, scalar(value[k]) ?? '?', joinPointer(ptr, k));
        }
        if (isPlainObject(value.folderTrust) && value.folderTrust.enabled !== undefined) {
          setting('security.folderTrust.enabled', scalar(value.folderTrust.enabled) ?? '?', joinPointer(joinPointer(ptr, 'folderTrust'), 'enabled'));
        }
        break;
      }
      case 'admin': {
        if (!isPlainObject(value)) break;
        if (value.secureModeEnabled !== undefined) setting('admin.secureModeEnabled', scalar(value.secureModeEnabled) ?? '?', joinPointer(ptr, 'secureModeEnabled'));
        if (isPlainObject(value.mcp)) {
          if (value.mcp.enabled !== undefined) setting('admin.mcp.enabled', scalar(value.mcp.enabled) ?? '?', joinPointer(joinPointer(ptr, 'mcp'), 'enabled'));
          if (value.mcp.config !== undefined || value.mcp.requiredConfig !== undefined) {
            out.unparsed.push(unparsed(ctx, joinPointer(ptr, 'mcp'), tx('管理者が指定する MCP サーバー（admin.mcp.config / requiredConfig）は解析しません', 'Admin-configured MCP servers (admin.mcp.config / requiredConfig) are not analyzed')));
          }
        }
        break;
      }
      case 'mcpServers':
        out.mcpServers.push(...parseGeminiMcpServers(ctx, value, ptr, out));
        break;
      case 'hooks':
        setting('hooks', tx('設定あり（コマンドは表示しません）', 'set (commands not shown)'), ptr);
        break;
      case 'advanced':
        // .env の読み込みに関わる設定のみ（excludedEnvVars など）。権限には直接関わらない
        break;
      case 'policyPaths':
      case 'adminPolicyPaths':
        out.unparsed.push(unparsed(ctx, ptr, tx('追加のポリシーファイルの場所が指定されていますが、AgentScope はそれらを読みません', 'Additional policy file locations are set, but AgentScope does not read them')));
        break;
      case 'agents':
        out.unparsed.push(unparsed(ctx, ptr, tx('サブエージェントの定義は解析しません', 'Subagent definitions are not analyzed')));
        break;
      case 'experimental':
        out.unparsed.push(unparsed(ctx, ptr, tx('試験的な機能の設定は解析しません', 'Experimental feature settings are not analyzed')));
        break;
      default:
        out.unparsed.push(unparsed(ctx, ptr, MSG.unknownKey));
    }
  }
  return out;
}

function parseGeminiMcpServers(ctx: ParseContext, servers: unknown, pointer: string, out: ParsedConfig): McpServer[] {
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
    // 複数書かれたときは httpUrl > url > command の順で使われる
    const transport = typeof def.httpUrl === 'string' ? 'http' : typeof def.url === 'string' ? 'sse' : typeof def.command === 'string' ? 'stdio' : 'unknown';
    const server: McpServer = {
      agent: 'gemini',
      scope: ctx.scope,
      name: redactName(name),
      transport,
      envNames: (isPlainObject(def.env) ? Object.keys(def.env) : []).map(redactName).sort(),
      headerNames: (isPlainObject(def.headers) ? Object.keys(def.headers) : []).map(redactName).sort(),
      approval: 'not-required',
      approvalNote:
        ctx.scope === 'project'
          ? tx('信頼済みのフォルダでだけ接続され、起動時の承認はありません', 'Connected only in trusted folders, with no approval at startup')
          : tx('設定ファイルに書かれたサーバーは承認なしで接続されます', 'Servers in the settings file are connected without approval'),
      source: { file: ctx.file, pointer: ptr },
      toolPermissions: 'unknown',
    };
    if (transport === 'stdio') server.commandName = commandNameOf(def.command as string);
    const url = typeof def.httpUrl === 'string' ? def.httpUrl : typeof def.url === 'string' ? def.url : undefined;
    if (url) server.urlHost = hostOf(url);
    if (def.trust === true) {
      // trust: true はこのサーバーのツール呼び出しの確認をすべて省く
      out.rules.push({
        agent: 'gemini',
        scope: ctx.scope,
        effect: 'allow',
        category: 'mcp',
        tool: `mcp_${name}`,
        specifier: `${redactName(name)}:*`,
        raw: `mcpServers.${redactName(name)}.trust: true`,
        nativeKind: 'gemini.mcpServers.trust',
        source: { file: ctx.file, pointer: joinPointer(ptr, 'trust') },
        status: 'active',
      });
    }
    if (def.includeTools !== undefined || def.excludeTools !== undefined) {
      out.unparsed.push(unparsed(ctx, ptr, tx('includeTools / excludeTools で使えるツールが絞られていますが、サーバーのツール一覧は確認していません', 'includeTools / excludeTools narrow the available tools, but the server tool list was not checked')));
    }
    if (name.includes('_')) {
      out.unparsed.push(unparsed(ctx, ptr, tx(
        'サーバー名に "_" が含まれています。Gemini CLI のポリシーはツール名を最初の "_" で区切るため、このサーバーに対するポリシーが意図どおりに効かない可能性があります',
        'The server name contains "_". Gemini CLI policies split tool names at the first "_", so policies for this server may not apply as intended',
      )));
    }
    result.push(server);
  }
  return result;
}

// ---- ポリシー（TOML の [[rule]]） --------------------------------------------------

const DECISION: Record<string, RuleEffect> = { allow: 'allow', deny: 'deny', ask_user: 'ask' };
const strs = (v: unknown): string[] | undefined =>
  typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;

export function parseGeminiPolicy(ctx: ParseContext, toml: unknown): ParsedConfig {
  const out = emptyParsed();
  if (!isPlainObject(toml)) {
    out.unparsed.push(unparsed(ctx, '', MSG.rootNotObject));
    return out;
  }
  out.secretHits.push(...scanForSecrets(toml, 'gemini', ctx.file));
  for (const key of Object.keys(toml)) {
    if (key !== 'rule') out.unparsed.push(unparsed(ctx, key, MSG.unknownKey));
  }
  const rules = toml.rule;
  if (rules === undefined) return out;
  if (!Array.isArray(rules)) {
    out.unparsed.push(unparsed(ctx, 'rule', MSG.notArray));
    return out;
  }
  rules.forEach((r, i) => {
    const ptr = `rule[${i}]`;
    const bad = (reason: Text) => out.unparsed.push(unparsed(ctx, ptr, reason));
    if (!isPlainObject(r)) return bad(MSG.notObject);
    const effect = typeof r.decision === 'string' ? DECISION[r.decision] : undefined;
    if (!effect) return bad(tx('decision を解釈できないため、このルールは解析していません', 'Cannot interpret decision, so this rule was not analyzed'));
    if (r.argsPattern !== undefined || r.commandRegex !== undefined || r.toolAnnotations !== undefined || r.subagent !== undefined) {
      return bad(tx(
        '引数の正規表現・注釈・サブエージェントで絞り込むルールは、どのコマンドに一致するかを判定できないため解析していません',
        'Rules narrowed by argument regexes, annotations, or subagents are not analyzed, because which calls they match cannot be determined',
      ));
    }
    const notes: string[] = [];
    const notesEn: string[] = [];
    const modes = strs(r.modes);
    if (modes && modes.length > 0) {
      notes.push(`承認モード ${modes.join(', ')} でだけ有効`);
      notesEn.push(`active only in approval modes ${modes.join(', ')}`);
    }
    if (typeof r.interactive === 'boolean') {
      notes.push(r.interactive ? '対話モードでだけ有効' : '非対話モードでだけ有効');
      notesEn.push(r.interactive ? 'interactive mode only' : 'non-interactive mode only');
    }
    if (typeof r.priority === 'number') {
      notes.push(`priority ${r.priority}`);
      notesEn.push(`priority ${r.priority}`);
    }
    const note = notes.length > 0 ? tx(notes.join('、'), notesEn.join(', ')) : undefined;
    const base = { agent: 'gemini' as const, scope: ctx.scope, effect, nativeKind: `gemini.policy.${r.decision as string}`, source: { file: ctx.file, pointer: ptr }, status: 'active' as const, note };

    const prefixes = r.commandPrefix !== undefined ? strs(r.commandPrefix) : undefined;
    if (r.commandPrefix !== undefined && !prefixes) return bad(MSG.notString);
    const toolNames = r.toolName !== undefined ? strs(r.toolName) : undefined;
    if (r.toolName !== undefined && !toolNames) return bad(MSG.notString);
    const mcpName = typeof r.mcpName === 'string' ? r.mcpName : undefined;

    if (prefixes) {
      for (const p of prefixes) {
        out.rules.push({ ...base, category: 'command', tool: 'Shell', specifier: redactIfSecret(p), raw: redactIfSecret(`commandPrefix = "${p}"`) });
      }
      return;
    }
    if (mcpName !== undefined) {
      const tools = toolNames ?? ['*'];
      for (const t of tools) {
        const spec = `${redactName(mcpName)}:${t === '*' ? '*' : redactName(t)}`;
        out.rules.push({ ...base, category: 'mcp', tool: `mcp_${mcpName}`, specifier: spec, raw: `mcpName = "${redactName(mcpName)}"${toolNames ? `, toolName = "${redactName(t)}"` : ''}` });
      }
      return;
    }
    if (!toolNames) return bad(tx('toolName / commandPrefix / mcpName のいずれもないため解析していません', 'Has none of toolName / commandPrefix / mcpName, so it was not analyzed'));
    for (const t of toolNames) {
      const raw = redactIfSecret(`toolName = "${t}"`);
      if (t === '*') {
        // すべてのツール（MCP を含む）に一致する
        out.rules.push({ ...base, category: 'command', tool: 'Shell', raw });
        out.rules.push({ ...base, category: 'file-write', tool: 'write_file', raw });
        out.rules.push({ ...base, category: 'network', tool: 'WebFetch', raw });
        out.rules.push({ ...base, category: 'mcp', tool: 'mcp_*', specifier: '*:*', raw });
      } else if (t === 'mcp_*') {
        out.rules.push({ ...base, category: 'mcp', tool: 'mcp_*', specifier: '*:*', raw });
      } else {
        const r2 = toolEntryRule(ctx, t, effect, base.nativeKind, ptr);
        out.rules.push({ ...r2, raw, note });
      }
    }
  });
  return out;
}

// ---- 信頼フォルダ（~/.gemini/trustedFolders.json） ----------------------------------

/**
 * 対象ディレクトリの信頼状態を求める（実装 packages/core/src/utils/trust.ts と同じく、最も長く一致するパスの設定が勝つ。
 * TRUST_PARENT はそのパスの親ディレクトリを信頼する）。他のパスは出力しない
 */
export function parseGeminiTrust(ctx: ParseContext, json: unknown, roots: string[]): GeminiParsed {
  const out: GeminiParsed = emptyParsed();
  if (!isPlainObject(json)) {
    out.unparsed.push(unparsed(ctx, '', MSG.rootNotObject));
    return out;
  }
  const norm = (p: string) => {
    const n = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' || process.platform === 'darwin' ? n.toLowerCase() : n;
  };
  const targets = roots.map(norm);
  let best: { len: number; level: string } | undefined;
  for (const [p, level] of Object.entries(json)) {
    if (level !== 'TRUST_FOLDER' && level !== 'TRUST_PARENT' && level !== 'DO_NOT_TRUST') continue;
    const effective = norm(level === 'TRUST_PARENT' ? path.dirname(p) : p);
    const hit = targets.some((t) => t === effective || t.startsWith(effective === '/' ? '/' : `${effective}/`));
    if (hit && (!best || effective.length > best.len)) best = { len: effective.length, level };
  }
  out.folderTrust = !best ? 'undecided' : best.level === 'DO_NOT_TRUST' ? 'untrusted' : 'trusted';
  return out;
}
