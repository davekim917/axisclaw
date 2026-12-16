import type { Migration } from './index.js';

export const migration110: Migration = {
  version: 110,
  name: 'codex-login-bindings',
  up(db) {
    db.exec(`
      CREATE TABLE codex_login_bindings (
        sequence INTEGER PRIMARY KEY,
        login_id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        host_home TEXT NOT NULL,
        generation TEXT NOT NULL
      );
      CREATE INDEX idx_codex_login_bindings_session ON codex_login_bindings(session_id);
    `);
  },
};
