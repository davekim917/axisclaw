import { describe, expect, it } from 'vitest';

import { UPDATE_CONTAINER_PROMPT } from './discord-slash-commands.js';

describe('/update-container deterministic workflow', () => {
  it('delegates detection and mutation to the shared CLI behind approval', () => {
    expect(UPDATE_CONTAINER_PROMPT).toContain('scripts/container-updates.ts audit --format json');
    expect(UPDATE_CONTAINER_PROMPT).toContain('scripts/container-updates.ts apply --repo <clone> --items');
    expect(UPDATE_CONTAINER_PROMPT).toContain('do not clone, edit, branch, commit, push, or open a PR before');
    expect(UPDATE_CONTAINER_PROMPT).toContain('Keep host and container changes in separate NanoClaw PRs');
    expect(UPDATE_CONTAINER_PROMPT).toContain('Never merge, deploy, restart services');
  });

  it('tells the agent to report a hold with its release condition, and never to offer a held item', () => {
    expect(UPDATE_CONTAINER_PROMPT).toMatch(
      /item is held[^\n]*`hold\.reason`[^\n]*`hold\.releaseWhen`[^\n]*Never offer a held item for approval/,
    );
  });

  it('tells the agent to report a package that moved, and never to apply a superseded item', () => {
    expect(UPDATE_CONTAINER_PROMPT).toMatch(/superseded[^\n]*`successor`[^\n]*never apply it/);
    expect(UPDATE_CONTAINER_PROMPT).toMatch(/outdated item[^\n]*`successor`/);
    expect(UPDATE_CONTAINER_PROMPT).toMatch(/outdated item[^\n]*`detail`/);
  });

  it('does not ask the agent to scrape release sources itself', () => {
    expect(UPDATE_CONTAINER_PROMPT).not.toContain('npm view');
    expect(UPDATE_CONTAINER_PROMPT).not.toContain('gh release view');
    expect(UPDATE_CONTAINER_PROMPT).not.toContain('extract every package install');
  });
});
