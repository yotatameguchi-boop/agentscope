import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localize, tx, type Lang, type Text } from './i18n.js';
import { discoverCandidates, toDisplayPath, type Candidate } from './discovery/discover.js';
import {
  parseClaudeGlobalState,
  parseClaudeMcpJson,
  parseClaudeSettings,
  projectKeyCandidates,
  resolveClaudeMcpApproval,
  type ClaudeMcpApprovalHints,
} from './parsers/claude.js';
import type { ParseContext } from './parsers/common.js';
import { parseCursorCli, parseCursorMcpJson, parseCursorPermissions } from './parsers/cursor.js';
import { parseCodexConfig, parseCodexRequirements, parseCodexRules } from './parsers/codex.js';
import { joinPointer } from './util/pointer.js';
import { parseGeminiPolicy, parseGeminiSettings, parseGeminiTrust } from './parsers/gemini.js';
import { parse as parseToml } from 'smol-toml';
import { collectFileEnv } from './env/sources.js';
import { envToSetting, knownEnv } from './env/record.js';
import { collectLaunchTexts } from './launch/sources.js';
import { parseLaunch } from './launch/parse.js';
import { splitCommands } from './launch/tokenize.js';
import { applyPrecedence, effectiveEnableAll, selectManagedSource, type ManagedSourceInfo } from './precedence.js';
import { parsePlist } from './util/plist.js';
import { protectOutput } from './util/protect.js';
import { withSecretVault } from './util/vault.js';
import { runRules } from './rules/index.js';
import { SCOPE_PRECEDENCE, type AgentId, type ConfigFile, type LaunchCommand, type LocalizedScanResult, type McpServer, type ParsedConfig, type PermissionRule, type PermissionSetting, type RiskLevel, type ScanResult } from './types.js';
import { isPlainObject, parseJsonc } from './util/jsonc.js';
import { safeReadFile } from './util/safeRead.js';
import { lineLocator } from './util/location.js';
import { applySuppressions, DEFAULT_IGNORE_FILE, IgnoreFileError, parseIgnoreFile, type IgnoreEntry } from './suppress.js';
import { VERSION } from './version.js';

export interface ScanOptions {
  /** 解析対象ディレクトリ（既定: カレントディレクトリ） */
  root?: string;
  /** 対象エージェント（既定: すべて） */
  agents?: AgentId[];
  /** ユーザー単位の設定も解析する */
  includeGlobal?: boolean;
  /** ホームディレクトリ（テスト用に差し替え可能） */
  home?: string;
  /** Claude Code の管理設定ディレクトリ（テスト用に差し替え可能。既定は OS ごとの場所） */
  managedDir?: string;
  /** macOS の構成プロファイルの候補（テスト用に差し替え可能。既定は macOS の managed preferences の場所） */
  mdmPaths?: string[];
  /** OS（テスト用に差し替え可能） */
  platform?: NodeJS.Platform;
  /** 起動コマンド（例: "claude --permission-mode bypassPermissions"）。実行はせず、文字列として解析する */
  launch?: string[];
  /** package.json の scripts などから起動コマンドを探す（既定: true）。includeGlobal 時はシェルの設定ファイルも見る */
  launchFiles?: boolean;
  /**
   * 実行中の環境変数も分析する。true なら process.env を、オブジェクトならそれを使う（テスト用）。
   * 権限・安全性に関わる変数（env/catalog.ts）だけを見て、秘密情報の値は保持しない
   */
  env?: boolean | NodeJS.ProcessEnv;
  /**
   * 除外リスト。undefined なら対象ディレクトリの .agentscope-ignore.json があれば使う。
   * 文字列ならそのファイルを使い（見つからなければエラー）、false なら使わない
   */
  ignoreFile?: string | false;
  /** Codex CLI の管理者の制約ファイル（テスト用に差し替え可能。既定は OS ごとの場所） */
  codexRequirementsPath?: string;
  /** Gemini CLI のシステム設定ディレクトリ（テスト用に差し替え可能。既定は OS ごとの場所） */
  geminiSystemDir?: string;
}

