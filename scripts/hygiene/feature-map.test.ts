import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { containerSkills, featureMapFindings, registeredTools } from './feature-map.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
let root: string;

function put(rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function tool(name: string): string {
  return `export const t = {\n  tool: {\n    name: '${name}',\n    description: 'x',\n  },\n};\n`;
}

function entry(feature: string, rank: number, tools: string[], skills: string[] = []): string {
  return [
    '---',
    `feature: ${feature}`,
    `rank: ${rank}`,
    `mcp_tools: [${tools.join(', ')}]`,
    `skills: [${skills.join(', ')}]`,
    '---',
    '',
    '**Triggered by:** a. **Success looks like:** b. **Observe it:** c. **Verify:** d.',
    '',
  ].join('\n');
}

function ledger(tools: string[], skills: string[], max = { mcp_tools: tools.length, skills: skills.length }): void {
  put('docs/feature-map/unmapped.json', JSON.stringify({ max, mcp_tools: tools, skills }));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-map-'));
  put('container/agent-runner/src/mcp-tools/core.ts', tool('send_message') + tool('send_file'));
  put('container/agent-runner/src/mcp-tools/core.test.ts', tool('only_in_a_test'));
  put('container/skills/welcome/SKILL.md', '---\nname: welcome\n---\n');
  put('docs/feature-map/README.md', '# map\n');
  put('docs/feature-map/chat-reply.md', entry('chat-reply', 1, ['send_message'], ['welcome']));
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('feature-map hygiene check', () => {
  it('passes when every tool and skill is mapped or in the ledger, and ignores test files', () => {
    ledger(['send_file'], []);
    expect(featureMapFindings(root)).toEqual([]);
    expect(registeredTools(root)).toEqual(new Set(['send_message', 'send_file']));
  });

  it('flags a newly registered tool and a new skill that nothing names', () => {
    ledger(['send_file'], []);
    put('container/agent-runner/src/mcp-tools/wait.ts', tool('wait'));
    put('container/skills/voice/SKILL.md', '---\nname: voice\n---\n');
    expect(featureMapFindings(root).map((f) => [f.kind, f.location])).toEqual([
      ['unmapped', 'wait'],
      ['unmapped', 'voice'],
    ]);
  });

  it('keeps the ledger shrink-only: a mapped or vanished name, or growth past max, is a finding', () => {
    put('container/agent-runner/src/mcp-tools/wait.ts', tool('wait'));
    ledger(['send_file', 'send_message', 'gone_tool', 'wait'], [], { mcp_tools: 3, skills: 0 });
    expect(featureMapFindings(root).map((f) => [f.kind, f.message])).toEqual([
      ['ledger-stale', '"send_message" is mapped now: remove it from mcp_tools'],
      ['ledger-stale', '"gone_tool" no longer exists: remove it from mcp_tools'],
      ['ledger-grew', 'mcp_tools lists 4, over its max of 3: the ledger only shrinks'],
    ]);
  });

  it('flags an entry naming a tool that does not exist, a missing section, or a rank gap', () => {
    ledger(['send_file'], []);
    put('docs/feature-map/wait-wake.md', entry('wait-wake', 3, ['wiat']).replace('**Verify:** d.', ''));
    expect(featureMapFindings(root).map((f) => [f.kind, f.location])).toEqual([
      ['unknown-name', 'docs/feature-map/wait-wake.md'],
      ['missing-section', 'docs/feature-map/wait-wake.md'],
      ['rank', 'docs/feature-map'],
    ]);
  });

  it('fails a tree that has tools but lost its map, and checks nothing in a tree with neither', () => {
    fs.rmSync(path.join(root, 'docs'), { recursive: true });
    expect(featureMapFindings(root).map((f) => f.kind)).toEqual(['no-map']);
    fs.rmSync(path.join(root, 'container'), { recursive: true });
    expect(featureMapFindings(root)).toEqual([]);
  });

  it('reads the real runner registrations and skills, and the committed map is clean', () => {
    expect(registeredTools(REPO_ROOT)).toContain('send_message');
    expect(containerSkills(REPO_ROOT)).toContain('onecli-gateway');
    expect(featureMapFindings(REPO_ROOT)).toEqual([]);
  });
});
