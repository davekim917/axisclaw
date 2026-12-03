/** Normalized to `Bash` because the shared hooks match on `tool_name === 'Bash'`. */
export const CODEX_SHELL_ALIASES = new Set(['exec_command', 'local_shell_call', 'shell']);

/** The tools the PreToolUse guards exist for: file patches and command execution (Codex 0.170 sends shells as Bash). */
export function isGuardedCodexTool(tool: string): boolean {
  return tool === 'apply_patch' || tool === 'Bash' || CODEX_SHELL_ALIASES.has(tool);
}
