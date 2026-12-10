import { tx } from '../i18n.js';
import type { Finding } from '../types.js';
import { finding, type SecurityRule } from './types.js';

const rule = { id: 'R003', title: tx('権限チェックを大幅に緩和する設定', 'Permission checks are significantly relaxed') };

// project / local の設定ファイルからは bypassPermissions と auto が効かない（Claude Code v2.1.257 以降）
const PROJECT_MODE_NOTE = tx(
  'なお Claude Code v2.1.257 以降、この値はプロジェクト・ローカル設定からは適用されませんが、それ以前のバージョンでは有効です。',
  'Since Claude Code v2.1.257 this value is not applied from project or local settings, but it takes effect in earlier versions.',
);

/** Cursor（agent）の起動オプション。https://cursor.com/docs/cli/reference/parameters */
function cursorLaunchFinding(key: string, value: string): Pick<Finding, 'level' | 'reason' | 'recommendation'> | undefined {
  if (key === 'force' && value === 'true') {
    return {
      level: 'HIGH',
      reason: tx(
        '起動オプション --force（--yolo）により、明示的に拒否されたもの以外のコマンドが承認なしで実行されます。',
        'The --force (--yolo) launch option runs every command without approval unless it is explicitly denied.',
      ),
      recommendation: tx(
        '--force を外し、必要なコマンドだけを cli.json の permissions.allow に入れてください。',
        'Remove --force and allow only the commands you need in permissions.allow of cli.json.',
      ),
    };
  }
  if (key === 'sandbox' && value === 'disabled') {
    return {
      level: 'LOW',
      reason: tx('起動オプション --sandbox disabled により、サンドボックスなしで実行されます。', 'The --sandbox disabled launch option runs without a sandbox.'),
      recommendation: tx('理由がなければ --sandbox enabled にしてください。', 'Use --sandbox enabled unless you have a reason not to.'),
    };
  }
  if (key === 'trust' && value === 'true') {
    return {
      level: 'LOW',
      reason: tx(
        '起動オプション --trust により、ワークスペースを確認なしで信頼します（ヘッドレス実行時）。',
        'The --trust launch option trusts the workspace without asking (in headless runs).',
      ),
      recommendation: tx('信頼できるリポジトリでだけ使ってください。', 'Use it only with repositories you trust.'),
    };
  }
  return undefined;
}

/** Codex CLI のサンドボックス・承認の設定。https://developers.openai.com/codex/agent-approvals-security */
function codexFinding(key: string, value: string): Pick<Finding, 'level' | 'reason' | 'recommendation'> | undefined {
  if ((key === 'sandbox_mode' && value === 'danger-full-access') || (key === 'default_permissions' && value === ':danger-full-access')) {
    return {
      level: 'HIGH',
      reason: tx(
        'サンドボックスが無効（danger-full-access）で、コマンドがファイルシステム全体と通信に制限なくアクセスできます',
        'The sandbox is off (danger-full-access), so commands have unrestricted access to the whole filesystem and the network',
      ),
      recommendation: tx(
        'sandbox_mode は workspace-write にし、danger-full-access はコンテナや VM など外側で隔離された環境でのみ使ってください。',
        'Use workspace-write for sandbox_mode, and use danger-full-access only in environments isolated from the outside, such as containers or VMs.',
      ),
    };
  }
  if (key === 'yolo' && value === 'true') {
    return {
      level: 'HIGH',
      reason: tx(
        '起動オプション --dangerously-bypass-approvals-and-sandbox（--yolo）により、承認もサンドボックスもなしでコマンドが実行されます',
        'The --dangerously-bypass-approvals-and-sandbox (--yolo) launch option runs commands with no approvals and no sandbox',
      ),
      recommendation: tx(
        'このオプションは外側で隔離された環境でのみ使い、通常は --sandbox workspace-write を使ってください。',
        'Use this option only in an externally isolated environment; normally use --sandbox workspace-write.',
      ),
    };
  }
  if (key === 'approval_policy' && value === 'never') {
    return {
      level: 'MEDIUM',
      reason: tx(
        '承認の方針が never で、サンドボックスの外に出る操作も含めて承認を求めません（失敗はそのままモデルに返されます）',
        'The approval policy is never, so Codex never asks for approval, including for actions that would leave the sandbox',
      ),
      recommendation: tx(
        '対話的に使う場合は on-request にしてください。never は CI など、サンドボックスで十分に制限した環境で使ってください。',
        'Use on-request for interactive use. Use never only where the sandbox is restrictive enough, such as CI.',
      ),
    };
  }
  if (key === 'approvals_reviewer' && value === 'auto_review') {
    return {
      level: 'LOW',
      reason: tx('承認の判断を人ではなく自動レビューに任せています', 'Approval decisions are left to automatic review instead of a human'),
      recommendation: tx('自動レビューに任せたくない操作は、.rules の prefix_rule で "prompt" か "forbidden" にしてください。', 'Use prefix_rule with "prompt" or "forbidden" in a .rules file for operations you do not want left to automatic review.'),
    };
  }
  if (key === 'shell_environment_policy.ignore_default_excludes' && value === 'false') {
    return {
      level: 'LOW',
      reason: tx(
        '名前に KEY / SECRET / TOKEN を含む環境変数も、Codex が実行するコマンドに渡されます',
        'Environment variables whose names contain KEY / SECRET / TOKEN are also passed to commands Codex runs',
      ),
      recommendation: tx('理由がなければ ignore_default_excludes を既定（true）に戻してください。', 'Set ignore_default_excludes back to the default (true) unless you have a reason not to.'),
    };
  }
  return undefined;
}

