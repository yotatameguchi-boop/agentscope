# Changelog

## Unreleased

### Added

- Claude Code plugin (`.claude-plugin/`) with the `safety-check` skill: ask Claude Code "is my setup safe?" and it runs the published CLI (version pinned, read-only) and explains the result in plain language, offering fixes that are applied only with your consent. Install with `claude plugin marketplace add yotatameguchi-boop/agentscope` and `claude plugin install agentscope@agentscope`

### Changed

- Removed the outdated "in v0.1" wording from "not analyzed" messages

## 0.3.0 (2026-12-10)

### Added

- Gemini CLI support (`--agent gemini`): `.gemini/settings.json`, and with `-g` `~/.gemini/settings.json`, `~/.gemini/policies/*.toml`, `~/.gemini/trustedFolders.json`, and the system `settings.json` / `policies/`. Project policies are read but marked `ignored` (not applied by Gemini CLI). Launch options of `gemini` (`--yolo`, `--approval-mode`, `--skip-trust`, `--allowed-tools`, `--include-directories` …) and the `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_GEMINI_BASE_URL` / `GEMINI_CLI_TRUST_WORKSPACE` / `GEMINI_CLI_HOME` environment variables. New info check I006
- I003 also reports Codex CLI `notify`

## 0.2.0 (2026-12-10)

### Added

- Codex CLI support (`--agent codex`): `.codex/config.toml`, `.codex/rules/*.rules` (`prefix_rule`), and with `-g` `~/.codex/config.toml`, `~/.codex/rules/*.rules`, `/etc/codex/requirements.toml`. Launch options of `codex` (`--yolo`, `-s`, `-a`, `--add-dir`, `-c` …) and the `CODEX_API_KEY` / `CODEX_ACCESS_TOKEN` / `CODEX_HOME` / `CODEX_CA_CERTIFICATE` environment variables. New info check I005
- `--fail-on <high|medium|low|info|none>`: exit with code `1` when there is a finding at or above the level (for CI)
- `--format sarif`: SARIF 2.1.0 output for GitHub code scanning, with line numbers and fingerprints
- `--format markdown`: Markdown tables for GitHub job summaries and comments
- Ignore file (`.agentscope-ignore.json`, `--ignore-file`, `--no-ignore-file`). Suppressed findings are still listed with their reasons
- Line numbers on findings in JSON(C) config files
- GitHub Action (`action.yml`)
- Published to npm as `agentscope-audit` (the command name stays `agentscope`)

### Changed (official documentation re-checked on 2026-12-10)

- Claude Code: `defaultMode: "manual"` is treated as `default`; `permissions.blockWritesOutsideWorkingDirectories` and `permissions.denyInsteadOfPrompting` are recognized; scope restrictions for `denyInsteadOfPrompting`, `sandbox.excludedCommands`, and managed-only keys; new auto-executed keys (`gcpAuthRefresh`, `customHeadersHelper`, `processWrapper`, `policyHelper`, `sshHostCommands`); new tools (`Cd`, `Monitor`, `EndConversation`); many settings unrelated to permissions are no longer listed as unparsed
- Claude Code environment variables: `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS`, `CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT`, `CLAUDE_ENV_FILE`, `CLAUDE_CODE_SHELL_PREFIX`, new provider base URLs, `MCP_CLIENT_SECRET`, and others
- Cursor: the documentation URLs now redirect to docs.grok.com (Grok Build). `permissions.json` and `mcp.json` are still documented; `cli.json` / `cli-config.json` could not be found, so I002 now says they are analyzed per the October 2026 specification
- Cursor `mcp.json`: paths starting with predefined variables such as `${workspaceFolder}` are not treated as credentials

### Breaking

- The JSON output has new fields: `suppressed`, `ignoreFile`, `summary.suppressed`, and `findings[].line`
- A `.agentscope-ignore.json` in the target directory is now read by default (use `--no-ignore-file` to disable)

## 0.1.0 (2026-10-13)

- First release: static analysis of Claude Code and Cursor permission settings, MCP servers, launch options, environment variables, and organization-managed settings (R001–R008, I001–I004)
