/**
 * Mirror of the harness CLI model catalog and reasoning controls.
 *
 * Contracts mirrored from the compiled Go CLI (the runtime the IDE talks to)
 * and the Python reference catalog (the only place cached-input pricing is
 * published):
 * - `internal/chat/model_catalog.go`: `ModelMetadata` shape
 *   {ContextWindow, InputCostPerM, OutputCostPerM} (lines 10-14),
 *   `DefaultContextWindow = 128000` (line 16), the pricing table
 *   (lines 19-52), `GetContextWindow` resolution order (lines 64-99),
 *   `resolveModelMetadata` family matching (lines 101-153), and
 *   `ResolveThinking` budget/effort normalization (lines 177-224).
 * - `scripts/cli/model_catalog.py` (ai-router reference runtime):
 *   `cache_read_cost_per_m` (line 20) and the explicit cached-input rates
 *   (lines 27-79). Where the two catalogs disagree on input/output rates
 *   (e.g. `claude-default`: Go $3.00/$15.00 vs Python $1.50/$6.00), the Go
 *   compiled CLI wins because it is what `harness acp` runs; the Python-side
 *   cached rate is adopted because the Go catalog has no cached tier.
 *
 * Honest gaps surfaced by verification (see README Slice 10):
 * - The Go catalog has no cached-input pricing; cached rates come from the
 *   Python reference catalog only. Models absent there have unknown cached
 *   rates and the cache indicator renders "n/a".
 * - Unknown models: the Go CLI fabricates a $3.00/$15.00 default for cost
 *   math (model_catalog.go:147-152), but this IDE surface never displays a
 *   fabricated price - it renders "n/a" for unknown models instead.
 */

export const DEFAULT_CONTEXT_WINDOW = 128_000;

export interface ModelPricing {
  readonly contextWindow: number;
  /** USD per 1M input tokens. */
  readonly inputCostPerM: number;
  /** USD per 1M output tokens. */
  readonly outputCostPerM: number;
  /** USD per 1M cached input tokens, when published. */
  readonly cachedInputCostPerM?: number;
}

type PricingTable = Readonly<Record<string, ModelPricing>>;

