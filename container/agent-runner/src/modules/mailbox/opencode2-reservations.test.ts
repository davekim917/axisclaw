import { Database } from 'bun:sqlite';
import { it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyOutboundPragmas } from '../../mailbox/sqlite/connection.js';
import { openCode2Reservations } from './opencode2-reservations.js';
import { ensureNanoclawOutboundSchema } from './schema.js';

it('keeps the owner across a database reopen, retries and independent follow-ups', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2-ownership-'));
  const file = path.join(dir, 'outbound.db');
  const signal = new AbortController().signal;
  try {
    const db = new Database(file);
    applyOutboundPragmas(db);
    ensureNanoclawOutboundSchema(db);
    const original = openCode2Reservations(db)('ses_blue', signal, 'msg_first');
    db.close();
    using reopened = new Database(file);
    applyOutboundPragmas(reopened);
    ensureNanoclawOutboundSchema(reopened);
    const reserve = openCode2Reservations(reopened);
    expect(reserve('ses_blue', signal, 'msg_first')).toEqual(original);
    expect(reserve('ses_green', signal, 'msg_retry', 'msg_first')).toEqual({ ...original, promptId: 'msg_retry' });
    expect(reserve('ses_green', signal, 'msg_follow').turnId).not.toBe(original.turnId);
    expect(reopened.prepare('SELECT * FROM opencode2_prompt_reservations').all()).toHaveLength(3);
    expect(() => reserve('ses_blue', signal, 'msg_first', 'msg_conflicting')).toThrow('Conflicting');
    expect(reopened.prepare('SELECT * FROM opencode2_turns').all()).toHaveLength(2);
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

it('refuses reservations inside an uncommitted transaction and after cancellation', () => {
  using db = new Database(':memory:');
  ensureNanoclawOutboundSchema(db);
  const reserve = openCode2Reservations(db);
  const controller = new AbortController();
  expect(() => db.transaction(() => reserve('ses_blue', controller.signal, 'msg_open'))()).toThrow('own transaction');
  controller.abort(new Error('cancelled'));
  expect(() => reserve('ses_blue', controller.signal, 'msg_aborted')).toThrow('cancelled');
  expect(db.prepare('SELECT * FROM opencode2_turns').all()).toHaveLength(0);
});
