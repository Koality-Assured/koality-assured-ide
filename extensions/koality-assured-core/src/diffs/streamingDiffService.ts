/**
 * Streaming diff overlay service (Slice 9, "zero-freeze" pipeline).
 *
 * Consumes the agent's streamed edit text (from `session/update`
 * `agent_message_chunk` / tool-call chunks), maintains a speculative overlay
 * buffer per file, and runs a background diff worker throttled to ~30ms per
 * file, coalesced: intermediate runs are dropped and only the latest buffer
 * state is ever diffed.
 *
 * Concurrency model (binding documentation):
 * - The extension host is single-threaded. The worker never blocks it: each
 *   scheduled run is an async task that (a) snapshots the latest overlay
 *   buffer synchronously, (b) processes the bounded diff in slices, yielding
 *   to the event loop between slices (microtask/macrotask scheduling via the
 *   injectable `yieldExecutor`, default `setImmediate`), and (c) emits one
 *   structured result per run.
 * - Chunks arriving mid-run only mark the entry dirty; they never interrupt a
 *   running slice, and the running snapshot stays immutable (JS strings), so
 *   the run always completes against a consistent view. If the buffer changed
 *   during the run, a follow-up run is scheduled immediately (still
 *   throttled), which guarantees "always run the latest".
 * - CPU budget per run is bounded twice: by the diff engine's comparison-unit
 *   cap (graceful degradation to a coarse whole-file marker) and by the slice
 *   size between yields.
 * - Overlay buffers are bounded (`maxOverlayChars`); beyond the cap the buffer
 *   stops growing, the entry is flagged truncated, and the worker degrades.
 *
 * Error-boundary suppression: each entry runs an IncrementalStructureParser
 * over the overlay buffer; while streaming, error diagnostics derived from the
 * overlay are suppressed except at stable boundaries (see incrementalParse).
 */

import {
  createLineDiffTask,
  DEFAULT_DIFF_SLICE_UNITS,
  type DiffHunk,
  type DiffVariant,
  type LineDiffResult,
} from "./diffEngine.ts";
import {
  IncrementalStructureParser,
  shouldSuppressDiagnostics,
} from "./incrementalParse.ts";

export const DEFAULT_DIFF_THROTTLE_MS = 30;
export const DEFAULT_OVERLAY_MAX_CHARS = 256_000;
export const DEFAULT_DIFF_MAX_COMPARISON_UNITS_SERVICE = 1_000_000;
/** Hunks surfaced per result (bounded payload for the webview). */
export const MAX_RESULT_HUNKS = 12;
/** Run-start timestamps retained for cadence telemetry (bounded). */
const MAX_RUN_TELEMETRY_ENTRIES = 512;
/**
 * Completed (final-result emitted) entries retained for inspection. Pruned
 * beyond this bound so per-turn unique keys cannot accumulate unboundedly.
 */
const MAX_COMPLETED_RETAINED = 8;

export interface StreamingDiffDiagnostics {
  readonly suppressed: boolean;
  readonly stable: boolean;
  readonly balanced: boolean;
  readonly reason: "streaming" | "stable-boundary" | "idle";
}

export interface StreamingDiffEntryResult {
  readonly fileKey: string;
  readonly runIndex: number;
  readonly final: boolean;
  readonly degraded: boolean;
  readonly truncated: boolean;
  readonly variant: DiffVariant;
  readonly hunks: readonly DiffHunk[];
  readonly insertions: number;
  readonly deletions: number;
  readonly overlayChars: number;
  readonly durationMs: number;
  readonly diagnostics: StreamingDiffDiagnostics;
}

export interface StreamingDiffRunInfo {
  readonly fileKey: string;
  readonly runIndex: number;
  readonly startedAt: number;
  readonly scheduledAt: number;
  readonly durationMs: number;
  readonly final: boolean;
}

export interface StreamingDiffEntrySnapshot {
  readonly streaming: boolean;
  readonly overlayChars: number;
  readonly truncated: boolean;
  readonly version: number;
  readonly lastResult: StreamingDiffEntryResult | undefined;
  readonly diagnostics: StreamingDiffDiagnostics;
}

export interface StreamingDiffRunStats {
  readonly runsScheduled: number;
  readonly runsExecuted: number;
  readonly runsCoalesced: number;
  readonly runStarts: readonly number[];
  readonly maxRunDurationMs: number;
  readonly lastRunDurationMs: number;
}

