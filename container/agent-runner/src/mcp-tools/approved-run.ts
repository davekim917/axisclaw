import fs from 'fs';

import { writeMessageOut } from '../db/messages-out.js';
import { registerTools } from './server.js';
import { err, generateId, log, ok } from './tool-helpers.js';
import type { McpToolDefinition } from './types.js';

const MAX_FILE_BYTES = 256 * 1024;
const SQL_FILE_DIR = '/workspace/agent/';

export const proposeRun: McpToolDefinition = {
  tool: {
    name: 'propose_run',
    description:
      'Propose an exact privileged SQL file for a host-run target (for example Snowflake admin SQL such as role, grant, user or ownership changes, or a migration that creates tables and views and merges rows) instead of asking a human to paste it on the host, and instead of saying it cannot be done: when your own connection lacks a privilege, this is the path. The Snowflake capability (get_capabilities) names your targets and the roles each runs as. A file that only shows what exists, adds, takes access away or changes a dev database runs at once, and you get the result; one that gives access on production, creates a login or a warehouse, holds a SELECT, a view or a dynamic table, or changes or deletes rows waits for the card of a named approver. The host accepts only a set of statement shapes (USE, SHOW, CREATE ROLE/USER/WAREHOUSE/DATABASE/SCHEMA/DATABASE ROLE/STAGE/FILE FORMAT with plain settings, ALTER SCHEMA ... ENABLE MANAGED ACCESS, GRANT/REVOKE/OWNERSHIP of named privileges, CREATE TABLE with a column list, CREATE [OR REPLACE] VIEW or DYNAMIC TABLE, MERGE, and read-only SELECT, calling only built-in functions), and refuses the whole file if any statement falls outside them, grants a system role (ACCOUNTADMIN, ORGADMIN, SECURITYADMIN, USERADMIN, SYSADMIN, PUBLIC) or grants anything to one (except rolling a role the same file created up to SYSADMIN), creates one or sets a DEFAULT_ROLE to one, or creates or merges into a schema the target does not list. Running as a system role the target permits, such as USE ROLE SECURITYADMIN before a GRANT, is the normal case and is not refused. Write rendered SQL with plain names, no comments other than --, no placeholders, and no GRANT ALL; USE ROLE is allowed only for the roles the target permits, and every GRANT, REVOKE or ownership move needs a USE ROLE before it. Put every statement of one decision in one file: one card covers it. Keep statements that need no approval in a file of their own, or they wait with the rest. A file too long to show on one card, or with a long VALUES list, also needs source: the commit and path where the same file is merged to develop or main, which the host checks byte for byte and links on the card. CREATE [OR REPLACE] PROCEDURE (JavaScript or SQL, with LANGUAGE and EXECUTE AS written out, one $$ body) runs only when the target lists a verified source repository covering that role and schema and the file is proposed with source { repo, commit, path } at a commit on a branch listed for that repository; such a file may also run CREATE TABLE IF NOT EXISTS in those schemas, and nothing else in it gains anything. Results arrive as messages; nothing runs in your container.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        target: { type: 'string', description: 'Target id configured on the host, e.g. "example-snowflake".' },
        file: {
          type: 'string',
          description: `Absolute path of an existing SQL file to run, exactly as it should run: a path, not SQL text. Write the SQL to a file under ${SQL_FILE_DIR} first.`,
        },
        reason: { type: 'string', description: 'One line: what this does and why (shown as the card title).' },
        source: {
          type: 'object',
          description: 'Optional: where this exact file is merged, so the card can link it.',
          properties: {
            repo: {
              type: 'string',
              description:
                "owner/name of a verified source repository the target lists; leave it out for the target's own repository.",
            },
            commit: { type: 'string', description: 'Full 40-character commit on develop or main.' },
            path: { type: 'string', description: 'Path of the file in the repository at that commit.' },
          },
          required: ['commit', 'path'],
        },
      },
      required: ['target', 'file', 'reason'],
    },
  },
  async handler(args) {
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const file = typeof args.file === 'string' ? args.file : '';
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    if (!target || !file || !reason) return err('target, file and reason are required');
    if (!fs.existsSync(file)) {
      return err(
        `file takes the path of an existing SQL file, not SQL text, and nothing exists at that path. Write the SQL to a file under ${SQL_FILE_DIR} (for example ${SQL_FILE_DIR}grant.sql) and pass that path.`,
      );
    }
    let sql: string;
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) return err(`file is over ${MAX_FILE_BYTES / 1024} KB; split it`);
      sql = fs.readFileSync(file, 'utf8');
    } catch (e) {
      return err(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'request_approved_run',
        requestId,
        target,
        sql,
        reason,
        ...(args.source === undefined ? {} : { source: args.source }),
      }),
    });
    log(`propose_run: ${requestId} target=${target}`);
    return ok(
      `Submitted ${file} for ${target} (request ${requestId}). The host classifies it and tells you what ran, or that it waits for a named approver or is refused.`,
    );
  },
};

