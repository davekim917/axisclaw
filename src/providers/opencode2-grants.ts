import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { GROUPS_DIR } from '../config.js';
import {
  ENV_KEY_RE,
  HEADER_NAME_RE,
  validateMcpServerName,
  type ContainerConfig,
  type McpServerConfig,
} from '../container-config.js';
import { resolveWorkgroupIdAtSpawn, spawnMcpServers } from '../container-runner.js';
import type { AgentGroup } from '../types.js';
import { wikiActorEnrollment } from '../wiki-admission/policy.js';
import { getWorkgroupAccessById } from '../workgroup-access.js';
import { openCode2PackageDigest, packagesInPlace } from '../templates/plugin-package-snapshot.js';
import {
  admitOpenCode2Servers,
  openCode2Approval,
  openCode2GroupPolicy,
  openCode2Layout,
  openCode2PackageName,
  openCode2ServerDigest,
  openCode2SkipReasons,
} from './opencode2.js';

/** The operator's reviewed tool lists. A server absent from `servers` gets no grant. */
export const reviewedOpenCode2Tools = z.strictObject({
  nanoclaw: z.array(z.string()),
  servers: z.record(z.string(), z.array(z.string())),
});

const INVALID_NAME = 'omitted (invalid name)';
const UNDIGESTED = ' (package could not be digested)';
const WIKI_ACTOR = 'Wiki maintenance actor: the spawn runs the restricted wiki runtime, which renders no MCP servers';

function isServerName(name: string) {
  try {
    validateMcpServerName(name);
    return true;
    // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: the name prints as a fixed label; the error echoes it
  } catch {
    return false;
  }
}
const isHeaderName = (name: string) => HEADER_NAME_RE.test(name);
const isEnvKey = (name: string) => ENV_KEY_RE.test(name);

const digest = openCode2Approval.shape.sha256;
const serverLabel = z.union([
  z.string().refine(isServerName),
  z.templateLiteral([INVALID_NAME + ' ', z.int().positive()]),
]);
const keyName = (accepts: (name: string) => boolean) => z.union([z.literal(INVALID_NAME), z.string().refine(accepts)]);
const reasons = Object.values(openCode2SkipReasons);

/**
 * Everything a proposal may print: digests, counts, fixed labels, and names that pass the host's own name rules. No
 * other string from a server definition can pass it.
 */
const printableOpenCode2Proposal = z
  .strictObject({
    entry: openCode2GroupPolicy.extend({ servers: z.record(z.string().refine(isServerName), openCode2Approval) }),
    refused: z.array(
      z.strictObject({ server: serverLabel, reason: z.enum([...reasons, ...reasons.map((r) => r + UNDIGESTED)]) }),
    ),
    unreviewed: z.array(z.string().refine(isServerName)),
    servers: z.record(
      serverLabel,
      z.union([
        z.strictObject({
          scheme: z.enum(['https', 'http']).optional(),
          headerKeys: z.array(keyName(isHeaderName)),
          sha256: digest,
          packageSha256: digest.optional(),
        }),
        z.strictObject({
          argCount: z.int().nonnegative().optional(),
          envKeys: z.array(keyName(isEnvKey)),
          sha256: digest,
          packageSha256: digest.optional(),
        }),
      ]),
    ),
    reason: z.literal(WIKI_ACTOR).optional(),
  })
  .brand<'PrintableOpenCode2Proposal'>();
export type PrintableOpenCode2Proposal = z.infer<typeof printableOpenCode2Proposal>;

function keysOf(value: unknown, accepts: (name: string) => boolean) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.keys(value).map((key) => (accepts(key) ? key : INVALID_NAME))
    : [];
}

function reviewView(server: unknown) {
  const fields = typeof server === 'object' && server !== null ? (server as Record<string, unknown>) : {};
  if ('url' in fields) {
    const scheme = typeof fields.url === 'string' && URL.canParse(fields.url) ? new URL(fields.url).protocol : '';
    return {
      scheme: scheme === 'https:' || scheme === 'http:' ? scheme.slice(0, -1) : undefined,
      headerKeys: keysOf(fields.headers, isHeaderName),
    };
  }
  return {
    argCount: Array.isArray(fields.args) ? fields.args.length : undefined,
    envKeys: keysOf(fields.env, isEnvKey),
  };
}

