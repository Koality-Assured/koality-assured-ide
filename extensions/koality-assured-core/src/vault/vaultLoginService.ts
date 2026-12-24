import {
  HarnessCliUnavailableError,
  type HarnessCliRunnerLike,
} from "./cliRunner.ts";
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
 * Mirrors the harness CLI's own post-exchange credential derivation
 * (internal/auth/oauth_flows.go): anthropic stores `sk-ant-oauth-` + the
 * authorization code (truncated at 40 chars); stdin-completed providers store
 * the submitted value as-is. The IDE keeps the derived token in memory only —
 * it is populated into the VaultProxyService at login time, never written to
 * disk, and never rendered or logged.
 */
export function deriveVaultAccessToken(
  provider: string,
  authorizationCode: string,
): string {
  if (provider === "anthropic") {
    const token = `sk-ant-oauth-${authorizationCode}`;
    return token.length > 40 ? token.slice(0, 40) : token;
  }
  return authorizationCode;
}

export interface VaultLoginSuccessEvent {
  readonly provider: string;
  readonly accessToken: string;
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
}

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
            this.redact(completion.detail ?? "The harness CLI could not complete the exchange."),
          ),
        };
      }
      // The captured credential is still in scope here: derive the access
      // token exactly as the harness CLI does and hand it to the host's
      // in-memory proxy before the code goes out of scope.
      this.onLoginSuccess?.({
        provider,
        accessToken: deriveVaultAccessToken(provider, capture.code),
      });
      return { ok: true, provider };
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