export const DISCLAIMER = tx(
  'この結果は設定ファイル・起動コマンド・環境変数に書かれた内容の静的解析です。実際に行使できる権限は、エージェントのバージョン、組織の管理設定、' +
    '実際に使われた起動オプションや環境変数（ここで見つからなかったものを含む）、IDE 側の設定、MCP サーバーの実装によって変わります。' +
    '検出がないことは安全を保証しません。',
  'This is a static analysis of what is written in configuration files, launch commands, and environment variables. The permissions that can actually be exercised depend on ' +
    'the agent version, organization-managed settings, the launch options and environment variables actually used (including ones not found here), ' +
    'IDE settings, and MCP server implementations. ' +
    'Having no findings does not mean the setup is safe.',
);

const UNEXPECTED_FILE = tx('解析中に予期しないエラーが発生したため、このファイルは分析していません', 'An unexpected error occurred while parsing, so this file was not analyzed');
const UNEXPECTED = tx('解析中に予期しないエラーが発生したため、この項目は分析していません', 'An unexpected error occurred while parsing, so this item was not analyzed');

/** 利用者に見せるエラー。文言は表示時に言語を選ぶ */
export class AgentScopeError extends Error {
  constructor(readonly text: Text) {
    super(text.en);
    this.name = 'AgentScopeError';
  }
}

export function scan(opts: ScanOptions = {}): Promise<ScanResult> {
  // 秘密情報と判定した値は、このスキャンの間だけ保管庫に置き、出力保護に使う
  return withSecretVault((vault) => scanInner(opts, vault));
}

