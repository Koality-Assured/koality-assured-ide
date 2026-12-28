/**
 * Local LLM HUD: loopback-only runtime probes + hardware tier rendering.
 *
 * Contracts mirrored from the harness CLI:
 * - `internal/commands/local.go` `probeLocalModels` (lines 71-109): GET
 *   `<base>/models`, accept either an OpenAI-style `{"data":[...]}` payload or
 *   an Ollama-style `{"models":[...]}`, and collect `id`/`name` strings.
 * - `resolveLocalBaseURL` (lines 55-69): endpoints must be loopback HTTP(S)
 *   origins (127.0.0.1, localhost, or ::1) - mirrored here as a hard guard.
 * - `HardwareProfile` (lines 170-180): `tier`, `tier_description`,
 *   `gpu_name`, and `system_one_models` ({name, role}) come from
 *   `harness local onboarding --profile-only --json`. The role strings carry
 *   the CLI's *declared* latency ranges (e.g. "~15-35ms"); the IDE displays
 *   them verbatim and never fabricates measured latencies (the CLI performs
 *   no latency measurement).
 *
 * Security invariants: loopback-only targets, bounded timeout (default 2s),
 * bounded response parse, bounded model list. Probes run ONLY on explicit
 * user action - nothing here scans at startup.
 */

export interface LocalProbeTarget {
  readonly label: string;
  readonly url: string;
}

/** Ollama's default endpoint and the llama-server style endpoint, per local.go. */
export const DEFAULT_LOCAL_PROBE_TARGETS: readonly LocalProbeTarget[] = [
  { label: "Ollama", url: "http://127.0.0.1:11434/v1/models" },
  { label: "llama-server", url: "http://127.0.0.1:8080/v1/models" },
];

export const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 2_000;
export const MAX_LOCAL_PROBE_BODY_CHARS = 262_144;
export const MAX_LOCAL_MODELS = 64;
export const MAX_HUD_CHARS = 4_096;

const LOOPBACK_HOSTS = new Set(["localhost", "::1", "[::1]"]);

/** True for 127.0.0.0/8 IPv4 hostnames. */
function isLoopbackIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts[0] !== "127") {
    return false;
  }
  return parts.slice(1).every((part) => {
    if (!/^\d{1,3}$/.test(part)) {
      return false;
    }
    const value = Number(part);
    return value >= 0 && value <= 255;
  });
}

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || isLoopbackIpv4(hostname);
}

export function isLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export type LocalProbeStatus = "online" | "offline";

export interface LocalProbeResult {
  readonly label: string;
  readonly url: string;
  readonly status: LocalProbeStatus;
  readonly models: readonly string[];
  readonly modelsTruncated: boolean;
  /** Bounded, redacted failure summary (never echoes response content). */
  readonly errorSummary?: string;
}

export interface LocalModelsParseResult {
  readonly models: string[];
  readonly truncated: boolean;
}

/**
 * Parses the `/models` payload with the CLI's dual-shape tolerance
 * (local.go:90-108), bounded by MAX_LOCAL_PROBE_BODY_CHARS and
 * MAX_LOCAL_MODELS.
 */
export function parseLocalModelsPayload(text: string): LocalModelsParseResult {
  const bounded = text.length > MAX_LOCAL_PROBE_BODY_CHARS ? text.slice(0, MAX_LOCAL_PROBE_BODY_CHARS) : text;
  let data: unknown;
  try {
    data = JSON.parse(bounded);
  } catch {
    return { models: [], truncated: false };
  }
  if (typeof data !== "object" || data === null) {
    return { models: [], truncated: false };
  }
  const record = data as Record<string, unknown>;
  const rawList = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  const truncated = text.length > MAX_LOCAL_PROBE_BODY_CHARS;
  const models: string[] = [];
  for (const item of rawList) {
    if (models.length >= MAX_LOCAL_MODELS) {
      return { models, truncated: true };
    }
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const id = typeof entry.id === "string" ? entry.id : typeof entry.name === "string" ? entry.name : "";
    if (id !== "") {
      models.push(id);
    }
  }
  return { models, truncated };
}

export type LocalFetch = (
  url: string,
  init?: { signal?: AbortSignal; redirect?: "manual" }
) => Promise<Response>;

/**
 * Probes a single loopback endpoint. Bounded by `timeoutMs` (default 2s) via
 * a raced timer, so stub fetch implementations without AbortSignal support
 * are still bounded.
 *
 * Redirect policy: requests are issued with `redirect: "manual"` and ANY
 * redirect response is refused without following it (a loopback endpoint
 * redirecting to a non-loopback address must never be followed); the final
 * request URL is also validated loopback (127.0.0.0/8, ::1, localhost)
 * before sending.
 */
