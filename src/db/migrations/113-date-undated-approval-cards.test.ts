import BetterSQLite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration113 } from './113-date-undated-approval-cards.js';

function db() {
  const d = new BetterSQLite3(':memory:');
  d.exec(`CREATE TABLE pending_approvals (
    approval_id TEXT PRIMARY KEY, action TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT, payload TEXT NOT NULL DEFAULT '{}'
  )`);
  return d;
}

const POSTED = '2026-12-01T10:00:00.000Z';
const ASKED = Date.parse(POSTED) - 5_000;

describe('migration 113: undated pending cards get the deadline their sweep held them to', () => {
  it.each([
    ['a post card: an hour from its posting', 'post-as-owner', 'req-1', '{}', Date.parse(POSTED) + 3_600_000],
    [
      'a gate card with no window: an hour from the ask',
      'destructive-gate',
      `gate-${ASKED}-a1`,
      '{}',
      ASKED + 3_600_000,
    ],
    [
      'a gate card with a window: that window from the ask',
      'send-gate',
      `gate-${ASKED}-a2`,
      '{"windowMs":1800000}',
      ASKED + 1_800_000,
    ],
    [
      'a gate card naming a longer window: an hour',
      'bash-gate',
      `gate-${ASKED}-a3`,
      '{"windowMs":86400000}',
      ASKED + 3_600_000,
    ],
  ])('%s', (_what, action, requestId, payload, expected) => {
    const d = db();
    d.prepare("INSERT INTO pending_approvals VALUES ('a', ?, ?, 'pending', ?, NULL, ?)").run(
      action,
      requestId,
      POSTED,
      payload,
    );
    migration113.up(d);
    const row = d.prepare("SELECT expires_at FROM pending_approvals WHERE approval_id = 'a'").get() as {
      expires_at: string;
    };
    expect(Date.parse(row.expires_at)).toBe(expected);
  });

  it('leaves dated cards, answered cards and other actions alone', () => {
    const d = db();
    const insert = d.prepare('INSERT INTO pending_approvals VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run('dated', 'post-as-owner', 'r1', 'pending', POSTED, '2026-12-01T12:00:00.000Z', '{}');
    insert.run('answered', 'post-as-owner', 'r2', 'approved', POSTED, null, '{}');
    insert.run('other', 'install_packages', 'r3', 'pending', POSTED, null, '{}');
    migration113.up(d);
    expect(d.prepare('SELECT approval_id, expires_at FROM pending_approvals ORDER BY approval_id').all()).toEqual([
      { approval_id: 'answered', expires_at: null },
      { approval_id: 'dated', expires_at: '2026-12-01T12:00:00.000Z' },
      { approval_id: 'other', expires_at: null },
    ]);
  });
});
