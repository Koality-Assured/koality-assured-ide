import {
  applyInjectedSecretEnv,
  buildScrubbedEnv,
} from "../acp/processTree.ts";
import { sanitizeMaskedToken } from "./authStatusService.ts";

export const REDACTED_MARKER = "[redacted]";
const MAX_SECRET_VALUE_CHARS = 4096;
const MAX_REDACT_TEXT_CHARS = 1_000_000;

/**
 * Credential-shaped token patterns scrubbed from diagnostics on top of known
 * values. Each match is kept when it is a valid CLI masked display shape
 * (short literal prefix + homogeneous mask run + short suffix) and scrubbed
 * otherwise, so the CLI's normal `ya29.a...wxyz` masks survive while raw
 * token leaks do not.
 */
const CREDENTIAL_SHAPE_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_.-]{8,}\b/g,
  /\bya29\.[A-Za-z0-9_.-]{8,}\b/g,
];

/**
 * Scrubs credential-shaped values generically from any text bound for logs,
 * milestones, or error detail: every explicitly supplied value (for example
 * the submitted authorization code, at any length) plus raw token shapes that
 * are not valid masked display values. Known proxy values are scrubbed
 * separately by `VaultProxyService.redact`.
 */
export function redactCredentialShapes(
  text: string,
  extraValues: readonly string[] = [],
): string {
  if (typeof text !== "string" || text.length === 0) {
    return "";
  }
  let safe = text.length > MAX_REDACT_TEXT_CHARS ? text.slice(0, MAX_REDACT_TEXT_CHARS) : text;
  // Explicitly supplied secret values are scrubbed regardless of length: a
  // short submitted code is still a secret and must never surface.
  for (const value of extraValues) {
    if (typeof value === "string" && value.length > 0) {
      safe = safe.split(value).join(REDACTED_MARKER);
    }
  }
  for (const pattern of CREDENTIAL_SHAPE_PATTERNS) {
    safe = safe.replace(pattern, (match) =>
      sanitizeMaskedToken(match) !== undefined ? match : REDACTED_MARKER
    );
  }
  return safe;
}

/** Env vars the harness CLI maps per provider (mirrors its ProviderEnvVars). */
const PROVIDER_ENV_KEYS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  cursor: ["CURSOR_API_KEY"],
  copilot: ["COPILOT_TOKEN", "GITHUB_COPILOT_TOKEN"],
  muse: ["META_API_KEY", "MUSE_API_KEY"],
};

export function providerInjectionKeys(provider: string): readonly string[] {
  return PROVIDER_ENV_KEYS[provider] ?? [];
}

export interface VaultCredentialSource {
  /**
   * Resolves the env entries (env var -> secret value) to inject for the given
   * providers. Implementations must keep values in memory only.
   */
  resolveInjectionEnv(providers: readonly string[]): Promise<Readonly<Record<string, string>>>;
}

export interface VaultChildEnvOptions {
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvKeys?: readonly string[];
}

export interface VaultExecPlan {
  readonly command: string;
  readonly args: readonly string[];
  readonly viaVaultExec: boolean;
}

/**
 * Plans a child invocation wrapped in `harness exec --` so the harness CLI
 * resolves vault credentials itself and injects them into the child
 * environment in memory. Secrets never enter the IDE process on this path.
 */
export function planVaultExecSpawn(
  command: string,
  args: readonly string[],
  cliBinaryPath: string,
): VaultExecPlan {
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new Error("Vault exec planning requires a non-empty command");
  }
  if (typeof cliBinaryPath !== "string" || cliBinaryPath.trim().length === 0) {
    throw new Error("Vault exec planning requires a non-empty harness CLI binary path");
  }
  if (command.includes("\0") || cliBinaryPath.includes("\0")) {
    throw new Error("Vault exec planning inputs must not contain null bytes");
  }
  for (const arg of args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error("Vault exec planning args must be strings without null bytes");
    }
  }
  return {
    command: cliBinaryPath,
    args: ["exec", "--", command, ...args],
    viaVaultExec: true,
  };
}

/**
 * In-memory credential proxy for child process environments.
 *
 * Invariants:
 * - credentials live only in this instance's memory; nothing is written to
 *   disk, logs, transcripts, or error text;
 * - injection is additive to the scrubbed-env allowlist: ambient secret
 *   variables stay stripped, vault-held values are merged on top;
 * - `redact` scrubs known values out of any text bound for display or logs;
 * - `clear` wipes the store (called on extension deactivation).
 */
export class VaultProxyService {
  private readonly source?: VaultCredentialSource;
  /** Live env-key -> secret record mirrored into a stable record for reuse. */
  private readonly credentials = new Map<string, string>();
  private readonly injectionRecord: Record<string, string | undefined> = {};

  constructor(options: { readonly source?: VaultCredentialSource } = {}) {
    this.source = options.source;
  }

  /** Stores credentials in memory only. `undefined` removes an entry. */
  setInMemoryCredentials(entries: Readonly<Record<string, string | undefined>>): void {
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === "string" && value.length > 0) {
        const bounded = value.slice(0, MAX_SECRET_VALUE_CHARS);
        this.credentials.set(key, bounded);
        this.injectionRecord[key] = bounded;
      } else {
        this.credentials.delete(key);
        delete this.injectionRecord[key];
      }
    }
  }

  /** Pulls credentials from the configured source into the in-memory store. */
  async setFromSource(providers: readonly string[]): Promise<void> {
    if (!this.source) {
      return;
    }
    const injection = await this.source.resolveInjectionEnv(providers);
    this.setInMemoryCredentials(injection);
  }

  hasCredentials(): boolean {
    return this.credentials.size > 0;
  }

  /**
   * Live record reflecting the current in-memory credential set. Passing this
   * object as a child process `env` option keeps injection current without
   * rebuilding wrappers. The record must never be persisted or logged.
   */
  getInjectionEnvRecord(): Readonly<Record<string, string | undefined>> {
    return this.injectionRecord;
  }

  /** Snapshot of the current env-key -> secret mapping (for tests/audits). */
  getInjectedEntries(): Readonly<Record<string, string>> {
    const snapshot: Record<string, string> = {};
    for (const [key, value] of this.credentials.entries()) {
      snapshot[key] = value;
    }
    return snapshot;
  }

  /** Merges the live injection record on top of a base env mapping. */
  mergeInjectionEnv(
    base?: Readonly<Record<string, string | undefined>>,
  ): Record<string, string | undefined> {
    return { ...(base ?? {}), ...this.injectionRecord };
  }

  /** Builds a fully scrubbed child environment with vault secrets added. */
  buildChildEnv(options: VaultChildEnvOptions = {}): Record<string, string> {
    const base = buildScrubbedEnv(options.extraEnv, options.allowedEnvKeys ?? []);
    return applyInjectedSecretEnv(base, this.injectionRecord);
  }

  /**
   * Replaces every known secret value in text with a redaction marker. Stored
   * proxy values are explicit secrets and are scrubbed regardless of length.
   */
  redact(text: string): string {
    if (typeof text !== "string" || text.length === 0) {
      return "";
    }
    let safe = text.length > MAX_REDACT_TEXT_CHARS ? text.slice(0, MAX_REDACT_TEXT_CHARS) : text;
    for (const value of this.credentials.values()) {
      safe = safe.split(value).join(REDACTED_MARKER);
    }
    return safe;
  }

  /** Wipes every in-memory credential. */
  clear(): void {
    this.credentials.clear();
    for (const key of Object.keys(this.injectionRecord)) {
      delete this.injectionRecord[key];
    }
  }
}
