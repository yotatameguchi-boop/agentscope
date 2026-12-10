import { Command, Option } from 'commander';
import { z } from 'zod';
import { detectLang, LANGS, type Lang } from './i18n.js';
import { renderJson } from './report/json.js';
import { renderMarkdown } from './report/markdown.js';
import { renderSarif } from './report/sarif.js';
import { renderTerminal } from './report/terminal.js';
import { localizeResult, scan } from './scan.js';
import { RISK_ORDER, type AgentId, type LocalizedScanResult, type RiskLevel } from './types.js';
import { VERSION } from './version.js';

const AGENT_MAP: Record<'claude' | 'cursor' | 'codex' | 'gemini' | 'all', AgentId[]> = {
  claude: ['claude-code'],
  cursor: ['cursor'],
  codex: ['codex'],
  gemini: ['gemini'],
  all: ['claude-code', 'cursor', 'codex', 'gemini'],
};

const ScanCliOptions = z.object({
  agent: z.enum(['claude', 'cursor', 'codex', 'gemini', 'all']),
  format: z.enum(['text', 'json', 'sarif', 'markdown']),
  failOn: z.enum(['high', 'medium', 'low', 'info', 'none']),
  ignoreFile: z.union([z.string(), z.literal(false)]).optional(),
  includeGlobal: z.boolean(),
  color: z.boolean(),
  lang: z.enum(LANGS).optional(),
  launch: z.array(z.string()),
  launchFiles: z.boolean(),
  includeEnv: z.boolean(),
});

const HELP = {
  ja: {
    program:
      'AIエージェント（Claude Code / Cursor / Codex CLI / Gemini CLI）の権限設定を静的に分析し、リスクを表示します。\n設定ファイルは読み取るだけで、変更・実行・外部送信は行いません。',
    version: 'バージョンを表示する',
    help: 'ヘルプを表示する',
    helpCommand: 'コマンドのヘルプを表示する',
    scan: '設定ファイルを分析する',
    dir: '分析するディレクトリ',
    agent: '対象エージェント',
    format: '出力形式',
    global: 'ユーザー単位の設定（~/.claude, ~/.claude.json の MCP 設定, ~/.cursor, ~/.codex, ~/.gemini）と組織の管理設定も分析する',
    noColor: '色を付けずに表示する',
    lang: '表示言語（既定: 環境の言語設定から判定）',
    launch: '起動コマンドを文字列で渡して、起動時のオプションも分析する（実行はしない。複数指定可）',
    noLaunchFiles: 'package.json の scripts などから起動コマンド・環境変数を探さない',
    includeEnv: '実行中のシェルの環境変数も分析する（権限・安全性に関わるものだけ。秘密情報の値は表示しない）',
    failOn: '指定した重要度以上の検出があれば終了コード 1 で終える（CI 向け。除外した検出は数えない）',
    ignoreFile: '除外リストのファイル（既定: 対象ディレクトリの .agentscope-ignore.json があれば使う）',
    noIgnoreFile: '除外リストを使わない',
  },
  en: {
    program:
      'Statically analyzes the permission settings of AI agents (Claude Code / Cursor / Codex CLI / Gemini CLI) and reports risks.\nConfiguration files are only read: nothing is modified, executed, or sent anywhere.',
    version: 'show the version',
    help: 'show help',
    helpCommand: 'show help for a command',
    scan: 'analyze configuration files',
    dir: 'directory to analyze',
    agent: 'agent to analyze',
    format: 'output format',
    global: 'also analyze user-level settings (~/.claude, MCP settings in ~/.claude.json, ~/.cursor, ~/.codex, ~/.gemini) and organization-managed settings',
    noColor: 'disable colors',
    lang: 'output language (default: detected from the environment locale)',
    launch: 'also analyze launch options by passing a launch command as a string (never executed; repeatable)',
    noLaunchFiles: 'do not look for launch commands and environment variables in package.json scripts and similar files',
    includeEnv: 'also analyze environment variables of the current shell (only security-related ones; secret values are never shown)',
    failOn: 'exit with code 1 if there is a finding at or above this level (for CI; suppressed findings are not counted)',
    ignoreFile: 'ignore file to use (default: .agentscope-ignore.json in the target directory, if present)',
    noIgnoreFile: 'do not use an ignore file',
  },
} satisfies Record<Lang, Record<string, string>>;

