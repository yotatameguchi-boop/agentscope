/**
 * Claude Code プラグイン（.claude-plugin/）とスキル（skills/safety-check）の整合性。
 * スキルは npm の agentscope-audit を版を固定して実行するため、リリースのたびに版を合わせる必要がある
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/version.js';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
// Windows では改行が CRLF で取り出されることがある
const skill = read('skills/safety-check/SKILL.md').replace(/\r\n/g, '\n');
const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)?.[1] ?? '';
const fields = Object.fromEntries(
  frontmatter.split('\n').map((l) => {
    const i = l.indexOf(':');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }),
);

describe('Claude Code プラグインとスキル', () => {
  it('スキルが実行する agentscope-audit の版がパッケージの版と一致する', () => {
    const pinned = [...skill.matchAll(/agentscope-audit@([\w.-]+)/g)].map((m) => m[1]);
    expect(pinned.length).toBeGreaterThan(0);
    expect(new Set(pinned)).toEqual(new Set([VERSION]));
  });

  it('プラグインの版がパッケージの版と一致する', () => {
    expect(JSON.parse(read('.claude-plugin/plugin.json')).version).toBe(VERSION);
  });

  it('Agent Skills 標準のフィールドだけを使う（他のツールでも読めるように）', () => {
    const allowed = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);
    expect(Object.keys(fields).filter((k) => !allowed.has(k))).toEqual([]);
    expect(fields.name).toBe('safety-check');
    expect(fields.description!.length).toBeLessThan(1024);
    expect(fields.compatibility!.length).toBeLessThan(500);
  });

  it('確認なしで実行できるのは、版を固定した読み取り専用の scan だけ', () => {
    expect(fields['allowed-tools']).toBe(`Bash(npx -y agentscope-audit@${VERSION} scan *)`);
  });

  it('マーケットプレイスはこのリポジトリ自体をプラグインとして配る', () => {
    const m = JSON.parse(read('.claude-plugin/marketplace.json'));
    expect(m.plugins).toEqual([expect.objectContaining({ name: 'agentscope', source: './' })]);
    expect(JSON.parse(read('.claude-plugin/plugin.json')).name).toBe('agentscope');
  });

  it('許可なく設定を書き換えないよう指示している', () => {
    expect(skill).toMatch(/never change anything without permission/i);
    expect(skill).toMatch(/Only edit files after the user clearly says yes/);
  });
});
