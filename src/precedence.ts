import { tx, type Text } from './i18n.js';
import { MANAGED_SOURCE_RANK, SCOPE_PRECEDENCE, type ManagedSource, type PermissionRule, type PermissionSetting } from './types.js';

/**
 * 複数の設定ファイルにまたがる優先順位を解決し、ルール・設定に有効性（status）を付ける。
 *
 * 根拠（Claude Code）: https://code.claude.com/docs/en/settings , https://code.claude.com/docs/en/permissions
 * - permissions.allow / ask / deny はスコープをまたいで連結される
 * - 評価順は deny → ask → allow。deny / ask に一致すれば allow は効かない
 * - 単一値のキーは managed > local > project > user の順で上位が勝つ
 * - defaultMode の auto / bypassPermissions は project / local から設定できない（v2.1.257 以降）
 * 根拠（Cursor CLI）: https://cursor.com/docs/cli/reference/permissions — deny は allow より優先
 *
 * 「打ち消されている」と判定するのは確実に言える場合だけにする。部分的な重なりは判定しない
 * （推測で安全側に倒すと、危険な設定を見落とさせることになるため）。
 */
export function applyPrecedence(rules: PermissionRule[], settings: PermissionSetting[], managed: ManagedSelection = NO_MANAGED): void {
  // 使われない管理設定の配布元を先に外す
  applyManagedSourceSelection(rules, settings, managed);
  // 単一値を確定させる（allowManagedPermissionRulesOnly や disable 系のロックも、合成後の値で判定するため）
  applyScalarPrecedence(settings);
  applyManagedOnly(rules, settings);
  applyRuleShadowing(rules);
  applyModeLocks(settings);
  applyCodexRequirements(settings);
  applyGeminiYoloLock(settings);
}

// ---- 管理設定の配布元 ------------------------------------------------------------

export interface ManagedSourceInfo {
  source: ManagedSource;
  file: string;
  /** 制御用のキー以外を1つでも持つか（持つ配布元が「存在する文書」として選ばれる） */
  hasPolicyKey: boolean;
  /** managedSourcesBehavior の値 */
  behavior?: string;
}

export interface ManagedSelection {
  /** 使われる配布元（first-wins）。merge のときは最上位 */
  selected?: ManagedSource;
  behavior: 'first-wins' | 'merge';
  /** その配布元の設定が使われるか */
  applies(source: ManagedSource): boolean;
}

const NO_MANAGED: ManagedSelection = { behavior: 'first-wins', applies: () => true };

/**
 * 管理設定の配布元を選ぶ。https://code.claude.com/docs/en/managed-settings
 * - 優先順位は サーバー配信 > MDM > ファイル。既定（first-wins）では、ポリシーのキーを持つ最上位の配布元だけが使われる
 * - managedSourcesBehavior は、そのキーかポリシーのキーを持つ最上位の配布元からだけ読む。"merge" ならすべての配布元を使う
 */
export function selectManagedSource(sources: ManagedSourceInfo[]): ManagedSelection {
  const ranked = [...sources].sort((a, b) => MANAGED_SOURCE_RANK[a.source] - MANAGED_SOURCE_RANK[b.source]);
  const selected = ranked.find((s) => s.hasPolicyKey)?.source;
  const behaviorFrom = ranked.find((s) => s.hasPolicyKey || s.behavior !== undefined);
  const behavior = behaviorFrom?.behavior === 'merge' ? 'merge' : 'first-wins';
  return {
    selected,
    behavior,
    applies: (source) => behavior === 'merge' || selected === undefined || source === selected,
  };
}

/** 選ばれなかった配布元からも読まれるキー（Keys read from every admin source のうち、AgentScope が扱うもの） */
function isCrossSourceKey(key: string): boolean {
  return (
    key.startsWith('env.') ||
    key === 'allowManagedMcpServersOnly' ||
    key === 'deniedMcpServers' ||
    key === 'disableClaudeAiConnectors' ||
    key === 'sandbox.filesystem.disabled' ||
    key === 'forceRemoteSettingsRefresh'
  );
}

