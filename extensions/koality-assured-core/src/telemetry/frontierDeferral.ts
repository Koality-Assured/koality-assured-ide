/**
 * Frontier deferral badge + circuit-breaker display.
 *
 * Contract findings (verified against the Go CLI):
 * - Over ACP, the harness CLI surfaces provider failures (including HTTP 429
 *   quota exhaustion) ONLY as a generic JSON-RPC error: `handlePrompt`
 *   converts any `*ProviderError` into code -32000 / "provider request failed"
 *   with no status code and no fallback field (internal/chat/acp.go:414-419).
 *   Because that string carries NO quota signal, it can only justify a
 *   GENERIC provider-failure state - never a deferral/fallback claim.
 * - The CLI's own circuit breaker / deferral state machine is the
 *   `harness deferral` command (internal/commands/deferral.go): secondary 429
 *   exhaustion is recorded via `--record-429 <seconds>` into
 *   `<primary repo root>/scratch/quota_state.json`
 *   (`getQuotaStatePath`, deferral.go:126-132, resolving via
 *   `git.GetPrimaryRepoRoot`; `recordSecondaryExhaustion`, deferral.go:134-153)
 *   and read back by `checkSecondaryAvailability` (deferral.go:165-187):
 *   `{exhausted: true, reset_at: <unix seconds>}` with the fallback target
 *   "Gemini 3.8 Flash (High)" (deferral.go:262-272).
 *
 * The IDE therefore distinguishes two states:
 * - generic_failure: the ACP-only signal. Badge + notice WITHOUT any
 *   fallback/breaker claim.
 * - quota_deferred: activated ONLY when a bounded, path-contained read of the
 *   CLI's `scratch/quota_state.json` (the quota-specific source of truth)
 *   confirms an active secondary lockout, checked on failure events only
 *   (never on a timer). The notice names the CLI's fallback target and
 *   attributes the signal to the CLI's quota state file.
 *
 * Primary-root resolution mirrors the CLI's `git.GetPrimaryRepoRoot`
 * (internal/git/status.go:38-90): the quota state lives under the PRIMARY
 * repository root, so in a linked-worktree session the IDE resolves
 * `git rev-parse --git-common-dir` from the workspace root and reads under
 * the common dir's parent. When git is absent or the common dir is
 * unresolvable, the read falls back to the workspace-root path (documented
 * degradation; the fallback is equally bounded and path-contained).
 *
 * Physical discipline for the read matches the worktree/merge hardening
 * (agentTaskSpawnService.ts / worktreeDocumentProvider.ts): every existing
 * ancestor is probed with lstat so reparse points (symlinks/junctions) are
 * refused, and the deepest existing ancestor must physically resolve inside
 * the resolved root (case-folded on Windows). The file itself is read with a
 * single fixed 4,096-byte buffer; a read that fills the buffer is treated as
 * oversized and never parsed.
 *
 * Check/use race: Node/libuv has no O_NOFOLLOW, so the content path (not the
 * metadata race) is eliminated with an open-then-revalidate pattern:
 * validate -> open (no content read) -> re-validate the OPENED state ->
 * read bounded bytes FROM THE HANDLE (never re-opened by path). Invariant:
 * outside file BYTES can never be read.
 * - A swap to an outside junction after validation but before open yields a
 *   refused re-validation (the post-open ancestor walk sees the reparse
 *   point / outside resolution) with only a handle open + close occurring
 *   (metadata access, never content).
 * - A swap after the re-check cannot redirect the read: the fd is already
 *   bound to the validated-open inode.
 * - A swap out and back within the window cannot launder the fd either: the
 *   opened handle's identity (dev/ino, fstat) must still match the path's
 *   current lstat identity, else the read is refused.
 *
 * Recovery: both badges clear after the next successful turn (end_turn).
 * The IDE never mutates the CLI's quota state and implements no breaker of
 * its own (it issues no provider requests itself).
 */

