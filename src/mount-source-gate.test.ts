import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, expect, it } from 'vitest';

import { DATA_DIR, GROUPS_DIR } from './config.js';
import { exposedReadonlyOverlays, pinMountSources } from './mount-source-gate.js';
import type { VolumeMount } from './providers/provider-container-registry.js';

const groupFolder = { hostPath: '/groups/a', containerPath: '/workspace/agent', readonly: false };
const pluginsOverlay = { hostPath: '/groups/a/plugins', containerPath: '/workspace/agent/plugins', readonly: true };

describe('exposedReadonlyOverlays', () => {
  it.each([
    ['an overlay on its only route', [groupFolder, pluginsOverlay], []],
    [
      'an overlay two folders down, which must not gain a bind per folder',
      [
        { hostPath: '/session', containerPath: '/workspace', readonly: false },
        { hostPath: '/session/creds/one/keys', containerPath: '/workspace/creds/one/keys', readonly: true },
      ],
      [],
    ],
    [
      'a read-only view elsewhere, which leaves the writable original alone',
      [groupFolder, { hostPath: '/groups/a/voices', containerPath: '/workspace/voices', readonly: true }],
      [],
    ],
    [
      'a second writable bind of the same source',
      [
        groupFolder,
        pluginsOverlay,
        { hostPath: '/groups/a/plugins', containerPath: '/workspace/agent/planted', readonly: false },
      ],
      ['/groups/a/plugins'],
    ],
    [
      'a writable bind inside the overlay',
      [
        groupFolder,
        pluginsOverlay,
        { hostPath: '/groups/a/plugins/inner', containerPath: '/workspace/agent/planted', readonly: false },
      ],
      ['/groups/a/plugins'],
    ],
    [
      'a second writable bind of the folder around it',
      [groupFolder, pluginsOverlay, { hostPath: '/groups/a', containerPath: '/workspace/again', readonly: false }],
      ['/groups/a/plugins'],
    ],
  ])('%s', (_label, mounts, exposed) => {
    expect(exposedReadonlyOverlays(mounts)).toEqual(exposed);
  });
});

