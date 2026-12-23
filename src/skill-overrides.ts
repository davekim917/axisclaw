/**
 * Claude Code's `skillOverrides`: built-in and shared skills an agent never picks by itself (`user-invocable-only`), or
 * finds by name because something else points to it (`name-only`). Claude Code ignores these for plugin skills: a
 * plugin is narrowed by `excludePlugins` or `data/plugin-scopes.json`.
 */
export const SKILL_OVERRIDES: Readonly<Record<string, 'name-only' | 'user-invocable-only'>> = {
  'update-config': 'user-invocable-only',
  'keybindings-help': 'user-invocable-only',
  'fewer-permission-prompts': 'user-invocable-only',
  'plugin-authoring': 'user-invocable-only',
  schedule: 'user-invocable-only',
  loop: 'user-invocable-only',
  run: 'user-invocable-only',
  simplify: 'user-invocable-only',
  init: 'user-invocable-only',
  'security-review': 'user-invocable-only',
  'code-review': 'user-invocable-only',
  'workflow-authoring': 'user-invocable-only',
  'claude-api': 'name-only',
  dataviz: 'name-only',
  welcome: 'name-only',
  hex: 'name-only',
  'memory-lint': 'name-only',
  'slack-a2a-rooms': 'name-only',
};
