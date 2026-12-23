import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { dockerfileProblems, trackedTools } from './dependency-gate.js';
import { effectiveDockerArgBeforeFinalRun } from '../setup/lib/dockerfile-version.js';

const root = process.cwd();
const dockerfile = fs.readFileSync(path.join(root, 'container/Dockerfile'), 'utf8');
const agentRunnerPackage = JSON.parse(
  fs.readFileSync(path.join(root, 'container/agent-runner/package.json'), 'utf8'),
) as { dependencies: Record<string, string> };

describe('provider version contracts', () => {
  it('test_claude_cli_agent_sdk_lockstep', () => {
    const cliVersion = effectiveDockerArgBeforeFinalRun(
      dockerfile,
      'CLAUDE_CODE_VERSION',
      '"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"',
    );
    expect(cliVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(agentRunnerPackage.dependencies['@anthropic-ai/claude-agent-sdk']).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('test_codex_pin_is_exact_and_consumed', () => {
    const pin = effectiveDockerArgBeforeFinalRun(dockerfile, 'CODEX_VERSION', '"@openai/codex@${CODEX_VERSION}"');
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(dockerfile).toContain('"@openai/codex@${CODEX_VERSION}"');

    const skill = fs.readFileSync(path.join(root, '.claude/skills/add-codex/SKILL.md'), 'utf8');
    expect(skill).toContain('verifyCodexInstall');
  });

  it('keeps the OpenCode CLI pinned to its client and rejects an unpinned install token', () => {
    const tools = trackedTools(fs.readFileSync(path.join(root, 'container/update-sources.json'), 'utf8'));
    const token = '"@opencode/cli@${OPENCODE2_VERSION}"';
    const version = effectiveDockerArgBeforeFinalRun(dockerfile, 'OPENCODE2_VERSION', token);
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(agentRunnerPackage.dependencies['@opencode/client']).toBe(version);
    expect(tools.find((t) => t.id === 'opencode2')).toMatchObject({
      arg: 'OPENCODE2_VERSION',
      source: { kind: 'npm', package: '@opencode/cli' },
    });
    expect(dockerfileProblems(dockerfile, dockerfile, tools)).toEqual([]);
    for (const wrong of ['@opencode/cli', '@opencode/cli@latest', '@opencode/cli@${CODEX_VERSION}']) {
      expect(dockerfileProblems(dockerfile, dockerfile.replace(token, wrong), tools)).toContainEqual(
        expect.stringContaining('installs @opencode/cli as'),
      );
    }
  });

  it.each([
    ['CLAUDE_CODE_VERSION', '2.1.250', '"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"'],
    ['CODEX_VERSION', '0.153.2', '"@openai/codex@${CODEX_VERSION}"'],
    ['OPENCODE2_VERSION', '2.5.1', '"@opencode/cli@${OPENCODE2_VERSION}"'],
  ])('uses the effective %s declaration before its final install', (name, version, consumingInstall) => {
    const overridden = `FROM node:22\nARG ${name}=${version}\nARG ${name}=latest\nRUN pnpm install -g ${consumingInstall}\n`;
    expect(effectiveDockerArgBeforeFinalRun(overridden, name, consumingInstall)).toBe('latest');

    const corrected = `FROM node:22\nARG ${name}=latest\nARG ${name}=${version}\nRUN pnpm install -g ${consumingInstall}\n`;
    expect(effectiveDockerArgBeforeFinalRun(corrected, name, consumingInstall)).toBe(version);
  });
});
