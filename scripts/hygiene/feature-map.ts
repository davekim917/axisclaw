import fs from 'node:fs';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

/**
 * Every MCP tool the runner registers and every container skill is named by a docs/feature-map entry or by its
 * shrink-only ledger, unmapped.json. A new tool or skill therefore lands with an entry: the ledger may not grow.
 */
const MAP_DIR = path.join('docs', 'feature-map');
const TOOLS_DIR = path.join('container', 'agent-runner', 'src', 'mcp-tools');
const SKILLS_DIR = path.join('container', 'skills');
const TOOL_RE = /tool:\s*\{\s*name:\s*'([a-z_]+)'/g;
const SECTIONS = ['**Triggered by:**', '**Success looks like:**', '**Observe it:**', '**Verify:**'];

export interface FeatureMapFinding {
  kind: string;
  location: string;
  message: string;
}

interface Ledger {
  max: { mcp_tools: number; skills: number };
  mcp_tools: string[];
  skills: string[];
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return sourceFiles(p);
    return d.name.endsWith('.ts') && !d.name.endsWith('.test.ts') ? [p] : [];
  });
}

export function registeredTools(root: string): Set<string> {
  const names = new Set<string>();
  const dir = path.join(root, TOOLS_DIR);
  if (!fs.existsSync(dir)) return names;
  for (const file of sourceFiles(dir)) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(TOOL_RE)) names.add(m[1]);
  }
  return names;
}

export function containerSkills(root: string): Set<string> {
  const dir = path.join(root, SKILLS_DIR);
  if (!fs.existsSync(dir)) return new Set();
  return new Set(
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, 'SKILL.md')))
      .map((d) => d.name),
  );
}

export function featureMapFindings(root: string): FeatureMapFinding[] {
  const findings: FeatureMapFinding[] = [];
  const add = (kind: string, location: string, message: string) => findings.push({ kind, location, message });
  const mapDir = path.join(root, MAP_DIR);
  if (!fs.existsSync(path.join(root, TOOLS_DIR)) && !fs.existsSync(path.join(root, SKILLS_DIR))) return findings;
  if (!fs.existsSync(path.join(mapDir, 'unmapped.json'))) {
    add('no-map', 'docs/feature-map', 'the tree has MCP tools or container skills but no feature map ledger');
    return findings;
  }
  const tools = registeredTools(root);
  const skills = containerSkills(root);
  const mappedTools = new Set<string>();
  const mappedSkills = new Set<string>();
  const ranks: number[] = [];

  for (const file of fs.readdirSync(mapDir).filter((f) => f.endsWith('.md') && f !== 'README.md')) {
    const location = path.posix.join('docs/feature-map', file);
    const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(fs.readFileSync(path.join(mapDir, file), 'utf8'));
    if (!m) {
      add('no-frontmatter', location, 'an entry opens with --- frontmatter (see docs/feature-map/README.md)');
      continue;
    }
    const meta = (parseYaml(m[1]) ?? {}) as { feature?: unknown; rank?: unknown; mcp_tools?: unknown; skills?: unknown };
    if (meta.feature !== file.replace(/\.md$/, '')) add('feature-name', location, 'feature: must equal the file name');
    if (typeof meta.rank === 'number') ranks.push(meta.rank);
    else add('rank', location, 'rank: must be a number');
    for (const [key, known, into] of [
      ['mcp_tools', tools, mappedTools],
      ['skills', skills, mappedSkills],
    ] as const) {
      const names = Array.isArray(meta[key]) ? (meta[key] as unknown[]) : [];
      for (const name of names) {
        if (typeof name === 'string' && known.has(name)) into.add(name);
        else add('unknown-name', location, `${key} names "${String(name)}", which does not exist`);
      }
    }
    for (const section of SECTIONS) {
      if (!m[2].includes(section)) add('missing-section', location, `no ${section} section`);
    }
  }
  const sorted = [...ranks].sort((a, b) => a - b);
  if (sorted.some((r, i) => r !== i + 1)) add('rank', 'docs/feature-map', `ranks must be 1..n with no gaps: ${sorted}`);

  const ledgerPath = 'docs/feature-map/unmapped.json';
  const ledger = JSON.parse(fs.readFileSync(path.join(root, ledgerPath), 'utf8')) as Ledger;
  for (const [key, known, mapped, label] of [
    ['mcp_tools', tools, mappedTools, 'MCP tool'],
    ['skills', skills, mappedSkills, 'container skill'],
  ] as const) {
    const listed = new Set(ledger[key]);
    for (const name of known) {
      if (!mapped.has(name) && !listed.has(name)) {
        add('unmapped', name, `${label} with no docs/feature-map entry: add one that names it (README there)`);
      }
    }
    for (const name of listed) {
      if (mapped.has(name)) add('ledger-stale', ledgerPath, `"${name}" is mapped now: remove it from ${key}`);
      else if (!known.has(name)) add('ledger-stale', ledgerPath, `"${name}" no longer exists: remove it from ${key}`);
    }
    if (listed.size > ledger.max[key]) {
      add('ledger-grew', ledgerPath, `${key} lists ${listed.size}, over its max of ${ledger.max[key]}: the ledger only shrinks`);
    }
  }
  return findings;
}