export const proposeRenderChange: McpToolDefinition = {
  tool: {
    name: 'propose_render_change',
    description:
      'Propose a Render API write on a production resource your own Render key may not make (set or delete an env var, run a one-off job, restart a service, deploy a service or cron job, turn auto-deploy on or off, add or verify a custom domain, replace routes, start a database backup): one call as method, path and body, or an ordered list of up to 20 as calls. A restart is POST /v1/services/<id>/restart with no body; a deploy is POST /v1/services/<id>/deploys with a body exactly as Render takes it, {} for the latest commit or any of clearCache, commitId, imageUrl, deployMode, buildId; each is accepted only on a resource the target enables it for, as the Render capability names. Batch the calls of one decision into one request, and propose a production one-off job here first rather than trying the render CLI, unless the Render capability says one-off jobs on that resource are blocked at the gateway: then tell the operator instead. The host accepts only those operations, on resources the target lists, with exactly the body each allows, and sends each once, in order, as an Admin key, stopping at the first that fails. What can be undone is sent at once: a restart, a deploy of what is connected ({} or clearCache), the auto-deploy switch, routes, domains and a database backup; the report repeats the old routes or switch so you can set them back. An env var, a deploy that names a commit, image or build, and a one-off job, which gets every secret of the service, wait for a card only the named approvers or the install owner can answer; on a dev resource nothing waits. If a setting changed after the host checked it, that call and the ones after it are not sent. A database backup is POST /v1/postgres/<id>/export with no body: the host follows it and tells you its id, time and state. Render keeps it seven days, and only a person downloads it, in the Render dashboard; never ask Render for the list of exports yourself, because its answer holds the download links. Env values are masked on the card unless the key is listed as non-secret. Deleting, suspending or creating services and databases, and any other service setting, are dashboard steps for a human. Results arrive as messages; nothing runs in your container.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        target: { type: 'string', description: 'Render target id configured on the host.' },
        method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
        path: { type: 'string', description: 'Render API path, e.g. /v1/services/srv-…/env-vars/FEATURE_FLAG' },
        body: {
          description:
            'JSON body exactly as Render takes it; omit for DELETE, verify and restart; {} for a plain deploy.',
        },
        calls: {
          type: 'array',
          description: 'Instead of method, path and body: up to 20 calls, in the order they are sent.',
          items: {
            type: 'object',
            properties: {
              method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
              path: { type: 'string' },
              body: {
                description:
                  'JSON body exactly as Render takes it; omit for DELETE, verify and restart; {} for a plain deploy.',
              },
            },
            required: ['method', 'path'],
          },
        },
        reason: { type: 'string', description: 'One line: what this does and why (shown as the card title).' },
      },
      required: ['target', 'reason'],
    },
  },
  async handler(args) {
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    if (!target || !reason) return err('target and reason are required');
    const one = (c: Record<string, unknown>) => ({
      method: c.method,
      path: c.path,
      ...(c.body === undefined ? {} : { body: c.body }),
    });
    let request: Record<string, unknown>;
    let shown: string;
    if (args.calls !== undefined) {
      if (args.method !== undefined || args.path !== undefined || args.body !== undefined) {
        return err('give either calls or method, path and body, not both');
      }
      if (!Array.isArray(args.calls) || args.calls.length === 0) return err('calls must be a non-empty list');
      request = { calls: (args.calls as Array<Record<string, unknown>>).map((c) => one(c ?? {})) };
      shown = `${args.calls.length} calls`;
    } else {
      if (typeof args.method !== 'string' || typeof args.path !== 'string') {
        return err('method and path are required, or calls');
      }
      request = one(args);
      shown = `${args.method} ${args.path}`;
    }
    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({ action: 'request_approved_run', requestId, target, request, reason }),
    });
    log(`propose_render_change: ${requestId} target=${target}`);
    return ok(
      `Submitted ${shown} for ${target} (request ${requestId}). The host tells you what it sent, or that it waits for a named approver or is refused.`,
    );
  },
};

