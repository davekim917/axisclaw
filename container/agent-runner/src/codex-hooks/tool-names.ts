/** Normalized to `Bash` because the shared hooks match on `tool_name === 'Bash'`. */
export const CODEX_SHELL_ALIASES = new Set(['exec_command', 'local_shell_call', 'shell']);

/** The tools file protection exists for, so a guard that cannot answer refuses exactly these and nothing else. */
export const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Edit',
  'MultiEdit',
  'Write',
  'edit',
  'write',
  'write_file',
  'create_file',
  'apply_patch',
]);

/** The tools the PreToolUse guards exist for: file edits and command execution (Codex 0.170 sends shells as Bash). */
export function isGuardedCodexTool(tool: string): boolean {
  return tool === 'Bash' || CODEX_SHELL_ALIASES.has(tool) || EDIT_TOOL_NAMES.has(tool);
}
