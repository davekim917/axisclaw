/**
 * Only the container can observe "this account is spent until Tuesday"; the
 * host records the window and respawns the session onto the declared fallback.
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { handleCallsCancelled } from './cancelled-calls.js';
import { handleClaudeAccountExhausted } from './claude-account.js';
import { handleCodexAccountExhausted, handleCodexLoginRefused } from './codex-account.js';
import { handleProviderLoginRefused } from '../../providers/agy-login.js';
import { handleProviderUnavailable } from './handler.js';
import { handleProviderRetryPrimary } from './retry-primary.js';
import { handleProviderTurnCompleted } from './turn-completed.js';

const PROVIDER_UNAVAILABLE_ACTION = unguarded(
  'reports the calling session’s provider outage and respawns only that session, without a cooldown when replaying an adopted runner’s claim after an ineligible fallback',
);
registerDeliveryAction('provider_unavailable', handleProviderUnavailable, PROVIDER_UNAVAILABLE_ACTION);

/** Strictly weaker than the action above (clears a window, own group only), hence also unguarded. */
const PROVIDER_RETRY_PRIMARY_ACTION = unguarded(
  'asks for the calling session own group primary provider to be tried again; the handler only clears that group availability window and respawns that session',
);
registerDeliveryAction('provider_retry_primary', handleProviderRetryPrimary, PROVIDER_RETRY_PRIMARY_ACTION);

const CODEX_ACCOUNT_EXHAUSTED_ACTION = unguarded(
  'reports that one of the calling session own mounted Codex accounts hit its quota; the handler only marks that account until its reported reset (at most a week) or for an hour, so new containers start on the next one, and the runner still rotates on its own if the mark is wrong',
);
registerDeliveryAction('codex_account_exhausted', handleCodexAccountExhausted, CODEX_ACCOUNT_EXHAUSTED_ACTION);

const CODEX_LOGIN_REFUSED_ACTION = unguarded(
  'reports a refused sign-in for a mounted Codex login through its spawn-bound id; the handler only alerts the owner once per sign-in',
);
registerDeliveryAction('codex_login_refused', handleCodexLoginRefused, CODEX_LOGIN_REFUSED_ACTION);

const CLAUDE_ACCOUNT_EXHAUSTED_ACTION = unguarded(
  'reports that one of the calling session own forwarded Claude OAuth tokens hit an account-wide limit; the handler only marks that token, when the group still forwards it and for at most a week, so new containers start on a later slot, and the runner still rotates through every slot if the mark is wrong',
);
registerDeliveryAction('claude_account_exhausted', handleClaudeAccountExhausted, CLAUDE_ACCOUNT_EXHAUSTED_ACTION);

registerDeliveryAction(
  'calls_cancelled',
  handleCallsCancelled,
  unguarded('reports tool calls that a provider failure cut off; the handler only writes a host log line'),
);

const PROVIDER_LOGIN_REFUSED_ACTION = unguarded(
  'reports that the calling session own provider login was refused; the handler only pages the owner, once per login file',
);
registerDeliveryAction('provider_login_refused', handleProviderLoginRefused, PROVIDER_LOGIN_REFUSED_ACTION);

/** Strictly weaker than `provider_unavailable`: it can only clear a window older than the reported turn. */
const PROVIDER_TURN_COMPLETED_ACTION = unguarded(
  'reports that the calling session own provider answered a turn; the handler only clears that agent group window and failure streak for that provider when they predate the turn',
);
registerDeliveryAction('provider_turn_completed', handleProviderTurnCompleted, PROVIDER_TURN_COMPLETED_ACTION);
