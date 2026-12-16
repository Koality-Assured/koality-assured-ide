import { EventEmitter } from "node:events";
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import type {
  HarnessMessage,
  HarnessSession,
  SessionStoreSyncOptions,
  SessionSyncEvent,
  SessionSyncEventReason,
  SessionTokenUsage,
} from "./sessionStoreTypes.ts";

const DEFAULT_SESSION_LIMIT = 50;
const DEFAULT_DEBOUNCE_MS = 25;
const BUSY_TIMEOUT_MS = 5000;

export function resolveStateDbPath(explicitPath?: string): string {
  if (typeof explicitPath === "string" && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath.trim());
  }
  const envPath = process.env.HARNESS_STATE_DB;
  if (typeof envPath === "string" && envPath.trim().length > 0) {
    return path.resolve(envPath.trim());
  }
  return path.join(os.homedir(), ".harness", "state.db");
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return 0;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return null;
}

function parseProviderData(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function mapSessionRow(row: Record<string, unknown>): HarnessSession {
  return {
    id: asString(row.id),
    title: asString(row.title),
    cwd: asString(row.cwd),
    provider: asString(row.provider),
    model: asString(row.model),
    busyMode: asString(row.busy_mode) || "interrupt",
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): HarnessMessage {
  return {
    id: asString(row.id),
    sessionId: asString(row.session_id),
    messageOrder: asNumber(row.message_order),
    role: asString(row.role),
    content: asString(row.content),
    inputTokens: asNullableNumber(row.input_tokens),
    outputTokens: asNullableNumber(row.output_tokens),
    providerData: parseProviderData(row.provider_data),
    createdAt: asString(row.created_at),
  };
}

function findExistingAncestor(targetDir: string): string {
  let current = path.resolve(targetDir);
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

function checkRequiredTables(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS table_count FROM sqlite_master WHERE type = 'table' AND name IN ('sessions', 'messages')"
    )
    .get() as Record<string, unknown> | undefined;
  return asNumber(row?.table_count) === 2;
}

function normalizeNameForCompare(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

export class SessionStoreSyncService extends EventEmitter {
  private readonly dbPath: string;
  private readonly parentDir: string;
  private readonly walPath: string;
  private readonly dbFilename: string;
  private readonly walFilename: string;
  private readonly watchedFilenames: ReadonlySet<string>;
  private readonly sessionLimit: number;
  private readonly debounceMs: number;

  private activeSessionId: string | null;
  private db: DatabaseSync | null = null;
  private hasSchema = false;
  private lastDataVersion: number | null = null;
  private dirWatcher: FSWatcher | null = null;
  private dirWatcherPath: string | null = null;
  private walWatcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private disposed = false;

  constructor(options: SessionStoreSyncOptions = {}) {
    super();
    this.dbPath = resolveStateDbPath(options.dbPath);
    this.parentDir = path.dirname(this.dbPath);
    this.dbFilename = path.basename(this.dbPath);
    this.walFilename = `${this.dbFilename}-wal`;
    const shmFilename = `${this.dbFilename}-shm`;
    this.walPath = path.join(this.parentDir, this.walFilename);
    this.watchedFilenames = new Set([
      normalizeNameForCompare(this.dbFilename),
      normalizeNameForCompare(this.walFilename),
      normalizeNameForCompare(shmFilename),
    ]);
    this.activeSessionId = options.activeSessionId ?? null;
    this.sessionLimit =
      typeof options.sessionLimit === "number" && options.sessionLimit > 0
        ? Math.floor(options.sessionLimit)
        : DEFAULT_SESSION_LIMIT;
    this.debounceMs =
      typeof options.debounceMs === "number" && options.debounceMs >= 0
        ? options.debounceMs
        : DEFAULT_DEBOUNCE_MS;
  }

  getDbPath(): string {
    return this.dbPath;
  }

  getLastDataVersion(): number | null {
    return this.lastDataVersion;
  }

  getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  setActiveSessionId(sessionId: string | null): void {
    this.activeSessionId = sessionId;
  }

  start(): void {
    if (this.disposed) {
      throw new Error("Cannot start a disposed SessionStoreSyncService");
    }
    if (this.started) {
      return;
    }
    this.started = true;
    this.tryOpenExistingDb();
    this.attachDirectoryWatcher();
    this.refreshWalWatcher();
  }

  listSessions(limit?: number): HarnessSession[] {
    if (!this.db || !this.hasSchema) {
      return [];
    }
    const effectiveLimit =
      typeof limit === "number" && limit > 0 ? Math.floor(limit) : this.sessionLimit;
    const rows = this.db
      .prepare(
        `SELECT id, title, cwd, provider, model, busy_mode, created_at, updated_at
         FROM sessions
         ORDER BY updated_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(effectiveLimit) as Record<string, unknown>[];
    return rows.map(mapSessionRow);
  }

  getSession(sessionId: string): HarnessSession | null {
    if (!this.db || !this.hasSchema) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT id, title, cwd, provider, model, busy_mode, created_at, updated_at
         FROM sessions
         WHERE id = ?`
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    return row ? mapSessionRow(row) : null;
  }

  getMessages(sessionId: string, afterOrder?: number): HarnessMessage[] {
    if (!this.db || !this.hasSchema) {
      return [];
    }
    if (typeof afterOrder === "number" && Number.isFinite(afterOrder)) {
      const rows = this.db
        .prepare(
          `SELECT id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at
           FROM messages
           WHERE session_id = ? AND message_order > ?
           ORDER BY message_order ASC`
        )
        .all(sessionId, afterOrder) as Record<string, unknown>[];
      return rows.map(mapMessageRow);
    }

    const rows = this.db
      .prepare(
        `SELECT id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at
         FROM messages
         WHERE session_id = ?
         ORDER BY message_order ASC`
      )
      .all(sessionId) as Record<string, unknown>[];
    return rows.map(mapMessageRow);
  }

  getTokenUsage(sessionId: string): SessionTokenUsage {
    if (!this.db || !this.hasSchema) {
      return {
        sessionId,
        messageCount: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalTokens: 0,
        latestTurnInputTokens: 0,
        latestTurnOutputTokens: 0,
        latestTurnTotalTokens: 0,
        latestMessageOrder: null,
      };
    }

    const totalsRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS message_count,
           COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS total_input_tokens,
           COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS total_output_tokens
         FROM messages
         WHERE session_id = ?`
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    const latestRow = this.db
      .prepare(
        `SELECT message_order, input_tokens, output_tokens
         FROM messages
         WHERE session_id = ? AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)
         ORDER BY message_order DESC
         LIMIT 1`
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    const totalInputTokens = asNumber(totalsRow?.total_input_tokens);
    const totalOutputTokens = asNumber(totalsRow?.total_output_tokens);
    const latestTurnInputTokens = latestRow ? asNumber(latestRow.input_tokens) : 0;
    const latestTurnOutputTokens = latestRow ? asNumber(latestRow.output_tokens) : 0;

    return {
      sessionId,
      messageCount: asNumber(totalsRow?.message_count),
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      latestTurnInputTokens,
      latestTurnOutputTokens,
      latestTurnTotalTokens: latestTurnInputTokens + latestTurnOutputTokens,
      latestMessageOrder: latestRow ? asNullableNumber(latestRow.message_order) : null,
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.started = false;

    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.closeWalWatcher();
    this.closeDirWatcher();
    this.closeDb();
    this.removeAllListeners();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  private tryOpenExistingDb(): boolean {
    if (!existsSync(this.dbPath)) {
      return false;
    }
    try {
      if (statSync(this.dbPath).size === 0) {
        return false;
      }
    } catch {
      return false;
    }

    let candidate: DatabaseSync | null = null;
    try {
      candidate = new DatabaseSync(this.dbPath, { readOnly: true });
      candidate.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      if (!checkRequiredTables(candidate)) {
        candidate.close();
        return false;
      }
      this.db = candidate;
      this.hasSchema = true;
      this.lastDataVersion = this.readDataVersion();
      return true;
    } catch {
      if (candidate?.isOpen) {
        try {
          candidate.close();
        } catch {
          // Ignore close error on failed initialization attempt.
        }
      }
      return false;
    }
  }

  private readDataVersion(): number | null {
    if (!this.db || !this.db.isOpen) {
      return null;
    }
    try {
      const row = this.db.prepare("PRAGMA data_version;").get() as Record<string, unknown> | undefined;
      return row ? asNumber(row.data_version) : null;
    } catch {
      return null;
    }
  }

  private attachDirectoryWatcher(): void {
    if (this.disposed) {
      return;
    }
    const watchTarget = existsSync(this.parentDir)
      ? this.parentDir
      : findExistingAncestor(this.parentDir);

    if (this.dirWatcher && this.dirWatcherPath === watchTarget) {
      return;
    }

    this.closeDirWatcher();

    try {
      const watcher = watch(watchTarget, (eventType, filename) => {
        if (this.disposed) {
          return;
        }
        if (watchTarget !== this.parentDir) {
          if (existsSync(this.parentDir)) {
            this.attachDirectoryWatcher();
            this.scheduleEvaluation();
          }
          return;
        }

        if (filename !== null) {
          const normalized = normalizeNameForCompare(filename);
          if (!this.watchedFilenames.has(normalized)) {
            return;
          }
          if (normalized === normalizeNameForCompare(this.walFilename) && eventType === "rename") {
            this.refreshWalWatcher();
          }
        }
        this.scheduleEvaluation();
      });

      watcher.on("error", () => {
        if (!this.disposed) {
          this.closeDirWatcher();
        }
      });

      this.dirWatcher = watcher;
      this.dirWatcherPath = watchTarget;
    } catch {
      this.dirWatcher = null;
      this.dirWatcherPath = null;
    }
  }

  private refreshWalWatcher(): void {
    if (this.disposed) {
      return;
    }
    if (!existsSync(this.walPath)) {
      this.closeWalWatcher();
      return;
    }
    if (this.walWatcher !== null) {
      this.closeWalWatcher();
    }

    try {
      const watcher = watch(this.walPath, () => {
        if (!this.disposed) {
          this.scheduleEvaluation();
        }
      });

      watcher.on("error", () => {
        this.closeWalWatcher();
      });

      this.walWatcher = watcher;
    } catch {
      this.walWatcher = null;
    }
  }

  private scheduleEvaluation(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.evaluateChanges();
    }, this.debounceMs);
  }

  private evaluateChanges(): void {
    if (this.disposed) {
      return;
    }

    if (this.dirWatcherPath !== this.parentDir && existsSync(this.parentDir)) {
      this.attachDirectoryWatcher();
    }

    const dbExists = existsSync(this.dbPath);
    if (!dbExists) {
      if (this.db !== null || this.lastDataVersion !== null) {
        this.closeWalWatcher();
        this.closeDb();
        this.lastDataVersion = null;
        this.emitChange("db-removed", 0);
      }
      return;
    }

    if (this.walWatcher === null && existsSync(this.walPath)) {
      this.refreshWalWatcher();
    } else if (this.walWatcher !== null && !existsSync(this.walPath)) {
      this.closeWalWatcher();
    }

    if (this.db === null) {
      if (this.tryOpenExistingDb()) {
        this.refreshWalWatcher();
        this.emitChange("db-created", this.lastDataVersion ?? 0);
      }
      return;
    }

    const currentVersion = this.readDataVersion();
    if (currentVersion === null || currentVersion === this.lastDataVersion) {
      return;
    }

    this.lastDataVersion = currentVersion;
    this.emitChange("updated", currentVersion);
  }

  private emitChange(reason: SessionSyncEventReason, dataVersion: number): void {
    if (this.disposed) {
      return;
    }
    const sessions = reason === "db-removed" ? [] : this.listSessions();
    const resolvedActiveId =
      this.activeSessionId ?? (sessions.length > 0 ? sessions[0].id : null);
    const activeMessages =
      reason !== "db-removed" && resolvedActiveId !== null
        ? this.getMessages(resolvedActiveId)
        : [];
    const activeTokenUsage =
      reason !== "db-removed" && resolvedActiveId !== null
        ? this.getTokenUsage(resolvedActiveId)
        : null;

    const event: SessionSyncEvent = {
      reason,
      dbPath: this.dbPath,
      dataVersion,
      sessions,
      activeSessionId: resolvedActiveId,
      activeMessages,
      activeTokenUsage,
      timestamp: new Date().toISOString(),
    };

    this.emit("change", event);
  }

  private closeDirWatcher(): void {
    if (this.dirWatcher) {
      try {
        this.dirWatcher.close();
      } catch {
        // Ignore close errors during cleanup.
      }
      this.dirWatcher = null;
      this.dirWatcherPath = null;
    }
  }

  private closeWalWatcher(): void {
    if (this.walWatcher) {
      try {
        this.walWatcher.close();
      } catch {
        // Ignore close errors during cleanup.
      }
      this.walWatcher = null;
    }
  }

  private closeDb(): void {
    if (this.db) {
      if (this.db.isOpen) {
        try {
          this.db.close();
        } catch {
          // Ignore close errors during cleanup.
        }
      }
      this.db = null;
      this.hasSchema = false;
    }
  }
}
