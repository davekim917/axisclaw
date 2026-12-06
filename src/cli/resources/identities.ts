import {
  linkUserIdentities,
  listUserIdentityLinks,
  unlinkUserIdentity,
  type UserIdentityLinkGroup,
} from '../../db/user-identity-links.js';
import { registerResource } from '../crud.js';

registerResource({
  name: 'identity',
  plural: 'identities',
  table: 'user_identity_links',
  description:
    'Explicit cross-platform identity links declaring which platform user ids belong to one human. Operator-only.',
  idColumn: 'user_id',
  columns: [
    {
      name: 'user_id',
      type: 'string',
      description: 'Namespaced platform user id (e.g. discord:123 or slack-north:U1).',
    },
    { name: 'person_id', type: 'string', description: 'Shared person group id.' },
    { name: 'created_at', type: 'string', description: 'When this account was linked.' },
  ],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      hostOnly: true,
      description: 'List all linked cross-platform identity groups. OPERATOR-ONLY.',
      args: [],
      examples: ['ncl identities list'],
      handler: async () => listUserIdentityLinks(),
      formatHuman: (data) => {
        const groups = data as UserIdentityLinkGroup[];
        if (groups.length === 0) return 'No linked identities.';
        return groups.map((g) => `${g.personId}  ${g.userIds.join(' <-> ')}`).join('\n');
      },
    },
    link: {
      access: 'open',
      hostOnly: true,
      description: 'Link two platform user ids as the same human. OPERATOR-ONLY.',
      args: [
        { name: 'user', type: 'string', required: true, description: 'First platform user id.' },
        { name: 'with', type: 'string', required: true, description: 'Second platform user id to link with --user.' },
      ],
      examples: ['ncl identities link --user discord:123 --with slack-north:U456'],
      handler: async (args) => linkUserIdentities(args.user as string, args.with as string),
      formatHuman: (data) => {
        const res = data as { personId: string; userIds: string[] };
        return `Linked (${res.personId}): ${res.userIds.join(' <-> ')}`;
      },
    },
    unlink: {
      access: 'open',
      hostOnly: true,
      description: 'Unlink one platform user id from its linked person group. OPERATOR-ONLY.',
      args: [{ name: 'user', type: 'string', required: true, description: 'Platform user id to unlink.' }],
      examples: ['ncl identities unlink --user slack-north:U456'],
      handler: async (args) => unlinkUserIdentity(args.user as string),
      formatHuman: (data) => {
        const res = data as { unlinked: string; remaining: string[] };
        return res.remaining.length > 0
          ? `Unlinked ${res.unlinked}. Remaining: ${res.remaining.join(' <-> ')}`
          : `Unlinked ${res.unlinked} (group dissolved).`;
      },
    },
  },
});
