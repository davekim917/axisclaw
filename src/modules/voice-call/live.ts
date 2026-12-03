// Voice calls are not available in this build: the voice service they use is not published.

export interface CodexLogin {
  token: string;
  accountId: string;
}

export type ContextUse = 'say' | 'check-in' | 'know';

export type LiveEvent =
  | { type: 'started' }
  | { type: 'delegation'; id: string; text: string }
  | { type: 'transcript'; role: 'caller' | 'voice'; text: string; startMs?: number; endMs?: number }
  | { type: 'turn-done'; role: 'caller' | 'voice'; transcript: string; startMs?: number; endMs?: number }
  | { type: 'closed'; reason: string | null };

export interface LiveCall {
  answer: string;
  context(text: string, use: ContextUse, delegationId?: string): void;
  close(): void;
}

export class VoiceServiceError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'VoiceServiceError';
  }
}

const UNAVAILABLE = 'Voice calls are not available in this build.';

export async function readCodexLogin(_codexBin: string, _opts: { refresh?: boolean } = {}): Promise<CodexLogin> {
  throw new VoiceServiceError(UNAVAILABLE);
}

export async function openLiveCall(_opts: {
  offer: string;
  instructions: string;
  onEvent: (event: LiveEvent) => void;
  login: () => Promise<CodexLogin>;
  voice?: string;
}): Promise<LiveCall> {
  throw new VoiceServiceError(UNAVAILABLE);
}
