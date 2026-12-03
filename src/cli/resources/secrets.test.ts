import { describe, expect, it } from 'vitest';

import type { SecretIntakeView } from '../../modules/secret-intake/service.js';
import { getResource } from '../crud.js';
import { lookup } from '../registry.js';
import './secrets.js';

describe('ncl secrets intake output', () => {
  it.each([
    ['slack:UADMIN', 'slack:UADMIN enters the value'],
    [null, 'Someone who may enter it enters the value'],
  ])('names the person the form went to: %s', (deliveredToUser, expected) => {
    const view: SecretIntakeView = {
      intakeId: 'si-1',
      secretName: 'Example-Key',
      secrets: ['Example-Key'],
      mode: 'create',
      status: 'pending',
      detail: null,
      deliveredTo: deliveredToUser ?? 'the requesting conversation (general)',
      deliveredToUser,
      expiresAt: '2026-01-01T00:00:00.000Z',
      groups: [],
      workgroups: [],
      reservedFor: null,
      clientCredentials: null,
    };
    const text = getResource('secrets')?.customOperations?.intake?.formatHuman?.(view);
    expect(text).toContain(expected);
    expect(text).not.toContain('The owner');
  });
});

describe('ncl secrets arguments', () => {
  it('declares no argument that dispatch auto-fills for a group-scoped agent', () => {
    // dispatch fills `group` and `agent_group_id` with the caller's own id, which would turn a workgroup-only grant
    // into a permanent group grant as well.
    const verbs = getResource('secrets')?.customOperations ?? {};
    const declared = Object.values(verbs).flatMap((op) => (op.args ?? []).map((a) => a.name));
    expect(declared).toContain('groups');
    expect(declared).not.toContain('group');
    expect(declared).not.toContain('agent_group_id');
  });

  it('declares which args may arrive as a list, so dispatch refuses a list anywhere else', () => {
    expect(lookup('secrets-intake')?.listArgs).toEqual(['host_pattern', 'field', 'groups', 'workgroups']);
    expect(lookup('secrets-grant')?.listArgs).toEqual(['groups', 'workgroups']);
  });
});
