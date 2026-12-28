import type { VscodeApi, WorkspaceState } from "../vscodeApi.ts";

/**
 * Slice 12 — information-only auto-updater client.
 *
 * Deliberate security/behavior invariants (see docs/release-engineering.md):
 *  - the check runs ONLY on explicit opt-in (`koality.updateCheckEnabled`,
 *    default false) or on explicit user invocation of the manual command;
 *  - NO auto-download and NO auto-install: a newer release surfaces as an
 *    information notification whose only action opens the release page in
 *    the user's browser (explicit user action);
 *  - the remote JSON is parsed defensively: strict size cap, bounded
 *    timeout, type-checked fields, https-only release URLs, and zero code
 *    paths derived from response data;
 *  - redirects are refused (the endpoint is a fixed, configured URL; the
 *    redirect target is never fetched);
 *  - a minimum check interval floor prevents polling loops; the automatic
 *    path never re-checks faster than MIN_CHECK_INTERVAL_MS.
 */

/** Default endpoint: GitHub Releases `latest` API (verified JSON shape). */
export const DEFAULT_UPDATE_ENDPOINT =
  "https://api.github.com/repos/Koality-Assured/koality-assured-ide/releases/latest";

/** Minimum wall-clock distance between AUTOMATIC checks (24 h). */
export const MIN_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Hard cap on the response body accepted from the update endpoint. */
export const MAX_RESPONSE_BYTES = 256 * 1024;

/** Bounded network timeout for the update fetch. */
export const DEFAULT_TIMEOUT_MS = 10_000;

export const UPDATE_STATE_LAST_ATTEMPT_KEY = "koality.update.lastAttemptAt";

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string>; redirect?: "manual" }
) => Promise<Response>;

// --- Defensive JSON helpers -------------------------------------------------

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- Semver subset (pure TS, no dependency) ---------------------------------

export interface ParsedSemver {
  readonly raw: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** Prerelease identifiers: numbers kept numeric, strings kept textual. */
  readonly prerelease: ReadonlyArray<string | number>;
}

/**
 * Strict SemVer 2.0.0 core with optional prerelease; build metadata is
 * accepted but ignored (not part of precedence). Malformed input yields
 * `undefined` — never an exception.
 */
export function parseSemver(value: string): ParsedSemver | undefined {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/.exec(
      value
    );
  if (!match) {
    return undefined;
  }
  const prerelease = match[4];
  return {
    raw: value,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prerelease
      ? prerelease.split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id))
      : [],
  };
}

/** Strips a single leading `v`/`V` tag prefix, if present. */
export function stripLeadingV(tag: string): string {
  return /^v/i.test(tag) ? tag.slice(1) : tag;
}

/** Semver 2.0.0 precedence: -1/0/1 as a.localeCompare-style comparator. */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) {
      return a[key] < b[key] ? -1 : 1;
    }
  }
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) {
    return 0;
  }
  // A version WITHOUT a prerelease outranks one WITH a prerelease.
  if (aPre.length === 0) {
    return 1;
  }
  if (bPre.length === 0) {
    return -1;
  }
  const shared = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < shared; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) {
      continue;
    }
    const aNumeric = typeof ai === "number";
    const bNumeric = typeof bi === "number";
    if (aNumeric && bNumeric) {
      return ai < bi ? -1 : 1;
    }
    // Numeric identifiers always have lower precedence than alphanumeric.
    if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1;
    }
    return (ai as string) < (bi as string) ? -1 : 1;
  }
  // A larger set of prerelease fields (with equal prefix) has higher precedence.
  return aPre.length > bPre.length ? 1 : -1;
}

// --- URL validation (fail closed) ------------------------------------------

export type UrlValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * Update endpoint policy: `https:` always; plain `http:` only for loopback
 * hosts (enterprise/air-gapped mirrors). Userinfo and non-http(s) schemes
 * are rejected.
 */
