import { getAllDestinations } from './destinations.js';
import { getAgentMailbox } from './mailbox/index.js';
import { ensureFreshContextBootstrap } from './memory/bootstrap.js';
import { advanceMemoryContextEpoch } from './modules/mailbox/index.js';
import { outcomeReportingEnabled } from './outcome-reporting.js';
import type { CompactionContextPart } from './providers/types.js';
import { storedTaskListReminder } from './task-list.js';

function destinationReminder(maxChars = Infinity): string {
  const destinations = getAllDestinations();
  const reminder = '[system] Context was just compacted. Canonical memory and capabilities were refreshed.';
  if (destinations.length <= 1) return reminder;
  const names = destinations.map((d) => d.name);
  const render = (shown: number): string =>
    `${reminder} Reminder: you have ${names.length} destinations (` +
    names.slice(0, shown).join(', ') +
    (shown < names.length ? ` and ${names.length - shown} more, left out here` : '') +
    '). ' +
    (outcomeReportingEnabled()
      ? 'Use send_message with an explicit purpose to address them; omit to for the current conversation.'
      : 'Use <message to="name"> blocks to address them. Bare text goes to the scratchpad fallback only.');
  let shown = names.length;
  while (shown > 0 && render(shown).length > maxChars) shown--;
  return render(shown);
}

const taskList = (maxChars?: number): string => storedTaskListReminder(getAgentMailbox().operations, maxChars) ?? '';

export function compactionReminder(): string {
  return [destinationReminder(), taskList()].filter(Boolean).join('\n\n');
}

type RestorePaths = Parameters<typeof ensureFreshContextBootstrap>[1];

/** What goes back after a compaction, one text per step, by the name the Codex hook asks for it. */
export const compactionTexts = (paths: RestorePaths = {}) =>
  ({
    bootstrap: (maxChars) => ensureFreshContextBootstrap('', paths, maxChars - 2).trimEnd(),
    destinations: destinationReminder,
    tasks: taskList,
  }) satisfies Record<string, CompactionContextPart>;

/** The text at most `maxBytes` long. A part counts characters, so its budget shrinks by their weight until it fits. */
export function textWithinBytes(part: CompactionContextPart, maxBytes: number): string {
  let budget = maxBytes;
  let text = part(budget);
  for (let bytes = Buffer.byteLength(text); bytes > maxBytes; bytes = Buffer.byteLength(text)) {
    if (budget === 0) throw new Error(`a compaction text of ${bytes} bytes cannot be cut to ${maxBytes}`);
    budget = Math.floor((Math.min(budget, text.length) * maxBytes) / bytes);
    text = part(budget);
  }
  return text;
}

export interface CompactionRestore {
  parts: readonly CompactionContextPart[];
  /** A compaction happened: the memory epoch is owed, and written now when it can be. */
  noteCompaction(): void;
  /** Writes the new memory epoch if a compaction still owes it. The host sends its bootstrap again once it lands. */
  settleEpoch(): void;
}

export function compactionRestore(
  providerName: string,
  paths: RestorePaths = {},
): CompactionRestore {
  let epochOwed = false;
  let failureLogged = false;
  const settleEpoch = (): void => {
    if (!epochOwed) return;
    try {
      advanceMemoryContextEpoch(providerName);
      epochOwed = false;
      failureLogged = false;
      // eslint-disable-next-line no-catch-all/no-catch-all -- refuses to end the poll loop: the epoch stays owed and the next poll tries again
    } catch (err) {
      if (!failureLogged) console.error(`[compaction] memory epoch still owed: ${err instanceof Error ? err.message : String(err)}`);
      failureLogged = true;
    }
  };
  const noteCompaction = (): void => {
    epochOwed = true;
    settleEpoch();
  };
  return {
    settleEpoch,
    noteCompaction,
    parts: [
      () => {
        noteCompaction();
        return '';
      },
      ...Object.values(compactionTexts(paths)),
    ],
  };
}