export type YieldExecutor = (callback: () => void) => void;

export interface ScheduledTimer {
  cancel(): void;
  unref?(): void;
}

export type TimerScheduler = (callback: () => void, ms: number) => ScheduledTimer;

export interface StreamingDiffServiceOptions {
  readonly throttleMs?: number;
  readonly maxOverlayChars?: number;
  readonly maxComparisonUnits?: number;
  readonly variant?: DiffVariant;
  readonly onResult?: (result: StreamingDiffEntryResult) => void;
  readonly onRunComplete?: (info: StreamingDiffRunInfo) => void;
  /** Injectable yield between diff slices (tests may use queueMicrotask). */
  readonly yieldExecutor?: YieldExecutor;
  /** Injectable throttle scheduler (tests may use a fake clock). */
  readonly scheduler?: TimerScheduler;
  readonly now?: () => number;
}

interface OverlayEntry {
  fileKey: string;
  baseText: string;
  overlay: string;
  truncated: boolean;
  version: number;
  streaming: boolean;
  dirty: boolean;
  timer: ScheduledTimer | undefined;
  scheduledAt: number;
  running: boolean;
  needsAnotherRun: boolean;
  runIndex: number;
  lastResult: StreamingDiffEntryResult | undefined;
  parser: IncrementalStructureParser;
}

function defaultYield(callback: () => void): void {
  const immediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
  if (typeof immediate === "function") {
    immediate(callback);
    return;
  }
  queueMicrotask(callback);
}

function defaultScheduler(callback: () => void, ms: number): ScheduledTimer {
  const timer = setTimeout(callback, ms);
  return {
    cancel: () => clearTimeout(timer),
    unref: () => timer.unref?.(),
  };
}

export class StreamingDiffService {
  private readonly throttleMs: number;
  private readonly maxOverlayChars: number;
  private readonly maxComparisonUnits: number;
  private readonly variant: DiffVariant;
  private readonly onResult?: (result: StreamingDiffEntryResult) => void;
  private readonly onRunComplete?: (info: StreamingDiffRunInfo) => void;
  private readonly yieldExecutor: YieldExecutor;
  private readonly scheduler: TimerScheduler;
  private readonly now: () => number;
  private readonly entries = new Map<string, OverlayEntry>();
  private readonly completedKeys: string[] = [];
  private disposed = false;

  private runsScheduled = 0;
  private runsExecuted = 0;
  private readonly runStarts: number[] = [];
  private maxRunDurationMs = 0;
  private lastRunDurationMs = 0;

