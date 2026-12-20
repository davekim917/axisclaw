/** The verdict shapes a fleet probe produces, kept apart from the probe so the post-deploy report can name them. */
export interface ProbeCheck {
  ok: boolean;
  detail: string;
}

export interface ProbeVerdict {
  pass: boolean;
  group: string;
  agentGroupId: string | null;
  sessionId: string | null;
  messageId: string | null;
  startedAt: string;
  finishedAt: string;
  /** `sessions.container_status` before the message went in: `running` means an older container may answer. */
  containerAtStart: string | null;
  checks: {
    routed: ProbeCheck;
    reply: ProbeCheck;
    usage: ProbeCheck;
    tool?: ProbeCheck;
    auth: ProbeCheck;
  };
  /** Set when the probe could not run at all; every check then reads not run. */
  error?: string;
}

export interface ProbeRunSummary {
  state: 'pass' | 'fail' | 'no-test-groups';
  finishedAt: string;
  results: ProbeVerdict[];
  /** Set when the run itself could not complete, e.g. listing the test groups failed. */
  error?: string;
}