import path from "node:path";
import { lstatSync, realpathSync, statSync } from "node:fs";
import {
  buildScrubbedEnv,
  resolveSafeBinaryPath,
} from "../acp/processTree.ts";

/** Fallback target mirrored from `harness deferral` (deferral.go:265). */
export const FRONTIER_FALLBACK_MODEL_LABEL = "Gemini 3.8 Flash (High)";

/** The generic provider-failure message the CLI emits over ACP (acp.go:416). */
export const ACP_PROVIDER_FAILURE_MESSAGE = "provider request failed";

/** Relative location the CLI records 429 lockouts into (deferral.go:126-132). */
export const QUOTA_STATE_RELATIVE_PATH = path.join("scratch", "quota_state.json");
/**
 * Bounded read cap in BYTES (a fixed buffer; never proportional to file size).
 * A file whose first read fills the cap is refused as oversized.
 */
export const MAX_QUOTA_STATE_BYTES = 4_096;
/** Bounded stdout cap for the git common-dir probe. */
export const MAX_GIT_PROBE_BUFFER_BYTES = 4_096;
export const DEFAULT_GIT_PROBE_TIMEOUT_MS = 5_000;

export const GENERIC_PROVIDER_FAILURE_NOTICE =
  "Frontier provider request failed upstream. The harness ACP adapter reports every " +
  "provider failure (including HTTP 4xx/5xx) as a generic -32000 error without a " +
  "status code, so no deferral or fallback claim is made; the harness deferral " +
  "circuit breaker state was not confirmed.";

export type ProviderFailureState =
  | { readonly kind: "other" }
  | { readonly kind: "generic_failure"; readonly notice: string }
  | {
      readonly kind: "quota_deferred";
      readonly notice: string;
      readonly remainingSec: number;
    };

/**
 * Classifies an ACP failure detail WITHOUT quota information: a CLI-shaped
 * provider failure yields the generic state (no fallback claim); anything
 * else is not a provider failure at all.
 */
export function classifyProviderFailure(detail: string): ProviderFailureState {
  if (!detail.toLowerCase().includes(ACP_PROVIDER_FAILURE_MESSAGE)) {
    return { kind: "other" };
  }
  return { kind: "generic_failure", notice: GENERIC_PROVIDER_FAILURE_NOTICE };
}

/**
 * Upgrades a generic provider failure to the deferral state ONLY when the
 * CLI's quota state confirms an active secondary lockout.
 */
export function withSecondaryQuotaState(
  failure: ProviderFailureState,
  quota: SecondaryQuotaState | null
): ProviderFailureState {
  if (failure.kind !== "generic_failure" || !quota?.exhausted) {
    return failure;
  }
  return {
    kind: "quota_deferred",
    notice: buildDeferralNotice(quota.remainingSec),
    remainingSec: quota.remainingSec,
  };
}

/** Transparent deferral notice; mirrors the CLI's fallback contract (deferral.go:262-272). */
export function buildDeferralNotice(remainingSec: number): string {
  const remMin = Math.max(1, Math.round(remainingSec / 60));
  return (
    `Secondary quota exhaustion confirmed by the harness CLI state file ` +
    `(${QUOTA_STATE_RELATIVE_PATH.split("\\").join("/")}, resets in ${remMin}m). ` +
    `Harness deferral circuit breaker fallback target: ${FRONTIER_FALLBACK_MODEL_LABEL} ` +
    `(see "harness deferral").`
  );
}

/** Recovery: the breaker display clears after the next successful turn. */
export function isDeferralRecoveryStopReason(stopReason: string): boolean {
  return stopReason === "end_turn";
}

/** Badge state for the deferral-specific surface (quota-confirmed only). */
export interface FrontierDeferralState {
  readonly active: boolean;
  /** Transparent notice text; bounded. */
  readonly notice?: string;
}

