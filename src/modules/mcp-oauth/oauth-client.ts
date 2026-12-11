/**
 * The OAuth 2.0 half of an MCP "connect": dynamic client registration
 * (RFC 7591), the PKCE authorization-code request, and the token grants.
 *
 * Plain host `fetch` does NOT traverse the OneCLI gateway proxy, which matters:
 * a token request routed through the gateway would get the dead bearer
 * injected over its own Authorization header.
 */
import type { FetchLike } from './discovery.js';

const TOKEN_TIMEOUT_MS = 15_000;

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  /** What the server actually stored; may differ from what we asked for. */
  redirectUris: string[];
}

export interface TokenResponse {
  accessToken: string;
  /** Absent when the server does not issue one — the caller must notice. */
  refreshToken?: string;
  /** Seconds. Absent when the server does not say. */
  expiresIn?: number;
  scope?: string;
  tokenType: string;
}

/** RFC 6749 §5.2, RFC 8628 §3.5 and RFC 8707 §2 error codes, each with the guidance shown in its place. */
const TOKEN_ERROR_GUIDANCE = new Map<string, string>([
  ['invalid_request', 'the server rejected the request as malformed'],
  ['invalid_client', 'the server did not accept the client'],
  ['invalid_grant', 'the grant is invalid, expired or revoked; run `ncl integrations login` again'],
  ['unauthorized_client', 'the client is not allowed to use this grant'],
  ['unsupported_grant_type', 'the server does not support this grant'],
  ['invalid_scope', 'the server refused the requested scopes'],
  ['invalid_target', 'the server refused the resource indicator; re-run login with --no-resource'],
  ['access_denied', 'the authorization was denied'],
  ['expired_token', 'the device code expired before it was approved'],
  ['authorization_pending', 'the authorization is still pending'],
  ['slow_down', 'the server asked to poll more slowly'],
]);

/**
 * A token-endpoint error, reduced to a recognized code, the HTTP status and fixed guidance. The provider's own
 * `error_description`, and any `error` outside the known set, is never kept: a server can echo the code, verifier or
 * secret it was sent, and this message reaches the integration row, CLI output and logs.
 */
export class OAuthTokenError extends Error {
  readonly code: string;

  constructor(
    providerCode: string | undefined,
    readonly status: number,
  ) {
    const code = providerCode !== undefined && TOKEN_ERROR_GUIDANCE.has(providerCode) ? providerCode : `http_${status}`;
    super(`${code} (HTTP ${status}): ${TOKEN_ERROR_GUIDANCE.get(code) ?? 'the token endpoint returned an error'}`);
    this.code = code;
    this.name = 'OAuthTokenError';
  }
}

/** True when the grant is dead and only a fresh human login can fix it. */
export function isUnrecoverableGrantError(err: unknown): boolean {
  return (
    err instanceof OAuthTokenError &&
    (err.code === 'invalid_grant' || err.code === 'invalid_client' || err.code === 'unauthorized_client')
  );
}

/**
 * Dynamic client registration (RFC 7591). Public client: PKCE is the proof, but
 * a secret the server insists on issuing is still stored.
 */
export async function registerClient(
  fetchImpl: FetchLike,
  registrationEndpoint: string,
  input: { clientName: string; redirectUri: string; scopes?: string },
): Promise<RegisteredClient> {
  const body = {
    client_name: input.clientName,
    redirect_uris: [input.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...(input.scopes ? { scope: input.scopes } : {}),
  };
  const res = await fetchImpl(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  const text = await res.text();
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(
      `Dynamic client registration at ${registrationEndpoint} returned ${res.status}: ${text.slice(0, 300)}`,
    );
  }
  const parsed = JSON.parse(text) as {
    client_id?: unknown;
    client_secret?: unknown;
    redirect_uris?: unknown;
  };
  if (typeof parsed.client_id !== 'string' || !parsed.client_id) {
    throw new Error(`Dynamic client registration at ${registrationEndpoint} returned no client_id`);
  }
  return {
    clientId: parsed.client_id,
    clientSecret: typeof parsed.client_secret === 'string' ? parsed.client_secret : undefined,
    redirectUris: Array.isArray(parsed.redirect_uris) ? parsed.redirect_uris.map(String) : [input.redirectUri],
  };
}

export interface AuthorizeUrlInput {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes?: string;
  state: string;
  codeChallenge: string;
  /** RFC 8707 resource indicator; omitted when the resource metadata had none. */
  resource?: string;
  /**
   * Non-standard authorize parameters, for a server that issues a refresh token
   * only when asked (e.g. `token_access_type=offline`) without saying so in metadata.
   */
  extraParams?: Record<string, string>;
}

/** Set by the flow itself; an extra parameter of the same name would desynchronise the authorize request from the exchange. */
const RESERVED_AUTHORIZE_PARAMS = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'scope',
  'resource',
]);

