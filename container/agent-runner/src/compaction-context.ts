import { getAllDestinations } from './destinations.js';
import { getAgentMailbox } from './mailbox/index.js';
import { ensureFreshContextBootstrap } from './memory/bootstrap.js';
import { advanceMemoryContextEpoch } from './modules/mailbox/index.js';
import { outcomeReportingEnabled } from './outcome-reporting.js';
import type { CompactionContextPart } from './providers/types.js';
import { storedTaskListReminder } from './task-list.js';

function destinationReminder(): string {
  const destinations = getAllDestinations();
  const reminder = '[system] Context was just compacted. Canonical memory and capabilities were refreshed.';
  if (destinations.length <= 1) return reminder;
  const names = destinations.map((d) => d.name).join(', ');
  return (
    `${reminder} Reminder: you have ${destinations.length} destinations (${names}). ` +
    (outcomeReportingEnabled()
      ? 'Use send_message with an explicit purpose to address them; omit to for the current conversation.'
      : 'Use <message to="name"> blocks to address them. Bare text goes to the scratchpad fallback only.')
  );
}

const taskList = (maxChars?: number): string => storedTaskListReminder(getAgentMailbox().operations, maxChars) ?? '';

export function compactionReminder(): string {
  return [destinationReminder(), taskList()].filter(Boolean).join('\n\n');
}

export interface CompactionRestore {
  parts: readonly CompactionContextPart[];
  /** Writes the new memory epoch if a compaction still owes it. The host sends its bootstrap again once it lands. */
  settleEpoch(): void;
}

export function compactionRestore(
  providerName: string,
  paths: Parameters<typeof ensureFreshContextBootstrap>[1] = {},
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
  return {
    settleEpoch,
    parts: [
      () => {
        epochOwed = true;
        settleEpoch();
        return '';
      },
      (maxChars) => ensureFreshContextBootstrap('', paths, maxChars - 2).trimEnd(),
      destinationReminder,
      taskList,
    ],
  };
}
