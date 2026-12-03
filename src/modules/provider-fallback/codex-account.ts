/**
 * A Codex container reports the account it just rotated away from at its quota wall, quoting the login id its spawn
 * gave that Codex home. Only an id issued to this session for the login's current sign-in counts, so a report from an
 * older container, from before login ids, or from before a re-login marks nothing; a marked login is skipped by every
 * group's next spawn until the mark ends or the login is signed in again.
 */

import { codexLoginForReport, markCodexAccountExhausted } from '../../codex-accounts.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';

export async function handleCodexAccountExhausted(content: Record<string, unknown>, session: Session): Promise<void> {
  const home = typeof content.home === 'string' ? content.home : null;
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!home || !agentGroup) return;

  const login = codexLoginForReport(session.id, content.loginId);
  if (!login) {
    log.warn('codex_account_exhausted: rejected — no login id this session was given for the current sign-in', {
      sessionId: session.id,
      agentGroup: agentGroup.name,
      home,
    });
    return;
  }
  const resetAt = typeof content.resetAt === 'string' ? content.resetAt : null;
  const { hostHome, generation } = login;
  const until = markCodexAccountExhausted(hostHome, Date.now(), resetAt, generation);
  log.warn('Codex account at its quota — new containers start on the next account until the mark ends', {
    sessionId: session.id,
    agentGroup: agentGroup.name,
    hostHome,
    home,
    until: new Date(until).toISOString(),
  });
}