export function validateUpdateEndpoint(rawUrl: string): UrlValidation {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "endpoint-not-a-url" };
  }
  if (parsed.protocol === "https:") {
    if (parsed.username || parsed.password) {
      return { ok: false, reason: "endpoint-userinfo-forbidden" };
    }
    if (!parsed.hostname) {
      return { ok: false, reason: "endpoint-missing-host" };
    }
    return { ok: true };
  }
  if (parsed.protocol === "http:") {
    if (parsed.username || parsed.password) {
      return { ok: false, reason: "endpoint-userinfo-forbidden" };
    }
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]") {
      return { ok: true };
    }
    return { ok: false, reason: "endpoint-http-non-loopback" };
  }
  return { ok: false, reason: "endpoint-scheme-not-allowed" };
}

/**
 * Release page URL policy (from response data): https only, no userinfo,
 * non-empty hostname. Even though opening the page is an explicit user
 * action, the URL is never allowed to downgrade to http or embed
 * credentials.
 */
export function validateReleasePageUrl(rawUrl: string): UrlValidation {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "release-page-not-a-url" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "release-page-not-https" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "release-page-userinfo-forbidden" };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: "release-page-missing-host" };
  }
  return { ok: true };
}

// --- GitHub Releases `latest` response parsing ------------------------------

/**
 * Shape verified against the GitHub REST docs + a live
 * `GET /repos/{owner}/{repo}/releases/latest` response: the fields this
 * client consumes are `tag_name` (string), `html_url` (string),
 * `draft`/`prerelease` (booleans). Everything else is ignored.
 */
export interface LatestReleaseInfo {
  readonly version: string;
  readonly htmlUrl: string;
}

export type LatestReleaseParse =
  | { readonly ok: true; readonly release: LatestReleaseInfo }
  | { readonly ok: false; readonly reason: string };

export function parseLatestReleaseJson(raw: unknown): LatestReleaseParse {
  if (!isPlainObjectLike(raw)) {
    return { ok: false, reason: "response-not-an-object" };
  }
  const { tag_name: tagName, html_url: htmlUrl, draft, prerelease } = raw;
  if (typeof tagName !== "string" || tagName.trim().length === 0) {
    return { ok: false, reason: "missing-or-invalid-tag-name" };
  }
  if (draft !== false || prerelease !== false) {
    // Drafts and prereleases are never offered as stable updates.
    return { ok: false, reason: "not-a-stable-release" };
  }
  const version = stripLeadingV(tagName);
  if (!parseSemver(version)) {
    return { ok: false, reason: "invalid-tag-name-semver" };
  }
  if (typeof htmlUrl !== "string") {
    return { ok: false, reason: "missing-or-invalid-html-url" };
  }
  const urlCheck = validateReleasePageUrl(htmlUrl);
  if (!urlCheck.ok) {
    return { ok: false, reason: urlCheck.reason };
  }
  return { ok: true, release: { version, htmlUrl } };
}

// --- Bounded fetch ----------------------------------------------------------

export type FetchLatestResult =
  | { readonly ok: true; readonly release: LatestReleaseInfo }
  | { readonly ok: false; readonly reason: string };