function applyManagedSourceSelection(rules: PermissionRule[], settings: PermissionSetting[], managed: ManagedSelection): void {
  if (!managed.selected) return;
  const note = (source: ManagedSource) =>
    tx(
      `管理設定は上位の配布元（${SOURCE_LABEL[managed.selected!].ja}）が使われるため、この配布元（${SOURCE_LABEL[source].ja}）の値は使われません`,
      `Not used, because a higher-ranked managed source (${SOURCE_LABEL[managed.selected!].en}) supplies the policy instead of this one (${SOURCE_LABEL[source].en})`,
    );
  for (const r of rules) {
    if (r.managedSource && !managed.applies(r.managedSource) && r.status === 'active') {
      r.status = 'ignored';
      r.statusNote = note(r.managedSource);
    }
  }
  for (const s of settings) {
    if (s.managedSource && !managed.applies(s.managedSource) && !isCrossSourceKey(s.key) && s.status === 'active') {
      s.status = 'ignored';
      s.statusNote = note(s.managedSource);
    }
  }
}

export const SOURCE_LABEL: Record<ManagedSource, Text> = {
  remote: tx('サーバー配信（キャッシュ）', 'server-managed (cached)'),
  mdm: tx('MDM の構成プロファイル', 'MDM configuration profile'),
  file: tx('managed-settings ファイル', 'managed-settings files'),
};

/** 管理設定で allowManagedPermissionRulesOnly が有効なら、管理設定以外の権限ルールは使われない */
function applyManagedOnly(rules: PermissionRule[], settings: PermissionSetting[]): void {
  const lock = settings.find(
    (s) => s.agent === 'claude-code' && s.scope === 'managed' && s.key === 'allowManagedPermissionRulesOnly' && s.value === 'true' && s.status === 'active',
  );
  if (!lock) return;
  for (const r of rules) {
    // 起動オプションのルールに効くかは公式の記載がないため、判定しない（打ち消しを推測しない）
    if (r.agent === 'claude-code' && r.scope !== 'managed' && r.scope !== 'cli' && r.status === 'active') {
      r.status = 'ignored';
      r.statusNote = tx(
        `管理設定（${lock.source.file}）の allowManagedPermissionRulesOnly により、管理設定以外の権限ルールは使われません`,
        `Not used, because allowManagedPermissionRulesOnly in managed settings (${lock.source.file}) limits permission rules to managed ones`,
      );
    }
  }
}

