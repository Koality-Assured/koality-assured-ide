import { existsSync, watch, type FSWatcher } from "node:fs";

/**
 * Bounded file watcher for worktree claim directories. Follows the
 * SessionStoreSyncService watcher discipline: one `fs.watch` per existing
 * directory, a single debounced callback, no polling loops, and full
 * teardown on dispose.
 */

export interface WorktreeClaimWatcherOptions {
  readonly claimDirs: readonly string[];
  readonly onChange: () => void;
  readonly debounceMs?: number;
}

const DEFAULT_DEBOUNCE_MS = 100;

export class WorktreeClaimWatcher {
  private readonly claimDirs: readonly string[];
  private readonly onChange: () => void;
  private readonly debounceMs: number;
  private readonly watchers: FSWatcher[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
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
  }

  start(): void {
    if (this.started || this.disposed) {
      return;
    }
    this.started = true;
    for (const dir of this.claimDirs) {
      if (!existsSync(dir)) {
        continue;
      }
      try {
        const watcher = watch(dir, { persistent: false }, () => {
          this.scheduleChange();
        });
        watcher.on("error", () => {
          // Directory may be removed mid-session; degrade silently.
        });
        this.watchers.push(watcher);
      } catch {
        // Watcher registration is best-effort; discovery stays on-demand.
      }
    }
  }

  private scheduleChange(): void {
    if (this.disposed) {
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
    while (this.watchers.length > 0) {
      const watcher = this.watchers.pop();
      try {
        watcher?.close();
      } catch {
        // Ignore close failures during teardown.
      }
    }
  }
}
