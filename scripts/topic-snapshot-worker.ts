/**
 * Runs inside the git sandbox (src/topic-snapshot.ts starts it): the capture itself, against the read-only topic and
 * repository mounts, writing only under the staging mount. Prints one `RESULT <json>` line for the host to read.
 */
import { snapshotTopics, type TopicSnapshotOptions } from '../src/topic-snapshot-capture.js';

const options = JSON.parse(process.argv[2] ?? 'null') as TopicSnapshotOptions | null;
if (!options) {
  console.log(`RESULT ${JSON.stringify({ crash: 'no options' })}`);
} else {
  try {
    console.log(`RESULT ${JSON.stringify(await snapshotTopics(options))}`);
    // eslint-disable-next-line no-catch-all/no-catch-all -- rethrow: the error goes to the host as a crash result, which fails the run
  } catch (err) {
    console.log(`RESULT ${JSON.stringify({ crash: err instanceof Error ? err.message : String(err) })}`);
  }
}
