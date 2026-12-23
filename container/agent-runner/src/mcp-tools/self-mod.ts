/**
 * Self-modification MCP tools: install_packages, add_mcp_server.
 *
 * Both are fire-and-forget — the tool writes a system action row and returns
 * immediately. The host processes the request (including admin approval)
 * and notifies the agent via a chat message when complete. Admin approval
 * is approval to apply the change: `install_packages` auto-rebuilds the
 * per-agent image and restarts the container; `add_mcp_server` just
 * updates `container.json` and restarts (bun runs TS directly — no build
 * step needed for a pure MCP wiring change).
 *
 * The container is untrusted, so neither tool validates its input beyond what
 * it needs to build the request: the host's precheck validates it before any
 * approval card and reports a rejection to the agent as a message.
 */
import { deniedModelFor } from '../denied-models.js';
import { writeMessageOut } from '../db/messages-out.js';
import { switchStickyModel } from '../modules/mailbox/index.js';
import { getConfig } from '../config.js';
import { providerContract } from '../providers/contract.js';
import {
  AGENT_CHANGE_MODEL_EFFORTS,
  agentChangeModelEffortsForProvider,
  isOpenCodeModelAlias,
  sessionPinVocabulary,
  supportedEffortsForModel,
} from '../providers/model-vocabulary.js';
import { registerTools } from './server.js';
import { err, generateId, log, ok } from './tool-helpers.js';
import type { McpToolDefinition } from './types.js';

/**
 * Forwarded unvalidated: the container is untrusted and the host's precheck validates before any approval card.
 * Deliberately a subset of what `parseMcpServerConfig` accepts: `cwd` has no self-mod form the host would keep.
 */
const MCP_SERVER_FIELDS = ['type', 'command', 'args', 'env', 'url', 'headers', 'instructions'] as const;

export const installPackages: McpToolDefinition = {
  tool: {
    name: 'install_packages',
    description:
      'Install apt and/or npm packages into YOUR per-agent container image so they persist for all future turns — use this over a workspace `pnpm install` (which only lasts the current turn) whenever the user asks you to add a capability for good. Requires admin approval; fire-and-forget. The host validates the request (package names: lowercase letters, digits and ._+- for apt, a plain or @scoped name for npm, no version specs; at most 20 packages); a rejection or an approval decision arrives later as a message. On approval, the image is rebuilt and the container is restarted automatically.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        apt: {
          type: 'array',
          items: { type: 'string' },
          description: 'apt packages to install (names only, no version specs or flags)',
        },
        npm: {
          type: 'array',
          items: { type: 'string' },
          description: 'npm packages to install globally (names only, no version specs)',
        },
        reason: { type: 'string', description: 'Why these packages are needed' },
      },
    },
  },
  async handler(args) {
    const hasPackages = (value: unknown) => Array.isArray(value) && value.length > 0;
    if (!hasPackages(args.apt) && !hasPackages(args.npm)) {
      return err('Provide at least one package in apt or npm');
    }

    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'install_packages',
        apt: args.apt ?? [],
        npm: args.npm ?? [],
        reason: typeof args.reason === 'string' ? args.reason : '',
      }),
    });

    log(`install_packages: ${requestId}`);
    return ok(
      'Package install request submitted. The host validates it; you will get a message if it is rejected, and when admin approves or denies it.',
    );
  },
};

export const addMcpServer: McpToolDefinition = {
  tool: {
    name: 'add_mcp_server',
    description:
      'Wire an EXISTING third-party MCP server into YOUR per-agent runtime config. Provide EITHER the local `command` + optional `args`/`env` (e.g. `npx @modelcontextprotocol/server-github`; browse options at https://mcp.so), OR the remote Streamable HTTP `url` of a hosted server (HTTPS; plain HTTP only for localhost / host.docker.internal) with optional `headers`. Requires admin approval; fire-and-forget. The host validates the request before any approval card (server name, transport fields, no credentials in the url, headers limited to known configuration headers or the OneCLI placeholder); a rejection arrives later as a message, as does the approval decision. Never ask the user for credentials or fabricate credential-setup instructions — OneCLI handles them: use `"onecli-managed"` as the placeholder value for any credential env var, header, or config field the server needs (e.g. `headers: { "Authorization": "Bearer onecli-managed" }`). After the server is installed and the container restarts, load the `onecli-gateway` skill for the full credential-handling flow (connect URLs, stubs, error recovery).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: {
          type: 'string',
          description: 'MCP server name (unique identifier): 1-64 letters, digits, "_" or "-"',
        },
        type: { type: 'string', description: 'Optional transport: "stdio" (with command) or "http" (with url)' },
        command: { type: 'string', description: 'Command to run a local stdio MCP server' },
        args: { type: 'array', items: { type: 'string' }, description: 'Command arguments (command only)' },
        env: { type: 'object', description: 'Environment variables for the server (command only)' },
        url: {
          type: 'string',
          description:
            'Streamable HTTP MCP endpoint (HTTPS; plain HTTP only for localhost / host.docker.internal). Mutually exclusive with command.',
        },
        headers: {
          type: 'object',
          description:
            'HTTP headers for a remote server (url only). Credential headers must use the "onecli-managed" placeholder — the gateway substitutes the real secret at the proxy boundary.',
        },
        instructions: { type: 'string', description: 'Optional usage notes for agents that use this server' },
      },
      required: ['name'],
    },
  },
  async handler(args) {
    const name = typeof args.name === 'string' ? args.name : '';
    if (!name) return err('name is required');

    const fields = Object.fromEntries(
      MCP_SERVER_FIELDS.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]),
    );
    const requestId = generateId();
    await writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({ action: 'add_mcp_server', name, ...fields }),
    });

    log(`add_mcp_server: ${requestId} → "${name}"`);
    return ok(
      'MCP server request submitted. The host validates it; you will get a message if it is rejected, and when admin approves or denies it.',
    );
  },
};