export function assertAuthorizeExtraParams(extraParams: Record<string, string> | undefined): void {
  for (const key of Object.keys(extraParams ?? {})) {
    if (RESERVED_AUTHORIZE_PARAMS.has(key)) {
      throw new Error(
        `--authorize-param ${key} would override a parameter this login sets itself (use --client-id, --scopes, --redirect-uri or --no-resource instead).`,
      );
    }
  }
}

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(input.authorizationEndpoint);
  const params = url.searchParams;
  params.set('response_type', 'code');
  params.set('client_id', input.clientId);
  params.set('redirect_uri', input.redirectUri);
  params.set('state', input.state);
  params.set('code_challenge', input.codeChallenge);
  params.set('code_challenge_method', 'S256');
  if (input.scopes) params.set('scope', input.scopes);
  if (input.resource) params.set('resource', input.resource);
  assertAuthorizeExtraParams(input.extraParams);
  for (const [k, v] of Object.entries(input.extraParams ?? {})) params.set(k, v);
  return url.toString();
}

/**
 * Pull `code` and `state` out of what the operator pasted back: the whole
 * redirect URL from the address bar (the loopback target fails to load on
 * their machine), a bare query string, or just the code.
 */
export function parseRedirectResponse(pasted: string): {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
} {
  const trimmed = pasted.trim();
  const queryStart = trimmed.indexOf('?');
  const candidate = queryStart >= 0 ? trimmed.slice(queryStart + 1) : trimmed;
  // A BARE CODE IS NOT A QUERY STRING, even with `=` in it (base64 padding):
  // decide on the presence of a parameter this flow actually uses.
  if (!/(^|&)(code|state|error|error_description)=/.test(candidate)) {
    return { code: trimmed || undefined };
  }
  const query = candidate;
  // Strip a fragment: some servers append one, and it is never part of the query.
  const params = new URLSearchParams(query.split('#')[0]);
  return {
    code: params.get('code') ?? undefined,
    state: params.get('state') ?? undefined,
    error: params.get('error') ?? undefined,
    errorDescription: params.get('error_description') ?? undefined,
  };
}

async function postToken(fetchImpl: FetchLike, tokenEndpoint: string, form: URLSearchParams): Promise<TokenResponse> {
  const res = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    // A followed 307 re-sends this form, secret included, to whatever the redirect names.
    redirect: 'error',
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A non-JSON body goes through the status path below, and its text is NOT
    // echoed: a token endpoint's error body can contain the credential sent to it.
  }
  if (!res.ok) {
    throw new OAuthTokenError(typeof parsed.error === 'string' ? parsed.error : undefined, res.status);
  }
  if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new Error(`Token endpoint ${tokenEndpoint} returned no access_token`);
  }
  return {
    accessToken: parsed.access_token,
    refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : undefined,
    expiresIn: typeof parsed.expires_in === 'number' ? parsed.expires_in : undefined,
    scope: typeof parsed.scope === 'string' ? parsed.scope : undefined,
    tokenType: typeof parsed.token_type === 'string' ? parsed.token_type : 'Bearer',
  };
}

export async function exchangeAuthorizationCode(
  fetchImpl: FetchLike,
  input: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret?: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    resource?: string;
  },
): Promise<TokenResponse> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
  });
  if (input.clientSecret) form.set('client_secret', input.clientSecret);
  if (input.resource) form.set('resource', input.resource);
  return postToken(fetchImpl, input.tokenEndpoint, form);
}

export async function refreshAccessToken(
  fetchImpl: FetchLike,
  input: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret?: string;
    refreshToken: string;
    scopes?: string;
    resource?: string;
  },
): Promise<TokenResponse> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: input.refreshToken,
    client_id: input.clientId,
  });
  if (input.clientSecret) form.set('client_secret', input.clientSecret);
  // Re-send the scopes the grant already has: never widening (RFC 6749 §6), and
  // some servers read an omitted scope as "none".
  if (input.scopes) form.set('scope', input.scopes);
  if (input.resource) form.set('resource', input.resource);
  return postToken(fetchImpl, input.tokenEndpoint, form);
}

/** RFC 6749 §4.4, client credentials in the body: the shape Looker's `/api/4.0/login` takes. */
export async function clientCredentialsToken(
  fetchImpl: FetchLike,
  input: { tokenEndpoint: string; clientId: string; clientSecret: string; scopes?: string },
): Promise<TokenResponse> {
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  if (input.scopes) form.set('scope', input.scopes);
  return postToken(fetchImpl, input.tokenEndpoint, form);
}