// Go: internal/chat/model_catalog.go lines 19-52; cached rates: model_catalog.py lines 27-79.
const MODEL_PRICING_CATALOG: PricingTable = {
  // Anthropic Claude models (200k context)
  "claude-sonnet-4-5": { contextWindow: 200_000, inputCostPerM: 3.0, outputCostPerM: 15.0, cachedInputCostPerM: 0.3 },
  "claude-3-7-sonnet": { contextWindow: 200_000, inputCostPerM: 3.0, outputCostPerM: 15.0, cachedInputCostPerM: 0.3 },
  "claude-3-5-sonnet": { contextWindow: 200_000, inputCostPerM: 3.0, outputCostPerM: 15.0, cachedInputCostPerM: 0.3 },
  "claude-3-5-haiku": { contextWindow: 200_000, inputCostPerM: 0.8, outputCostPerM: 4.0, cachedInputCostPerM: 0.08 },
  "claude-3-opus": { contextWindow: 200_000, inputCostPerM: 15.0, outputCostPerM: 75.0, cachedInputCostPerM: 1.5 },
  "claude-default": { contextWindow: 200_000, inputCostPerM: 3.0, outputCostPerM: 15.0, cachedInputCostPerM: 0.15 },

  // OpenAI models (128k context standard; gpt-4 8k; gpt-3.5 16k)
  "gpt-4o": { contextWindow: 128_000, inputCostPerM: 2.5, outputCostPerM: 10.0, cachedInputCostPerM: 1.25 },
  "gpt-4o-mini": { contextWindow: 128_000, inputCostPerM: 0.15, outputCostPerM: 0.6, cachedInputCostPerM: 0.075 },
  o1: { contextWindow: 200_000, inputCostPerM: 15.0, outputCostPerM: 60.0, cachedInputCostPerM: 7.5 },
  "o1-mini": { contextWindow: 128_000, inputCostPerM: 1.1, outputCostPerM: 4.4, cachedInputCostPerM: 0.55 },
  "o1-preview": { contextWindow: 128_000, inputCostPerM: 15.0, outputCostPerM: 60.0, cachedInputCostPerM: 7.5 },
  o3: { contextWindow: 200_000, inputCostPerM: 15.0, outputCostPerM: 60.0, cachedInputCostPerM: 7.5 },
  "o3-mini": { contextWindow: 200_000, inputCostPerM: 1.1, outputCostPerM: 4.4, cachedInputCostPerM: 0.55 },
  "gpt-4-turbo": { contextWindow: 128_000, inputCostPerM: 10.0, outputCostPerM: 30.0 },
  "gpt-4": { contextWindow: 8_192, inputCostPerM: 30.0, outputCostPerM: 60.0 },
  "gpt-3.5-turbo": { contextWindow: 16_385, inputCostPerM: 0.5, outputCostPerM: 1.5 },
  "openai-default": { contextWindow: 128_000, inputCostPerM: 2.5, outputCostPerM: 10.0, cachedInputCostPerM: 0.3 },

  // Google Gemini models (1M context); no cached tier published for 2.x entries.
  "gemini-2.5-flash": { contextWindow: 1_000_000, inputCostPerM: 0.075, outputCostPerM: 0.3 },
  "gemini-2.5-pro": { contextWindow: 1_000_000, inputCostPerM: 1.25, outputCostPerM: 5.0 },
  "gemini-2.0-flash": { contextWindow: 1_000_000, inputCostPerM: 0.075, outputCostPerM: 0.3 },
  "gemini-1.5-flash": { contextWindow: 1_000_000, inputCostPerM: 0.075, outputCostPerM: 0.3 },
  "gemini-1.5-pro": { contextWindow: 1_000_000, inputCostPerM: 1.25, outputCostPerM: 5.0 },
  "gemini-default": { contextWindow: 1_000_000, inputCostPerM: 0.075, outputCostPerM: 0.3 },

  // Local / Ollama models (always $0.00; 32k default context)
  "qwen2.5-coder:14b": { contextWindow: 32_768, inputCostPerM: 0.0, outputCostPerM: 0.0 },
  "local-default": { contextWindow: 32_768, inputCostPerM: 0.0, outputCostPerM: 0.0 },
};

export function normalizeCatalogProvider(provider: string): string {
  const prov = provider.toLowerCase().trim();
  if (prov === "claude") {
    return "anthropic";
  }
  if (prov === "gpt") {
    return "openai";
  }
  if (prov === "google") {
    return "gemini";
  }
  if (prov === "ollama" || prov === "llamacpp" || prov === "llama-server") {
    return "local";
  }
  if (prov === "github-copilot" || prov === "codex") {
    return "copilot";
  }
  return prov;
}

/**
 * Port of `GetContextWindow` (internal/chat/model_catalog.go:64-99).
 * Always resolves - unknown models degrade to the 128k default.
 */
