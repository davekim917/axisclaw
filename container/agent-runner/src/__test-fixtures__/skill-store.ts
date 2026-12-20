import fs from 'node:fs';
import path from 'node:path';

function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function skill(name: string, invokeOnly = false): string {
  const flag = invokeOnly ? 'disable-model-invocation: true\n' : '';
  return `---\nname: ${name}\ndescription: Sample ${name} skill\n${flag}---\nFollow CHECKLIST.md for ${name}.\n`;
}

function codexPlugin(dir: string, name: string, skills: string): void {
  put(path.join(dir, '.codex-plugin/plugin.json'), JSON.stringify({ name, skills }));
  put(path.join(dir, '.agents/plugins/marketplace.json'), JSON.stringify({ name: `${name}-market` }));
}

/**
 * A plugin store shaped like an enabled one, where every repository also ships a Codex manifest and marketplace: a
 * multi-skill plugin, one whose invoke-only skill also carries Codex's own policy file, a single-skill repository with
 * the Codex wrapper the enabler writes for one, and the sub-plugin path the per-runtime deny table names. One plugin
 * ships only a Claude manifest, which Codex cannot register. Returns every skill name, the invoke-only ones, and the
 * skills of the plugin Codex cannot register.
 */
export function writeSkillStore(root: string): { skills: string[]; invokeOnly: string[]; codexUnregistered: string[] } {
  put(path.join(root, 'lumen-kit/.claude-plugin/plugin.json'), JSON.stringify({ name: 'lumen-kit' }));
  codexPlugin(path.join(root, 'lumen-kit'), 'lumen-kit', './skills/');
  put(path.join(root, 'lumen-kit/skills/lumen-draft/SKILL.md'), skill('lumen-draft'));
  put(path.join(root, 'lumen-kit/skills/lumen-audit/SKILL.md'), skill('lumen-audit', true));
  put(path.join(root, 'lumen-kit/skills/lumen-audit/CHECKLIST.md'), 'lumen-audit checklist\n');

  put(path.join(root, 'quartz-tools/.claude-plugin/plugin.json'), JSON.stringify({ name: 'quartz-tools' }));
  codexPlugin(path.join(root, 'quartz-tools'), 'quartz-tools', './skills/');
  put(path.join(root, 'quartz-tools/skills/quartz-trace/SKILL.md'), skill('quartz-trace'));
  put(path.join(root, 'quartz-tools/skills/quartz-reset/SKILL.md'), skill('quartz-reset', true));
  put(
    path.join(root, 'quartz-tools/skills/quartz-reset/agents/openai.yaml'),
    'policy:\n  allow_implicit_invocation: false\n',
  );

  put(path.join(root, 'solo-note/.claude-plugin/plugin.json'), JSON.stringify({ name: 'solo-note', skills: ['./'] }));
  put(path.join(root, 'solo-note/SKILL.md'), skill('solo-note'));
  codexPlugin(path.join(root, 'solo-note'), 'solo-note', './.nanoclaw/codex-skills/');
  fs.mkdirSync(path.join(root, 'solo-note/.nanoclaw/codex-skills/solo-note'), { recursive: true });
  fs.symlinkSync('../../../SKILL.md', path.join(root, 'solo-note/.nanoclaw/codex-skills/solo-note/SKILL.md'));

  put(path.join(root, 'bootstrap/.claude-plugin/marketplace.json'), JSON.stringify({ name: 'bootstrap' }));
  put(path.join(root, 'bootstrap/plugins/orchestrate/.claude-plugin/plugin.json'), JSON.stringify({ name: 'orchestrate' }));
  put(
    path.join(root, 'bootstrap/plugins/orchestrate/.codex-plugin/plugin.json'),
    JSON.stringify({ name: 'orchestrate', skills: './skills/' }),
  );
  put(path.join(root, 'bootstrap/plugins/orchestrate/skills/orchestrate/SKILL.md'), skill('orchestrate'));

  put(path.join(root, 'plain-notes/.claude-plugin/plugin.json'), JSON.stringify({ name: 'plain-notes' }));
  put(path.join(root, 'plain-notes/skills/plain-note/SKILL.md'), skill('plain-note'));

  return {
    skills: ['lumen-audit', 'lumen-draft', 'orchestrate', 'plain-note', 'quartz-reset', 'quartz-trace', 'solo-note'],
    invokeOnly: ['lumen-audit', 'quartz-reset'],
    codexUnregistered: ['plain-note'],
  };
}
