#!/usr/bin/env bun
import path from 'node:path';

import {
  applySelectedUpdates,
  auditRepository,
  buildScheduledAuditGate,
  parseCliArgs,
  parseItemSelections,
  describeUpstreamPolicy,
  renderAuditMarkdown,
} from '../src/container-updates.js';

function usage(): never {
  throw new Error(
    'usage: bun scripts/container-updates.ts audit [--repo PATH] [--format json|markdown|task] [--lane fast]\n'
      + '   or: bun scripts/container-updates.ts apply --repo PATH --items id[@version][,...] [--lane fast]',
  );
}

async function main(): Promise<void> {
  const { command, repo, format: rawFormat, items: rawItems, lane } = parseCliArgs(process.argv.slice(2));
  const repoRoot = path.resolve(repo ?? process.cwd());
  if (command === 'audit') {
    const format = rawFormat ?? 'markdown';
    if (!['json', 'markdown', 'task'].includes(format)) usage();
    if (lane && format !== 'task') usage();
    const items = await auditRepository(repoRoot);
    const upstreamPolicy = await describeUpstreamPolicy(repoRoot);
    if (format === 'task') {
      process.stdout.write(`${JSON.stringify(buildScheduledAuditGate(items, upstreamPolicy, { lane }))}\n`);
    } else if (format === 'json') {
      process.stdout.write(
        `${JSON.stringify({ schemaVersion: 1, generatedAt: new Date().toISOString(), upstreamPolicy, items }, null, 2)}\n`,
      );
    } else {
      const age = upstreamPolicy.generatedAt ? `, generated ${upstreamPolicy.generatedAt}` : '';
      process.stdout.write(`${renderAuditMarkdown(items)}\nUpstream policy source: ${upstreamPolicy.source}${age}\n`);
    }
    if (format !== 'task') {
      process.exitCode = items.some((item) => item.status === 'unknown' || item.status === 'blocked') ? 2 : 0;
    }
    return;
  }
  if (command === 'apply') {
    if (!repo || !rawItems) usage();
    const { selectedIds, expectedVersions } = parseItemSelections(rawItems);
    const items = await auditRepository(repoRoot);
    await applySelectedUpdates({ repoRoot, items, selectedIds, lane, expectedVersions });
    process.stdout.write(`Applied ${selectedIds.length} selected update(s). Review and test the diff before publishing.\n`);
    return;
  }
  usage();
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