/** Badge state for the generic (non-deferral) provider-failure surface. */
export interface ProviderFailureBadgeState {
  readonly active: boolean;
  readonly notice?: string;
}

export interface SecondaryQuotaState {
  readonly exhausted: boolean;
  readonly remainingSec: number;
}

export interface QuotaStateReadResult {
  readonly state: SecondaryQuotaState | null;
  /** Static, path-free reason when the state could not be determined. */
  readonly degradeReason?: string;
  /** How the root for the quota-state lookup was resolved (diagnostics only). */
  readonly rootSource: "primary-repo-root" | "workspace-root-fallback";
}

/**
 * Parses the CLI's quota state file with `checkSecondaryAvailability`
 * semantics (deferral.go:179-186): `now := float64(time.Now().Unix())` is an
 * INTEGER second count and `remaining := int(reset_at - now)` truncates, so
 * the IDE mirrors that arithmetic exactly (floor the current second, then
 * truncate the difference) - never Math.round, which could clear a badge up
 * to half a second early. `exhausted: false` or an elapsed `reset_at` both
 * mean available. Returns null for unreadable/garbage content.
 */
export function parseSecondaryQuotaState(
  text: string,
  nowSec: number
): SecondaryQuotaState | null {
  if (text.length > MAX_QUOTA_STATE_BYTES) {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const record = data as Record<string, unknown>;
  if (record.exhausted !== true) {
    return { exhausted: false, remainingSec: 0 };
  }
  const resetAt = typeof record.reset_at === "number" && Number.isFinite(record.reset_at) ? record.reset_at : NaN;
  if (Number.isNaN(resetAt)) {
    return { exhausted: false, remainingSec: 0 };
  }
  // Mirror deferral.go:179-186: integer-second now, truncated difference.
  const nowInt = Math.floor(nowSec);
  const remaining = Math.trunc(resetAt - nowInt);
  if (remaining <= 0) {
    // Elapsed lockout: the CLI clears it lazily on its next read.
    return { exhausted: false, remainingSec: 0 };
  }
  return { exhausted: true, remainingSec: remaining };
}

/**
 * Resolves `<root>/scratch/quota_state.json` with a containment
 * check so the lexical path can never escape the resolved root.
 */
export function resolveQuotaStatePath(root: string): string | undefined {
  const trimmed = root.trim();
  if (trimmed === "") {
    return undefined;
  }
  const resolvedRoot = path.resolve(trimmed);
  const candidate = path.resolve(resolvedRoot, QUOTA_STATE_RELATIVE_PATH);
  const rel = path.relative(resolvedRoot, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return candidate;
}

function canonicalKey(targetPath: string): string {
  const stripped = targetPath.length > 1 ? targetPath.replace(/[\\/]+$/, "") : targetPath;
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isPhysicallyWithin(child: string, parent: string): boolean {
  const childKey = canonicalKey(child);
  const parentKey = canonicalKey(parent);
  if (childKey.length === 0 || parentKey.length === 0) {
    return false;
  }
  if (childKey === parentKey) {
    return true;
  }
  return childKey.startsWith(`${parentKey}${path.sep}`);
}

interface ExistingPathEntry {
  readonly physical: string;
  readonly isReparsePoint: boolean;
}

/**
 * Resolves the deepest existing ancestor of `target` to its physical
 * (realpath) location so junctions, symlinks, and `..` hops are detected
 * even when the final path does not exist yet. The entry itself is probed
 * with lstat so reparse points (symlinks/junctions on Windows, symlinks on
 * POSIX) are reported explicitly. Same discipline as the worktree spawn
 * hardening (agentTaskSpawnService.ts).
 */
function deepestExistingEntry(target: string): ExistingPathEntry {
  let current = target;
  for (;;) {
    let info;
    try {
      info = lstatSync(current);
    } catch {
      info = undefined;
    }
    if (info) {
      let physical = current;
      try {
        physical = realpathSync(current);
      } catch {
        // Keep the lexical path when the entry cannot be resolved (e.g. a
        // dangling reparse point); the reparse check below still applies.
      }
      return { physical, isReparsePoint: info.isSymbolicLink() };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return { physical: current, isReparsePoint: false };
    }
    current = parent;
  }
}

/**
 * Physical pre-flight for the quota-state read: the resolved root must be
 * physically resolvable, no ancestor (including the file itself) may be a
 * reparse point, and the deepest existing ancestor must physically resolve
 * inside the root. Reasons are static and path-free (safe for UI surfaces).
 */
function validatePhysicalForRead(
  root: string,
  target: string
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let rootPhysical: string;
  try {
    rootPhysical = realpathSync(root);
  } catch {
    return { ok: false, reason: "quota state root could not be physically resolved; refusing to read" };
  }
  const entry = deepestExistingEntry(target);
  if (entry.isReparsePoint) {
    return {
      ok: false,
      reason: "quota state path is a reparse point (symlink/junction); refusing to read through redirected paths",
    };
  }
  if (!isPhysicallyWithin(entry.physical, rootPhysical)) {
    return {
      ok: false,
      reason: "quota state path physically resolves outside the resolved root; refusing to read",
    };
  }
  return { ok: true };
}

type GitProbeExecFile = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    shell: false;
    windowsHide: true;
    timeout: number;
    maxBuffer: number;
    encoding: "utf8";
  }
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

async function defaultGitExecFile(
  file: string,
  args: readonly string[],
  options: Parameters<GitProbeExecFile>[2]
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  return (promisify(execFile)(file, [...args], options) as unknown as Promise<{
    stdout: string | Buffer;
    stderr: string | Buffer;
  }>);
}

export interface PrimaryRootResolution {
  readonly primaryRoot: string;
  readonly source: "git-entry-fast-path" | "git-common-dir";
}

/**
 * Resolves the CLI's PRIMARY repository root the way `GetPrimaryRepoRoot`
 * does (internal/git/status.go:38-90): fast path `<root>/.git` directory
 * (status.go:49-53), otherwise the hardened
 * `git rev-parse --git-common-dir` probe (status.go:73-81) with the common
 * dir's parent as the primary root. Returns undefined when git is absent or
 * the common dir is unresolvable so the caller can fall back to the
 * workspace root (documented degradation). The probe runs the git binary
 * resolved through the CWE-426 hardening with `shell: false`, a scrubbed
 * environment, and bounded output.
 */
export async function resolvePrimaryRepoRoot(
  workspaceRoot: string,
  options?: {
    readonly gitBinaryPath?: string;
    readonly pathEnv?: string;
    readonly timeoutMs?: number;
    readonly execFileImpl?: GitProbeExecFile;
  }
): Promise<PrimaryRootResolution | undefined> {
  const resolvedRoot = path.resolve(workspaceRoot.trim());

  // Fast path (status.go:49-53): a `.git` directory here means this IS the
  // primary checkout.
  try {
    const gitEntry = statSync(path.join(resolvedRoot, ".git"));
    if (gitEntry.isDirectory()) {
      return { primaryRoot: resolvedRoot, source: "git-entry-fast-path" };
    }
  } catch {
    // Not the primary checkout (or unreadable): continue to the git probe.
  }

  let gitBinary: string;
  try {
    gitBinary = resolveSafeBinaryPath(options?.gitBinaryPath ?? "git", options?.pathEnv);
  } catch {
    return undefined;
  }
  const execFileImpl = options?.execFileImpl ?? defaultGitExecFile;
  let stdout: string;
  try {
    const result = await execFileImpl(gitBinary, ["rev-parse", "--git-common-dir"], {
      cwd: resolvedRoot,
      env: buildScrubbedEnv(undefined, []),
      shell: false,
      windowsHide: true,
      timeout:
        typeof options?.timeoutMs === "number" && Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
          ? Math.floor(options.timeoutMs)
          : DEFAULT_GIT_PROBE_TIMEOUT_MS,
      maxBuffer: MAX_GIT_PROBE_BUFFER_BYTES,
      encoding: "utf8",
    });
    stdout = typeof result.stdout === "string" ? result.stdout : result.stdout.toString("utf8");
  } catch {
    return undefined;
  }
  const commonDirRaw = stdout.trim();
  if (commonDirRaw === "" || commonDirRaw.includes("\n") || commonDirRaw.includes("\0")) {
    return undefined;
  }
  let commonDir = commonDirRaw;
  if (!path.isAbsolute(commonDir)) {
    commonDir = path.join(resolvedRoot, commonDir);
  }
  commonDir = path.normalize(commonDir);
  if (path.basename(commonDir) !== ".git") {
    // Unexpected common-dir shape (e.g. bare checkout); degrade to the
    // caller's fallback rather than guess a primary root.
    return undefined;
  }
  const primaryRoot = path.dirname(commonDir);
  if (primaryRoot === commonDir || primaryRoot.length === 0) {
    return undefined;
  }
  return { primaryRoot, source: "git-common-dir" };
}

/**
 * Post-open re-validation of the OPENED state (fail closed). The path's
 * current physical state must still be reparse-free and contained (the
 * ancestor walk catches a scratch->outside-junction swap), and the opened
 * handle must be the regular, unaliased file the path currently refers to
 * (fstat identity + lstat identity match closes swap-out-and-back windows).
 */
async function revalidateOpenedHandle(
  root: string,
  filePath: string,
  handle: import("node:fs/promises").FileHandle
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const physical = validatePhysicalForRead(root, filePath);
  if (!physical.ok) {
    return physical;
  }
  let pathStat;
  let openedStat;
  try {
    pathStat = lstatSync(filePath);
    openedStat = await handle.stat();
  } catch {
    return { ok: false, reason: "quota state file changed during validation; refusing to read" };
  }
  if (!openedStat.isFile()) {
    return { ok: false, reason: "opened quota state handle is not a regular file; refusing to read" };
  }
  if (openedStat.nlink > 1) {
    return { ok: false, reason: "quota state file is aliased (nlink > 1); refusing to read" };
  }
  if ((openedStat.ino > 0 || pathStat.ino > 0) && (openedStat.ino !== pathStat.ino || openedStat.dev !== pathStat.dev)) {
    return {
      ok: false,
      reason: "quota state file changed identity between open and validation; refusing to read",
    };
  }
  return { ok: true };
}

export type QuotaStateOpenHandle = import("node:fs/promises").FileHandle;

export type QuotaStateOpen = (filePath: string) => Promise<QuotaStateOpenHandle>;

async function defaultOpenQuotaStateFile(filePath: string): Promise<QuotaStateOpenHandle> {
  const { open } = await import("node:fs/promises");
  return open(filePath, "r");
}

/**
 * Bounded, race-checked read of the quota-state file: open the path WITHOUT
 * reading content, re-validate the opened state (physical walk + fstat/lstat
 * identity), then read at most 4,096 bytes FROM THE HANDLE (fixed buffer,
 * allocation never scales with file size; a first read that fills the cap is
 * treated as oversized and the content is never parsed). The file is never
 * re-opened by path after validation.
 */
async function readBoundedQuotaStateFile(
  root: string,
  filePath: string,
  options?: {
    readonly preOpen?: () => void | Promise<void>;
    readonly openImpl?: QuotaStateOpen;
  }
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string }> {
  if (options?.preOpen) {
    try {
      await options.preOpen();
    } catch {
      return { ok: false, reason: "pre-open probe failed; refusing to read" };
    }
  }
  let handle: QuotaStateOpenHandle;
  try {
    handle = await (options?.openImpl ?? defaultOpenQuotaStateFile)(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return {
      ok: false,
      reason: code === "ENOENT" ? "quota state file not found" : "quota state file unreadable",
    };
  }
  try {
    const revalidated = await revalidateOpenedHandle(root, filePath, handle);
    if (!revalidated.ok) {
      return revalidated;
    }
    const buffer = Buffer.alloc(MAX_QUOTA_STATE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_QUOTA_STATE_BYTES, 0);
    if (bytesRead === MAX_QUOTA_STATE_BYTES) {
      return {
        ok: false,
        reason: "quota state file fills the bounded read cap; treating as oversized and refusing to parse",
      };
    }
    return { ok: true, text: buffer.toString("utf8", 0, bytesRead) };
  } catch {
    return { ok: false, reason: "quota state file unreadable" };
  } finally {
    try {
      await handle.close();
    } catch {
      // Closing an already-broken handle must not mask the read outcome.
    }
  }
}

/**
 * Bounded, path-contained read of the CLI's quota state, rooted at the
 * CLI's PRIMARY repository root (falling back to the workspace root when
 * git is unavailable). Failure events only (the caller invokes this in its
 * failure path, never on a timer); every degradation returns a null state
 * plus a static, path-free reason ("no quota signal").
 */
export async function readSecondaryQuotaState(
  workspaceRoot: string,
  options?: {
    readonly nowSec?: number;
    /**
     * Test seam replacing the git-based primary-root resolution. When
     * omitted, the CLI-faithful `resolvePrimaryRepoRoot` probe runs and the
     * read falls back to the workspace root when git is unavailable.
     */
    readonly resolvePrimaryRoot?: (workspaceRoot: string) => Promise<string | undefined>;
    readonly gitBinaryPath?: string;
    readonly pathEnv?: string;
    /**
     * Race-probe seam (tests/diagnostics only): invoked after physical
     * validation and BEFORE the file open, so a test can deterministically
     * mutate the filesystem into the check/use race window. Production
     * callers never set this.
     */
    readonly preOpen?: () => void | Promise<void>;
    /**
     * Test/diagnostic seam replacing the raw file open (e.g. to observe
     * handle activity). Production callers never set this.
     */
    readonly openImpl?: QuotaStateOpen;
  }
): Promise<QuotaStateReadResult> {
  if (workspaceRoot.trim() === "") {
    return { state: null, degradeReason: "no workspace root", rootSource: "workspace-root-fallback" };
  }
  let primaryRoot: string | undefined;
  try {
    primaryRoot = options?.resolvePrimaryRoot
      ? await options.resolvePrimaryRoot(workspaceRoot)
      : (await resolvePrimaryRepoRoot(workspaceRoot, {
          gitBinaryPath: options?.gitBinaryPath,
          pathEnv: options?.pathEnv,
        }))?.primaryRoot;
  } catch {
    primaryRoot = undefined;
  }
  const root = primaryRoot ?? path.resolve(workspaceRoot.trim());
  const rootSource: QuotaStateReadResult["rootSource"] = primaryRoot
    ? "primary-repo-root"
    : "workspace-root-fallback";

  const quotaPath = resolveQuotaStatePath(root);
  if (!quotaPath) {
    return { state: null, degradeReason: "quota state path escapes the resolved root", rootSource };
  }
  const physical = validatePhysicalForRead(root, quotaPath);
  if (!physical.ok) {
    return { state: null, degradeReason: physical.reason, rootSource };
  }
  const file = await readBoundedQuotaStateFile(root, quotaPath, {
    preOpen: options?.preOpen,
    openImpl: options?.openImpl,
  });
  if (!file.ok) {
    return { state: null, degradeReason: file.reason, rootSource };
  }
  const nowSec =
    typeof options?.nowSec === "number" && Number.isFinite(options.nowSec)
      ? options.nowSec
      : Date.now() / 1000;
  const parsed = parseSecondaryQuotaState(file.text, nowSec);
  if (!parsed) {
    return { state: null, degradeReason: "quota state file is not parseable", rootSource };
  }
  return { state: parsed, rootSource };
}