export interface ProgramIO {
  write: (s: string) => void;
  isTTY: boolean;
  /** 終了コードを設定する（--fail-on で検出があったとき 1） */
  setExitCode?: (code: number) => void;
}

const defaultIO: ProgramIO = {
  write: (s) => void process.stdout.write(s),
  isTTY: process.stdout.isTTY === true,
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

/** 終了コード: 指定した重要度以上の検出があった（--fail-on） */
export const EXIT_FINDINGS = 1;

/** --fail-on の閾値以上の検出（除外したものは含まない）があるか */
export function exceedsThreshold(result: Pick<LocalizedScanResult, 'findings'>, failOn: 'high' | 'medium' | 'low' | 'info' | 'none'): boolean {
  if (failOn === 'none') return false;
  const limit = RISK_ORDER[failOn.toUpperCase() as RiskLevel];
  return result.findings.some((f) => RISK_ORDER[f.level] <= limit);
}

/**
 * ヘルプ文も選んだ言語で出すため、コマンド定義より前に argv から --lang を拾う。
 * 指定がなければ環境変数のロケールから判定する。
 */
export function pickLang(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Lang {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const v = a.startsWith('--lang=') ? a.slice('--lang='.length) : a === '--lang' ? argv[i + 1] : undefined;
    if (v === 'ja' || v === 'en') return v;
  }
  return detectLang(env);
}

export function buildProgram(io: ProgramIO = defaultIO, lang: Lang = detectLang()): Command {
  const t = HELP[lang];
  const langOption = () => new Option('--lang <lang>', t.lang).choices([...LANGS]);
  const program = new Command();
  program
    .name('agentscope')
    .description(t.program)
    .version(VERSION, '-v, --version', t.version)
    .helpOption('-h, --help', t.help)
    .helpCommand('help [command]', t.helpCommand)
    .addOption(langOption())
    .showHelpAfterError();

  program
    .command('scan')
    .description(t.scan)
    .argument('[dir]', t.dir, '.')
    .addOption(new Option('-a, --agent <agent>', t.agent).choices(['claude', 'cursor', 'codex', 'gemini', 'all']).default('all'))
    .addOption(new Option('-f, --format <format>', t.format).choices(['text', 'json', 'sarif', 'markdown']).default('text'))
    .addOption(new Option('--fail-on <level>', t.failOn).choices(['high', 'medium', 'low', 'info', 'none']).default('none'))
    .option('--ignore-file <path>', t.ignoreFile)
    .option('--no-ignore-file', t.noIgnoreFile)
    .option('-g, --include-global', t.global, false)
    .option('--launch <command>', t.launch, (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option('--no-launch-files', t.noLaunchFiles)
    .option('-e, --include-env', t.includeEnv, false)
    .option('--no-color', t.noColor)
    .addOption(langOption())
    .helpOption('-h, --help', t.help)
    .action(async (dir: string, raw: unknown) => {
      const opts = ScanCliOptions.parse(raw);
      const outLang = opts.lang ?? (program.opts().lang as Lang | undefined) ?? lang;
      const result = localizeResult(
        await scan({
          root: dir,
          agents: AGENT_MAP[opts.agent],
          includeGlobal: opts.includeGlobal,
          launch: opts.launch,
          launchFiles: opts.launchFiles,
          env: opts.includeEnv,
          ignoreFile: opts.ignoreFile,
        }),
        outLang,
      );
      if (opts.format === 'json') {
        io.write(renderJson(result));
      } else if (opts.format === 'sarif') {
        io.write(renderSarif(result));
      } else if (opts.format === 'markdown') {
        io.write(renderMarkdown(result));
      } else {
        const color = opts.color && io.isTTY && !process.env.NO_COLOR;
        io.write(renderTerminal(result, { color }));
      }
      if (exceedsThreshold(result, opts.failOn)) io.setExitCode?.(EXIT_FINDINGS);
    });

  return program;
}