async function scanInner(opts: ScanOptions, vault: ReadonlySet<string>): Promise<ScanResult> {
  const root = path.resolve(opts.root ?? process.cwd());
  const home = path.resolve(opts.home ?? os.homedir());
  const agents = opts.agents ?? ['claude-code', 'cursor', 'codex', 'gemini'];
  const includeGlobal = opts.includeGlobal ?? false;

  const st = await fs.stat(root).catch(() => undefined);
  if (!st) throw new AgentScopeError(tx(`対象ディレクトリが見つかりません: ${root}`, `Target directory not found: ${root}`));
  if (!st.isDirectory()) throw new AgentScopeError(tx(`ディレクトリではありません: ${root}`, `Not a directory: ${root}`));
  const realRoot = await fs.realpath(root);

  const files: ConfigFile[] = [];
  const parsed: ParsedConfig[] = [];
  const approvalHints: ClaudeMcpApprovalHints[] = [];

  const managedDir = opts.managedDir ?? defaultManagedDir();
  const mdmPaths = opts.mdmPaths ?? defaultMdmPaths();
  const codexRequirementsPath = opts.codexRequirementsPath ?? defaultCodexRequirementsPath();
  const geminiSystemDir = opts.geminiSystemDir ?? defaultGeminiSystemDir();
  const candidates = await discoverCandidates({ root, home, agents, includeGlobal, managedDir, mdmPaths, codexRequirementsPath, geminiSystemDir });
  /** 管理設定の配布元ごとの情報（どれが使われるかの判定に使う） */
  const managedSources: ManagedSourceInfo[] = [];
  /** 検出の行番号を求めるための、JSON 形式の設定ファイルの本文（表示用パスごと） */
  const fileTexts = new Map<string, string>();
  for (const c of candidates) {
    const displayPath = toDisplayPath(c.path, root, home);
    const read = await safeReadFile(c.path, { confineTo: c.confineTo });
    if (!read.ok && read.missing) continue; // 存在しないファイルはエラーにせずスキップ

    const file: ConfigFile = {
      agent: c.agent,
      kind: c.kind,
      scope: c.scope,
      path: c.path,
      displayPath,
      status: 'parsed',
      symlinkTarget: read.symlinkTarget ? toDisplayPath(read.symlinkTarget, root, home) : undefined,
      managedSource: c.managedSource,
    };
    files.push(file);

    if (!read.ok) {
      file.status = 'skipped';
      file.reason = read.reason;
      if (c.managedSource) {
        file.managedIssue = managedReadIssue(read.code);
        // 読めなかった管理設定も「存在する文書」として扱われ、下位の配布元より優先される
        managedSources.push({ source: c.managedSource, file: displayPath, hasPolicyKey: true });
      }
      continue;
    }
    if (c.kind === 'unsupported') {
      file.status = 'unsupported';
      file.reason = c.unsupportedReason;
      continue;
    }

    const isToml = c.kind === 'codex-config' || c.kind === 'codex-requirements' || c.kind === 'gemini-policy';
    if (c.kind !== 'claude-plist' && c.kind !== 'codex-rules' && !isToml) fileTexts.set(displayPath, read.text);
    // 内容を JSON の値にする（plist は自前で変換する。TOML は smol-toml、.rules は文字列のまま渡す）
    let value: unknown;
    if (c.kind === 'codex-rules') {
      value = read.text;
    } else if (isToml) {
      try {
        value = parseToml(read.text);
      } catch (err) {
        // エラーの位置だけを示す（メッセージには設定値の一部が含まれうるため使わない）
        const line = typeof (err as { line?: unknown }).line === 'number' ? (err as { line: number }).line : undefined;
        file.status = 'parse-error';
        file.reason = tx(`TOML として解析できません${line ? `（${line} 行目）` : ''}`, `Cannot parse as TOML${line ? ` (line ${line})` : ''}`);
        continue;
      }
    } else if (c.kind === 'claude-plist') {
      const pl = parsePlist(read.bytes);
      if (!pl.ok) {
        file.status = 'parse-error';
        file.reason = tx(`plist として解析できません（${pl.reason}）`, `Cannot parse as a plist (${pl.reason})`);
        file.managedIssue = REFUSES_START_PLIST;
        managedSources.push({ source: 'mdm', file: displayPath, hasPolicyKey: true });
        continue;
      }
      value = pl.value;
    } else {
      // 管理設定のファイルは空なら {} として扱われる
      const text = c.managedSource === 'file' && read.text.trim() === '' ? '{}' : read.text;
      const json = parseJsonc(text);
      if (!json.ok) {
        file.status = 'parse-error';
        file.reason = json.reason;
        if (c.managedSource === 'file') {
          file.managedIssue = REFUSES_START_JSON;
          managedSources.push({ source: 'file', file: displayPath, hasPolicyKey: true });
        }
        continue;
      }
      value = json.value;
      // 管理設定のファイルは厳密な JSON でなければならない（コメントや末尾カンマがあると起動を拒否される）
      if (c.managedSource === 'file' && !isStrictJsonObject(text)) file.managedIssue = REFUSES_START_JSON;
    }
    if (c.managedSource) {
      if (!isPlainObject(value)) {
        if (c.managedSource !== 'remote') file.managedIssue = c.managedSource === 'mdm' ? REFUSES_START_PLIST : REFUSES_START_JSON;
      }
      managedSources.push({
        source: c.managedSource,
        file: displayPath,
        hasPolicyKey: isPlainObject(value) && Object.keys(value).some((k) => !MANAGED_CONTROL_KEYS.has(k)),
        behavior: isPlainObject(value) && typeof value.managedSourcesBehavior === 'string' ? value.managedSourcesBehavior : undefined,
      });
    }

    const ctx: ParseContext = { agent: c.agent, scope: c.scope, file: displayPath, root };
    let result: ParsedConfig;
    try {
      result = parseByKind(c, ctx, value, projectKeyCandidates(root, realRoot));
    } catch {
      // 想定外の入力でパーサーが失敗しても、他のファイルの分析は続ける。例外の内容は設定値を含みうるため出さない
      file.status = 'parse-error';
      file.reason = UNEXPECTED_FILE;
      continue;
    }
    if (c.mergeOrder !== undefined) for (const st of result.settings) st.mergeOrder = c.mergeOrder;
    if (c.managedSource) {
      for (const st of result.settings) st.managedSource = c.managedSource;
      for (const r of result.rules) r.managedSource = c.managedSource;
    }
    parsed.push(result);
    if ('approvalHints' in result) approvalHints.push(result.approvalHints as ClaudeMcpApprovalHints);
  }
  const managedSelection = selectManagedSource(managedSources);
  for (const f of files) if (f.managedSource) f.managedSelected = managedSelection.applies(f.managedSource);

  const rules = parsed.flatMap((p) => p.rules);
  const settings = parsed.flatMap((p) => p.settings);
  const mcpServers = parsed.flatMap((p) => p.mcpServers);
  // ファイルごとに、設定項目の位置順（配列番号は数値として）に並べる
  const fileOrder = new Map(files.map((f, i) => [f.displayPath, i]));
  const unparsed = parsed
    .flatMap((p) => p.unparsed)
    .sort((a, b) => (fileOrder.get(a.file) ?? 0) - (fileOrder.get(b.file) ?? 0) || a.pointer.localeCompare(b.pointer, 'en', { numeric: true }));
  const secretHits = parsed.flatMap((p) => p.secretHits);

  // 起動コマンド（起動時のオプション）
  const launches: LaunchCommand[] = [];
  const texts = await collectLaunchTexts({
    root,
    home,
    explicit: opts.launch ?? [],
    projectFiles: opts.launchFiles ?? true,
    shellFiles: (opts.launchFiles ?? true) && includeGlobal,
  });
  for (const t of texts) {
    for (const [k, words] of splitCommands(t.text).entries()) {
      let lp: Awaited<ReturnType<typeof parseLaunch>>;
      try {
        lp = await parseLaunch(words, { root, source: { file: t.file, pointer: t.pointer }, launchId: `${t.file}#${t.pointer}#${k}` });
      } catch {
        // 1つの起動コマンドの解析に失敗しても、他の分析は続ける。例外の内容は設定値を含みうるため出さない
        unparsed.push({ agent: 'claude-code', file: t.file, pointer: t.pointer, reason: UNEXPECTED });
        continue;
      }
      if (!lp || !agents.includes(lp.launch.agent)) continue;
      launches.push(lp.launch);
      rules.push(...lp.rules);
      settings.push(...lp.settings);
      mcpServers.push(...lp.mcpServers);
      unparsed.push(...lp.unparsed);
      secretHits.push(...lp.secretHits);
    }
  }

  // 環境変数（ファイルに書かれたもの・実行中の環境）
  const envInputs = await collectFileEnv({ root, home, projectFiles: opts.launchFiles ?? true, shellFiles: (opts.launchFiles ?? true) && includeGlobal });
  if (opts.env) {
    for (const [name, value] of knownEnv(opts.env === true ? process.env : opts.env)) {
      envInputs.push({ name, value, scope: 'shell', origin: 'process', source: { file: '(environment)', pointer: name }, writtenInFile: false });
    }
  }
  for (const e of envInputs) {
    let converted: ReturnType<typeof envToSetting>;
    try {
      converted = envToSetting(e);
    } catch {
      unparsed.push({ agent: 'claude-code', file: e.source.file, pointer: e.source.pointer, reason: UNEXPECTED });
      continue;
    }
    const { setting, secret } = converted;
    if (setting && agents.includes(setting.agent)) settings.push(setting);
    if (secret && agents.includes(secret.agent)) secretHits.push(secret);
  }

  // 信頼状態などの反映は、起動オプションを含めたすべてのルール・設定がそろってから行う
  applyCodexProjectTrust(parsed, rules, settings, mcpServers);
  applyGeminiFolderTrust(parsed, rules, settings, mcpServers);
  applyGeminiMcpFilters(rules, settings, mcpServers);
  applyPrecedence(rules, settings, managedSelection);
  resolveClaudeMcpApproval(mcpServers, approvalHints, effectiveEnableAll(settings) ?? null);

  const allFindings = runRules({ agents, files, rules, settings, mcpServers, secretHits, home, includeGlobal, platform: opts.platform ?? process.platform });
  const locators = new Map<string, ReturnType<typeof lineLocator>>();
  for (const f of allFindings) {
    const text = fileTexts.get(f.file);
    if (text === undefined) continue;
    if (!locators.has(f.file)) locators.set(f.file, lineLocator(text));
    const line = locators.get(f.file)!(f.pointer);
    if (line !== undefined) f.line = line;
  }

  const ignore = await loadIgnore(opts.ignoreFile, root, home);
  const { kept: findings, suppressed, unused } = ignore ? applySuppressions(allFindings, ignore.entries, ignore.file) : { kept: allFindings, suppressed: [], unused: [] };
  const counts: Record<RiskLevel, number> = { HIGH: 0, MEDIUM: 0, LOW: 0, INFO: 0 };
  for (const f of findings) counts[f.level]++;

  // 出力保護: どの経路から来た文字列でも、既知形式の秘密情報や、検出時に秘密情報と判定した値が残っていれば伏せる
  return protectOutput({
    tool: { name: 'agentscope', version: VERSION },
    target: root,
    agents,
    includeGlobal,
    files,
    rules,
    settings,
    mcpServers,
    launches,
    findings,
    suppressed,
    ignoreFile: ignore ? { file: ignore.file, entries: ignore.entries.length, unused } : undefined,
    unparsed,
    summary: { files: files.length, rules: rules.length, mcpServers: mcpServers.length, launches: launches.length, findings: counts, suppressed: suppressed.length },
    disclaimer: DISCLAIMER,
  }, vault);
}