const PROVIDER_EFFORT_HELP = (['claude', 'codex', 'opencode2', 'agy'] as const)
  .map((p) => `${p}: ${agentChangeModelEffortsForProvider(p).join('|')}`)
  .join('; ');

export const changeModel: McpToolDefinition = {
  tool: {
    name: 'change_model',
    description: `Switch the model for YOUR session — exactly like the user's \`-m <slug>\` flag. Takes effect on your NEXT turn with NO container restart; this turn finishes on the current model. Session-scoped (does NOT change the group default — that's \`ncl groups config update\`). Optional effort depends on the active provider and model (${PROVIDER_EFFORT_HELP}). The operator deny list is the only hard block.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        slug: {
          type: 'string',
          description:
            'The model slug to switch to, e.g. "opencode-go/kimi-k2.7-code" (provider-prefixed on OpenCode).',
        },
        effort: {
          type: 'string',
          enum: [...AGENT_CHANGE_MODEL_EFFORTS],
          description: `Optional effort level supported by the active provider and model (${PROVIDER_EFFORT_HELP}). Omit to run the model at its default effort.`,
        },
      },
      required: ['slug'],
    },
  },
  async handler(args) {
    const slug = (args.slug as string)?.trim();
    const rawEffort = args.effort as string | undefined;
    const effort = rawEffort?.trim().toLowerCase() || undefined;
    if (!slug) return err('slug is required');
    const provider = getConfig().provider.trim().toLowerCase();
    // A value the provider's runner would drop — or a human-only tier like Codex `ultra` — must not be persisted.
    const pinVocabulary = sessionPinVocabulary(provider);
    const efforts = agentChangeModelEffortsForProvider(provider);
    if (effort && !efforts.includes(effort)) {
      return err(`effort must be one of: ${efforts.join(', ')}`);
    }
    if (effort) {
      const modelEfforts = supportedEffortsForModel(provider, slug);
      if (!modelEfforts.includes(effort)) {
        return modelEfforts.length === 0
          ? err(`"${slug}" does not support effort`)
          : err(`"${slug}" does not support effort "${effort}" (supported: ${modelEfforts.join(', ')})`);
      }
    }
    if (pinVocabulary && !pinVocabulary.model.test(slug)) {
      return err(`"${slug}" is not a model this provider runs — use ${pinVocabulary.modelHint}.`);
    }

    // The pattern mirrors the host flag-parser's OPENCODE_VALID_MODEL_RE exactly (the container can't import it): a
    // looser check lets a malformed slug persist as the sticky model.
    const slugPattern = providerContract(provider).modelSlugPattern;
    if (slugPattern && !slugPattern.test(slug) && !isOpenCodeModelAlias(slug)) {
      return err(
        `"${slug}" is not a valid OpenCode model slug — use the provider-prefixed form ` +
          `(e.g. opencode-go/kimi-k2.7-code, nvidia/moonshotai/kimi-k2.6).`,
      );
    }

    const denied = deniedModelFor(provider, slug);
    if (denied) {
      return err(
        `"${slug}" is on the operator deny list${denied.reason ? ` (${denied.reason})` : ''} — cannot switch to it.`,
      );
    }

    // Same as the user's `-m`/`-e`: a session-sticky model applied from the NEXT turn, no restart.
    switchStickyModel(slug, effort);
    log(`change_model: session sticky → ${slug}${effort ? ` (effort=${effort})` : ''}`);
    return ok(
      `Switched to \`${slug}\`${effort ? ` (effort \`${effort}\`)` : ''} for this session — takes effect on your next turn ` +
        `(no restart; same as the \`-m\` flag). This turn finishes on the previous model.`,
    );
  },
};

registerTools([installPackages, addMcpServer, changeModel]);