/** Gemini CLI の承認モード・信頼フォルダ。docs/reference/configuration.md , docs/cli/trusted-folders.md */
function geminiFinding(key: string, value: string, scope: string): Pick<Finding, 'level' | 'reason' | 'recommendation'> | undefined {
  if ((key === 'approvalMode' && value === 'yolo') || (key === 'yolo' && value === 'true')) {
    return {
      level: 'HIGH',
      reason: tx('YOLO モードで起動し、すべてのツール呼び出しが確認なしで実行されます', 'Launches in YOLO mode, so every tool call runs without confirmation'),
      recommendation: tx(
        'YOLO モードはコンテナなど外側で隔離された環境でのみ使い、通常は --approval-mode default を使ってください。security.disableYoloMode で禁止することもできます。',
        'Use YOLO mode only in externally isolated environments such as containers; normally use --approval-mode default. You can also forbid it with security.disableYoloMode.',
      ),
    };
  }
  if ((key === 'general.defaultApprovalMode' || key === 'approvalMode') && value === 'auto_edit') {
    return {
      level: 'LOW',
      reason: tx('承認モードが auto_edit で、ファイルを編集するツールが確認なしで実行されます', 'The approval mode is auto_edit, so file-editing tools run without confirmation'),
      recommendation: tx('編集を確認したい場合は default にしてください。', 'Use default if you want to review edits.'),
    };
  }
  if (key === 'security.folderTrust.enabled' && value === 'false' && scope !== 'project') {
    return {
      level: 'MEDIUM',
      reason: tx(
        'フォルダの信頼の確認が無効で、どのプロジェクトでも .gemini/settings.json・.env・MCP サーバーが確認なしで読み込まれます',
        'Folder trust is disabled, so .gemini/settings.json, .env files, and MCP servers of any project are loaded without asking',
      ),
      recommendation: tx('security.folderTrust.enabled を true（既定）に戻してください。', 'Set security.folderTrust.enabled back to true (the default).'),
    };
  }
  if (key === 'skipTrust' && value === 'true') {
    return {
      level: 'LOW',
      reason: tx(
        '--skip-trust（または GEMINI_CLI_TRUST_WORKSPACE=true）により、このフォルダを確認なしで信頼し、プロジェクトの設定と MCP サーバーを読み込みます',
        '--skip-trust (or GEMINI_CLI_TRUST_WORKSPACE=true) trusts this folder without asking, loading project settings and MCP servers',
      ),
      recommendation: tx('CI などで使う場合は、リポジトリの .gemini/ の内容も確認してください。', 'When using it in CI, also review the .gemini/ contents of the repository.'),
    };
  }
  return undefined;
}