describe('pinMountSources — hostProtectedReadonly overlap rejection', () => {
  it('rejects ancestor, exact, descendant, and symlinked writable mounts overlapping a host-protected read-only source while keeping disjoint and read-only mounts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-mount-gate-'));
    try {
      const sessionsRoot = path.join(root, 'data', 'v2-sessions');
      const sessionPath = path.join(sessionsRoot, 'ag-1', 'sess-1');
      const stateRoot = path.join(sessionsRoot, 'ag-1', '.context', 'sess-1.state');
      const opencodeConfig = path.join(stateRoot, 'opencode2-config');
      const opencodeAgent = path.join(opencodeConfig, 'agent');
      const agyConfig = path.join(stateRoot, 'agy-config');
      const aliasLink = path.join(root, 'sessions-alias');
      fs.mkdirSync(sessionPath, { recursive: true });
      fs.mkdirSync(opencodeAgent, { recursive: true });
      fs.mkdirSync(agyConfig, { recursive: true });
      fs.symlinkSync(sessionsRoot, aliasLink, 'dir');

      const mounts: VolumeMount[] = [
        { hostPath: sessionPath, containerPath: '/workspace', readonly: false },
        { hostPath: agyConfig, containerPath: '/home/node/.gemini/config', readonly: false },
        {
          hostPath: opencodeConfig,
          containerPath: '/etc/opencode',
          readonly: true,
          hostProtectedReadonly: true,
        },
        // Overlapping writable mounts: ancestor, exact, descendant, and symlink to ancestor.
        { hostPath: sessionsRoot, containerPath: '/workspace/extra/v2-sessions', readonly: false },
        { hostPath: opencodeConfig, containerPath: '/workspace/extra/oc-exact', readonly: false },
        { hostPath: opencodeAgent, containerPath: '/workspace/extra/oc-agent', readonly: false },
        { hostPath: aliasLink, containerPath: '/workspace/extra/oc-alias', readonly: false },
        // Read-only mount of the ancestor stays allowed.
        { hostPath: sessionsRoot, containerPath: '/workspace/extra/v2-sessions-ro', readonly: true },
      ];

      const admitted = pinMountSources(mounts, [], 'ag-1', sessionsRoot);
      const containerPaths = admitted.map((m) => m.containerPath);
      expect(containerPaths).toContain('/workspace');
      expect(containerPaths).toContain('/home/node/.gemini/config');
      expect(containerPaths).toContain('/etc/opencode');
      expect(containerPaths).toContain('/workspace/extra/v2-sessions-ro');
      expect(containerPaths).not.toContain('/workspace/extra/v2-sessions');
      expect(containerPaths).not.toContain('/workspace/extra/oc-exact');
      expect(containerPaths).not.toContain('/workspace/extra/oc-agent');
      expect(containerPaths).not.toContain('/workspace/extra/oc-alias');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('unconditionally rejects writable mounts targeting another session or leftover opencode2-config even when /etc/opencode is absent from this spawn', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-mount-gate-unconditional-'));
    try {
      const sessionsRoot = path.join(root, 'data', 'v2-sessions');
      const ownSession = path.join(sessionsRoot, 'ag-1', 'sess-1');
      const ownClaudeShared = path.join(sessionsRoot, 'ag-1', '.claude-shared');
      const ownAgyConfig = path.join(sessionsRoot, 'ag-1', '.context', 'sess-1.state', 'agy-config');
      const ownLeftoverOpenCode = path.join(sessionsRoot, 'ag-1', '.context', 'sess-1.state', 'opencode2-config');
      const otherGroup = path.join(sessionsRoot, 'ag-other');
      const otherContext = path.join(otherGroup, '.context');
      const otherState = path.join(otherContext, 'sess-other.state');
      const otherOpenCode = path.join(otherState, 'opencode2-config');
      const otherOpenCodeSkill = path.join(otherOpenCode, 'skill');
      const otherOldOpenCode = path.join(otherState, 'opencode-config');
      for (const dir of [
        ownSession,
        ownClaudeShared,
        ownAgyConfig,
        ownLeftoverOpenCode,
        otherOpenCodeSkill,
        otherOldOpenCode,
      ]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Notice NO /etc/opencode mount in this spawn (simulating withheld OpenCode staging).
      const mounts: VolumeMount[] = [
        { hostPath: ownSession, containerPath: '/workspace', readonly: false },
        { hostPath: ownClaudeShared, containerPath: '/home/node/.claude', readonly: false },
        { hostPath: ownAgyConfig, containerPath: '/home/node/.gemini/config', readonly: false },
        { hostPath: ownLeftoverOpenCode, containerPath: '/workspace/extra/own-leftover', readonly: false },
        { hostPath: otherGroup, containerPath: '/workspace/extra/other-group', readonly: false },
        { hostPath: otherContext, containerPath: '/workspace/extra/other-context', readonly: false },
        { hostPath: otherState, containerPath: '/workspace/extra/other-state', readonly: false },
        { hostPath: otherOpenCode, containerPath: '/workspace/extra/other-opencode', readonly: false },
        { hostPath: otherOpenCodeSkill, containerPath: '/workspace/extra/other-opencode-skill', readonly: false },
        { hostPath: otherOldOpenCode, containerPath: '/workspace/extra/other-old-opencode', readonly: false },
        { hostPath: otherOpenCode, containerPath: '/workspace/extra/other-opencode-ro', readonly: true },
      ];

      const admitted = pinMountSources(mounts, [], 'ag-1', sessionsRoot);
      const containerPaths = admitted.map((m) => m.containerPath);
      expect(containerPaths).toEqual([
        '/workspace',
        '/home/node/.claude',
        '/home/node/.gemini/config',
        '/workspace/extra/other-opencode-ro',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects writable mounts overlapping host config staging roots (data/locks and groups/.tmp-config-stage) while admitting normal group dirs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-mount-gate-staging-'));
    try {
      const dataDir = path.join(root, 'data');
      const groupsDir = path.join(root, 'groups');
      const sessionsRoot = path.join(dataDir, 'v2-sessions');
      const locksRoot = path.join(dataDir, 'locks');
      const lockStage = path.join(locksRoot, 'container-config', '.stage');
      const groupsStage = path.join(groupsDir, '.tmp-config-stage');
      const groupDir = path.join(groupsDir, 'ag-1');
      const locksAlias = path.join(root, 'locks-alias');
      const groupsStageAlias = path.join(root, 'groups-stage-alias');
      for (const dir of [sessionsRoot, lockStage, groupsStage, groupDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.symlinkSync(locksRoot, locksAlias, 'dir');
      fs.symlinkSync(groupsStage, groupsStageAlias, 'dir');

      const mounts: VolumeMount[] = [
        { hostPath: groupDir, containerPath: '/workspace/agent', readonly: false },
        { hostPath: dataDir, containerPath: '/workspace/extra/data', readonly: false },
        { hostPath: locksRoot, containerPath: '/workspace/extra/locks', readonly: false },
        { hostPath: lockStage, containerPath: '/workspace/extra/lock-stage', readonly: false },
        { hostPath: locksAlias, containerPath: '/workspace/extra/locks-alias', readonly: false },
        { hostPath: groupsDir, containerPath: '/workspace/extra/groups-all', readonly: false },
        { hostPath: groupsStage, containerPath: '/workspace/extra/groups-stage', readonly: false },
        { hostPath: groupsStageAlias, containerPath: '/workspace/extra/groups-stage-alias', readonly: false },
        { hostPath: locksRoot, containerPath: '/workspace/extra/locks-ro', readonly: true },
      ];

      const admitted = pinMountSources(mounts, [], 'ag-1', sessionsRoot, [locksRoot, groupsStage]);
      expect(admitted.map((m) => m.containerPath)).toEqual(['/workspace/agent', '/workspace/extra/locks-ro']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('blocks both default DATA_DIR/locks/container-config/.stage and GROUPS_DIR/.tmp-config-stage when invoked with production defaults', () => {
    const mounts: VolumeMount[] = [
      { hostPath: path.join(GROUPS_DIR, 'example-group'), containerPath: '/workspace/agent', readonly: false },
      {
        hostPath: path.join(DATA_DIR, 'locks', 'container-config', '.stage'),
        containerPath: '/workspace/extra/default-lock-stage',
        readonly: false,
      },
      {
        hostPath: path.join(GROUPS_DIR, '.tmp-config-stage'),
        containerPath: '/workspace/extra/default-groups-stage',
        readonly: false,
      },
      { hostPath: path.join(DATA_DIR, 'locks'), containerPath: '/workspace/extra/default-locks-ro', readonly: true },
    ];

    const admitted = pinMountSources(mounts, [], 'ag-1');
    expect(admitted.map((m) => m.containerPath)).toEqual(['/workspace/agent', '/workspace/extra/default-locks-ro']);
  });
});
