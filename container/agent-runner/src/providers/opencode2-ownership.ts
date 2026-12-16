import type { Database } from 'bun:sqlite';
import { openCode2TurnReader } from '../modules/mailbox/opencode2-reservations.js';

type Input = { id: string; type: string; launch: string | null; reporter: string | null };
type Launch = { ordinal: number; child: string; target: string | null; prompt: string | null; wake: string | null };

type LaunchKey = { step: string; ordinal: number };
export function executionEvidence(
  db: Database,
  session: string,
  parent: string | null,
  prior: (notification: string) => LaunchKey[],
) {
  const seen = new Map<string, LaunchKey[]>();
  const inputs = db.prepare<Input, [string, number, string, number]>(`
    SELECT id,type,json_extract(data,'$.metadata.nanoclawLaunch') AS launch,
      CASE WHEN type='synthetic' AND json_extract(data,'$.metadata.source')='subagent'
        THEN json_extract(data,'$.metadata.childID') END AS reporter
    FROM session_message WHERE session_id=? AND seq<? AND seq>coalesce(
      (SELECT max(seq) FROM session_message WHERE session_id=? AND type='idle' AND seq<?),-1)
      AND type IN ('user','synthetic') ORDER BY seq`);
  const parentStep = db.prepare<{ seq: number; completed: number | null }, [string, string]>(`
    SELECT seq, json_extract(data,'$.time.completed') AS completed
    FROM session_message WHERE session_id=? AND id=? AND type='assistant'`);
  const tools = db.prepare<Launch, [string, string]>(`
    SELECT p.ordinal,c.id AS child,json_extract(p.data,'$.state.input.sessionID') AS target,
      json_extract(p.data,'$.state.metadata.nanoclawPrompt') AS prompt,
      json_extract(p.data,'$.state.metadata.nanoclawWake') AS wake
    FROM session_part p JOIN session_v2 c ON c.id=json_extract(p.data,'$.state.metadata.sessionID')
    WHERE p.message_id=? AND p.session_id=? AND c.parent_id=p.session_id AND p.type='tool'
      AND json_extract(p.data,'$.name')='subagent' AND json_extract(p.data,'$.state.status')='completed'`);
  const delivered = db.prepare<{ seq: number }, [string, string]>(
    "SELECT seq FROM session_message WHERE session_id=? AND id=? AND type='user'",
  );
  function report(opening: Input) {
    const child = opening.reporter;
    if (typeof child !== 'string') return null;
    const matches = prior(opening.id);
    for (const ref of seen.get(opening.id) ?? []) {
      if (!matches.some((m) => m.step === ref.step && m.ordinal === ref.ordinal)) matches.push(ref);
    }
    if (matches.length !== 1) return null;
    const ref = matches[0];
    const tool = tools.all(ref.step, session).find((t) => t.ordinal === ref.ordinal);
    if (tool?.child !== child || tool.wake !== opening.id || !tool.prompt) return null;
    // At tool return the prompt may still be queued. Prove it actually opened the child period.
    const user = delivered.get(child, tool.prompt);
    if (!user) return null;
    const first = inputs.get(child, user.seq + 1, child, user.seq + 1);
    return first?.id === tool.prompt && first.launch === ref.step ? { ...ref, child } : null;
  }
  return (id: string, seq: number, deadline: number) => {
    const [opening, ...others] = inputs.all(session, seq, session, seq);
    const launches = tools.all(id, session).map((tool) => ({
      child: tool.child,
      ordinal: tool.ordinal,
      created: tool.target === null,
      wake: tool.prompt && typeof tool.wake === 'string' ? tool.wake : null,
    }));
    for (const tool of launches) {
      if (!tool.wake) continue;
      const refs = seen.get(tool.wake) ?? [];
      refs.push({ step: id, ordinal: tool.ordinal });
      seen.set(tool.wake, refs);
    }
    // A child accepts steering messages until idle. The opening prompt owns all of them.
    const coalesced = parent && opening?.type === 'user' ? [] : others.map((input) => ({ input, wake: report(input) }));
    const evidence = { opening, launches, parent, deadline, pendingParent: null, lateParent: null, link: null, wake: opening ? report(opening) : null, coalesced };
    if (parent && opening?.type === 'user' && typeof opening.launch === 'string') {
      // OpenCode can commit the tool result before its enclosing assistant step.
      const step = parentStep.get(parent, opening.launch);
      if (!step) return evidence;
      if (step.completed === null) return { ...evidence, pendingParent: opening.launch };
      if (step.completed >= deadline) return { ...evidence, lateParent: opening.launch };
      const matches = tools
        .all(opening.launch, parent)
        .filter((tool) => tool.child === session && tool.prompt === opening.id);
      if (matches.length === 1)
        return { ...evidence, link: { parent, step: opening.launch, ordinal: matches[0].ordinal, seq: step.seq } };
    }
    return evidence;
  };
}

