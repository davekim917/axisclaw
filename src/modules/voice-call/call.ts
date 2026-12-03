import { log } from '../../log.js';
import { checkInWish } from './check-in-wish.js';
import type { ContextUse, LiveCall, LiveEvent } from './live.js';
import {
  callCutNote,
  CALL_NOTICE_MARK,
  CONTEXT_LIMIT_BYTES,
  CHECK_INS_OFF_NOTE,
  CHECK_INS_ON_NOTE,
  checkInText,
  isCallNotice,
  threadSoFarText,
  greeting,
  groupCallEndedText,
  groupGreeting,
  groupVoiceInstructions,
  voiceCallEndedText,
  voiceInstructions,
  truncateMiddle,
  voiceRequestText,
  headcountChangeText,
  onCallText,
  progressText,
  settingsOutcomeText,
  settingsSwitchFailedText,
  voiceMirror,
} from './prompts.js';
import type { FeedEvent, SessionFeed } from './session-feed.js';
import { settingsWishes, wishFlags, type SettingsWish } from './settings-wish.js';

const SPOKEN_TRANSCRIPT_LIMIT = 8 * 1024;
const CALLER_TURN_LIMIT = 4 * 1024;
/** A running request is spoken about at most this often, counted from its start or its last spoken reply. */
export const CHECK_IN_INTERVAL_MS = 120_000;
/** Something given to the voice to say that it has not begun within this long is taken as skipped. */
export const SPEECH_START_MS = 5_000;
/** A side that has said nothing for this long is taken as done speaking, if the service never ends its turn. */
export const SPEECH_IDLE_MS = 6_000;
/**
 * The service places a caller's first word up to this long after the voice's last word when the voice stopped for
 * them; a voice that finished on its own ends well before the caller begins, or ends a sentence.
 */
const CUT_IN_GAP_MS = 1_000;
/**
 * The voice can run on past a cut, in words that arrive after the cut turn has ended. Words within a turn were never
 * more than this far apart on the rig; the voice's answer to the caller began 1.2 s after its run-on stopped.
 */