/** 除外リストを読む。既定の場所になければ使わない。明示したファイルが読めなければエラー */
async function loadIgnore(option: string | false | undefined, root: string, home: string): Promise<{ file: string; entries: IgnoreEntry[] } | undefined> {
  if (option === false) return undefined;
  const explicit = option !== undefined;
  const p = explicit ? path.resolve(option) : path.join(root, DEFAULT_IGNORE_FILE);
  const file = toDisplayPath(p, root, home);
  // 既定の場所はリポジトリの中だけを読む（リンクで外のファイルを指していても追わない）
  const read = await safeReadFile(p, explicit ? {} : { confineTo: root });
  if (!read.ok) {
    if (read.missing && !explicit) return undefined;
    const why = read.missing ? tx('見つかりません', 'not found') : read.reason;
    throw new AgentScopeError(tx(`除外リスト ${file} を読めません: ${why.ja}`, `Cannot read the ignore file ${file}: ${why.en}`));
  }
  try {
    return { file, entries: parseIgnoreFile(read.text, file) };
  } catch (err) {
    if (err instanceof IgnoreFileError) throw new AgentScopeError(err.text);
    throw err;
  }
}

/** Gemini CLI のシステム設定ディレクトリ https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md */
export function defaultGeminiSystemDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'gemini-cli');
  if (platform === 'darwin') return '/Library/Application Support/GeminiCli';
  return '/etc/gemini-cli';
}

