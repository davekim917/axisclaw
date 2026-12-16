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

  it('keeps both OpenCode installs separately tracked and rejects unpinned or crossed install tokens', () => {
    const tools = trackedTools(fs.readFileSync(path.join(root, 'container/update-sources.json'), 'utf8'));
    for (const [id, pkg, arg, sdk] of [
      ['opencode', 'opencode-ai', 'OPENCODE_VERSION', '@opencode-ai/sdk'],
      ['opencode2', '@opencode/cli', 'OPENCODE2_VERSION', '@opencode/client'],
    ]) {
      const token = '"' + pkg + '@${' + arg + '}"';
      const version = effectiveDockerArgBeforeFinalRun(dockerfile, arg, token);
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(agentRunnerPackage.dependencies[sdk]).toBe(version);
      expect(tools.find((t) => t.id === id)).toMatchObject({ arg, source: { kind: 'npm', package: pkg } });
      expect(dockerfileProblems(dockerfile, dockerfile, tools)).toEqual([]);
      for (const wrong of [
        pkg,
        pkg + '@latest',
        pkg + '@${' + (id === 'opencode' ? 'OPENCODE2_VERSION' : 'OPENCODE_VERSION') + '}',
      ]) {
        expect(dockerfileProblems(dockerfile, dockerfile.replace(token, wrong), tools)).toContainEqual(
          expect.stringContaining('installs ' + pkg + ' as'),
        );
      }
    }
  });

  it('test_opencode_all_operational_pins_match', () => {
    const pin = effectiveDockerArgBeforeFinalRun(dockerfile, 'OPENCODE_VERSION', '"opencode-ai@${OPENCODE_VERSION}"');
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(agentRunnerPackage.dependencies['@opencode-ai/sdk']).toBe(pin);

    const capture = fs.readFileSync(
      path.join(root, 'container/agent-runner/src/providers/opencode-tool-enumeration.test.ts'),
      'utf8',
    );
    expect(capture).toMatch(new RegExp(`OPENCODE_CAPTURED_VERSION = '${pin}'`));

    const addSkill = fs.readFileSync(path.join(root, '.claude/skills/add-opencode/SKILL.md'), 'utf8');
    const cloneSkill = fs.readFileSync(path.join(root, '.claude/skills/clone-as-opencode/SKILL.md'), 'utf8');
    expect(addSkill).not.toMatch(/(?:mapfile|sed -nE)/);
    expect(addSkill).toContain('OPENCODE_VERSION="$(pnpm exec tsx -e');
    expect(addSkill).toContain('effectiveDockerArgBeforeFinalRun');
    expect(addSkill).toContain('./setup/lib/dockerfile-version.ts');
    expect(addSkill).toContain('replace any\nexisting `ARG OPENCODE_VERSION=...` declaration');
    expect(addSkill).toContain('@opencode-ai/sdk@"${OPENCODE_VERSION}"');
    expect(addSkill).toContain(`ARG OPENCODE_VERSION=${pin}`);
    expect(addSkill.indexOf(`ARG OPENCODE_VERSION=${pin}`)).toBeLessThan(
      addSkill.indexOf('OPENCODE_VERSION="$(pnpm exec tsx -e'),
    );
    // The vault holds the sibling's key, so the clone skill installs no host CLI and carries no pin to drift.
    expect(cloneSkill).not.toMatch(/(?:mapfile|sed -nE)/);
    expect(cloneSkill).not.toMatch(/opencode-ai@|OPENCODE_VERSION/);
  });

  it.each([
    ['CLAUDE_CODE_VERSION', '2.1.250', '"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"'],
    ['CODEX_VERSION', '0.153.2', '"@openai/codex@${CODEX_VERSION}"'],
    ['OPENCODE_VERSION', '1.18.23', '"opencode-ai@${OPENCODE_VERSION}"'],
  ])('uses the effective %s declaration before its final install', (name, version, consumingInstall) => {
    const overridden = `FROM node:22\nARG ${name}=${version}\nARG ${name}=latest\nRUN pnpm install -g ${consumingInstall}\n`;
    expect(effectiveDockerArgBeforeFinalRun(overridden, name, consumingInstall)).toBe('latest');

    const corrected = `FROM node:22\nARG ${name}=latest\nARG ${name}=${version}\nRUN pnpm install -g ${consumingInstall}\n`;
    expect(effectiveDockerArgBeforeFinalRun(corrected, name, consumingInstall)).toBe(version);
  });
});
