---
name: safety-check
description: Checks whether this project's AI coding agent settings (Claude Code, Cursor, Codex CLI, Gemini CLI) are safe, using the read-only AgentScope CLI, and explains the results in plain language for beginners. Use when the user asks things like "is my setup safe?", "check my AI settings", "安全チェックして", "この設定って大丈夫？", or "権限を確認して".
license: Apache-2.0
compatibility: Requires Node.js 22.12 or later (for npx). Network access to the npm registry is needed the first time to download agentscope-audit.
allowed-tools: Bash(npx -y agentscope-audit@0.3.0 scan *)
---

# AI agent safety check (AgentScope)

You help a person who may be new to programming ("vibe coding") understand whether their AI coding agent can do dangerous things without asking. Explain in **the language the user is writing in**. Avoid jargon; when a technical word is unavoidable, explain it in a few words.

## Step 1: Run the check

Run this from the project root (the folder the user is working in):

```bash
npx -y agentscope-audit@0.3.0 scan . -g --format json --lang ja
```

- Use `--lang en` instead of `--lang ja` if the user writes in English.
- `-g` also reads the user's own settings (`~/.claude`, `~/.cursor`, `~/.codex`, `~/.gemini`). It only reads fixed files; it never scans the whole home folder.
- AgentScope is read-only: it never changes files, never starts the AI agent or MCP servers, never sends results anywhere, and masks API keys as `[REDACTED]`. Tell the user this if they seem worried.
- If `npx` is not found, Node.js is not installed. Tell the user to install the LTS version from https://nodejs.org/ and try again. Do not install it for them.
- If the command fails for another reason, show the error message briefly and stop.

The JSON has `summary.findings` (counts by level) and `findings[]`, each with `level` (HIGH / MEDIUM / LOW / INFO), `ruleId`, `title`, `reason`, `file`, `line`, `evidence`, and `recommendation`. Findings with `effectNote` are settings that are currently not in effect.

## Step 2: Explain the result

Use this structure. Keep it short: a beginner should be able to read it in one minute.

1. **Overall verdict** in one line:
   - Any HIGH → "⚠️ 危険な設定があります" / "⚠️ Dangerous settings found"
   - Only MEDIUM → "🟡 注意が必要な設定があります" / "🟡 Some settings need attention"
   - Only LOW / INFO, or nothing → "✅ 大きな問題は見つかりませんでした" / "✅ No major problems found"
2. **Up to 3 most important findings** (HIGH first, then MEDIUM). Merge findings that have the same cause. For each:
   - **What it means**, in everyday words (see [rules-guide.md](rules-guide.md)).
   - **What could happen**, with one concrete example.
   - **How to fix it**: name the file and line (`file:line`), and show the exact change (before → after). Prefer the smallest change.
3. If there are more findings, say how many and offer to explain the rest.
4. End with one sentence: no findings does not mean completely safe; it only checks what is written in settings files.

Do not show raw rule IDs (like R001) unless the user asks. Do not paste the whole JSON.

## Step 3: Offer to fix, but never change anything without permission

- Ask: "直しましょうか？" / "Shall I fix these?" and list exactly which files and lines you would change.
- Only edit files after the user clearly says yes. Change only what they agreed to.
- After fixing, run the Step 1 command again and show the new verdict.
- If an API key or password was found written in a file (`R004`), the fix is not only deleting it: tell the user to **revoke and reissue the key** on the provider's website, because it may already have been copied (for example, if the file was pushed to GitHub). Never print the key itself.
- Some settings are in the user's own settings (paths starting with `~/`). Explain that changing them affects every project.

## Rules

- Never weaken safety settings to make findings disappear (for example, by adding an ignore file) unless the user explicitly asks and understands why.
- Never run the commands, hooks, or MCP servers that appear in the settings.
- If the user asks something AgentScope cannot check (for example, what an MCP server actually does), say so honestly.