/**
 * Gemini CLI は信頼されていないフォルダで、プロジェクトの settings.json・MCP サーバー・自動承認を使わない。
 * プロジェクトのポリシー（ワークスペースの層）は信頼に関係なく現在効かない（公式ドキュメントの記載）
 */
function applyGeminiFolderTrust(parsed: ParsedConfig[], rules: PermissionRule[], settings: PermissionSetting[], servers: McpServer[]): void {
  const policyNote = tx(
    'プロジェクトの .gemini/policies は Gemini CLI で現在効きません（公式ドキュメントに記載。issue #18186）',
    'Project .gemini/policies are currently not applied by Gemini CLI (documented; issue #18186)',
  );
  for (const r of rules) {
    if (r.agent === 'gemini' && r.scope === 'project' && r.nativeKind.startsWith('gemini.policy.')) {
      r.status = 'ignored';
      r.statusNote = policyNote;
    }
  }
  // フォルダの信頼の確認が無効なら、すべて読み込まれる（上位のスコープの値が勝つ）
  const trustSetting = settings
    .filter((s) => s.agent === 'gemini' && s.key === 'security.folderTrust.enabled' && s.scope !== 'project' && s.status === 'active')
    .sort((a, b) => SCOPE_PRECEDENCE[a.scope] - SCOPE_PRECEDENCE[b.scope])[0];
  if (trustSetting?.value === 'false') return;
  const trust = parsed.map((p) => (p as { folderTrust?: string }).folderTrust).find((t) => t !== undefined);
  if (trust !== 'untrusted') return;
  const note = tx(
    '~/.gemini/trustedFolders.json でこのフォルダは信頼されていない（DO_NOT_TRUST）ため、プロジェクトの設定・MCP サーバー・自動承認は使われません',
    'This folder is untrusted (DO_NOT_TRUST) in ~/.gemini/trustedFolders.json, so project settings, MCP servers, and auto-approval are not used',
  );
  for (const x of [...rules, ...settings]) {
    if (x.agent !== 'gemini' || x.status !== 'active') continue;
    const autoApproval = x.scope === 'cli' && 'key' in x && (x.key === 'approvalMode' || x.key === 'yolo');
    if (x.scope === 'project' || autoApproval) {
      x.status = 'ignored';
      x.statusNote = note;
    }
  }
  for (const s of servers) {
    if (s.agent === 'gemini') {
      s.approval = 'rejected';
      s.approvalNote = note;
    }
  }
}

