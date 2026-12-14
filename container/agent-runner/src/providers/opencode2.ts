import { OPENCODE_MODEL_SLUG_RE } from './model-vocabulary.js';
import { openCode2HostLaunch } from './opencode2-host.js';
import { openCode2Runtime } from './opencode2-runtime.js';
import { registerProvider } from './provider-registry.js';
import type { AgentProvider, ProviderEvent, ProviderOptions } from './types.js';

type Turn = Parameters<ReturnType<typeof openCode2Runtime>['submit']>[0];
type Lease = Parameters<typeof openCode2Runtime>[0];

export type OpenCode2Options = ProviderOptions & {
  openCode2?: {
    lease(launch: ReturnType<typeof openCode2HostLaunch>, cwd: string, signal: AbortSignal): Promise<Lease>;
    reservePrompt: Turn['reservePrompt'];
  };
};

function provider(options: OpenCode2Options): AgentProvider {
  const bindings = options.openCode2;
  if (typeof bindings?.lease !== 'function' || typeof bindings.reservePrompt !== 'function')
    throw new Error('OpenCode 2 requires a managed lease and prompt reservation');
  const launch = openCode2HostLaunch(options.env ?? {});
  return {
    supportsNativeSlashCommands: false,
    isSessionInvalid: () => false,
    registerMemorySessionHook() {
      throw new Error('OpenCode 2 memory integration is not active');
    },
    query(input) {
      if (input.attachments?.length || input.systemContext?.instructions)
        throw new Error('OpenCode 2 accepts only text in the isolated runner');
      const model = input.model ?? options.model;
      if (!model || !OPENCODE_MODEL_SLUG_RE.test(model)) throw new Error('Expected an explicit OpenCode 2 model');
      const slash = model.indexOf('/');
      const variant = input.effort ?? options.effort;
      const controller = new AbortController();
      const { signal } = controller;
      const events = async function* (): AsyncGenerator<ProviderEvent> {
        signal.throwIfAborted();
        const lease = await bindings.lease(launch, input.cwd, signal);
        signal.throwIfAborted();
        if (lease.cwd !== input.cwd) throw new Error('OpenCode 2 lease location mismatch');
        const result = await openCode2Runtime(lease).submit({
          model: { providerID: model.slice(0, slash), id: model.slice(slash + 1), variant },
          text: input.prompt,
          sessionID: input.continuation,
          signal,
          reservePrompt: bindings.reservePrompt,
        });
        yield { type: 'init', continuation: result.sessionID };
        yield { type: 'result', text: result.text, answeredPrompts: [result.id] };
      };
      return {
        resolvedModel: model,
        resolvedEffort: variant ?? null,
        events: events(),
        abort: () => controller.abort(),
        end() {},
        push() {
          throw new Error('OpenCode 2 requires a separate query for follow-ups');
        },
      };
    },
  };
}

registerProvider('opencode2', provider, { testOnly: true });
