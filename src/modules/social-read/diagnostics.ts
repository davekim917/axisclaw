/**
 * Every error an agent reads from the lane is built here from a closed set of the lane's own words: the site, the
 * HTTP status, the operation, and the meaning of an error code the lane knows. No upstream text is ever passed on, so
 * nothing a site or the gateway echoes back (a cookie, a token) can reach a container.
 */

/** An error whose message is the lane's own words, so it may be shown to the agent as is. */
export class ReadRefusal extends Error {}

const X_CODES: Record<number, string> = {
  32: 'X could not authenticate the session',
  34: 'X has no such page',
  63: 'the account is suspended',
  64: 'the reading account is suspended',
  88: 'X rate limit reached',
  89: 'the session is invalid or expired',
  130: 'X is over capacity',
  131: 'X had an internal error',
  144: 'X has no post with that id',
  179: 'the reading account may not see that post',
  200: 'X refused the request',
  214: 'X refused the request as malformed',
  226: 'X flagged the request as automated',
  326: 'the reading account is temporarily locked',
  353: 'the CSRF token does not match the session',
  366: 'X found data missing from the request',
};

const REDDIT_CODES: Record<string, string> = {
  RATELIMIT: 'Reddit rate limit reached',
  USER_REQUIRED: 'Reddit wants a signed-in session',
  SUBREDDIT_NOEXIST: 'that subreddit does not exist',
  SUBREDDIT_NOTALLOWED: 'the reading account may not see that subreddit',
  NO_THING_ID: 'Reddit has no item with that id',
  INVALID_OPTION: 'Reddit refused a parameter',
  BAD_SR_NAME: 'that is not a valid subreddit name',
  NOT_AUTHORIZED: 'the reading account is not authorized for that',
};

const GATEWAY_CODES: Record<string, string> = {
  credential_not_found: 'the gateway holds no session for this host',
  access_restricted: "the gateway refused: the lane identity is not granted the site's session",
  app_not_connected: 'the gateway refused: no connected app for this host',
};

const own = <T>(table: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
    // eslint-disable-next-line no-catch-all/no-catch-all -- deny: a body that is not JSON contributes nothing
  } catch {
    return undefined;
  }
}

/** The meanings of the X error codes in an `errors` array the lane knows; one note for each it does not. */
export function xErrorMeanings(errors: unknown): string[] {
  if (!Array.isArray(errors)) return [];
  return errors.slice(0, 3).map((e) => {
    const code = (e as { code?: unknown } | null)?.code;
    const meaning = typeof code === 'number' ? own(X_CODES, String(code)) : undefined;
    return meaning ? `X error ${code}: ${meaning}` : 'an X error code the lane does not know';
  });
}

/** The meanings of the codes in a Reddit `json.errors` array (`[[CODE, text, field], …]`). */
export function redditErrorMeanings(errors: unknown): string[] {
  if (!Array.isArray(errors)) return [];
  return errors.slice(0, 3).map((e) => {
    const code = Array.isArray(e) && typeof e[0] === 'string' ? e[0] : '';
    const meaning = own(REDDIT_CODES, code);
    return meaning ? `Reddit error ${code}: ${meaning}` : 'a Reddit error code the lane does not know';
  });
}

/** Why a read was refused, in the lane's own words: the status, the operation, and any known code's meaning. */
export function refusalMessage(site: 'X' | 'Reddit', status: number, operation: string, body: string): string {
  const answer = parsed(body) as Record<string, unknown> | undefined;
  const gateway = typeof answer?.error === 'string' ? own(GATEWAY_CODES, answer.error) : undefined;
  const meanings = gateway
    ? [gateway]
    : site === 'X'
      ? xErrorMeanings(answer?.errors)
      : redditErrorMeanings((answer?.json as { errors?: unknown } | undefined)?.errors);
  const head = `${site} answered ${operation} with HTTP ${status}`;
  if (status >= 300 && status < 400)
    return `${head}, a redirect instead of the page: it may want a sign-in or a content confirmation`;
  const why = meanings.length ? `: ${meanings.join('; ')}` : '';
  const signIn =
    status === 401 || status === 403
      ? `. If the session has ended or the account is locked, an owner signs in again (docs/social-read.md)`
      : '';
  return `${head}${why}${signIn}`;
}