export async function probeLocalEndpoint(
  fetchImpl: LocalFetch,
  options: { readonly target: LocalProbeTarget; readonly timeoutMs?: number }
): Promise<LocalProbeResult> {
  const { target } = options;
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_LOCAL_PROBE_TIMEOUT_MS;
  if (!isLoopbackHttpUrl(target.url)) {
    return {
      label: target.label,
      url: target.url,
      status: "offline",
      models: [],
      modelsTruncated: false,
      errorSummary: "refused: non-loopback target",
    };
  }

  const controller = new AbortController();
  // The raced timeout timer is the handle that enforces the bounded-timeout
  // contract, so it is intentionally NOT unref'd: unref'ing it allowed the
  // event loop to drain while a probe was still pending (node:test then
  // cancelled the suite with "Promise resolution is still pending but the
  // event loop has already resolved"). It is always cleared in `finally`,
  // so it can never outlive the probe or hold the process open.
  let raceTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      fetchImpl(target.url, { signal: controller.signal, redirect: "manual" }),
      new Promise<never>((_, reject) => {
        raceTimer = setTimeout(() => {
          const err = new Error("timeout");
          err.name = "TimeoutError";
          reject(err);
        }, timeoutMs);
      }),
    ]);
    const responseLike = response as { redirected?: boolean; type?: string };
    const isRedirect =
      (response.status >= 300 && response.status < 400) ||
      responseLike.redirected === true ||
      responseLike.type === "opaqueredirect";
    if (isRedirect) {
      // Never follow: the redirect target could leave the loopback.
      return {
        label: target.label,
        url: target.url,
        status: "offline",
        models: [],
        modelsTruncated: false,
        errorSummary: "redirect refused (loopback-only probing)",
      };
    }
    if (!response.ok) {
      return {
        label: target.label,
        url: target.url,
        status: "offline",
        models: [],
        modelsTruncated: false,
        errorSummary: `HTTP ${response.status}`,
      };
    }
    const body = await response.text();
    const parsed = parseLocalModelsPayload(body);
    return {
      label: target.label,
      url: target.url,
      status: "online",
      models: parsed.models,
      modelsTruncated: parsed.truncated,
    };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const summary =
      name === "TimeoutError" || name === "AbortError"
        ? `timed out after ${timeoutMs}ms`
        : "unreachable";
    return {
      label: target.label,
      url: target.url,
      status: "offline",
      models: [],
      modelsTruncated: false,
      errorSummary: summary,
    };
  } finally {
    if (raceTimer !== undefined) {
      clearTimeout(raceTimer);
    }
    controller.abort();
  }
}

export interface LocalSystemOneModel {
  readonly name: string;
  readonly role: string;
}

/**
 * Mirrors the Go `HardwareProfile` shape (local.go:170-180); every field is
 * optional because the CLI may be absent.
 */
export interface LocalHardwareProfile {
  readonly tier?: string;
  readonly tierDescription?: string;
  readonly gpuName?: string;
  readonly vramGb?: number;
  readonly systemOneModels?: readonly LocalSystemOneModel[];
}

export function parseHardwareProfile(raw: unknown): LocalHardwareProfile | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const hardware = (raw as Record<string, unknown>).hardware;
  const source = typeof hardware === "object" && hardware !== null ? (hardware as Record<string, unknown>) : (raw as Record<string, unknown>);
  const tier = typeof source.tier === "string" ? source.tier : undefined;
  const tierDescription = typeof source.tier_description === "string" ? source.tier_description : undefined;
  const gpuName = typeof source.gpu_name === "string" ? source.gpu_name : undefined;
  const vramGb = typeof source.vram_gb === "number" && Number.isFinite(source.vram_gb) ? source.vram_gb : undefined;
  const systemOneModels = Array.isArray(source.system_one_models)
    ? source.system_one_models
        .slice(0, MAX_LOCAL_MODELS)
        .map((item) => {
          if (typeof item !== "object" || item === null) {
            return undefined;
          }
          const entry = item as Record<string, unknown>;
          const name = typeof entry.name === "string" ? entry.name : "";
          const role = typeof entry.role === "string" ? entry.role : "";
          if (name === "" && role === "") {
            return undefined;
          }
          return { name, role };
        })
        .filter((item): item is LocalSystemOneModel => item !== undefined)
    : undefined;
  if (tier === undefined && tierDescription === undefined && systemOneModels === undefined && gpuName === undefined) {
    return undefined;
  }
  return {
    ...(tier !== undefined ? { tier } : {}),
    ...(tierDescription !== undefined ? { tierDescription } : {}),
    ...(gpuName !== undefined ? { gpuName } : {}),
    ...(vramGb !== undefined ? { vramGb } : {}),
    ...(systemOneModels !== undefined ? { systemOneModels } : {}),
  };
}

/** Formats the HUD block. Output is additionally clamped by the caller. */
export function formatLocalHud(
  results: readonly LocalProbeResult[],
  hardware?: LocalHardwareProfile
): string {
  const lines: string[] = ["=== Local LLM HUD ==="];
  for (const result of results) {
    if (result.status === "online") {
      lines.push(
        `${result.label} ${result.url}: ONLINE (${result.models.length} model(s)${result.modelsTruncated ? ", list capped" : ""})`
      );
      for (const model of result.models) {
        lines.push(`  - ${model}`);
      }
    } else {
      lines.push(
        `${result.label} ${result.url}: OFFLINE (${result.errorSummary ?? "unreachable"})`
      );
    }
  }

  if (hardware?.tier) {
    const gpuPart = hardware.gpuName ? `; GPU: ${hardware.gpuName}` : "";
    lines.push(
      `Hardware tier: ${hardware.tier}${hardware.tierDescription ? ` - ${hardware.tierDescription}` : ""}${gpuPart} (via harness local onboarding)`
    );
  }
  if (hardware?.systemOneModels && hardware.systemOneModels.length > 0) {
    lines.push("System 1 sub-50ms triage candidates (declared by harness, not measured):");
    for (const model of hardware.systemOneModels) {
      lines.push(`  - ${model.name}${model.role ? ` (${model.role})` : ""}`);
    }
    const probed = new Set(results.flatMap((result) => (result.status === "online" ? result.models : [])));
    const loadedCandidates = hardware.systemOneModels
      .filter((model) => model.name !== "" && probed.has(model.name))
      .map((model) => model.name);
    if (loadedCandidates.length > 0) {
      lines.push(`Loaded triage candidates: ${loadedCandidates.join(", ")} [declared sub-50ms]`);
    }
  }
  const text = lines.join("\n");
  return text.length > MAX_HUD_CHARS ? `${text.slice(0, MAX_HUD_CHARS - 3)}...` : text;
}
