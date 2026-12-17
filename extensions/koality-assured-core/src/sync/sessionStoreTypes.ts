export type BusyMode = "interrupt" | "queue" | "steer" | (string & {});

export type MessageRole = "system" | "user" | "assistant" | "tool" | (string & {});

export interface HarnessSession {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly provider: string;
  readonly model: string;
  readonly busyMode: BusyMode;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface HarnessMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly messageOrder: number;
  readonly role: MessageRole;
  readonly content: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly providerData: unknown;
  readonly createdAt: string;
}

export interface SessionTokenUsage {
  readonly sessionId: string;
  readonly messageCount: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalTokens: number;
  readonly latestTurnInputTokens: number;
  readonly latestTurnOutputTokens: number;
  readonly latestTurnTotalTokens: number;
  readonly latestMessageOrder: number | null;
}

export type SessionSyncEventReason = "db-created" | "updated" | "db-removed";

export interface SessionSyncEvent {
  readonly reason: SessionSyncEventReason;
  readonly dbPath: string;
  readonly dataVersion: number;
  readonly sessions: readonly HarnessSession[];
  readonly activeSessionId: string | null;
  readonly activeMessages: readonly HarnessMessage[];
  readonly activeTokenUsage: SessionTokenUsage | null;
  readonly timestamp: string;
}

export interface SessionStoreSyncOptions {
  readonly dbPath?: string;
  readonly activeSessionId?: string | null;
  readonly sessionLimit?: number;
  readonly messageLimit?: number;
  readonly maxMessageContentChars?: number;
  readonly maxProviderDataChars?: number;
  readonly debounceMs?: number;
}

export interface CompactionSummaryOptions {
  readonly keepLastMessages?: number;
  readonly maxExcerptChars?: number;
  readonly includeToolBoundaries?: boolean;
  readonly afterOrder?: number;
  readonly previousSummary?: string;
}

export interface CompactionSplit {
  readonly compacted: readonly HarnessMessage[];
  readonly retained: readonly HarnessMessage[];
  readonly compactedUpToOrder: number;
}

export interface CompactionCheckpoint {
  readonly checkpointId: string;
  readonly sessionId: string;
  readonly compactedMessageCount: number;
  readonly retainedMessageCount: number;
  readonly compactedUpToOrder: number;
  readonly originalTokens: number;
  readonly summary: string;
  readonly digestSha256: string;
  readonly createdAt: string;
}