const RUN_ON_GAP_MS = 800;
const SENTENCE_END_RE = /[.?!…]["')\]]*$/;

export interface CallParty {
  agentName: string;
  callerName: string;
  /** The chat app the call came from, as people call it. */
  platform: string;
  /** Several people on one call: requests pass `admit`, and the room's chatter is never written anywhere. */
  group?: boolean;
  callId?: string;
}

/** A group-call request the host accepted, already worded for the agent and for the thread. */
export interface AdmittedRequest {
  text: string;
  sender: string;
  mirror: string;
}

export interface CallPorts {
  openLive(input: { offer: string; instructions: string; onEvent: (event: LiveEvent) => void }): Promise<LiveCall>;
  feed(onEvent: (event: FeedEvent) => void): SessionFeed;
  /**
   * Writes a message into the call's session as the caller. The id is known before the write lands, so a reply racing
   * the write still finds its request; `wake` false leaves the message as context for the next turn.
   */
  inject(text: string, wake: boolean, sender?: string): { id: string; written: Promise<void> };
  /**
   * Applies a model or effort switch said on the call as the same flags typed in the thread would be: a session message
   * under the call's ids and the ⚙️ notice in the thread. Resolves to that notice.
   */
  switchSettings(flags: string): Promise<string>;
  /** Group calls only: the request in a delegated turn, or why it is not one. */
  admit?(delegationId: string, turn: string, arrivedAtMs: number): Promise<AdmittedRequest | 'empty' | 'duplicate'>;
  mirror(text: string): void;
  status(text: string): void;
  /** A piece of live transcript for the page's captions; `done` closes that side's line. */
  caption(role: 'caller' | 'voice', text: string, done: boolean): void;
  /** The greeting went to the voice. */
  greeted?(): void;
  ended(text: string): void;
}

const lastOfEachKind = (wishes: SettingsWish[]): SettingsWish => Object.assign({}, ...wishes) as SettingsWish;

interface Utterance {
  text: string;
  use: 'say' | 'check-in';
  delegationId?: string;
  queuedAtMs: number;
}

interface SpeechStats {
  voiceTurns: number;
  cutIns: number;
  /** For each, how long the voice's words ran on past the caller's first word, on the call's audio clock. */
  stopMs: number[];
  queued: number;
  longestWaitMs: number;
  droppedStale: number;
  unsaid: number;
  fallbacks: number;
}

class SpokenTranscript {
  private entries: Array<{ role: 'caller' | 'voice'; text: string }> = [];
  private open = { caller: false, voice: false };

  add(event: LiveEvent): void {
    if (event.type === 'transcript') {
      const last = this.entries[this.entries.length - 1];
      if (this.open[event.role] && last?.role === event.role) last.text += event.text;
      else this.entries.push({ role: event.role, text: event.text });
      this.open[event.role] = true;
    } else if (event.type === 'turn-done') {
      this.open[event.role] = false;
    } else return;
    let size = this.entries.reduce((sum, e) => sum + Buffer.byteLength(e.text) + 8, 0);
    while (size > SPOKEN_TRANSCRIPT_LIMIT && this.entries.length > 1)
      size -= Buffer.byteLength(this.entries.shift()!.text) + 8;
  }

  get callerSpoke(): boolean {
    return this.entries.some((e) => e.role === 'caller' && e.text.trim());
  }

  take(): string {
    const text = this.entries
      .filter((e) => e.text.trim())
      .map((e) => `${e.role === 'caller' ? 'Caller' : 'Voice'}: ${e.text.trim()}`)
      .join('\n');
    this.entries = [];
    this.open = { caller: false, voice: false };
    return text;
  }
}

export class VoiceCallBridge {
  private live: LiveCall | null = null;
  private feed: SessionFeed | null = null;
  private spoken = new SpokenTranscript();
  private groupRelays: Promise<void> = Promise.resolve();
  /** The session message each request became, to the delegation it answers. */
  private requests = new Map<string, string>();
  private active: string | null = null;
  /**
   * Requests answered by a reply in the current turn, and requests whose turn has ended. Only replies retire a request:
   * they arrive in delivery's order with the turn end, while progress is polled on its own clock and can run ahead.
   */
  private inTurn = new Set<string>();
  private done = new Set<string>();
  /** When each running request was last spoken about. */
  private lastSpoken = new Map<string, number>();
  /** Someone on the call asked to stop the check-ins; the whole call hears them, so one person's word holds for all. */
  private checkInsOff = false;
  /** What the voice was last told about the check-ins. */
  private toldOff = false;
  /** Silent notes waiting for both sides to stop speaking. */
  private held: string[] = [];
  private speech: Utterance[] = [];
  /** When the last thing given to the voice to say went out, until a voice turn ends. */
  private releasedAtMs: number | null = null;
  private voiceSpeaking = false;
  private voiceTurn: { said: string; wordEndMs: number | null } = { said: '', wordEndMs: null };
  private lastVoiceTurn: { said: string; wordEndMs: number | null } | null = null;
  private voiceWordsAtMs = 0;
  private callerWordsAtMs = 0;
  /** On the call's audio clock, where the caller began over the voice's turn in progress. */
  private cutInAtMs: number | null = null;
  /** A voice turn the caller began over, followed until their turn ends so the words it runs on with still count. */
  private cut: { atMs: number; said: string; wordEndMs: number | null; runningOn: boolean } | null = null;
  private speechTimer: ReturnType<typeof setTimeout> | null = null;
  private stats: SpeechStats = {
    voiceTurns: 0,
    cutIns: 0,
    stopMs: [],
    queued: 0,
    longestWaitMs: 0,
    droppedStale: 0,
    unsaid: 0,
    fallbacks: 0,
  };
  private callerTurn = '';
  /** The switch of each kind last applied in this caller turn: a correction replaces it, a repeat writes nothing. */
  private switchedThisTurn: SettingsWish = {};
  /** Switches being applied, which a request said after them waits for so that it runs under them. */
  private switching: Promise<void> | null = null;
  private beforeLive: Array<[string, ContextUse, string | undefined]> = [];
  private sentAny = false;
  private connected = false;
  private greeted = false;
  private closed = false;
  private onCall: string[] | null = null;

  constructor(
    private readonly party: CallParty,
    private readonly ports: CallPorts,
  ) {}

  async start(offer: string): Promise<string> {
    if (this.closed) throw new Error('The call ended before it connected.');
    this.feed = this.ports.feed((event) => this.onFeed(event));
    const instructions = this.party.group
      ? groupVoiceInstructions(this.party.agentName, this.party.platform)
      : voiceInstructions(this.party.agentName, this.party.callerName, this.party.platform);
    const soFar = threadSoFarText(await this.feed.recent, this.party.platform);
    if (soFar) this.beforeLive.unshift([soFar, 'know', undefined]);
    try {
      this.live = await this.ports.openLive({ offer, instructions, onEvent: (event) => this.onLive(event) });
    } catch (err) {
      this.feed.close();
      this.closed = true;
      throw err;
    }
    if (this.closed) {
      this.live.close();
      throw new Error('The call ended while it was connecting.');
    }
    for (const [text, use, delegationId] of this.beforeLive.splice(0)) this.context(text, use, delegationId);
    if (!this.party.group)
      this.ports.mirror(
        `${CALL_NOTICE_MARK} ${this.party.callerName} started a voice call with ${this.party.agentName}.`,
      );
    return this.live.answer;
  }

  audioConnected(): void {
    this.connected = true;
    this.greet();
  }

  peopleOnCall(names: string[]): void {
    if (!this.party.group || names.length === 0) return;
    const sorted = [...names].sort();
    const before = this.onCall;
    if (before && before.length === sorted.length && before.every((name, i) => name === sorted[i])) return;
    this.onCall = sorted;
    this.context(onCallText(sorted), 'know');
    const change = before && this.greeted ? headcountChangeText(before, sorted) : null;
    if (change) this.context(change, 'say');
  }

  private greet(): void {
    if (this.greeted || !this.connected || !this.live) return;
    this.greeted = true;
    this.context(
      this.party.group ? groupGreeting(this.party.agentName, this.onCall ?? []) : greeting(this.party.agentName),
      'say',
    );
    this.ports.greeted?.();
  }

  /**
   * Everything for the voice goes through here. Notes wait only while someone is speaking; what is to be said waits
   * also for the voice to finish the last thing it was given, so a new item never lands on an utterance in progress or
   * over the caller.
   */
  private context(text: string, use: ContextUse, delegationId?: string): void {
    if (this.closed) return;
    if (!this.live) {
      this.beforeLive.push([text, use, delegationId]);
      return;
    }
    if (use === 'know') this.held.push(text);
    else {
      if (delegationId) this.dropCheckIns((u) => u.delegationId === delegationId);
      this.speech.push({ text, use, delegationId, queuedAtMs: Date.now() });
    }
    this.pump();
  }

  private send(text: string, use: ContextUse, delegationId?: string): void {
    this.live!.context(truncateMiddle(text, CONTEXT_LIMIT_BYTES), use, delegationId);
  }

  private get callerSpeaking(): boolean {
    return this.callerTurn.trim() !== '';
  }

  private pump(): void {
    if (this.closed || !this.live) return;
    if (!this.callerSpeaking && !this.voiceSpeaking) {
      for (const text of this.held.splice(0)) this.send(text, 'know');
      if (this.releasedAtMs === null) {
        const next = this.speech.shift();
        if (next) {
          const now = Date.now();
          this.stats.queued += 1;
          this.stats.longestWaitMs = Math.max(this.stats.longestWaitMs, now - next.queuedAtMs);
          this.releasedAtMs = now;
          this.send(next.text, next.use, next.delegationId);
        }
      }
    }
    this.watchSpeech();
  }

  private dropCheckIns(stale: (u: Utterance) => boolean): void {
    const kept = this.speech.filter((u) => u.use !== 'check-in' || !stale(u));
    this.stats.droppedStale += this.speech.length - kept.length;
    this.speech = kept;
  }

  /**
   * The service has been seen not to end a turn, and an item it was given need not be said at all, so each wait has a
   * deadline: a side silent for SPEECH_IDLE_MS has finished, and an item not begun within SPEECH_START_MS was skipped.
   */
  private watchSpeech(): void {
    if (this.speechTimer) clearTimeout(this.speechTimer);
    this.speechTimer = null;
    if (this.closed) return;
    const deadlines: number[] = [];
    if (this.voiceSpeaking) deadlines.push(this.voiceWordsAtMs + SPEECH_IDLE_MS);
    else if (this.releasedAtMs !== null) deadlines.push(this.releasedAtMs + SPEECH_START_MS);
    if (this.callerSpeaking) deadlines.push(this.callerWordsAtMs + SPEECH_IDLE_MS);
    if (deadlines.length === 0) return;
    this.speechTimer = setTimeout(() => this.speechOverdue(), Math.max(0, Math.min(...deadlines) - Date.now()));
    this.speechTimer.unref?.();
  }

  private speechOverdue(): void {
    this.speechTimer = null;
    if (this.closed) return;
    const now = Date.now();
    let overdue = false;
    if (this.voiceSpeaking && now - this.voiceWordsAtMs >= SPEECH_IDLE_MS) {
      this.voiceTurnEnded('');
      overdue = true;
    } else if (!this.voiceSpeaking && this.releasedAtMs !== null && now - this.releasedAtMs >= SPEECH_START_MS) {
      this.releasedAtMs = null;
      overdue = true;
    }
    if (this.callerSpeaking && now - this.callerWordsAtMs >= SPEECH_IDLE_MS) {
      this.callerTurnEnded('');
      this.cutFinished();
      overdue = true;
    }
    if (overdue) this.stats.fallbacks += 1;
    this.pump();
  }

  private voiceFinished(): void {
    this.voiceSpeaking = false;
    this.releasedAtMs = null;
  }

  private heardSpeech(event: LiveEvent & { type: 'transcript' | 'turn-done' }): void {
    const now = Date.now();
    if (event.role === 'voice') {
      if (event.type === 'transcript') {
        this.voiceSpeaking = true;
        this.voiceWordsAtMs = now;
        this.voiceTurn.said += event.text;
        if (event.endMs !== undefined) this.voiceTurn.wordEndMs = event.endMs;
        this.runOn(event);
        return;
      }
      this.voiceTurnEnded(event.transcript);
      return;
    }
    if (event.type === 'turn-done') {
      this.cutFinished();
      return;
    }
    this.callerWordsAtMs = now;
    if (this.callerSpeaking) return;
    const startMs = event.startMs;
    const last = this.lastVoiceTurn;
    this.lastVoiceTurn = null;
    if (startMs === undefined) return;
    const over = (wordEndMs: number | null) => wordEndMs !== null && startMs <= wordEndMs + CUT_IN_GAP_MS;
    if (this.voiceSpeaking) {
      if (over(this.voiceTurn.wordEndMs)) this.cutInAtMs = startMs;
    } else if (last && over(last.wordEndMs)) this.cut = { atMs: startMs, ...last, runningOn: true };
  }

  /** The voice's turn is over, by its turn-done or by the deadline; `transcript` is empty when the service sent none. */
  private voiceTurnEnded(transcript: string): void {
    this.stats.voiceTurns += 1;
    this.voiceFinished();
    const turn = { said: transcript || this.voiceTurn.said, wordEndMs: this.voiceTurn.wordEndMs };
    this.voiceTurn = { said: '', wordEndMs: null };
    if (this.cut) this.cut.runningOn = false;
    if (this.cutInAtMs !== null) {
      this.cut = { atMs: this.cutInAtMs, ...turn, runningOn: true };
      this.cutInAtMs = null;
      if (!this.callerSpeaking) this.cutFinished();
    }
    this.lastVoiceTurn = turn;
  }

  /** A voice word that follows the cut without a pause is the voice still talking over the caller. */
  private runOn(word: { text: string; startMs?: number; endMs?: number }): void {
    const cut = this.cut;
    if (!cut?.runningOn) return;
    if (word.startMs === undefined || cut.wordEndMs === null || word.startMs > cut.wordEndMs + RUN_ON_GAP_MS) {
      cut.runningOn = false;
      return;
    }
    cut.said += word.text;
    if (word.endMs !== undefined) cut.wordEndMs = word.endMs;
  }

  /**
   * The caller's turn that cut the voice is over. The service stops the voice itself, so the host counts the cut, how
   * long the voice ran on past the caller's first word, and, unless it stopped at the end of a sentence, tells it where.
   */
  private cutFinished(): void {
    const cut = this.cut;
    this.cut = null;
    if (!cut) return;
    this.stats.cutIns += 1;
    if (cut.wordEndMs !== null) this.stats.stopMs.push(Math.max(0, cut.wordEndMs - cut.atMs));
    const said = cut.said.trim();
    if (said && !SENTENCE_END_RE.test(said)) this.held.push(callCutNote(said));
  }

  private checkIn(delegation: string, note: string): boolean {
    if (this.checkInsOff) return false;
    const now = Date.now();
    const since = this.lastSpoken.get(delegation);
    if (since === undefined || now - since < CHECK_IN_INTERVAL_MS) return false;
    this.lastSpoken.set(delegation, now);
    this.context(checkInText(note), 'check-in', delegation);
    return true;
  }

  private onLive(event: LiveEvent): void {
    if (this.closed) return;
    if (event.type === 'started') {
      this.greet();
      return;
    }
    if (event.type === 'closed') {
      this.end({ dropped: false, reason: 'The voice service ended the call.' });
      return;
    }
    if (event.type === 'delegation') {
      this.delegate(event.id, event.text);
      return;
    }
    if (event.type === 'transcript') this.ports.caption(event.role, event.text, false);
    else this.ports.caption(event.role, '', true);
    this.spoken.add(event);
    this.heardSpeech(event);
    if (event.role === 'caller') this.heardCaller(event);
    else if (event.type === 'turn-done') this.tellCheckIns();
    this.pump();
  }

  /** Tells the voice something it should know but not say, once nobody is mid-sentence. */
  knowSoon(text: string): void {
    this.context(text, 'know');
  }

  /**
   * Acts on a wish about check-ins, or a model or effort switch, as soon as its words arrive: a check-in due meanwhile
   * stays unsaid, and a request said in the same breath runs under the switch. The service ends a caller's turn late,
   * after the next one may have begun, so the words past the ended turn are kept.
   */
  private heardCaller(event: LiveEvent & { type: 'transcript' | 'turn-done' }): void {
    let said: string;
    if (event.type === 'transcript') {
      said = this.callerTurn = (this.callerTurn + event.text).slice(-CALLER_TURN_LIMIT);
      this.switchAsAsked(this.switchesIn(said, false));
    } else said = this.callerTurnEnded(event.transcript.trim());
    const wish = checkInWish(said);
    if (wish) this.checkInsOff = wish === 'off';
    if (wish === 'off') this.dropCheckIns(() => true);
  }

  /**
   * The caller's turn is over, by its turn-done or by the deadline (`ended` empty): its switches count in full, and the
   * words heard past it start the next turn. Returns what the turn said.
   */
  private callerTurnEnded(ended: string): string {
    const heard = this.callerTurn.trimStart();
    const runsOn = ended !== '' && heard.startsWith(ended);
    const said = runsOn ? heard : ended || heard;
    this.callerTurn = runsOn ? heard.slice(ended.length) : '';
    const nextTurn = this.switchesIn(this.callerTurn, false);
    this.switchAsAsked([...this.switchesIn(runsOn ? ended : said, true), ...nextTurn]);
    this.switchedThisTurn = lastOfEachKind(nextTurn);
    return said;
  }

  /**
   * The switches in what was said that may apply. While two or more people are on a group call, or before the room has
   * said who is, only a switch that names the agent counts: the rest is people talking to each other, the rule the
   * voice itself follows. A misheard name means no switch, and typing the flag still works.
   */
  private switchesIn(said: string, final: boolean): SettingsWish[] {
    const heard = settingsWishes(said, final, this.party.agentName);
    const mustName = this.party.group === true && (this.onCall === null || this.onCall.length >= 2);
    return heard.filter((wish) => !mustName || wish.named).map(({ model, effort }) => ({ model, effort }));
  }

  private switchAsAsked(wishes: SettingsWish[]): void {
    const wanted = lastOfEachKind(wishes);
    const change: SettingsWish = {};
    for (const kind of ['model', 'effort'] as const)
      if (wanted[kind] !== undefined && wanted[kind] !== this.switchedThisTurn[kind]) change[kind] = wanted[kind];
    if (change.model === undefined && change.effort === undefined) return;
    Object.assign(this.switchedThisTurn, change);
    this.switchSettings(wishFlags(change));
  }

  private switchSettings(flags: string): void {
    const applied: Promise<void> = (this.switching ?? Promise.resolve())
      .then(() => this.ports.switchSettings(flags))
      .then(
        (notice) => settingsOutcomeText(this.party.agentName, notice),
        (err: unknown) => {
          log.warn('Voice call: a spoken settings switch failed', { err });
          return settingsSwitchFailedText(this.party.platform);
        },
      )
      .then((note) => {
        if (this.switching === applied) this.switching = null;
        this.context(note, 'say');
      });
    this.switching = applied;
  }

  /** Runs `send` once every switch said before it is applied. */
  private afterSwitches(send: () => void): Promise<void> {
    if (!this.switching) return Promise.resolve(send());
    return this.switching.then(send);
  }

  /**
   * Tells the voice once it has answered and the caller is not still talking over it: a note appended while the caller
   * is speaking can leave their turn open, and the request in that turn then never reaches the agent.
   */
  private tellCheckIns(): void {
    if (this.toldOff === this.checkInsOff || this.callerSpeaking) return;
    this.toldOff = this.checkInsOff;
    this.context(this.checkInsOff ? CHECK_INS_OFF_NOTE : CHECK_INS_ON_NOTE, 'know');
  }

  private delegate(id: string, request: string): void {
    this.lastSpoken.set(id, Date.now());
    if (this.ports.admit) {
      const arrivedAtMs = Date.now();
      this.groupRelays = this.groupRelays
        .then(() => this.delegateInGroup(id, request, arrivedAtMs))
        .catch((err: unknown) => log.warn('Voice call: a group request could not be relayed', { err }));
      return;
    }
    const transcript = this.spoken.take();
    if (!request.trim() && !transcript) return;
    const text = voiceRequestText({ callerName: this.party.callerName, request, transcript, first: !this.sentAny });
    this.sentAny = true;
    this.ports.status(`${this.party.agentName} is working…`);
    void this.afterSwitches(() => {
      const injected = this.ports.inject(text, true);
      this.requests.set(injected.id, id);
      injected.written.then(
        () => {
          if (request.trim()) this.ports.mirror(voiceMirror(this.party.callerName, request.trim()));
        },
        (err: unknown) => {
          log.warn('Voice call: request may not have reached the session', { err });
          this.context(
            `That request may not have reached ${this.party.agentName}. Ask the caller to check the thread before asking again.`,
            'say',
            id,
          );
        },
      );
    });
  }

  private async delegateInGroup(id: string, turn: string, arrivedAtMs: number): Promise<void> {
    this.spoken.take();
    let admitted: AdmittedRequest | 'empty' | 'duplicate';
    try {
      admitted = await this.ports.admit!(id, turn, arrivedAtMs);
    } catch (err) {
      log.warn('Voice call: could not read a group request', { err });
      if (!this.closed)
        this.context(`That request did not reach ${this.party.agentName}. Ask them to say it again.`, 'say', id);
      return;
    }
    if (this.closed) return;
    if (admitted === 'empty') {
      this.context('Nothing was said, so nothing was sent. Stay silent.', 'know');
      return;
    }
    if (admitted === 'duplicate') {
      this.context(`${this.party.agentName} already has this request. Stay silent.`, 'know');
      return;
    }
    this.sentAny = true;
    this.ports.status(`${this.party.agentName} is working…`);
    if (this.switching) await this.switching;
    if (this.closed) return;
    const injected = this.ports.inject(admitted.text, true, admitted.sender);
    this.requests.set(injected.id, id);
    await injected.written.then(
      () => this.ports.mirror(admitted.mirror),
      (err: unknown) => {
        log.warn('Voice call: request may not have reached the session', { err });
        this.context(
          `That request may not have reached ${this.party.agentName}. Ask them to check the thread before asking again.`,
          'say',
          id,
        );
      },
    );
  }

  /** The request a message names: its delegation, `'finished'` once its turn has ended, or null for any other message. */
  private requestNamed(inReplyTo: string | null): string | 'finished' | null {
    const id = inReplyTo ? this.requests.get(inReplyTo) : undefined;
    if (!id) return null;
    return this.done.has(id) ? 'finished' : id;
  }

  private onFeed(event: FeedEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case 'inbound':
        if (!event.bot) this.context(`In the thread, ${event.sender}: ${event.text}`, 'say');
        else if (!isCallNotice(event.text))
          this.context(`In the thread, ${event.sender} (an agent or app): ${event.text}`, 'know');
        return;
      case 'progress': {
        const named = this.requestNamed(event.inReplyTo);
        if (named === 'finished') return;
        const delegation = named ?? this.active;
        if (delegation && !this.checkIn(delegation, event.text)) this.context(progressText(event.text), 'know');
        return;
      }
      case 'reply': {
        const named = this.requestNamed(event.inReplyTo);
        if (named && named !== 'finished') this.active = named;
        const delegation = named === 'finished' ? null : (named ?? this.active);
        if (delegation) {
          this.inTurn.add(delegation);
          this.lastSpoken.set(delegation, Date.now());
          this.context(event.text, 'say', delegation);
        } else this.context(`${this.party.agentName} posted in the thread: ${event.text}`, 'say');
        return;
      }
      case 'turn-end':
        for (const id of this.inTurn) {
          this.done.add(id);
          this.lastSpoken.delete(id);
        }
        this.inTurn.clear();
        this.active = null;
        this.ports.status('Live');
        return;
    }
  }

  end({ dropped, reason }: { dropped: boolean; reason: string }): void {
    if (this.closed) return;
    this.closed = true;
    if (this.speechTimer) clearTimeout(this.speechTimer);
    this.stats.unsaid = this.speech.length;
    if (this.live) this.logSpeech();
    this.live?.close();
    this.feed?.close();
    const leftover = !this.party.group && this.spoken.callerSpoke ? this.spoken.take() : '';
    if (leftover || this.sentAny) {
      const text = this.party.group
        ? groupCallEndedText()
        : voiceCallEndedText(this.party.callerName, leftover, dropped);
      void this.afterSwitches(() => {
        this.ports
          .inject(text, Boolean(leftover))
          .written.catch((err: unknown) =>
            log.warn('Voice call: the end of the call did not reach the session', { err }),
          );
      });
    }
    if (!this.party.group)
      this.ports.mirror(
        `${CALL_NOTICE_MARK} Voice call with ${this.party.agentName} ${dropped ? 'dropped' : 'ended'}.`,
      );
    this.ports.ended(reason);
  }

  private logSpeech(): void {
    const { stopMs, ...counts } = this.stats;
    const sorted = [...stopMs].sort((a, b) => a - b);
    log.info('Voice call speech', {
      callId: this.party.callId,
      ...counts,
      stopMsMedian: sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null,
      stopMsMax: sorted.length ? sorted[sorted.length - 1] : null,
    });
  }
}