  constructor(options: StreamingDiffServiceOptions = {}) {
    this.throttleMs =
      typeof options.throttleMs === "number" &&
      Number.isFinite(options.throttleMs) &&
      options.throttleMs >= 0
        ? options.throttleMs
        : DEFAULT_DIFF_THROTTLE_MS;
    this.maxOverlayChars =
      typeof options.maxOverlayChars === "number" &&
      Number.isFinite(options.maxOverlayChars) &&
      options.maxOverlayChars > 0
        ? options.maxOverlayChars
        : DEFAULT_OVERLAY_MAX_CHARS;
    this.maxComparisonUnits =
      typeof options.maxComparisonUnits === "number" &&
      Number.isFinite(options.maxComparisonUnits) &&
      options.maxComparisonUnits > 0
        ? options.maxComparisonUnits
        : DEFAULT_DIFF_MAX_COMPARISON_UNITS_SERVICE;
    this.variant = options.variant ?? "histogram";
    this.onResult = options.onResult;
    this.onRunComplete = options.onRunComplete;
    this.yieldExecutor = options.yieldExecutor ?? defaultYield;
    this.scheduler = options.scheduler ?? defaultScheduler;
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * Begins a speculative overlay edit for a file: `baseText` is the text the
   * streamed content is diffed against (the previous file/turn snapshot).
   */
  beginEdit(fileKey: string, baseText: string): void {
    if (this.disposed) {
      return;
    }
    this.cancelEdit(fileKey);
    const entry: OverlayEntry = {
      fileKey,
      baseText,
      overlay: "",
      truncated: false,
      version: 0,
      streaming: true,
      dirty: false,
      timer: undefined,
      scheduledAt: 0,
      running: false,
      needsAnotherRun: false,
      runIndex: 0,
      lastResult: undefined,
      parser: new IncrementalStructureParser(),
    };
    this.entries.set(fileKey, entry);
    this.scheduleRun(entry);
  }

  /** Appends streamed edit text to the speculative overlay buffer. */
  appendEdit(fileKey: string, chunk: string): void {
    if (this.disposed || !chunk) {
      return;
    }
    const entry = this.entries.get(fileKey);
    if (!entry || !entry.streaming) {
      return;
    }
    const room = this.maxOverlayChars - entry.overlay.length;
    if (room <= 0) {
      entry.truncated = true;
      return;
    }
    const boundedChunk = chunk.length > room ? chunk.slice(0, room) : chunk;
    if (boundedChunk.length < chunk.length) {
      entry.truncated = true;
    }
    entry.overlay += boundedChunk;
    entry.version += 1;
    entry.parser.push(boundedChunk);
    entry.dirty = true;
    this.scheduleRun(entry);
  }

  /** Ends the stream: final diff run executes immediately (bypassing throttle wait). */
  endEdit(fileKey: string): void {
    if (this.disposed) {
      return;
    }
    const entry = this.entries.get(fileKey);
    if (!entry) {
      return;
    }
    entry.streaming = false;
    if (entry.timer !== undefined) {
      // The scheduled timer already points at the latest buffer; fire it now.
      entry.timer.cancel();
      entry.timer = undefined;
      void this.runDiff(entry);
      return;
    }
    if (entry.running) {
      // Running snapshot may already be the final text; if the buffer has not
      // changed since the run started, its completion is final. Otherwise the
      // run completion path schedules the final run.
      entry.needsAnotherRun = true;
      return;
    }
    void this.runDiff(entry);
  }

  /** Drops the overlay without emitting a final result. */
  cancelEdit(fileKey: string): void {
    const entry = this.entries.get(fileKey);
    if (!entry) {
      return;
    }
    if (entry.timer !== undefined) {
      entry.timer.cancel();
      entry.timer = undefined;
    }
    entry.streaming = false;
    entry.needsAnotherRun = false;
    this.entries.delete(fileKey);
    const completedIndex = this.completedKeys.indexOf(fileKey);
    if (completedIndex >= 0) {
      this.completedKeys.splice(completedIndex, 1);
    }
  }

  getSnapshot(fileKey: string): StreamingDiffEntrySnapshot | undefined {
    const entry = this.entries.get(fileKey);
    if (!entry) {
      return undefined;
    }
    const diagnostics = this.computeDiagnostics(entry);
    return {
      streaming: entry.streaming,
      overlayChars: entry.overlay.length,
      truncated: entry.truncated,
      version: entry.version,
      lastResult: entry.lastResult,
      diagnostics,
    };
  }

  /** Active overlay keys (bounded by open edits). */
  getActiveKeys(): string[] {
    return [...this.entries.keys()];
  }

  getRunStats(): StreamingDiffRunStats {
    return {
      runsScheduled: this.runsScheduled,
      runsExecuted: this.runsExecuted,
      runsCoalesced: this.runsScheduled - this.runsExecuted,
      runStarts: [...this.runStarts],
      maxRunDurationMs: this.maxRunDurationMs,
      lastRunDurationMs: this.lastRunDurationMs,
    };
  }

  /** Clears all run telemetry (test convenience). */
  resetRunStats(): void {
    this.runsScheduled = 0;
    this.runsExecuted = 0;
    this.runStarts.length = 0;
    this.maxRunDurationMs = 0;
    this.lastRunDurationMs = 0;
  }

  dispose(): void {
    this.disposed = true;
    for (const fileKey of [...this.entries.keys()]) {
      this.cancelEdit(fileKey);
    }
  }

  private computeDiagnostics(entry: OverlayEntry): StreamingDiffDiagnostics {
    const snapshot = entry.parser.snapshot(entry.overlay);
    const suppressed = shouldSuppressDiagnostics(entry.streaming, snapshot);
    return {
      suppressed,
      stable: snapshot.stable,
      balanced: snapshot.balanced,
      reason: suppressed
        ? "streaming"
        : entry.streaming
          ? "stable-boundary"
          : "idle",
    };
  }

  private scheduleRun(entry: OverlayEntry): void {
    if (this.disposed || entry.timer !== undefined) {
      return;
    }
    this.runsScheduled += 1;
    entry.scheduledAt = this.now();
    entry.timer = this.scheduler(() => {
      entry.timer = undefined;
      void this.runDiff(entry);
    }, this.throttleMs);
    entry.timer.unref?.();
  }

  private async runDiff(entry: OverlayEntry): Promise<void> {
    if (this.disposed) {
      return;
    }
    entry.running = true;
    const snapshotOverlay = entry.overlay;
    const snapshotVersion = entry.version;
    const startedAt = this.now();
    const runIndex = entry.runIndex + 1;
    entry.runIndex = runIndex;

    let diff: LineDiffResult;
    try {
      const task = createLineDiffTask(entry.baseText, snapshotOverlay, {
        variant: this.variant,
        maxComparisonUnits: this.maxComparisonUnits,
      });
      while (task.step(DEFAULT_DIFF_SLICE_UNITS)) {
        // The key may have been cancelled while this slice ran; never resume
        // work for a removed entry.
        if (this.entries.get(entry.fileKey) !== entry) {
          entry.running = false;
          return;
        }
        // Yield to the event loop between slices; never hold the extension
        // host across a whole diff.
        await new Promise<void>((resolve) => this.yieldExecutor(resolve));
        if (this.disposed || this.entries.get(entry.fileKey) !== entry) {
          // Cancelled or disposed mid-run: no result may be emitted for a
          // removed key (prevents stale publications racing cancellation).
          entry.running = false;
          return;
        }
      }
      diff = task.result();
    } catch {
      entry.running = false;
      return;
    }

    const durationMs = this.now() - startedAt;
    this.lastRunDurationMs = durationMs;
    if (durationMs > this.maxRunDurationMs) {
      this.maxRunDurationMs = durationMs;
    }
    this.runsExecuted += 1;
    if (this.runStarts.length >= MAX_RUN_TELEMETRY_ENTRIES) {
      this.runStarts.shift();
    }
    this.runStarts.push(startedAt);

    // Cancelled between the final slice and publication: drop silently.
    if (this.entries.get(entry.fileKey) !== entry) {
      entry.running = false;
      return;
    }

    const stale = entry.version !== snapshotVersion;
    const final = !entry.streaming && !stale;
    const diagnostics = this.computeDiagnostics(entry);
    const result: StreamingDiffEntryResult = {
      fileKey: entry.fileKey,
      runIndex,
      final,
      degraded: diff.degraded || entry.truncated,
      truncated: entry.truncated,
      variant: diff.variant,
      hunks: diff.hunks.slice(0, MAX_RESULT_HUNKS),
      insertions: diff.insertions,
      deletions: diff.deletions,
      overlayChars: snapshotOverlay.length,
      durationMs,
      diagnostics,
    };
    entry.lastResult = result;
    this.onResult?.(result);
    this.onRunComplete?.({
      fileKey: entry.fileKey,
      runIndex,
      startedAt,
      scheduledAt: entry.scheduledAt,
      durationMs,
      final,
    });

    entry.running = false;
    if (this.disposed) {
      return;
    }
    // Bounded retention: completed keys are pruned after their final emission
    // so per-turn unique keys cannot accumulate unboundedly. Only the last
    // MAX_COMPLETED_RETAINED completed entries stay inspectable.
    if (final) {
      this.retireCompletedKey(entry.fileKey);
    }
    if (stale || (entry.needsAnotherRun && !final)) {
      entry.needsAnotherRun = false;
      this.scheduleRun(entry);
    } else if (entry.needsAnotherRun) {
      entry.needsAnotherRun = false;
      void this.runDiff(entry);
    }
  }

  /**
   * Marks a key as completed (final result emitted) and prunes the oldest
   * completed entries beyond the bounded retention window. Active entries
   * are never pruned here.
   */
  private retireCompletedKey(fileKey: string): void {
    const existingIndex = this.completedKeys.indexOf(fileKey);
    if (existingIndex >= 0) {
      this.completedKeys.splice(existingIndex, 1);
    }
    this.completedKeys.push(fileKey);
    while (this.completedKeys.length > MAX_COMPLETED_RETAINED) {
      const oldest = this.completedKeys.shift();
      if (oldest !== undefined && this.entries.get(oldest)?.streaming === false) {
        this.entries.delete(oldest);
      }
    }
  }
}