export const r003: SecurityRule = {
  ...rule,
  description: tx(
    '権限確認を省略するモードや、その確認ダイアログを省略する設定を検出します。',
    'Detects modes that skip permission prompts and settings that skip the confirmation for such modes.',
  ),
  check(ctx) {
    const out: Finding[] = [];
    for (const s of ctx.settings) {
      if (typeof s.value !== 'string') continue;
      const base = { agent: s.agent, file: s.source.file, pointer: s.source.pointer, evidence: `${s.key}: ${s.value}` };
      if (s.agent === 'cursor') {
        const f = cursorLaunchFinding(s.key, s.value);
        if (f) out.push(finding(rule, { ...base, ...f }));
        continue;
      }
      if (s.agent === 'gemini') {
        const f = geminiFinding(s.key, s.value, s.scope);
        if (f) out.push(finding(rule, { ...base, ...f }));
        continue;
      }
      if (s.agent === 'codex') {
        const f = codexFinding(s.key, s.value);
        if (f) out.push(finding(rule, { ...base, ...f }));
        continue;
      }
      const projectScoped = s.scope === 'project' || s.scope === 'project-local';
      const note = projectScoped ? PROJECT_MODE_NOTE : tx('', '');

      if (s.key === 'permissions.defaultMode') {
        if (s.value === 'bypassPermissions') {
          out.push(finding(rule, {
            ...base,
            level: projectScoped ? 'MEDIUM' : 'HIGH',
            reason: tx(
              `既定の権限モードが bypassPermissions で、ほぼすべての権限確認が省略されます。${note.ja}`,
              `The default permission mode is bypassPermissions, which skips almost every permission prompt.${note.en ? ' ' + note.en : ''}`,
            ),
            recommendation: tx(
              '既定モードは default（Manual）にし、bypassPermissions はコンテナや VM など隔離環境でのみ一時的に使ってください。',
              'Use default (Manual) as the default mode, and use bypassPermissions only temporarily in isolated environments such as containers or VMs.',
            ),
          }));
        } else if (s.value === 'auto') {
          out.push(finding(rule, {
            ...base,
            level: 'LOW',
            reason: tx(
              `既定の権限モードが auto で、人による確認の代わりに分類器が実行可否を判断します。${note.ja}`,
              `The default permission mode is auto, so a classifier decides instead of a human.${note.en ? ' ' + note.en : ''}`,
            ),
            recommendation: tx(
              '分類器の判断に任せたくない操作は ask または deny ルールに入れてください。',
              'Put operations you do not want left to the classifier in ask or deny rules.',
            ),
          }));
        } else if (s.value === 'acceptEdits') {
          out.push(finding(rule, {
            ...base,
            level: 'LOW',
            reason: tx(
              '既定の権限モードが acceptEdits で、作業ディレクトリ内のファイル編集と一部のファイル操作コマンドが確認なしで実行されます。',
              'The default permission mode is acceptEdits, so file edits and some filesystem commands in the working directory run without confirmation.',
            ),
            recommendation: tx('編集を確認したい場合は既定モードを default にしてください。', 'Set the default mode to default if you want to review edits.'),
          }));
        }
      }

      if (s.key === 'skipDangerousModePermissionPrompt' && s.value === 'true') {
        out.push(finding(rule, {
          ...base,
          level: 'MEDIUM',
          reason: tx('bypassPermissions モードに入る前の確認ダイアログが表示されません。', 'The confirmation dialog before entering bypassPermissions mode is not shown.'),
          recommendation: tx(
            'skipDangerousModePermissionPrompt を削除し、危険なモードへの切り替え時に確認が出るようにしてください。',
            'Remove skipDangerousModePermissionPrompt so that switching to a dangerous mode asks for confirmation.',
          ),
        }));
      }

      if (s.key === 'allowDangerouslySkipPermissions' && s.value === 'true') {
        out.push(finding(rule, {
          ...base,
          level: 'LOW',
          reason: tx(
            '起動オプション --allow-dangerously-skip-permissions により、セッション中に bypassPermissions モードへ切り替えられます。',
            'The --allow-dangerously-skip-permissions launch option lets the session switch to bypassPermissions mode.',
          ),
          recommendation: tx('必要がなければ、このオプションを起動コマンドから外してください。', 'Remove this option from the launch command unless you need it.'),
        }));
      }

      if (s.key === 'sandbox.filesystem.disabled' && s.value === 'true') {
        out.push(finding(rule, {
          ...base,
          level: 'LOW',
          reason: tx(
            'サンドボックスのファイルシステム隔離が無効になっています（ネットワーク隔離のみ有効）。',
            'Filesystem isolation of the sandbox is disabled (only network isolation is active).',
          ),
          recommendation: tx(
            'ファイルシステム隔離が必要ない理由がなければ、この設定を削除してください。',
            'Remove this setting unless you have a reason not to isolate the filesystem.',
          ),
        }));
      }
    }
    return out;
  },
};
