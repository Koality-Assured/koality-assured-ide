import { statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

/**
 * Bounded file watcher for worktree claim directories. Follows the
 * SessionStoreSyncService watcher discipline: one `fs.watch` per existing
 * directory, a single debounced callback, no polling loops, and full
 * teardown on dispose.
 *
 * Recovery: when a watched directory is removed, platforms behave
 * differently — Windows floods the watch callback with change events
 * (observed ~200k/s) instead of emitting an `error`. The watcher detects
 * such pathological bursts (far beyond any realistic claim churn) and
 * routes them into a bounded re-registration chain: re-check directory
 * existence via fs.stat, retry with short backoff up to a bounded number
 * of consecutive attempts, then degrade silently — the on-demand
 * `koality.refreshWorktrees` command keeps working. Watcher `error` events
 * (e.g. EPERM on Windows/macOS) feed the same chain. POSIX (inotify) dies
 * silently when the watched directory is removed, so each registered
 * watcher also arms a parent sentinel `fs.watch` that makes the
 * directory's removal (and recreation) observable on every platform,
 * event-driven and without polling; the sentinel only verifies existence
 * and never schedules onChange. Directories that do not exist
 * at start() are skipped (as before) and are picked up by the next
 * activation or manual refresh.
 */

export interface WorktreeClaimWatcherOptions {
  readonly claimDirs: readonly string[];
  readonly onChange: () => void;
  readonly debounceMs?: number;
  readonly maxRestartAttempts?: number;
  readonly restartBackoffMs?: number;
}

const DEFAULT_DEBOUNCE_MS = 100;
const DEFAULT_MAX_RESTART_ATTEMPTS = 5;
const DEFAULT_RESTART_BACKOFF_MS = 60;
/**
 * Change events tolerated per debounce window before the burst is treated
 * as watcher teardown (directory removal on Windows floods the callback).
 * Realistic claim churn stays orders of magnitude below this bound.
 */
const FLOOD_EVENT_THRESHOLD = 1024;

export class WorktreeClaimWatcher {
  private readonly claimDirs: readonly string[];
  private readonly onChange: () => void;
  private readonly debounceMs: number;
  private readonly maxRestartAttempts: number;
  private readonly restartBackoffMs: number;
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly parentSentinels = new Map<string, FSWatcher>();
  private readonly restartAttempts = new Map<string, number>();
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly degradedDirs = new Set<string>();
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private floodEventCount = 0;
  private floodWindowStart = 0;
  private started = false;
  private disposed = false;

  constructor(options: WorktreeClaimWatcherOptions) {
    this.claimDirs = options.claimDirs.filter(
      (dir) => typeof dir === "string" && dir.trim().length > 0,
    );
    this.onChange = options.onChange;
    this.debounceMs =
      typeof options.debounceMs === "number" &&
      Number.isFinite(options.debounceMs) &&
      options.debounceMs >= 0
        ? Math.floor(options.debounceMs)
        : DEFAULT_DEBOUNCE_MS;
    this.maxRestartAttempts =
      typeof options.maxRestartAttempts === "number" &&
      Number.isFinite(options.maxRestartAttempts) &&
      options.maxRestartAttempts >= 0
        ? Math.floor(options.maxRestartAttempts)
        : DEFAULT_MAX_RESTART_ATTEMPTS;
    this.restartBackoffMs =
      typeof options.restartBackoffMs === "number" &&
      Number.isFinite(options.restartBackoffMs) &&
      options.restartBackoffMs >= 0
        ? Math.floor(options.restartBackoffMs)
        : DEFAULT_RESTART_BACKOFF_MS;
  }

  start(): void {
    if (this.started || this.disposed) {
      return;
    }
    this.started = true;
    for (const dir of this.claimDirs) {
      this.registerWatcher(dir);
    }
  }

  /** Directories that exhausted their bounded re-registration attempts. */
  getDegradedDirs(): readonly string[] {
    return [...this.degradedDirs];
  }

  private registerWatcher(dir: string): boolean {
    if (this.disposed || this.watchers.has(dir)) {
      return this.watchers.has(dir);
    }
    let isDirectory = false;
    try {
      // Re-check directory existence via fs.stat before re-registering.
      isDirectory = statSync(dir).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      return false;
    }
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        this.scheduleChange(dir);
      });
      watcher.on("error", () => {
        this.handleWatcherTeardown(dir);
      });
      this.watchers.set(dir, watcher);
      this.armParentSentinel(dir);
      this.restartAttempts.delete(dir);
      this.degradedDirs.delete(dir);
      this.floodEventCount = 0;
      this.floodWindowStart = 0;
      return true;
    } catch {
      return false;
    }
  }

  private handleWatcherTeardown(dir: string): void {
    const dead = this.watchers.get(dir);
    if (dead) {
      this.watchers.delete(dir);
      try {
        dead.close();
      } catch {
        // Already torn down by the runtime.
      }
    }
    if (this.disposed) {
      return;
    }
    if (this.degradedDirs.has(dir) || this.restartTimers.has(dir)) {
      // A teardown chain is already running (or degradation is recorded):
      // collapse duplicate triggers (error event, flood burst, sentinel).
      return;
    }
    const attempts = this.restartAttempts.get(dir) ?? 0;
    if (attempts >= this.maxRestartAttempts) {
      // Documented degradation: give up after the bounded retries; the
      // on-demand refresh command still provides claim updates.
      this.degradedDirs.add(dir);
      return;
    }
    this.restartAttempts.set(dir, attempts + 1);
    const existingTimer = this.restartTimers.get(dir);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      this.restartTimers.delete(dir);
      if (this.disposed) {
        return;
      }
      if (!this.registerWatcher(dir)) {
        // Directory still missing or unwatchable: continue the bounded chain.
        this.handleWatcherTeardown(dir);
      }
    }, this.restartBackoffMs * (attempts + 1));
    timer.unref?.();
    this.restartTimers.set(dir, timer);
  }

  /**
   * POSIX `fs.watch` dies silently when the watched directory is removed:
   * neither an `error` event nor a callback burst arrives, so the bounded
   * re-registration chain would never trigger. The parent sentinel (which
   * survives the child's deletion) makes the child's removal and
   * recreation observable on every platform.
   */
  private armParentSentinel(dir: string): void {
    if (this.parentSentinels.has(dir)) {
      return;
    }
    try {
      const sentinel = watch(path.dirname(dir), { persistent: false }, () => {
        this.verifyDirAlive(dir);
      });
      sentinel.on("error", () => {
        // The parent itself is gone or unwatchable; a later successful
        // registration re-arms a fresh sentinel.
        this.parentSentinels.delete(dir);
        try {
          sentinel.close();
        } catch {
          // Already torn down by the runtime.
        }
        if (!this.disposed) {
          this.handleWatcherTeardown(dir);
        }
      });
      this.parentSentinels.set(dir, sentinel);
    } catch {
      // No sentinel available (parent missing or unwatchable): the watcher
      // error event and flood detection still feed the bounded chain on
      // the platforms that report them.
    }
  }

  private verifyDirAlive(dir: string): void {
    if (this.disposed) {
      return;
    }
    let exists = false;
    try {
      exists = statSync(dir).isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) {
      // The claim directory vanished: run the bounded chain (retries,
      // then documented degradation). Duplicate triggers are collapsed by
      // the chain's idempotency guard.
      this.handleWatcherTeardown(dir);
      return;
    }
    if (!this.watchers.has(dir)) {
      // Deleted and recreated (possibly between retries): re-register;
      // success resets attempts and clears degradation.
      this.registerWatcher(dir);
    }
  }

  private scheduleChange(sourceDir: string): void {
    if (this.disposed) {
      return;
    }
    const now = Date.now();
    if (this.floodWindowStart === 0 || now - this.floodWindowStart > this.debounceMs) {
      this.floodWindowStart = now;
      this.floodEventCount = 0;
    }
    this.floodEventCount += 1;
    if (this.floodEventCount > FLOOD_EVENT_THRESHOLD) {
      // Pathological burst (directory removal floods the callback on
      // Windows instead of raising an error): treat as teardown and let
      // the bounded re-registration chain recover or degrade.
      this.floodEventCount = 0;
      this.floodWindowStart = 0;
      this.handleWatcherTeardown(sourceDir);
      return;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.disposed) {
        this.onChange();
      }
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.floodEventCount = 0;
    this.floodWindowStart = 0;
    for (const timer of this.restartTimers.values()) {
      clearTimeout(timer);
    }
    this.restartTimers.clear();
    for (const sentinel of this.parentSentinels.values()) {
      try {
        sentinel.close();
      } catch {
        // Ignore close failures during teardown.
      }
    }
    this.parentSentinels.clear();
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Ignore close failures during teardown.
      }
    }
    this.watchers.clear();
  }
}
