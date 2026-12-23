import { parentPort, workerData } from 'node:worker_threads';

import { closeDb, initDb } from './db/connection.js';
import { log } from './log.js';
import { indexLargeInboundDbs } from './modules/mailbox/index.js';
import { sessionsBaseDir } from './session-manager.js';
import {
  assertStorageAdmission,
  getStorageReport,
  runStorageMaintenance,
  type StorageReportOptions,
} from './storage-manager.js';

interface StorageWorkerData {
  dbPath: string;
}

// Both omitted members are functions, which cannot survive the structured clone; this side supplies them.
type SerializableStorageOptions = Omit<StorageReportOptions, 'isContainerRunning' | 'runningContainerMounts'>;

type StorageWorkerRequest =
  | {
      id: number;
      command: 'maintenance';
      activeSessionIds: string[];
      options?: SerializableStorageOptions;
    }
  | {
      id: number;
      command: 'admission';
      activeSessionIds: string[];
      options?: SerializableStorageOptions;
    }
  | {
      id: number;
      command: 'report';
      activeSessionIds: string[];
      options?: SerializableStorageOptions;
    }
  | { id: number; command: 'close' };

const port = parentPort;
if (!port) throw new Error('Storage maintenance worker requires a parent port');

await initDb((workerData as StorageWorkerData).dbPath);

function indexInboundDbs(sessionsRoot: string | undefined, activeSessionIds: Set<string>): void {
  try {
    indexLargeInboundDbs({
      sessionsRoot: sessionsRoot ?? sessionsBaseDir(),
      isContainerRunning: (sessionId) => activeSessionIds.has(sessionId),
    });
    // eslint-disable-next-line no-catch-all/no-catch-all -- abort the pass: the error is reported, and the worker stays up for spawn admission
  } catch (err) {
    log.warn('Inbound content index pass failed', { err });
  }
}

port.on('message', (message: StorageWorkerRequest) => {
  try {
    if (message.command === 'close') {
      // `void`, not `await`: the listener must stay synchronous, and `closeDb()` reaches `raw.close()` synchronously
      // when no transaction is open (this worker opens none), so the handle is shut before `postMessage`.
      void closeDb();
      port.postMessage({ id: message.id, ok: true });
      port.close();
      return;
    }

    const activeSessionIds = new Set(message.activeSessionIds);
    const options: StorageReportOptions = {
      ...message.options,
      isContainerRunning: (sessionId) => activeSessionIds.has(sessionId),
    };
    const result =
      message.command === 'maintenance'
        ? runStorageMaintenance(options)
        : message.command === 'admission'
          ? assertStorageAdmission(options)
          : getStorageReport(options);
    port.postMessage({ id: message.id, ok: true, result });
    // After the answer: nobody waits for the indexes, and a failure here is not the maintenance pass's.
    if (message.command === 'maintenance') indexInboundDbs(options.sessionsRoot, activeSessionIds);
  } catch (error) {
    port.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

// An exit handler cannot await; `closeDb()` closes synchronously when no transaction is open.
process.once('exit', () => {
  void closeDb();
});
