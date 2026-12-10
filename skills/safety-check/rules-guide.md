# Plain-language guide to AgentScope findings

Use these explanations when talking to beginners. Adapt them to the user's language and situation. Each entry: what it means / what could happen / typical fix.

## R001: The AI can run almost any command without asking

- **Means:** A setting lets the AI run commands such as `bash`, `python3`, or `npm exec` (or every command) without asking first. These can run any program, so it is the same as giving the AI full control of the computer.
- **Could happen:** A mistake or a malicious instruction hidden in a web page or file makes the AI delete files, upload code, or install something harmful, and nobody is asked first.
- **Fix:** Replace the broad entry with specific commands, e.g. `Bash` → `Bash(npm run test *)`, `run_shell_command` → `run_shell_command(npm test)`. Common cause: clicking "always allow" many times.
- 日本語の言い方の例: 「AI が確認なしで、ほぼどんなコマンドでも実行できる状態です」

## R002: All tools of an MCP server run without asking

- **Means:** MCP servers are add-ons that give the AI extra tools (GitHub, databases, browsers…). This setting lets every tool of one or all servers run without asking.
- **Could happen:** The AI deletes a GitHub repository or changes a database without confirmation. New tools added to the server later are also auto-approved.
- **Fix:** Remove the "allow everything" entry (`*:*`, `mcp__server`, `trust: true`, `enableAllProjectMcpServers`) and allow only the specific tools needed.

## R003: Safety checks are turned off

- **Means:** A mode such as `bypassPermissions`, `--dangerously-skip-permissions`, YOLO mode, `danger-full-access`, or `approval_policy = "never"` makes the AI skip almost all confirmations or the sandbox.
- **Could happen:** Everything in R001 and R002, for every tool at once.
- **Fix:** Go back to the default mode. These modes are meant only for disposable environments such as containers. Tutorials often copy these flags without explaining the risk.

## R004: A password or API key is written in a settings file

- **Means:** A secret (API key, token, password) is written directly in a file.
- **Could happen:** If the file is pushed to GitHub or shared, someone else can use the key, and you may be billed or your accounts may be accessed.
- **Fix:** Move the value to an environment variable and keep only a reference like `${MY_API_KEY}` in the file. **Revoke and reissue the key** on the provider's site if the file was ever shared or committed.

## R005: The AI can read or change files far outside the project

- **Means:** The AI may edit any file, read your whole home folder, or change its own settings, SSH keys, or GitHub workflows without asking.
- **Could happen:** The AI changes its own permission settings, reads private keys, or edits files of other projects.
- **Fix:** Limit access to the project folder, e.g. `Edit` → `Edit(/src/**)`. Remove home-folder (`~`) or root (`/`) entries.

## R006: The AI can send data to any website without asking

- **Means:** Web access is allowed to any destination without asking.
- **Could happen:** Content the AI has read (including secrets) is sent to an outside site, for example because of instructions hidden in a web page.
- **Fix:** Allow only the specific domains needed, e.g. `WebFetch(domain:docs.example.com)`.

## R007: An environment variable weakens safety or changes where data is sent

- **Means:** A variable turns off a safety check or sends AI traffic to a different server.
- **Fix:** Remove the variable unless you know why it is set.

## R008: Company-managed settings are broken or unreadable

- **Means:** Settings deployed by an organization are not applied. Mostly relevant at work; suggest contacting the administrator.

## INFO findings (I001–I006)

These are not problems by themselves. They say what AgentScope could not check (for example, what MCP server tools actually do, or commands that run automatically such as hooks). Mention them briefly only if relevant.

## Settings that are "not in effect"

If a finding has `effectNote`, the setting is written but currently ignored or overridden. Say it is not active now, but could become active if other settings change, so cleaning it up is still a good idea.
