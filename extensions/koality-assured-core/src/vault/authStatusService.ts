import {
  HarnessCliError,
  HarnessCliUnavailableError,
  type HarnessCliRunnerLike,
} from "./cliRunner.ts";

const MAX_METADATA_STRING_CHARS = 160;
const MAX_DETAIL_CHARS = 200;
const MAX_PROVIDERS = 32;
const MAX_MASKED_TOKEN_CHARS = 32;
/**
 * Accepts only properly masked token shapes: a short literal prefix (≤8 token
 * characters), a homogeneous masked run (≥3 `*`, `.`, or `…`), and a short
 * literal suffix (≤8 token characters). Anything else is treated as unmasked
 * and dropped entirely.
 */
const MASKED_TOKEN_PATTERN =
  /^[A-Za-z0-9_.-]{0,8}(?:\*{3,}|\.{3,}|\u2026)[A-Za-z0-9_.-]{0,8}$/;

export interface VaultProviderStatus {
  readonly provider: string;
  readonly authenticated: boolean;
  readonly status: string;
  readonly profile: string;
  readonly expires: string;
  /** Masked token as produced by the harness CLI, sanitized before display. */
  readonly tokenMasked?: string;
  readonly tokenType: string;
}

export type VaultAuthStatusReason =
  | "ok"
  | "cli_unavailable"
  | "cli_failed"
  | "untrusted";

export interface VaultAuthStatusSnapshot {
  readonly available: boolean;
  readonly reason: VaultAuthStatusReason;
  readonly detail?: string;
  readonly activeVaultBackend?: string;
  readonly providers: readonly VaultProviderStatus[];
  readonly collectedAt: string;
}

/**
 * Defense in depth for token display: the harness CLI already masks tokens,
 * but only values matching a proper masked shape are rendered. Anything that
 * looks even partially unmasked (including raw secrets that merely end in
 * dots) is dropped, and no token text is surfaced at all.
 */
export function sanitizeMaskedToken(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "-" ||
    trimmed.length > MAX_MASKED_TOKEN_CHARS
  ) {
    return undefined;
  }
  return MASKED_TOKEN_PATTERN.test(trimmed) ? trimmed : undefined;
}

function asBoundedString(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_METADATA_STRING_CHARS) : "";
}

function asBoolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : false;
}

export interface ParsedAuthStatusPayload {
  readonly activeVaultBackend?: string;
  readonly providers: readonly VaultProviderStatus[];
}

/**
 * Parses `harness auth status --json` into a metadata-only snapshot. Unknown
 * and untrusted fields are dropped: raw secret values are never surfaced.
 */
export function parseAuthStatusPayload(payload: unknown): ParsedAuthStatusPayload {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("Auth status payload must be a JSON object");
  }
  const raw = payload as Record<string, unknown>;
  const rawProviders = raw.providers;
  if (!Array.isArray(rawProviders)) {
    throw new Error("Auth status payload is missing the providers array");
  }

  const providers: VaultProviderStatus[] = [];
  for (const entry of rawProviders.slice(0, MAX_PROVIDERS)) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const provider = asBoundedString((entry as Record<string, unknown>).provider);
    if (provider.length === 0) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const tokenMasked = sanitizeMaskedToken(record.token_masked);
    providers.push({
      provider,
      authenticated: asBoolean(record.authenticated),
      status: asBoundedString(record.status) || "UNKNOWN",
      profile: asBoundedString(record.profile),
      expires: asBoundedString(record.expires),
      ...(tokenMasked !== undefined ? { tokenMasked } : {}),
      tokenType: asBoundedString(record.token_type),
    });
  }

  const backend = asBoundedString(raw.active_vault_backend);
  return {
    ...(backend.length > 0 ? { activeVaultBackend: backend } : {}),
    providers,
  };
}

export interface AuthStatusServiceOptions {
  readonly cli: HarnessCliRunnerLike | (() => HarnessCliRunnerLike);
}

/**
 * Populates the "Secrets & Credentials" surface from `harness auth status --json`
 * via the hardened CLI runner. Degrades to a bounded, secret-free snapshot when
 * the workspace is untrusted, the CLI is absent, or the CLI invocation fails.
 */
export class AuthStatusService {
  private readonly cliSource: HarnessCliRunnerLike | (() => HarnessCliRunnerLike);

  constructor(options: AuthStatusServiceOptions) {
    this.cliSource = options.cli;
  }

  private resolveCli(): HarnessCliRunnerLike {
    return typeof this.cliSource === "function" ? this.cliSource() : this.cliSource;
  }

  async getStatus(workspaceTrusted: boolean): Promise<VaultAuthStatusSnapshot> {
    const collectedAt = new Date().toISOString();
    if (!workspaceTrusted) {
      return {
        available: false,
        reason: "untrusted",
        detail: "Workspace is not trusted; credential status is unavailable.",
        providers: [],
        collectedAt,
      };
    }

    try {
      const payload = await this.resolveCli().runJson(["auth", "status", "--json"]);
      const parsed = parseAuthStatusPayload(payload);
      return {
        available: true,
        reason: "ok",
        ...parsed,
        providers: parsed.providers,
        collectedAt,
      };
    } catch (err) {
      if (err instanceof HarnessCliUnavailableError) {
        return {
          available: false,
          reason: "cli_unavailable",
          detail: err.message.slice(0, MAX_DETAIL_CHARS),
          providers: [],
          collectedAt,
        };
      }
      const detail =
        err instanceof HarnessCliError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      return {
        available: false,
        reason: "cli_failed",
        detail: detail.slice(0, MAX_DETAIL_CHARS),
        providers: [],
        collectedAt,
      };
    }
  }
}
