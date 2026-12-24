import {
  HarnessCliUnavailableError,
  type HarnessCliRunnerLike,
} from "./cliRunner.ts";
import type { VaultAuthStatusSnapshot } from "./authStatusService.ts";
import {
  isPkceSupportedProvider,
  PKCE_PROVIDER_DESCRIPTORS,
  PkceBrowserUnavailableError,
  PkceCancelledError,
  PkceLoopbackFlow,
  PkceProviderError,
  PkceStateMismatchError,
  PkceTimeoutError,
  type PkceCaptureResult,
} from "./pkceFlow.ts";
import { redactCredentialShapes } from "./vaultProxyService.ts";

export interface OAuthCompletionRequest {
  readonly provider: string;
  readonly authorizationCode: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

export interface OAuthCompletionResult {
  readonly completed: boolean;
  readonly via: "cli" | "none";
  readonly detail?: string;
}

export type OAuthCompletionDelegate = (
  request: OAuthCompletionRequest,
) => Promise<OAuthCompletionResult>;

/**
 * Single source of truth for the credential the IDE injects after login. It is
 * derived from the CLI branch the IDE actually invokes — NOT the browser-flow
 * branch:
 *
 * - anthropic: the IDE completes via `harness auth login <p> --api-key <code>`
 *   (createCliCompletionDelegate), whose API-key branch stores the supplied
 *   value verbatim — `AccessToken: strings.TrimSpace(apiKey)`
 *   (internal/auth/oauth_flows.go:75-89). The `sk-ant-oauth-<code>` derivation
 *   lives only in the separate loopback browser branch
 *   (internal/auth/oauth_flows.go:142-155), which this invocation never
 *   executes, so it must NOT be applied here.
 * - gemini: the IDE completes via the CLI's stdin prompt
 *   (createCliCompletionDelegate); the stdin path stores the submitted value
 *   as-is (internal/auth/oauth_flows.go:255-273), but ambient auto-discovery
 *   runs first and can win without consuming the submitted value
 *   (internal/auth/oauth_flows.go:228-234). That divergence is detected by the
 *   post-login reconciliation against `auth status --json` fingerprints.
 */
export function injectedCredentialFor(
  provider: string,
  authorizationCode: string,
): string {
  return authorizationCode.trim();
}

/**
 * Mirrors the harness CLI's token masking (internal/auth/pkce.go:29-44,
 * MaskToken) so the IDE can compare its captured credential against the
 * `token_masked` fingerprint exposed by `harness auth status --json`
 * (internal/commands/auth.go:65-73).
 */
export function maskToken(value: string): string {
  const token = value.trim();
  if (token.length === 0) {
    return "";
  }
  if (token.length <= 8) {
    return "***";
  }
  if (token.length <= 13) {
    return `${token.slice(0, 2)}...${token.slice(-2)}`;
  }
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

export interface VaultLoginSuccessEvent {
  readonly provider: string;
  readonly accessToken: string;
  /** Outcome of the post-login reconciliation against the CLI vault. */
  readonly verification: "verified" | "inconclusive";
}

export interface CliCompletionDelegateOptions {
  readonly cli: HarnessCliRunnerLike | (() => HarnessCliRunnerLike);
  readonly timeoutMs?: number;
}

/**
 * Default completion delegate: hands the captured authorization code to the
 * harness CLI, which owns the vault and the token exchange. The IDE never
 * implements token exchange itself.
 *
 * The CLI contract checked at implementation time:
 * - `harness auth login gemini` reads the credential from stdin;
 * - `harness auth login anthropic` only supports non-interactive completion
 *   through the `--api-key` flag (the CLI itself warns about argv exposure;
 *   the IDE keeps the code out of logs, transcripts, and error text).
 */
export function createCliCompletionDelegate(
  options: CliCompletionDelegateOptions,
): OAuthCompletionDelegate {
  return async (request) => {
    const runner =
      typeof options.cli === "function" ? options.cli() : options.cli;
    try {
      runner.resolveBinaryPath();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { completed: false, via: "none", detail };
    }
    try {
      if (request.provider === "gemini") {
        await runner.run(["auth", "login", "gemini"], {
          stdin: `${request.authorizationCode}\n`,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
      } else {
        await runner.run(
          ["auth", "login", request.provider, "--api-key", request.authorizationCode],
          options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
        );
      }
      return { completed: true, via: "cli" };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { completed: false, via: "none", detail };
    }
  };
}

export type VaultLoginFailureReason =
  | "unsupported_provider"
  | "cli_unavailable"
  | "browser_unavailable"
  | "timeout"
  | "cancelled"
  | "state_mismatch"
  | "provider_error"
  | "completion_failed"
  | "internal";

export interface VaultLoginResult {
  readonly ok: boolean;
  readonly provider?: string;
  readonly reason?: VaultLoginFailureReason;
  readonly detail?: string;
  /**
   * Whether the captured credential was injected into the in-memory proxy.
   * `false` means the login succeeded but the harness CLI vault holds a
   * different credential for the provider, so the IDE refused to inject a
   * divergent value (fail-honest).
   */
  readonly injected?: boolean;
}

export type VaultCredentialVerification = "verified" | "mismatch" | "inconclusive";

/**
 * `verified` is reserved for the degenerate case where the CLI-reported mask
 * equals the full value (so the mask provably determines it). In practice the
 * CLI mask always truncates or full-masks, so equal fingerprints for real
 * tokens are `inconclusive` (warn-and-inject) and differing fingerprints are
 * `mismatch` (skip injection).
 */

export interface VaultLoginServiceOptions {
  readonly openExternal: (url: string) => Promise<void> | void;
  readonly completionDelegate?: OAuthCompletionDelegate;
  /** Optional fail-fast check (e.g. CLI availability) before opening a browser. */
  readonly precheck?: () => void;
  readonly redact?: (text: string) => string;
  readonly port?: number;
  readonly timeoutMs?: number;
  readonly onEvent?: (message: string) => void;
  /**
   * Invoked after a successful CLI exchange with the derived access token so
   * the host can populate its in-memory credential proxy at login time. The
   * token is in memory only and must never be logged or persisted.
   */
  readonly onLoginSuccess?: (event: VaultLoginSuccessEvent) => void;
  /**
   * Post-login reconciliation surface: the CLI's `auth status --json`
   * snapshot, used to verify that the credential the IDE is about to inject
   * matches the fingerprint the CLI vault actually holds.
   */
  readonly statusProvider?: () => Promise<VaultAuthStatusSnapshot>;
}

const MAX_DETAIL_CHARS = 300;

function bounded(text: string): string {
  return text.length > MAX_DETAIL_CHARS
    ? `${text.slice(0, MAX_DETAIL_CHARS)}...[truncated]`
    : text;
}

function classifyError(err: unknown): VaultLoginFailureReason {
  if (err instanceof PkceTimeoutError) {
    return "timeout";
  }
  if (err instanceof PkceCancelledError) {
    return "cancelled";
  }
  if (err instanceof PkceStateMismatchError) {
    return "state_mismatch";
  }
  if (err instanceof PkceProviderError) {
    return "provider_error";
  }
  if (err instanceof PkceBrowserUnavailableError) {
    return "browser_unavailable";
  }
  if (err instanceof HarnessCliUnavailableError) {
    return "cli_unavailable";
  }
  return "internal";
}

/**
 * Runs the interactive loopback PKCE login for a provider and delegates the
 * token exchange to the harness CLI vault. Every user-facing detail string is
 * redacted and bounded; the authorization code and verifier never appear in
 * results, events, or error text.
 */
export class VaultLoginService {
  private readonly openExternal: (url: string) => Promise<void> | void;
  private readonly completionDelegate: OAuthCompletionDelegate;
  private readonly precheck?: () => void;
  private readonly redact: (text: string) => string;
  private readonly port?: number;
  private readonly timeoutMs?: number;
  private readonly onEvent?: (message: string) => void;
  private readonly onLoginSuccess?: (event: VaultLoginSuccessEvent) => void;
  private readonly statusProvider?: () => Promise<VaultAuthStatusSnapshot>;

  constructor(options: VaultLoginServiceOptions) {
    this.openExternal = options.openExternal;
    this.completionDelegate =
      options.completionDelegate ??
      createCliCompletionDelegate({ cli: () => {
        throw new HarnessCliUnavailableError("No harness CLI is wired for vault completion.");
      } });
    this.precheck = options.precheck;
    this.redact = options.redact ?? ((text: string) => text);
    this.port = options.port;
    this.timeoutMs = options.timeoutMs;
    this.onEvent = options.onEvent;
    this.onLoginSuccess = options.onLoginSuccess;
    this.statusProvider = options.statusProvider;
  }

  /**
   * Classifies the captured credential against the `token_masked` fingerprint
   * the harness CLI vault reports for the provider.
   *
   * Semantics (honest, collision-aware):
   * - a differing fingerprint is a definitive `mismatch` (the CLI stores a
   *   different value) → the caller skips injection;
   * - an EQUAL fingerprint is NOT proof of equal values: the CLI mask reveals
   *   only the first-6/last-4 characters for tokens longer than 13 chars
   *   (internal/auth/pkce.go:29-44), so distinct same-ends values collide.
   *   The mask proves the full value only when the masked string IS the full
   *   value; the `***` full-mask case reveals nothing at all. Both are
   *   therefore `inconclusive` → warn-and-inject, never `verified`.
   */
  private classifyFingerprint(
    tokenMasked: string,
    accessToken: string,
  ): VaultCredentialVerification {
    if (tokenMasked !== maskToken(accessToken)) {
      return "mismatch";
    }
    return tokenMasked === accessToken ? "verified" : "inconclusive";
  }

  private async reconcileStoredCredential(
    provider: string,
    accessToken: string,
  ): Promise<VaultCredentialVerification> {
    if (!this.statusProvider) {
      return "inconclusive";
    }
    let snapshot: VaultAuthStatusSnapshot | undefined;
    try {
      snapshot = await this.statusProvider();
    } catch {
      return "inconclusive";
    }
    if (!snapshot?.available) {
      return "inconclusive";
    }
    const entry = snapshot.providers.find((candidate) => candidate.provider === provider);
    if (!entry?.tokenMasked) {
      return "inconclusive";
    }
    return this.classifyFingerprint(entry.tokenMasked, accessToken);
  }

  async login(providerRaw: string): Promise<VaultLoginResult> {
    const provider = providerRaw.trim().toLowerCase();
    if (!isPkceSupportedProvider(provider)) {
      const supported = Object.keys(PKCE_PROVIDER_DESCRIPTORS).join(", ");
      return {
        ok: false,
        reason: "unsupported_provider",
        detail: `PKCE sign-in is available for ${supported}. Other providers authenticate through the harness CLI.`,
      };
    }

    if (this.precheck) {
      try {
        this.precheck();
      } catch (err) {
        return {
          ok: false,
          provider,
          reason: "cli_unavailable",
          detail: bounded(this.redact(err instanceof Error ? err.message : String(err))),
        };
      }
    }

    const flow = new PkceLoopbackFlow(provider, {
      ...(this.port !== undefined ? { port: this.port } : {}),
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      openExternal: this.openExternal,
      ...(this.onEvent !== undefined ? { onEvent: this.onEvent } : {}),
    });

    try {
      const capture: PkceCaptureResult = await flow.start();
      // Error paths after capture scrub the submitted code and credential-
      // shaped values generically, on top of the proxy's known values.
      const scrub = (text: string): string =>
        redactCredentialShapes(this.redact(text), [capture.code]);
      try {
        const completion = await this.completionDelegate({
          provider,
          authorizationCode: capture.code,
          codeVerifier: capture.verifier,
          redirectUri: capture.redirectUri,
        });
        if (!completion.completed) {
          return {
            ok: false,
            provider,
            reason: "completion_failed",
            detail: bounded(
              scrub(completion.detail ?? "The harness CLI could not complete the exchange."),
            ),
          };
        }

        // The captured credential is still in scope: the injected value comes
        // from the CLI branch actually invoked (see injectedCredentialFor) and
        // is reconciled against the CLI vault fingerprint before injection.
        const captured = injectedCredentialFor(provider, capture.code);
        const verification = await this.reconcileStoredCredential(provider, captured);
        if (verification === "mismatch") {
          this.onEvent?.(
            `The harness CLI vault holds a different credential for ${provider}; the IDE will not inject a divergent value.`
          );
          return {
            ok: true,
            provider,
            injected: false,
            detail: "The harness CLI vault holds a different credential for this provider; the IDE did not inject it.",
          };
        }
        if (verification === "inconclusive") {
          this.onEvent?.(
            `The injected credential for ${provider} could not be verified against the harness CLI vault (the CLI fingerprint cannot prove equality for long tokens); the IDE-injected value may differ from CLI-stored credentials.`
          );
        }
        this.onLoginSuccess?.({ provider, accessToken: captured, verification });
        return { ok: true, provider, injected: true };
      } catch (err) {
        return {
          ok: false,
          provider,
          reason: classifyError(err),
          detail: bounded(scrub(err instanceof Error ? err.message : String(err))),
        };
      }
    } catch (err) {
      return {
        ok: false,
        provider,
        reason: classifyError(err),
        detail: bounded(
          this.redact(err instanceof Error ? err.message : String(err)),
        ),
      };
    } finally {
      await flow.dispose();
    }
  }
}
