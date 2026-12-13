import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const RUNNER_ID = 'nanoclaw-runner';

type PluginRow = {
  id?: string;
  source: { type: string; path?: string };
  features: { server?: boolean };
  state: { status: string };
};

type Inventory = { location: { directory: string }; data: PluginRow[] };

export function openCode2Plugins(bootstrapRoot: string, commentRule: boolean) {
  const expected = [
    { id: RUNNER_ID, path: fileURLToPath(new URL('./opencode2-runner', import.meta.url)) },
    ...(commentRule ? [{ id: 'comment-rule', path: join(bootstrapRoot, 'integrations/opencode2/comment-rule') }] : []),
    { id: 'nanoclaw-guard', path: join(bootstrapRoot, 'plugins/workflow/hooks/guards/opencode2') },
  ];
  return {
    plugins: expected.map(({ path }) => path),
    async verify(
      client: {
        plugin: {
          list(input: { location: { directory: string } }, options: { signal: AbortSignal }): Promise<Inventory>;
        };
      },
      directory: string,
      cancellation?: AbortSignal,
    ) {
      // A cold location can initially report an empty inventory, even after session.create returns.
      const timeout = AbortSignal.timeout(10000);
      const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
      let data: PluginRow[];
      try {
        for (;;) {
          signal.throwIfAborted();
          const inventory = await client.plugin.list({ location: { directory } }, { signal });
          signal.throwIfAborted();
          if (inventory?.location?.directory !== directory) throw new Error('OpenCode 2 returned a different location');
          data = inventory.data;
          if (!Array.isArray(data) || data.some((row) => !row?.source?.type || !row.state?.status || !row.features)) {
            throw new Error('Malformed OpenCode 2 plugin inventory');
          }
          if (data.length) break;
          await delay(25, undefined, { signal });
        }
      } catch (error) {
        if (signal.aborted)
          throw new Error('OpenCode 2 plugin admission interrupted before verifying active plugins', { cause: error });
        throw error;
      }
      // Failed revisions can leave the previous hooks installed. Never accept that mixed generation.
      const external = data.filter((row) => row.source.type !== 'builtin' || expected.some(({ id }) => id === row.id));
      for (const [index, plugin] of expected.entries()) {
        const row = external[index];
        if (
          row?.id !== plugin.id ||
          row.source.type !== 'local' ||
          row.source.path !== plugin.path ||
          row.state.status !== 'active' ||
          row.features.server !== true
        ) {
          throw new Error(`OpenCode 2 requires active ${plugin.id} at ${plugin.path} in position ${index + 1}`);
        }
      }
      if (external.length !== expected.length) throw new Error('OpenCode 2 found unexpected or duplicate plugins');
    },
  };
}
