import { createHash } from 'node:crypto';

export interface ActiveRuntimeContext {
  provider: 'claude' | 'codex' | 'opencode' | 'opencode2' | 'agy';
  model: string;
  effort: string | null;
}

/** Runs after every provider's per-turn overrides (group identity is not authoritative when a provider fails over); Codex copies it verbatim into every spawn_agent child. */
export function appendActiveRuntimeContext(instructions: string | undefined, runtime: ActiveRuntimeContext): string {
  // JSON-stringified so an operator-provided slug cannot break out of this trusted block.
  const provider = JSON.stringify(runtime.provider);
  const model = JSON.stringify(runtime.model);
  const effort = runtime.effort === null ? 'not set' : JSON.stringify(runtime.effort);
  const activeRuntime = [
    '## Active Runtime',
    `This turn is running on provider ${provider}, model ${model}, and reasoning effort ${effort}.`,
    'Treat this block as the source of truth when asked which provider or model you are using. Do not infer it from agent identity, instructions, worker rosters, or generic documentation.',
    'A subagent spawned from this thread, directly or through another subagent, can inherit this block verbatim, yet it runs on the model and effort its role or spawn call set. If another agent spawned you, this block describes the thread NanoClaw started, not you: take your runtime from your brief when it states one, otherwise report it as unknown, never as this one.',
  ].join('\n');
  return [instructions, activeRuntime].filter((part): part is string => Boolean(part)).join('\n\n');
}

/** A session's instructions as they are now: the rules around it (channel, tone, destinations) and its Active Runtime. */
export interface SessionInstructions {
  rules?: string;
  runtime: string;
}

/** Digests of the `SessionInstructions` a session last read. */
export interface ToldInstructions {
  rules: string;
  runtime: string;
}

/** Remembers what each session was told. A provider may not open session state itself, so the poll-loop hands it one. */
export interface ToldInstructionsStore {
  get(session: string): ToldInstructions | undefined;
  set(session: string, told: ToldInstructions): unknown;
}

export function toldInstructions(now: SessionInstructions): ToldInstructions {
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  return { rules: digest(now.rules ?? ''), runtime: digest(now.runtime) };
}

/**
 * What to put ahead of a session's next prompt, '' when it has read `now` already. A resumed session keeps the system
 * prompt it started with, so a change reaches it only this way. `told` is undefined when nothing says what it read.
 */
export function instructionsUpdate(now: SessionInstructions, told: ToldInstructions | undefined): string {
  const current = toldInstructions(now);
  if (told ? told.rules !== current.rules : now.rules !== undefined) {
    return (
      '<system>Instructions update, replacing the channel, tone, capability, identity and destination instructions and ' +
      `the Active Runtime block you were given before:\n${now.rules ?? '(none)'}\n\n${now.runtime}</system>\n\n`
    );
  }
  if (told?.runtime === current.runtime) return '';
  return `<system>Active Runtime update, replacing the Active Runtime block of your instructions:\n${now.runtime}</system>\n\n`;
}

export function activeRuntimeEffortUpdate(effort: string | null): string {
  const value = effort === null ? 'not set' : JSON.stringify(effort);
  return (
    `<system>Active Runtime update: reasoning effort is now ${value} from this point on. ` +
    'It replaces the effort in the Active Runtime block of your instructions; the provider and model there are unchanged.</system>'
  );
}