/**
 * The `NANOCLAW_OPENCODE2_MCP_GRANTS` entry for one group: every server in its final host map is digested and run
 * through the host's own admission, and only admitted servers with an operator-reviewed tool list are granted.
 */
export function proposeOpenCode2Grant(
  groupDir: string,
  definitions: Record<string, McpServerConfig>,
  reviewed: z.infer<typeof reviewedOpenCode2Tools>,
): PrintableOpenCode2Proposal {
  const unknown = Object.keys(reviewed.servers).filter((name) => !Object.hasOwn(definitions, name));
  if (unknown.length) throw new Error('Reviewed tools name servers outside the final MCP map: ' + unknown.join(', '));
  const packageSource = path.join(groupDir, 'plugins');
  const undigested = new Set<string>();
  const candidates = Object.fromEntries(
    Object.entries(definitions).map(([name, server]) => {
      let pkg: string | undefined;
      try {
        pkg = openCode2PackageName(server);
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: admission refuses an invalid definition with the host's reason; this error can echo the stored value
      } catch {
        pkg = undefined;
      }
      const dir = pkg && path.join(packageSource, pkg);
      let packageSha256: string | undefined;
      try {
        packageSha256 = dir && fs.existsSync(dir) ? openCode2PackageDigest(dir) : undefined;
        // eslint-disable-next-line no-catch-all/no-catch-all -- refuse: the server goes to admission undigested and is refused there
      } catch {
        undigested.add(name);
      }
      return [name, { sha256: openCode2ServerDigest(server), packageSha256, tools: reviewed.servers[name] ?? [] }];
    }),
  );
  const admitted = admitOpenCode2Servers(
    definitions,
    candidates,
    packagesInPlace(packageSource),
    openCode2Layout().managed,
  );
  const granted = Object.keys(admitted.servers).filter((name) => Object.hasOwn(reviewed.servers, name));
  let invalidNames = 0;
  const labels = new Map(
    Object.keys(definitions).map((name) => [name, isServerName(name) ? name : `${INVALID_NAME} ${++invalidNames}`]),
  );
  return printableOpenCode2Proposal.parse({
    entry: {
      nanoclaw: reviewed.nanoclaw,
      servers: Object.fromEntries(granted.map((name) => [name, candidates[name]])),
    },
    refused: admitted.skipped.map((skip) => ({
      server: labels.get(skip.server),
      reason: undigested.has(skip.server) ? skip.reason + UNDIGESTED : skip.reason,
    })),
    unreviewed: Object.keys(admitted.servers).filter((name) => !granted.includes(name)),
    servers: Object.fromEntries(
      Object.entries(definitions).map(([name, server]) => [
        labels.get(name),
        { ...reviewView(server), sha256: candidates[name].sha256, packageSha256: candidates[name].packageSha256 },
      ]),
    ),
  });
}

/**
 * The proposal for one group's spawn: its final host map as the spawn builds it, through `proposeOpenCode2Grant`. A
 * wiki actor's spawn renders no MCP servers, so its proposal is empty.
 */
export async function proposeGroupOpenCode2Grant(
  group: Pick<AgentGroup, 'id' | 'folder'>,
  config: ContainerConfig,
  reviewed: z.infer<typeof reviewedOpenCode2Tools>,
): Promise<PrintableOpenCode2Proposal> {
  if (wikiActorEnrollment(group.id, config))
    return printableOpenCode2Proposal.parse({
      entry: { nanoclaw: [], servers: {} },
      refused: [],
      unreviewed: [],
      servers: {},
      reason: WIKI_ACTOR,
    });
  const access = await getWorkgroupAccessById(await resolveWorkgroupIdAtSpawn(group, config));
  return proposeOpenCode2Grant(
    path.join(GROUPS_DIR, group.folder),
    spawnMcpServers(config, access, group.folder),
    reviewed,
  );
}