export function resolveContextWindow(model: string, provider: string): number {
  const prov = normalizeCatalogProvider(provider);
  const mod = model.toLowerCase().trim();

  if (prov === "local") {
    return 32_768;
  }
  if (mod.includes("qwen")) {
    return 32_768;
  }
  const exact = MODEL_PRICING_CATALOG[mod];
  if (exact) {
    return exact.contextWindow;
  }
  if (mod.startsWith("claude") || prov === "anthropic") {
    return 200_000;
  }
  if (mod.startsWith("gemini") || prov === "gemini") {
    return 1_000_000;
  }
  if (mod.startsWith("o1-mini") || mod.startsWith("o1-preview")) {
    return 128_000;
  }
  if (mod.startsWith("o1") || mod.startsWith("o3")) {
    return 200_000;
  }
  if (mod.startsWith("gpt-4o") || mod.startsWith("gpt-4-turbo") || prov === "openai" || prov === "copilot") {
    if (mod === "gpt-4") {
      return 8_192;
    }
    if (mod === "gpt-3.5-turbo") {
      return 16_385;
    }
    return 128_000;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Port of `resolveModelMetadata` (internal/chat/model_catalog.go:101-153)
 * with the fabricated default fallback removed: an unknown model yields
 * `undefined` so the UI can render "n/a" instead of inventing a price.
 */
export function resolveModelPricing(model: string, provider: string): ModelPricing | undefined {
  const prov = normalizeCatalogProvider(provider);
  const mod = model.toLowerCase().trim();

  if (prov === "local" || prov === "copilot") {
    return { contextWindow: resolveContextWindow(model, provider), inputCostPerM: 0.0, outputCostPerM: 0.0 };
  }
  const exact = MODEL_PRICING_CATALOG[mod];
  if (exact) {
    return exact;
  }
  if (mod.startsWith("claude") || prov === "anthropic") {
    if (mod.includes("haiku")) {
      return MODEL_PRICING_CATALOG["claude-3-5-haiku"];
    }
    if (mod.includes("opus")) {
      return MODEL_PRICING_CATALOG["claude-3-opus"];
    }
    return MODEL_PRICING_CATALOG["claude-default"];
  }
  if (mod.startsWith("gemini") || prov === "gemini") {
    if (mod.includes("pro")) {
      return MODEL_PRICING_CATALOG["gemini-1.5-pro"];
    }
    return MODEL_PRICING_CATALOG["gemini-default"];
  }
  if (prov === "openai" || mod.startsWith("gpt") || mod.startsWith("o1") || mod.startsWith("o3")) {
    if (mod.includes("o1-mini")) {
      return MODEL_PRICING_CATALOG["o1-mini"];
    }
    if (mod.includes("o3-mini")) {
      return MODEL_PRICING_CATALOG["o3-mini"];
    }
    if (mod.includes("gpt-4o-mini") || (mod.includes("gpt-4o") && mod.includes("mini"))) {
      return MODEL_PRICING_CATALOG["gpt-4o-mini"];
    }
    if (mod.startsWith("o1") || mod.startsWith("o3")) {
      return MODEL_PRICING_CATALOG.o1;
    }
    return MODEL_PRICING_CATALOG["openai-default"];
  }
  return undefined;
}

/** USD formatting parity with the CLI status bar (`$%.4f`, chat_tui.go:52). */
export function formatCostUsd(valueUsd: number): string {
  if (!Number.isFinite(valueUsd)) {
    return "n/a";
  }
  return `$${Math.max(0, valueUsd).toFixed(4)}`;
}

/**
 * Six-decimal USD rounding matching the CLI's cost math
 * (internal/chat/model_catalog.go:173-174: `math.Round(cost*1e6) / 1e6`,
 * round-half-away-from-zero for the positive estimates used here).
 * Applied BEFORE display formatting so a $0.0000495 estimate renders as
 * $0.0001 like the CLI instead of collapsing to $0.0000.
 */
export function roundCostUsdSixDecimals(valueUsd: number): number {
  if (!Number.isFinite(valueUsd)) {
    return 0;
  }
  return Math.round(Math.max(0, valueUsd) * 1e6) / 1e6;
}

export interface CacheMetering {
  readonly hitRatio: number | null;
  readonly savingsUsd: number | null;
}

/**
 * Prompt-cache hit ratio and dollar savings.
 * savings = cached_tokens x (input_rate - cached_rate), per the Slice 10
 * contract. `null` whenever the cached token count or a cached input rate is
 * unknown - never fabricated.
 */
export function computeCacheMetering(
  cachedTokens: number | null | undefined,
  inputTokens: number,
  pricing: ModelPricing | undefined
): CacheMetering {
  if (
    cachedTokens === null ||
    cachedTokens === undefined ||
    !Number.isFinite(cachedTokens) ||
    cachedTokens < 0 ||
    !pricing ||
    pricing.cachedInputCostPerM === undefined
  ) {
    return { hitRatio: null, savingsUsd: null };
  }
  const safeInput = Math.max(0, inputTokens);
  const hitRatio = safeInput > 0 ? Math.min(1, cachedTokens / safeInput) : null;
  const savingsUsd =
    (cachedTokens * (pricing.inputCostPerM - pricing.cachedInputCostPerM)) / 1_000_000;
  return { hitRatio, savingsUsd: roundCostUsdSixDecimals(savingsUsd) };
}

export interface MeteringSnapshot {
  readonly provider: string;
  readonly model: string;
  /** Catalog ceiling in tokens (never fabricated; falls back to the IDE default). */
  readonly ceilingTokens: number;
  /** True when the ceiling came from the catalog, false when degraded to the default. */
  readonly ceilingKnown: boolean;
  readonly costText: string;
  readonly cacheHitText: string;
  readonly savingsText: string;
  /** Bounded, secret-free tooltip text. */
  readonly tooltip: string;
}

const MAX_TOOLTIP_CHARS = 600;

export interface MeteringInput {
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Cached token count when the runtime reports it; null otherwise. */
  readonly cachedTokens?: number | null;
  /** Degraded ceiling when the catalog has no entry (the existing IDE default). */
  readonly fallbackCeilingTokens?: number;
}

function formatTokenCount(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(2)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`;
  }
  return String(value);
}

export function computeMeteringSnapshot(input: MeteringInput): MeteringSnapshot {
  const provider = input.provider.trim();
  const model = input.model.trim();
  const pricing = resolveModelPricing(model, provider);
  const catalogCeiling = pricing ? pricing.contextWindow : undefined;
  const ctxWindow = resolveContextWindow(model, provider);
  const fallback = Math.max(0, Math.round(input.fallbackCeilingTokens ?? DEFAULT_CONTEXT_WINDOW));
  // Known: exact or family catalog resolution that matches the published table.
  const ceilingKnown = pricing !== undefined && catalogCeiling === ctxWindow;
  const ceilingTokens = ceilingKnown ? ctxWindow : fallback;

  const inputTokens = Math.max(0, Math.round(input.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(input.outputTokens ?? 0));
  const costUsd =
    pricing === undefined
      ? null
      : roundCostUsdSixDecimals(
          (inputTokens * pricing.inputCostPerM + outputTokens * pricing.outputCostPerM) / 1_000_000
        );
  const costText = costUsd === null ? "n/a" : formatCostUsd(costUsd);

  const cache = computeCacheMetering(input.cachedTokens ?? null, inputTokens, pricing);
  const cacheHitText =
    cache.hitRatio === null ? "n/a" : `${Math.round(cache.hitRatio * 100)}%`;
  const savingsText = cache.savingsUsd === null ? "n/a" : formatCostUsd(cache.savingsUsd);

  const rateText = pricing
    ? `$${pricing.inputCostPerM.toFixed(2)} in / $${pricing.outputCostPerM.toFixed(2)} out per 1M`
    : "unknown (prices not published for this model)";
  const cachedRateText = pricing?.cachedInputCostPerM
    ? `$${pricing.cachedInputCostPerM.toFixed(4)} per 1M`
    : "not published";
  const tooltipLines = [
    `Model: ${model || "unknown"} (${provider || "unknown"})`,
    `Context ceiling: ${formatTokenCount(ceilingTokens)} tokens${ceilingKnown ? "" : " (default; not in catalog)"}`,
    `Rates: ${rateText}`,
    `Cached input rate: ${cachedRateText}`,
    `Cache hit ratio: ${cacheHitText}`,
    `Cache savings: ${savingsText}`,
    "Cached token counts are not reported by the current harness CLI; the ratio appears when usage includes them.",
  ];
  const tooltip = tooltipLines.join("\n").slice(0, MAX_TOOLTIP_CHARS);

  return {
    provider,
    model,
    ceilingTokens,
    ceilingKnown,
    costText,
    cacheHitText,
    savingsText,
    tooltip,
  };
}

// ---------------------------------------------------------------------------
// Reasoning controls (/thinking, /effort)
// ---------------------------------------------------------------------------

export type ReasoningEffort = "" | "low" | "medium" | "high";

export interface ReasoningControls {
  /** Token budget; 0 means "off" (mirrors CLI ResolveThinking). */
  readonly thinkingBudget: number;
  readonly effort: ReasoningEffort;
}

/** Anthropic clamps budget_tokens to a 1024 minimum (provider.go:227-229). */
export const THINKING_MIN_TOKENS = 1_024;
/** Slider ceiling from the Slice 10 spec. */
export const THINKING_MAX_TOKENS = 32_768;

/** Effort-level to budget mapping (model_catalog.go:207). */
export const EFFORT_BUDGETS: Readonly<Record<"low" | "medium" | "high", number>> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
};

export const THINKING_USAGE = "usage: /thinking off|low|medium|high|<budget>";
export const EFFORT_USAGE = "usage: /effort low|medium|high|off";

/**
 * Port of `ResolveThinking` (model_catalog.go:177-224) with the IDE-side
 * slider bounds applied: a positive budget is clamped into
 * [THINKING_MIN_TOKENS, THINKING_MAX_TOKENS].
 */
export function normalizeReasoningControls(input: {
  thinkingBudget?: number;
  effort?: string;
}): ReasoningControls {
  let budget = typeof input.thinkingBudget === "number" && Number.isFinite(input.thinkingBudget)
    ? Math.round(input.thinkingBudget)
    : 0;
  if (budget < 0) {
    budget = 0;
  }
  const rawEffort = (input.effort ?? "").toLowerCase().trim();

  if (rawEffort === "off" || rawEffort === "none" || rawEffort === "false" || rawEffort === "0") {
    return { thinkingBudget: 0, effort: "" };
  }
  let effort: ReasoningEffort = rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" ? rawEffort : "";
  if (effort !== "" && budget === 0) {
    budget = EFFORT_BUDGETS[effort];
  }
  if (budget > 0) {
    budget = Math.min(THINKING_MAX_TOKENS, Math.max(THINKING_MIN_TOKENS, budget));
    if (effort === "") {
      effort = budget <= EFFORT_BUDGETS.low ? "low" : budget <= EFFORT_BUDGETS.medium ? "medium" : "high";
    }
  } else {
    budget = 0;
    effort = "";
  }
  return { thinkingBudget: budget, effort };
}

export function isReasoningOff(state: ReasoningControls): boolean {
  return state.thinkingBudget === 0 && state.effort === "";
}

export function describeReasoningControls(state: ReasoningControls): string {
  if (isReasoningOff(state)) {
    return "off";
  }
  if (state.effort === "") {
    return `${state.thinkingBudget} tokens`;
  }
  return `${state.thinkingBudget} tokens (${state.effort})`;
}

export type ReasoningParseResult =
  | { readonly ok: true; readonly action: "set"; readonly state: ReasoningControls }
  | { readonly ok: true; readonly action: "show" }
  | { readonly ok: false; readonly usage: string };

/**
 * Parses `/thinking <value>` and `/effort <value>` arguments with the CLI's
 * semantics (commands/chat.go:1065-1152). An empty value means "show current"
 * and yields a `show` action instead of a state change.
 */
export function parseReasoningSlashValue(
  kind: "thinking" | "effort",
  rawValue: string
): ReasoningParseResult {
  const value = rawValue.trim().toLowerCase();
  if (value === "") {
    return { ok: true, action: "show" };
  }
  if (kind === "thinking") {
    if (value === "off" || value === "none" || value === "false" || value === "0") {
      return { ok: true, action: "set", state: { thinkingBudget: 0, effort: "" } };
    }
    if (value === "low" || value === "medium" || value === "high") {
      return { ok: true, action: "set", state: normalizeReasoningControls({ effort: value }) };
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      return { ok: false, usage: THINKING_USAGE };
    }
    if (parsed <= 0) {
      return { ok: true, action: "set", state: { thinkingBudget: 0, effort: "" } };
    }
    return { ok: true, action: "set", state: normalizeReasoningControls({ thinkingBudget: parsed }) };
  }
  if (value === "off" || value === "none" || value === "false" || value === "0") {
    return { ok: true, action: "set", state: { thinkingBudget: 0, effort: "" } };
  }
  if (value === "low" || value === "medium" || value === "high") {
    return { ok: true, action: "set", state: normalizeReasoningControls({ effort: value }) };
  }
  return { ok: false, usage: EFFORT_USAGE };
}