function toolGlob(tool: string): RegExp {
  return new RegExp(`^${tool.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
}

/** blocker（deny / ask）が allow ルールを必ず覆うか */
export function covers(blocker: PermissionRule, allow: PermissionRule): boolean {
  if (blocker.agent !== allow.agent) return false;
  if (blocker.raw === '[REDACTED]' || allow.raw === '[REDACTED]') return false;
  const wholeTool = blocker.specifier === undefined || blocker.specifier.trim() === '*';

  if (blocker.agent === 'claude-code') {
    // 例: deny "Bash" / "Bash(*)" / "*" / "mcp__*" / "mcp__github" / "mcp__github__*"
    const b = blocker.tool;
    if (wholeTool) {
      if (b.includes('*')) return toolGlob(b).test(allow.tool);
      if (b === allow.tool) return true;
      // サーバー名だけの mcp__github は、そのサーバーの全ツールを指す
      if (/^mcp__/.test(b) && !b.slice(5).includes('__') && allow.tool.startsWith(`${b}__`)) return true;
      return false;
    }
    return b === allow.tool && normalizeSpec(blocker.specifier) === normalizeSpec(allow.specifier);
  }

  // Cursor CLI: Shell(git) / Mcp(server:tool) など。ツール種別が同じで、指定が同一か全体指定なら覆う
  if (blocker.nativeKind.startsWith('cursor.cli.') && allow.nativeKind.startsWith('cursor.cli.')) {
    if (blocker.tool !== allow.tool) return false;
    if (wholeTool) return true;
    return blocker.specifier?.trim() === allow.specifier?.trim();
  }
  return false;
}

/** "ls:*" と "ls *" は同じ意味（末尾の :* は空白 + * と同等） */
function normalizeSpec(spec: string | undefined): string | undefined {
  return spec?.trim().replace(/:\*$/, ' *');
}

function applyRuleShadowing(rules: PermissionRule[]): void {
  const blockers = rules.filter((r) => r.status === 'active' && (r.effect === 'deny' || r.effect === 'ask'));
  // 設定ファイルの deny / ask はすべての起動に効く。起動オプションの deny は、同じ起動のルールにだけ効く
  const applies = (b: PermissionRule, r: PermissionRule) => b.scope !== 'cli' || (r.scope === 'cli' && b.launchId === r.launchId);
  for (const r of rules) {
    if (r.status !== 'active' || r.effect !== 'allow') continue;
    // Gemini CLI は priority の高いルールが勝つ（deny が常に勝つわけではない）ため、打ち消しを判定しない
    if (r.agent === 'gemini') continue;
    // deny が ask より先に評価される
    const deny = blockers.find((b) => b.effect === 'deny' && applies(b, r) && covers(b, r));
    const ask = deny ? undefined : blockers.find((b) => b.effect === 'ask' && applies(b, r) && covers(b, r));
    const by = deny ?? ask;
    if (!by) continue;
    r.status = 'overridden';
    r.statusNote = deny
      ? tx(`${by.source.file} の deny ルール「${by.raw}」に一致するため実行されません`, `Blocked by the deny rule "${by.raw}" in ${by.source.file}`)
      : tx(`${by.source.file} の ask ルール「${by.raw}」に一致するため、毎回承認が求められます`, `Still asks for approval because of the ask rule "${by.raw}" in ${by.source.file}`);
  }
}

/** 単一値のキー。上位のスコープで設定されていれば下位の値は使われない */
const SCALAR_KEYS = new Set([
  'permissions.defaultMode',
  'permissions.disableBypassPermissionsMode',
  'permissions.disableAutoMode',
  'disableAutoMode',
  'enableAllProjectMcpServers',
  'skipDangerousModePermissionPrompt',
  'skipAutoPermissionPrompt',
  'sandbox.enabled',
  'sandbox.autoAllowBashIfSandboxed',
  'sandbox.allowUnsandboxedCommands',
  'sandbox.filesystem.disabled',
  'allowManagedPermissionRulesOnly',
  // Codex CLI（優先順位は CLI > プロジェクト > ユーザー。https://developers.openai.com/codex/config-basic）
  'sandbox_mode',
  'approval_policy',
  'approvals_reviewer',
  'default_permissions',
  'web_search',
  'sandbox_workspace_write.network_access',
  'shell_environment_policy.inherit',
  'shell_environment_policy.ignore_default_excludes',
  // Gemini CLI（優先順位はシステム設定 > プロジェクト > ユーザー。システムの既定値ファイルは読まない）
  'general.defaultApprovalMode',
  'security.folderTrust.enabled',
  'security.disableYoloMode',
  'admin.secureModeEnabled',
  'tools.sandbox',
  'tools.sandboxNetworkAccess',
]);

/** project / local から設定できない defaultMode の値（設定しても上書きにならない） */
function cannotSetFromScope(s: PermissionSetting): boolean {
  return s.key === 'permissions.defaultMode' && (s.scope === 'project' || s.scope === 'project-local') && (s.value === 'auto' || s.value === 'bypassPermissions');
}

function applyScalarPrecedence(settings: PermissionSetting[]): void {
  const byKey = new Map<string, PermissionSetting[]>();
  for (const s of settings) {
    // 起動オプションはその起動に限って効くため、設定ファイルの値を上書きしたとは扱わない
    // 起動オプション・環境変数は設定ファイルの値を上書きしたとは扱わない（その起動・その環境に限るため）。
    // env ブロックの値はキーごとに上位のスコープが勝つ
    if (s.status !== 'active' || !(SCALAR_KEYS.has(s.key) || s.key.startsWith('env.')) || cannotSetFromScope(s) || s.scope === 'cli' || s.scope === 'shell') continue;
    byKey.set(`${s.agent}:${s.key}`, [...(byKey.get(`${s.agent}:${s.key}`) ?? []), s]);
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    // 上位のスコープが勝つ。同じ管理設定の中では、後に合成されるファイル（mergeOrder が大きい）が勝つ
    const sorted = [...group].sort(
      (a, b) => SCOPE_PRECEDENCE[a.scope] - SCOPE_PRECEDENCE[b.scope] || managedRank(a) - managedRank(b) || (b.mergeOrder ?? 0) - (a.mergeOrder ?? 0),
    );
    const winner = sorted[0]!;
    for (const s of sorted.slice(1)) {
      s.status = 'overridden';
      s.statusNote = s.scope === winner.scope && s.managedSource === winner.managedSource ? mergedOverBy(winner) : overriddenBy(winner);
    }
  }
}

/** 管理設定の配布元の順位（サーバー配信 > MDM > ファイル）。配布元をまたぐキー（env など）は上位が勝つ */
function managedRank(s: PermissionSetting): number {
  return s.managedSource ? MANAGED_SOURCE_RANK[s.managedSource] : 0;
}

function mergedOverBy(winner: PermissionSetting): Text {
  const v = typeof winner.value === 'string' ? winner.value : winner.value.en;
  return tx(
    `管理設定の合成で、後から読まれる ${winner.source.file} の値（${v}）に置き換えられます`,
    `Replaced by the value in ${winner.source.file} (${v}), which is merged later in the managed settings`,
  );
}

function overriddenBy(winner: PermissionSetting): Text {
  const v = typeof winner.value === 'string' ? winner.value : winner.value.en;
  return tx(
    `優先度の高い ${winner.source.file} の値（${v}）で上書きされます`,
    `Overridden by the value in ${winner.source.file} (${v}), which has higher precedence`,
  );
}

/** disableBypassPermissionsMode / disableAutoMode が "disable" なら、そのモードは使えない */
function applyModeLocks(settings: PermissionSetting[]): void {
  const lock = (key: string) =>
    settings.find(
      (s) => s.agent === 'claude-code' && s.status === 'active' && s.scope !== 'cli' && (s.key === `permissions.${key}` || s.key === key) && s.value === 'disable',
    );
  // --restricted で起動すると、その起動では bypassPermissions が使えない
  for (const r of settings.filter((s) => s.scope === 'cli' && s.key === 'restricted' && s.status === 'active')) {
    for (const s of settings) {
      if (s.launchId === r.launchId && s.key === 'permissions.defaultMode' && s.value === 'bypassPermissions' && s.status === 'active') {
        s.status = 'ignored';
        s.statusNote = tx('同じ起動コマンドの --restricted により bypassPermissions は使えません', 'bypassPermissions is refused because the same launch uses --restricted');
      }
    }
  }
  const locks: Array<[string, PermissionSetting | undefined]> = [
    ['bypassPermissions', lock('disableBypassPermissionsMode')],
    ['auto', lock('disableAutoMode')],
  ];
  for (const [mode, by] of locks) {
    if (!by) continue;
    for (const s of settings) {
      if (s.key === 'permissions.defaultMode' && s.value === mode && s.status === 'active') {
        s.status = 'ignored';
        s.statusNote = tx(
          `${by.source.file} の ${by.key} により ${mode} モードは使えません`,
          `${mode} mode is disabled by ${by.key} in ${by.source.file}`,
        );
      }
    }
  }
}

/**
 * Codex CLI の requirements.toml（管理者の制約）で許されていない値は使われない（互換の値に置き換えられる）。
 * 起動オプションの値も対象になる。https://developers.openai.com/codex/enterprise/managed-configuration
 */
const CODEX_REQUIREMENTS: Record<string, string> = {
  sandbox_mode: 'requirements.allowed_sandbox_modes',
  approval_policy: 'requirements.allowed_approval_policies',
  approvals_reviewer: 'requirements.allowed_approvals_reviewers',
  web_search: 'requirements.allowed_web_search_modes',
};

function applyCodexRequirements(settings: PermissionSetting[]): void {
  for (const [key, reqKey] of Object.entries(CODEX_REQUIREMENTS)) {
    const req = settings.find((s) => s.agent === 'codex' && s.key === reqKey && s.status === 'active' && typeof s.value === 'string');
    if (!req || typeof req.value !== 'string') continue;
    const allowed = new Set(req.value.split(',').map((v) => v.trim()).filter(Boolean));
    for (const s of settings) {
      if (s.agent !== 'codex' || s.key !== key || s.status !== 'active' || typeof s.value !== 'string' || allowed.has(s.value)) continue;
      s.status = 'ignored';
      s.statusNote = tx(
        `${req.source.file} の ${reqKey.replace('requirements.', '')} で許されていないため、使われません（許された値に置き換えられます）`,
        `Not used, because ${reqKey.replace('requirements.', '')} in ${req.source.file} does not allow it (a permitted value is used instead)`,
      );
    }
  }
  // --yolo は sandbox_mode = danger-full-access かつ approval_policy = never に相当する
  const sandboxReq = settings.find((s) => s.agent === 'codex' && s.key === 'requirements.allowed_sandbox_modes' && s.status === 'active');
  if (sandboxReq && typeof sandboxReq.value === 'string' && !sandboxReq.value.split(',').map((v) => v.trim()).includes('danger-full-access')) {
    for (const s of settings) {
      if (s.agent === 'codex' && s.key === 'yolo' && s.status === 'active') {
        s.status = 'ignored';
        s.statusNote = tx(
          `${sandboxReq.source.file} の allowed_sandbox_modes で danger-full-access が許されていないため、サンドボックスは無効になりません`,
          `The sandbox is not turned off, because allowed_sandbox_modes in ${sandboxReq.source.file} does not allow danger-full-access`,
        );
      }
    }
  }
}

/** Gemini CLI: security.disableYoloMode / admin.secureModeEnabled が true なら、起動オプションの YOLO モードも使えない */
function applyGeminiYoloLock(settings: PermissionSetting[]): void {
  const lock = settings.find(
    (s) => s.agent === 'gemini' && s.status === 'active' && s.value === 'true' && (s.key === 'security.disableYoloMode' || (s.key === 'admin.secureModeEnabled' && s.scope === 'managed')),
  );
  if (!lock) return;
  for (const s of settings) {
    if (s.agent === 'gemini' && s.status === 'active' && ((s.key === 'approvalMode' && s.value === 'yolo') || s.key === 'yolo')) {
      s.status = 'ignored';
      s.statusNote = tx(`${lock.source.file} の ${lock.key} により YOLO モードは使えません`, `YOLO mode is disabled by ${lock.key} in ${lock.source.file}`);
    }
  }
}

/** 実際に効いている enableAllProjectMcpServers（MCP サーバーの承認状態の判定に使う） */
export function effectiveEnableAll(settings: PermissionSetting[]): { value: boolean; file: string } | undefined {
  const s = settings
    .filter((x) => x.agent === 'claude-code' && x.key === 'enableAllProjectMcpServers' && x.status === 'active')
    .sort((a, b) => SCOPE_PRECEDENCE[a.scope] - SCOPE_PRECEDENCE[b.scope] || managedRank(a) - managedRank(b) || (b.mergeOrder ?? 0) - (a.mergeOrder ?? 0))[0];
  return s ? { value: s.value === 'true', file: s.source.file } : undefined;
}