export const proposeMigration: McpToolDefinition = {
  tool: {
    name: 'propose_migration',
    description:
      "Propose numbered migration files for a database you may not migrate yourself (for example a production app or hub database): one file, or a release's files in the order they run, all at one commit. Name each file by database, stem and sha256; you never send SQL. The host checks the commit is on develop or main and every file there hashes to its sha256, reads the repository's own deploy-safety class and runner rules at that commit, and refuses the whole list if any entry fails. A file for a dev database never waits. A production file waits when the target has no check of its own, or when its check finds that the file can lose data or widen access. One file that waits holds the whole list for a card only the named approvers can answer; a list without one runs at once. The host runs that commit's own apply script once per file, in a sandbox: each file is its own transaction with its ledger row, and the list stops at the first file that does not apply, leaving earlier files applied. A file that ships its own runner, or is a baseline, is refused. Send files that must not block each other, or that need no approval, as separate proposals. Results arrive as messages; nothing runs in your container.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        target: { type: 'string', description: 'Migration target id configured on the host.' },
        commit: { type: 'string', description: 'Full 40-character commit on develop or main that holds every file.' },
        goLink: {
          type: 'string',
          description:
            "https link to the decision that covers these migrations: a person's Go where one was given, else the reviewed pull request.",
        },
        files: {
          type: 'array',
          description: 'Up to 8 files, in the order they run.',
          items: {
            type: 'object',
            properties: {
              database: { type: 'string', description: 'Database the target allows, e.g. "app" or "hub".' },
              migration: { type: 'string', description: 'File stem without .sql, e.g. 301_add_widgets.' },
              sha256: {
                type: 'string',
                description: 'sha256 of the file at that commit (git show <commit>:<path> | sha256sum).',
              },
            },
            required: ['database', 'migration', 'sha256'],
          },
        },
        reason: { type: 'string', description: 'One line: what this does and why (shown as the card title).' },
      },
      required: ['target', 'commit', 'goLink', 'files', 'reason'],
    },
  },
  async handler(args) {
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const [target, reason, commit, goLink] = [
      text(args.target),
      text(args.reason),
      text(args.commit),
      text(args.goLink),
    ];
    if (!target || !reason || !commit || !goLink || !Array.isArray(args.files) || args.files.length === 0) {
      return err('target, commit, goLink, files and reason are required');
    }
    const files = (args.files as Array<Record<string, unknown>>).map((f) => ({
      database: text(f?.database),
      migration: text(f?.migration),
      sha256: text(f?.sha256),
    }));
    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'request_approved_run',
        requestId,
        target,
        migration: { commit, goLink, files },
        reason,
      }),
    });
    log(`propose_migration: ${requestId} target=${target} files=${files.length}`);
    return ok(
      `Submitted ${files.map((f) => `${f.migration} on ${f.database}`).join(', ')} for ${target} (request ${requestId}). The host tells you what ran, or that it waits for a named approver or is refused.`,
    );
  },
};

export const renderEnvRead: McpToolDefinition = {
  tool: {
    name: 'render_env_read',
    description:
      'Read the env vars of a Render service a configured target lists, through the host. Every key comes back; a value is shown in plaintext only when the key is listed as non-secret, otherwise as its length and a keyed HMAC (equal values give the same HMAC, so you can tell whether a value is set, changed, or matches another). No card, no approval. For database access use the RENDER_PG_URL_* variables in your environment instead of reading connection strings here.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        target: { type: 'string', description: 'Render target id configured on the host.' },
        service: { type: 'string', description: 'Service or cron job id (srv-… / crn-…).' },
        key: { type: 'string', description: 'Optional: read one key instead of all.' },
      },
      required: ['target', 'service'],
    },
  },
  async handler(args) {
    const target = typeof args.target === 'string' ? args.target.trim() : '';
    const service = typeof args.service === 'string' ? args.service.trim() : '';
    if (!target || !service) return err('target and service are required');
    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'request_render_env_read',
        requestId,
        target,
        service,
        ...(typeof args.key === 'string' && args.key ? { key: args.key } : {}),
      }),
    });
    log(`render_env_read: ${requestId} target=${target} service=${service}`);
    return ok(`Asked the host for ${service}'s env vars (request ${requestId}); the answer arrives as a message.`);
  },
};

registerTools([proposeRun, proposeRenderChange, proposeMigration, renderEnvRead]);
