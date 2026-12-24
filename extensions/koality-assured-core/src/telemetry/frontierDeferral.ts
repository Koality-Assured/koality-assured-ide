/**
 * Frontier deferral badge + circuit-breaker display.
 *
 * Contract findings (verified against the Go CLI):
 * - Over ACP, the harness CLI surfaces provider failures (including HTTP 429
 *   quota exhaustion) ONLY as a generic JSON-RPC error: `handlePrompt`
 *   converts any `*ProviderError` into code -32000 / "provider request failed"
 *   with no status code and no fallback field (internal/chat/acp.go:414-419).
 * - The CLI's own circuit breaker / deferral state machine is the
 *   `harness deferral` command (internal/commands/deferral.go): secondary 429
 *   exhaustion is recorded via `--record-429 <seconds>` into
 *   `scratch/quota_state.json` (lines 298-303, 134-153), and the fallback
 *   target is "Gemini 3.8 Flash (High)" (lines 262-272).
 *
 * Therefore the IDE implements the breaker as a DISPLAY of the CLI's breaker:
 * a provider-failure response raises the badge + transparent fallback notice
 * naming the CLI's fallback target; a subsequent successful turn clears it.
 * The IDE never mutates the CLI's quota state (it cannot observe the real
 * HTTP status, so recording a 429 would fabricate data), and implements no
 * IDE-issued provider requests of its own.
 */

/** Fallback target mirrored from `harness deferral` (deferral.go:265). */
export const FRONTIER_FALLBACK_MODEL_LABEL = "Gemini 3.8 Flash (High)";

export interface FrontierDeferralState {
  readonly active: boolean;
  /** Transparent notice text; bounded. */
  readonly notice?: string;
}

/** The generic provider-failure message the CLI emits over ACP (acp.go:416). */
export const ACP_PROVIDER_FAILURE_MESSAGE = "provider request failed";

export function classifyFrontierDeferral(detail: string): FrontierDeferralState {
  const normalized = detail.toLowerCase();
  if (!normalized.includes(ACP_PROVIDER_FAILURE_MESSAGE)) {
    return { active: false };
  }
  const notice =
    `Frontier provider request failed upstream (the harness ACP adapter reports provider failures, ` +
    `including HTTP 429 quota exhaustion, as a generic failure without a status code). ` +
    `Harness deferral circuit breaker fallback target: ${FRONTIER_FALLBACK_MODEL_LABEL} ` +
    `(see "harness deferral"; secondary quota state lives in scratch/quota_state.json).`;
  return { active: true, notice };
}

/** Recovery: the breaker display clears after the next successful turn. */
export function isDeferralRecoveryStopReason(stopReason: string): boolean {
  return stopReason === "end_turn";
}