type Evidence = ReturnType<ReturnType<typeof executionEvidence>>;

export function openCode2Ownership(db: Database) {
  const reserved = openCode2TurnReader(db);
  const effort = db.prepare<{ effort: string | null; effortRequested: string | null }, [string]>(
    'SELECT effort, effort_requested AS effortRequested FROM opencode2_turns WHERE turn_id=?',
  );
  const launch = db.prepare('INSERT INTO opencode2_launches VALUES(?,?,?,?,?,?)');
  const owner = db.prepare<{ turn_id: string | null }, [string, number, string, string]>(
    'SELECT turn_id FROM opencode2_launches WHERE step=? AND ordinal=? AND parent=? AND child=?',
  );
  const remember = db.prepare('INSERT INTO opencode2_notifications(notification,step,ordinal) VALUES(?,?,?)');
  const reports = db.prepare<LaunchKey, [string]>(
    'SELECT step, ordinal FROM opencode2_notifications WHERE notification=? LIMIT 2',
  );
  const period = db.prepare<{ turn_id: string | null }, [string, string]>(
    'SELECT turn_id FROM opencode2_periods WHERE session=? AND opening=?',
  );
  const bind = db.prepare('INSERT INTO opencode2_periods VALUES(?,?,?)');
  const children = db.prepare<{ child: string }, [string]>(
    'SELECT child FROM opencode2_launches WHERE parent=? AND created=1',
  );
  function resolve(session: string, input: Input, wake: Evidence['wake']) {
    if (wake) return owner.get(wake.step, wake.ordinal, session, wake.child)?.turn_id ?? null;
    return input.type === 'user' ? reserved(session, input.id) : null;
  }
  return {
    reserved,
    notifications: (id: string) => reports.all(id),
    children: (session: string) => children.all(session).map((row) => row.child),
    record(session: string, step: string, { opening, launches, link, parent, wake, coalesced, pendingParent, lateParent, deadline }: Evidence) {
      let turnId: string | null = null;
      const closed = pendingParent ?? lateParent;
      // Closing one receipt must not bind the whole period to null.
      if (opening && !closed) {
        const saved = period.get(session, opening.id);
        if (saved) turnId = saved.turn_id;
        else {
          turnId = resolve(session, opening, wake);
          if (link) turnId ??= owner.get(link.step, link.ordinal, link.parent, session)?.turn_id ?? null;
        }
        if (turnId && coalesced.some((other) => resolve(session, other.input, other.wake) !== turnId)) turnId = null;
        if (!saved && !bind.run(session, opening.id, turnId).changes) throw new Error('Missing OpenCode period binding');
      }
      for (const tool of launches) {
        if (!launch.run(session, tool.child, step, tool.ordinal, turnId, Number(tool.created)).changes)
          throw new Error('Missing OpenCode child launch');
        if (tool.wake && !remember.run(tool.wake, step, tool.ordinal).changes)
          throw new Error('Missing OpenCode notification link');
      }
      return {
        turnId,
        periodId: opening?.id ?? null,
        ...(closed ? { unresolvedParentStep: closed, ownerClosedAt: new Date(deadline).toISOString() } : {}),
        ...(opening?.type === 'synthetic' ? { synthetic: true } : {}),
        ...(turnId && parent === null && opening?.type === 'user' ? effort.get(turnId) : {}),
      };
    },
  };
}
