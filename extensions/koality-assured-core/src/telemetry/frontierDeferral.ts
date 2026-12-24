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
 *   (`getQuotaStatePath`, deferral.go:126-132; `recordSecondaryExhaustion`,
 *   deferral.go:134-153) and read back by `checkSecondaryAvailability`
 *   (deferral.go:165-187): `{exhausted: true, reset_at: <unix seconds>}` with
 *   the fallback target "Gemini 3.8 Flash (High)" (deferral.go:262-272).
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
 * Recovery: both badges clear after the next successful turn (end_turn).
 * The IDE never mutates the CLI's quota state and implements no breaker of
 * its own (it issues no provider requests itself).
 */

import path from "node:path";

/** Fallback target mirrored from `harness deferral` (deferral.go:265). */
export const FRONTIER_FALLBACK_MODEL_LABEL = "Gemini 3.8 Flash (High)";

/** The generic provider-failure message the CLI emits over ACP (acp.go:416). */
export const ACP_PROVIDER_FAILURE_MESSAGE = "provider request failed";

/** Relative location the CLI records 429 lockouts into (deferral.go:126-132). */
export const QUOTA_STATE_RELATIVE_PATH = path.join("scratch", "quota_state.json");
/** Bounded read cap for the quota state file. */
export const MAX_QUOTA_STATE_BYTES = 4_096;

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

/**
 * Parses the CLI's quota state file with `checkSecondaryAvailability`
 * semantics (deferral.go:165-187): `exhausted: false` or an elapsed
 * `reset_at` both mean available; an active lockout reports the remaining
 * seconds. Returns null for unreadable/garbage content.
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
  const remaining = Math.round(resetAt - nowSec);
  if (remaining <= 0) {
    // Elapsed lockout: the CLI clears it lazily on its next read.
    return { exhausted: false, remainingSec: 0 };
  }
  return { exhausted: true, remainingSec: remaining };
}

/**
 * Resolves `<workspaceRoot>/scratch/quota_state.json` with a containment
 * check so the read can never escape the workspace root.
 */
export function resolveQuotaStatePath(workspaceRoot: string): string | undefined {
  const trimmed = workspaceRoot.trim();
  if (trimmed === "") {
    return undefined;
  }
  const root = path.resolve(trimmed);
  const candidate = path.resolve(root, QUOTA_STATE_RELATIVE_PATH);
  const rel = path.relative(root, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return candidate;
}

export type SecondaryQuotaReadFile = (filePath: string) => Promise<string>;

async function defaultReadFile(filePath: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(filePath, "utf8");
}

/**
 * Bounded, path-contained read of the CLI's quota state. Failure events only
 * (the caller invokes this in its failure path, never on a timer); any I/O
 * error degrades to null ("no quota signal").
 */
export async function readSecondaryQuotaState(
  workspaceRoot: string,
  options?: {
    readonly nowSec?: number;
    readonly readFileImpl?: SecondaryQuotaReadFile;
  }
): Promise<SecondaryQuotaState | null> {
  const quotaPath = resolveQuotaStatePath(workspaceRoot);
  if (!quotaPath) {
    return null;
  }
  const readFileImpl = options?.readFileImpl ?? defaultReadFile;
  let text: string;
  try {
    text = await readFileImpl(quotaPath);
  } catch {
    return null;
  }
  const nowSec =
    typeof options?.nowSec === "number" && Number.isFinite(options.nowSec)
      ? options.nowSec
      : Date.now() / 1000;
  return parseSecondaryQuotaState(text, nowSec);
}