export interface FetchLatestOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export async function fetchLatestRelease(
  fetchImpl: FetchLike,
  endpoint: string,
  options: FetchLatestOptions = {}
): Promise<FetchLatestResult> {
  const endpointCheck = validateUpdateEndpoint(endpoint);
  if (!endpointCheck.ok) {
    return { ok: false, reason: endpointCheck.reason };
  }
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : MAX_RESPONSE_BYTES;

  const controller = new AbortController();
  // The abort timer is the handle that enforces the bounded-timeout contract
  // for fetches honoring the signal, so it is intentionally NOT unref'd:
  // unref'ing it let the event loop drain while a check was still pending
  // (node:test then cancelled the suite with "Promise resolution is still
  // pending but the event loop has already resolved"). It is always cleared
  // in `finally`, so it can never outlive the check or hold the process open.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      // `redirect: "manual"`: the update endpoint is a fixed, configured URL;
      // redirects are NOT part of the contract. Any redirect is refused and
      // degraded (Slice 10 local-probe lesson) — the redirect target is never
      // fetched.
      response = await fetchImpl(endpoint, {
        signal: controller.signal,
        headers: { Accept: "application/vnd.github+json" },
        redirect: "manual",
      });
    } catch {
      return { ok: false, reason: "network-error-or-timeout" };
    }
    // Redirect refusal: same-host or cross-host, a 3xx (or an opaque-redirect
    // response from environments where manual redirects are synthesized) is a
    // contract violation, never followed.
    const responseType = (response as { type?: unknown }).type;
    if (
      response.redirected === true ||
      (response.status >= 300 && response.status < 400) ||
      responseType === "opaqueredirect"
    ) {
      return { ok: false, reason: "redirect-refused" };
    }
    if (!response.ok) {
      return { ok: false, reason: `http-${response.status}` };
    }

    // Size-capped body read: abort as soon as the cap is exceeded.
    let text: string;
    const reader = response.body?.getReader?.();
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      const chunks: Uint8Array[] = [];
      for (;;) {
        let chunk: { done: boolean; value?: Uint8Array };
        try {
          chunk = await reader.read();
        } catch {
          return { ok: false, reason: "response-read-error" };
        }
        if (chunk.done) {
          break;
        }
        const value = chunk.value ?? new Uint8Array(0);
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          void reader.cancel().catch(() => undefined);
          return { ok: false, reason: "response-too-large" };
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = decoder.decode(merged);
    } else {
      text = await response.text();
      if (text.length > maxBytes) {
        return { ok: false, reason: "response-too-large" };
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: "malformed-json" };
    }
    const parsedRelease = parseLatestReleaseJson(parsed);
    if (!parsedRelease.ok) {
      return { ok: false, reason: parsedRelease.reason };
    }
    return { ok: true, release: parsedRelease.release };
  } finally {
    clearTimeout(timer);
  }
}

// --- Interval floor ---------------------------------------------------------

export type IntervalDecision =
  | { readonly shouldCheck: true }
  | { readonly shouldCheck: false; readonly reason: "no-last-attempt" | "interval-floor" };

export function shouldRunAutomaticCheck(
  lastAttemptAt: number | undefined,
  now: number,
  intervalMs: number = MIN_CHECK_INTERVAL_MS
): IntervalDecision {
  if (lastAttemptAt === undefined) {
    return { shouldCheck: true };
  }
  return now - lastAttemptAt < intervalMs
    ? { shouldCheck: false, reason: "interval-floor" }
    : { shouldCheck: true };
}

// --- Orchestration ----------------------------------------------------------