/** Gemini CLI の mcp.allowed / mcp.excluded（配列はスコープをまたいで合成される）と admin.mcp.enabled */
function applyGeminiMcpFilters(rules: PermissionRule[], settings: PermissionSetting[], servers: McpServer[]): void {
  const active = settings.filter((s) => s.agent === 'gemini' && s.status === 'active' && s.scope !== 'cli');
  const names = (key: string) => new Set(active.filter((s) => s.key === key && typeof s.value === 'string').map((s) => s.value as string));
  const allowed = names('mcp.allowed');
  const excluded = names('mcp.excluded');
  const adminOff = active.find((s) => s.key === 'admin.mcp.enabled' && s.scope === 'managed' && s.value === 'false');
  for (const srv of servers) {
    if (srv.agent !== 'gemini' || srv.approval === 'rejected') continue;
    if (adminOff) {
      srv.approval = 'rejected';
      srv.approvalNote = tx(`${adminOff.source.file} の admin.mcp.enabled = false により MCP サーバーは使えません`, `MCP servers are disabled by admin.mcp.enabled = false in ${adminOff.source.file}`);
    } else if (excluded.has(srv.name)) {
      srv.approval = 'rejected';
      srv.approvalNote = tx('mcp.excluded に含まれているため使われません', 'Not used, because it is listed in mcp.excluded');
    } else if (allowed.size > 0 && !allowed.has(srv.name)) {
      srv.approval = 'rejected';
      srv.approvalNote = tx('mcp.allowed に含まれていないため使われません', 'Not used, because it is not listed in mcp.allowed');
    }
  }
  // 使われないサーバーの trust: true は効かない（trust ルールは mcpServers.<name>.trust の位置を指す）
  for (const r of rules) {
    if (r.nativeKind !== 'gemini.mcpServers.trust' || r.status !== 'active') continue;
    const srv = servers.find((x) => x.source.file === r.source.file && joinPointer(x.source.pointer, 'trust') === r.source.pointer);
    if (srv?.approval === 'rejected') {
      r.status = 'ignored';
      r.statusNote = srv.approvalNote;
    }
  }
}

/** Codex CLI の管理者の制約ファイル https://developers.openai.com/codex/enterprise/managed-configuration */
export function defaultCodexRequirementsPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'OpenAI', 'Codex', 'requirements.toml');
  return '/etc/codex/requirements.toml';
}

/**
 * Codex CLI はプロジェクトの .codex/ を信頼済みのプロジェクトでだけ読む。
 * ユーザー設定（-g）で対象ディレクトリの信頼状態が分かれば、それを反映する
 */
function applyCodexProjectTrust(parsed: ParsedConfig[], rules: PermissionRule[], settings: PermissionSetting[], servers: McpServer[]): void {
  const trust = parsed.map((p) => (p as { projectTrust?: string }).projectTrust).find((t) => t !== undefined);
  if (trust === undefined) return;
  if (trust === 'trusted') {
    for (const s of servers) {
      if (s.agent === 'codex' && s.scope === 'project' && s.approval !== 'rejected') {
        s.approvalNote = tx('信頼済みのプロジェクトのため、承認なしで起動されます', 'Starts without approval, because the project is trusted');
      }
    }
    return;
  }
  const note = tx(
    'ユーザー設定でこのプロジェクトは信頼されていない（trust_level = "untrusted"）ため、プロジェクトの .codex/ は読み込まれません',
    'This project is untrusted in the user config (trust_level = "untrusted"), so the project .codex/ is not loaded',
  );
  for (const x of [...rules, ...settings]) {
    if (x.agent === 'codex' && x.scope === 'project') {
      x.status = 'ignored';
      x.statusNote = note;
    }
  }
  for (const s of servers) {
    if (s.agent === 'codex' && s.scope === 'project') {
      s.approval = 'rejected';
      s.approvalNote = note;
    }
  }
}

