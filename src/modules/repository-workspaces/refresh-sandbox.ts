import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { provenBindFile, provenBindSource, runSandbox, type SandboxMount } from '../../git-sandbox.js';

/**
 * Every Git step of a refresh, run in the git sandbox. Containers write the canonical's .git, so whatever its config
 * names would run in here, never on the host; the old host hardening still applies, so a refresh behaves as before:
 * hooks, fsmonitor and signature programs off, and every filter the repository defines replaced by `cat`. Expected
 * refusals print a reason and exit 0; an unexpected Git failure exits non-zero, since every result is assigned before
 * it is tested.
 */
const REFRESH_SCRIPT = [
  'set -eu',
  'repo=$1',
  'cd "$repo"',
  'refuse() { printf "RESULT refused %s\\n" "$1"; exit 0; }',
  'if keys=$(git -c core.hooksPath=/dev/null config --includes --name-only --get-regexp "^filter\\..*\\.(clean|smudge|process|required)$"); then :; else rc=$?; [ "$rc" -eq 1 ] || exit "$rc"; keys=""; fi',
  'F=""',
  'for key in $keys; do',
  '  case "$key" in filter.*.clean|filter.*.smudge|filter.*.process|filter.*.required) ;; *) refuse "a filter name it cannot neutralise" ;; esac',
  '  case "$key" in *[!A-Za-z0-9._-]*) refuse "a filter name it cannot neutralise" ;; esac',
  '  n=${key#filter.}; n=${n%.*}',
  '  F="$F --config-env=filter.$n.clean=NANOCLAW_GIT_CAT --config-env=filter.$n.smudge=NANOCLAW_GIT_CAT --config-env=filter.$n.process=NANOCLAW_GIT_EMPTY --config-env=filter.$n.required=NANOCLAW_GIT_FALSE"',
  'done',
  // $F is unquoted on purpose: every token in it was checked above to hold no space or glob character.
  'g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c credential.helper= -c log.showSignature=false -c gpg.program=/bin/false -c submodule.recurse=false $F "$@"; }',
  'common=$(g rev-parse --path-format=absolute --git-common-dir)',
  '[ "$common" = "$repo/.git" ] || refuse "its Git common dir (commondir) does not resolve to its own .git"',
  'bare=$(g rev-parse --is-bare-repository)',
  '[ "$bare" = false ] || refuse "it is not a normal clone"',
  'top=$(g rev-parse --show-toplevel)',
  '[ "$top" = "$repo" ] || refuse "its repository identity is ambiguous"',
  'status=$(g status --porcelain=v1 --untracked-files=all --ignore-submodules=all)',
  '[ -z "$status" ] || refuse "it has local modifications"',
  'if ref=$(g symbolic-ref --quiet refs/remotes/origin/HEAD); then :; else refuse "origin/HEAD is not resolved"; fi',
  'case "$ref" in refs/remotes/origin/*) ;; *) refuse "origin/HEAD is not resolved" ;; esac',
  'oid=$(g rev-parse --verify "$ref^{commit}")',
  // Detached, so the canonical never reserves a branch a topic worktree needs.
  'g checkout -q --no-recurse-submodules --detach "$ref"',
  'printf "RESULT ok %s %s\\n" "$oid" "$ref"',
].join('\n');
const REFRESH_SANDBOX_ENV = {
  HOME: '/tmp',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_NO_LAZY_FETCH: '1',
  NANOCLAW_GIT_EMPTY: '',
  NANOCLAW_GIT_CAT: '/bin/cat',
  NANOCLAW_GIT_FALSE: 'false',
};
const REFRESH_SANDBOX_TIMEOUT_MS = 5 * 60 * 1000;

function readDetachedHead(gitDir: string): string {
  const head = path.join(gitDir, 'HEAD');
  const stat = fs.lstatSync(head);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('canonical HEAD is not a regular file');
  return fs.readFileSync(head, 'utf8').trim();
}

/**
 * Read-only overlays over a canonical's .git for the parts agent containers get read-only, so a program the repository
 * names may run in the sandbox but can change no more of the canonical than an agent can. `extra` adds files the
 * caller also keeps fixed.
 */
export function canonicalGitOverlays(gitDir: string, extra: readonly string[] = []): SandboxMount[] {
  const overlays: SandboxMount[] = [];
  for (const name of ['config', 'commondir', ...extra]) {
    if (fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false })) {
      const file = provenBindFile(gitDir, name);
      overlays.push({ source: file, target: file, readonly: true });
    }
  }
  for (const components of [['hooks'], ['objects', 'info']]) {
    if (fs.lstatSync(path.join(gitDir, ...components), { throwIfNoEntry: false })) {
      const dir = provenBindSource(gitDir, ...components);
      overlays.push({ source: dir, target: dir, readonly: true });
    }
  }
  return overlays;
}

/** The canonical read-write at its own path, under the agent overlays. */
export function refreshSandboxMounts(source: string): SandboxMount[] {
  return [{ source, target: source, readonly: false }, ...canonicalGitOverlays(path.join(source, '.git'))];
}

/**
 * Refreshes `canonical` (already proved to have the canonical layout, and held under its repository lock) in the git
 * sandbox: detached at origin/HEAD, or refused with the reason the script printed.
 */
export async function refreshInSandbox(canonical: string, image: string): Promise<{ oid: string; ref: string }> {
  const source = provenBindSource(path.dirname(canonical), path.basename(canonical));
  const gitDir = path.join(source, '.git');
  let stdout: string;
  try {
    stdout = await runSandbox({
      name: `nanoclaw-git-sandbox-refresh-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`,
      image,
      mounts: refreshSandboxMounts(source),
      entrypoint: 'sh',
      argv: ['-c', REFRESH_SCRIPT, 'sh', source],
      env: REFRESH_SANDBOX_ENV,
      timeoutMs: REFRESH_SANDBOX_TIMEOUT_MS,
      memory: '1g',
      pids: 64,
      cpus: '1',
    });
  } catch (err) {
    throw new Error(`canonical refresh sandbox failed: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  const result = stdout
    .split('\n')
    .reverse()
    .find((line) => line.startsWith('RESULT '));
  const refused = result && /^RESULT refused (.+)$/.exec(result);
  if (refused) throw new Error(`canonical repository refresh refused: ${refused[1]}`);
  const ok = result && /^RESULT ok ([0-9a-f]{40}|[0-9a-f]{64}) (refs\/remotes\/origin\/\S+)$/.exec(result);
  if (!ok) throw new Error('canonical refresh sandbox printed no result');
  // The repository's own programs share that stdout, so the result is checked against the file the checkout wrote.
  if (readDetachedHead(gitDir) !== ok[1]) throw new Error('canonical refresh result does not match the canonical HEAD');
  return { oid: ok[1]!, ref: ok[2]! };
}