export interface UpdateCheckDeps {
  readonly vscode: VscodeApi;
  /** Effective `koality.updateCheckEnabled` (application scope, default false). */
  readonly enabled: boolean;
  /** Effective `koality.updateEndpoint` (application scope). */
  readonly endpoint: string;
  /** Running IDE/extension version (e.g. "0.1.0"); unknown versions fail closed. */
  readonly currentVersion: string | undefined;
  /** Persisted last-attempt timestamp store (feature-detected). */
  readonly globalState?: WorkspaceState;
  readonly fetchImpl: FetchLike;
  readonly now?: () => number;
  /** Manual command invocation: bypasses the consent + interval gates. */
  readonly manual?: boolean;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export type UpdateCheckOutcome =
  | { readonly kind: "notification"; readonly version: string; readonly htmlUrl: string }
  | { readonly kind: "none"; readonly reason: string }
  | { readonly kind: "skipped"; readonly reason: string };

function readLastAttempt(deps: UpdateCheckDeps): number | undefined {
  const stored = deps.globalState?.get<unknown>(UPDATE_STATE_LAST_ATTEMPT_KEY);
  if (typeof stored === "number" && Number.isFinite(stored) && stored >= 0) {
    return stored;
  }
  return undefined;
}

function writeLastAttempt(deps: UpdateCheckDeps, at: number): void {
  try {
    const updated = deps.globalState?.update(UPDATE_STATE_LAST_ATTEMPT_KEY, at);
    if (updated && typeof (updated as Promise<void>).catch === "function") {
      (updated as Promise<void>).catch(() => undefined);
    }
  } catch {
    // Persistence is best-effort; the in-process guard still applies.
  }
}

async function openReleasePage(vscode: VscodeApi, htmlUrl: string): Promise<void> {
  const envApi = vscode.env;
  const uriFactory = vscode.Uri;
  if (!envApi?.openExternal || !uriFactory?.parse) {
    // Information-only fallback: never silently swallow the destination.
    await vscode.window.showWarningMessage(`Release page: ${htmlUrl}`);
    return;
  }
  try {
    await envApi.openExternal(uriFactory.parse(htmlUrl));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    await vscode.window.showWarningMessage(`Release page: ${htmlUrl} (${detail})`);
  }
}

/**
 * Runs one update check according to the Slice 12 contract. Throws nothing:
 * every failure mode degrades to a `none`/`skipped` outcome.
 */
export async function runUpdateCheck(deps: UpdateCheckDeps): Promise<UpdateCheckOutcome> {
  const now = deps.now ?? Date.now;
  const manual = deps.manual === true;

  // (a) Consent gate: automatic checks require explicit opt-in; the manual
  // command IS the explicit user action.
  if (!manual && deps.enabled !== true) {
    return { kind: "skipped", reason: "update-check-disabled" };
  }

  // (b) Endpoint policy, fail closed.
  const endpointCheck = validateUpdateEndpoint(deps.endpoint ?? "");
  if (!endpointCheck.ok) {
    return { kind: "skipped", reason: endpointCheck.reason };
  }

  // (c) Running version must parse; unknown versions never notify.
  const current = parseSemver(stripLeadingV(deps.currentVersion ?? ""));
  if (!current) {
    return { kind: "skipped", reason: "unknown-current-version" };
  }

  // (d) Interval floor for AUTOMATIC checks only (no polling loops).
  if (!manual) {
    const decision = shouldRunAutomaticCheck(
      readLastAttempt(deps),
      now(),
      deps.intervalMs && Number.isFinite(deps.intervalMs) && deps.intervalMs > 0
        ? deps.intervalMs
        : MIN_CHECK_INTERVAL_MS
    );
    if (!decision.shouldCheck) {
      return { kind: "skipped", reason: decision.reason };
    }
  }
  // Record the attempt BEFORE the network call so failures and successes
  // alike respect the floor (no hammering).
  writeLastAttempt(deps, now());

  // (e) Bounded fetch + defensive parse.
  const fetched = await fetchLatestRelease(deps.fetchImpl, deps.endpoint, {
    timeoutMs: deps.timeoutMs,
    maxBytes: deps.maxBytes,
  });
  if (!fetched.ok) {
    return { kind: "none", reason: fetched.reason };
  }

  // (f) Semver compare; equal or older releases are silently ignored.
  const latest = parseSemver(fetched.release.version);
  if (!latest) {
    return { kind: "none", reason: "invalid-latest-version" };
  }
  if (compareSemver(latest, current) <= 0) {
    return { kind: "none", reason: "up-to-date" };
  }

  // (g) Information-only notification. NO auto-download, NO auto-install;
  // the only action opens the release page (explicit user action).
  //
  // The result-display path is also inside the "throws nothing" contract: a
  // rejecting notification (host UI disposed/unavailable) degrades to a
  // silent no-op while the check outcome is still recorded and returned.
  const message =
    `Koality Assured IDE v${latest.raw} is available (current v${current.raw}). ` +
    "Automatic download and install are disabled; updating is an explicit user action.";
  try {
    const choice = await deps.vscode.window.showInformationMessage(message, "Open Release Page");
    if (choice === "Open Release Page") {
      await openReleasePage(deps.vscode, fetched.release.htmlUrl);
    }
  } catch {
    // Information-only contract: never let a UI failure reject the command
    // or surface as an unhandled rejection.
  }
  return { kind: "notification", version: latest.raw, htmlUrl: fetched.release.htmlUrl };
}