/** Claude Code の管理設定ファイルの置き場所 https://code.claude.com/docs/en/managed-settings */
export function defaultManagedDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return '/etc/claude-code';
}

/**
 * macOS の構成プロファイル（managed preferences の com.anthropic.claudecode ドメイン）。
 * コンピュータ全体と、ユーザー単位の2か所に置かれうる。
 */
export function defaultMdmPaths(platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'darwin') return [];
  const out = ['/Library/Managed Preferences/com.anthropic.claudecode.plist'];
  try {
    out.push(`/Library/Managed Preferences/${os.userInfo().username}/com.anthropic.claudecode.plist`);
  } catch {
    // ユーザー名を取得できない環境ではコンピュータ全体の場所だけを見る
  }
  return out;
}

/** 管理設定の配布元を選ぶときに数えないキー（https://code.claude.com/docs/en/managed-settings） */
const MANAGED_CONTROL_KEYS = new Set(['wslInheritsWindowsSettings', 'managedSourcesBehavior']);

const REFUSES_START_JSON = {
  kind: 'refuses-start' as const,
  reason: tx(
    '管理設定のファイルが厳密な JSON のオブジェクトではありません（コメント・末尾カンマ・構文エラー・オブジェクト以外を含む）。この状態では Claude Code は起動を拒否します',
    'The managed settings file is not a strict JSON object (it has comments, trailing commas, a syntax error, or a non-object top level). Claude Code refuses to start in this state',
  ),
};
const REFUSES_START_PLIST = {
  kind: 'refuses-start' as const,
  reason: tx(
    '構成プロファイル（plist）が壊れているか、内容がオブジェクトではありません。この状態では Claude Code は起動を拒否します',
    'The configuration profile (plist) is malformed or its content is not an object. Claude Code refuses to start in this state',
  ),
};

/** 管理設定を読めなかったときの扱い。権限で拒否されたなら適用されず、それ以外の読み取り失敗なら起動を拒否する */
function managedReadIssue(code: string | undefined): ConfigFile['managedIssue'] {
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      kind: 'not-applied',
      reason: tx(
        'この管理設定は OS の権限により読めません。Claude Code も同じユーザーで動くなら、この管理設定は適用されないまま起動します',
        'This managed settings file cannot be read due to OS permissions. If Claude Code runs as the same user, it starts without applying this policy',
      ),
    };
  }
  return {
    kind: 'refuses-start',
    reason: tx('この管理設定を読み取れません。この状態では Claude Code は起動時に終了します', 'This managed settings file cannot be read. In this state Claude Code exits at startup'),
  };
}

function isStrictJsonObject(text: string): boolean {
  try {
    return isPlainObject(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
  } catch {
    return false;
  }
}

/** 文言を1つの言語に確定させる。lang は JSON 出力にも含める */
export function localizeResult(result: ScanResult, lang: Lang): LocalizedScanResult {
  const { tool, ...rest } = localize(result, lang);
  return { tool, lang, ...rest };
}

function parseByKind(c: Candidate, ctx: ParseContext, json: unknown, projectKeys: string[]): ParsedConfig {
  switch (c.kind) {
    case 'claude-settings':
    case 'claude-plist':
      return parseClaudeSettings(ctx, json);
    case 'claude-mcp':
      return parseClaudeMcpJson(ctx, json);
    case 'claude-global-state':
      return parseClaudeGlobalState(ctx, json, projectKeys);
    case 'cursor-mcp':
      return parseCursorMcpJson(ctx, json);
    case 'cursor-permissions':
      return parseCursorPermissions(ctx, json);
    case 'cursor-cli':
      return parseCursorCli(ctx, json);
    case 'codex-config':
      return parseCodexConfig(ctx, json, projectKeys);
    case 'codex-rules':
      return parseCodexRules(ctx, typeof json === 'string' ? json : '');
    case 'codex-requirements':
      return parseCodexRequirements(ctx, json);
    case 'gemini-settings':
      return parseGeminiSettings(ctx, json);
    case 'gemini-policy':
      return parseGeminiPolicy(ctx, json);
    case 'gemini-trust':
      return parseGeminiTrust(ctx, json, projectKeys);
    case 'unsupported':
      throw new Error('unreachable');
  }
}
