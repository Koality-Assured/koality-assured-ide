import { createHash, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

export const DEFAULT_LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_LOOPBACK_PORT = 8085;
export const DEFAULT_LOOPBACK_PATH = "/callback";
export const DEFAULT_PKCE_TIMEOUT_MS = 180_000;
const MAX_CAPTURE_CODE_CHARS = 2048;
const MAX_CALLBACK_QUERY_CHARS = 4096;
const MAX_OAUTH_ERROR_CHARS = 160;

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

export type RandomSource = (size: number) => Buffer;

/** RFC 7636 PKCE pair from CSPRNG entropy: S256 challenge over a base64url verifier. */
export function generatePkcePair(
  randomSource: RandomSource = randomBytes,
): PkcePair {
  const verifier = randomSource(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** CSRF state parameter from CSPRNG entropy. */
export function generateOAuthState(randomSource: RandomSource = randomBytes): string {
  return randomSource(32).toString("base64url");
}

export interface PkceProviderDescriptor {
  readonly authorizeEndpoint: string;
  readonly clientId: string;
  readonly scope: string;
}

/**
 * Providers the IDE completes through its own loopback PKCE capture. Endpoints
 * mirror the harness CLI provider contract; the token exchange itself is always
 * delegated to the harness CLI, never implemented in the IDE.
 */
export const PKCE_PROVIDER_DESCRIPTORS: Readonly<
  Record<string, PkceProviderDescriptor>
> = {
  anthropic: {
    authorizeEndpoint: "https://claude.ai/oauth/authorize",
    clientId: "harness-cli-anthropic",
    scope: "claude.user",
  },
  gemini: {
    authorizeEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    clientId: "harness-cli-gemini",
    scope: "openid email profile",
  },
};

export function isPkceSupportedProvider(provider: string): boolean {
  return Object.hasOwn(PKCE_PROVIDER_DESCRIPTORS, provider);
}

export interface BuildAuthorizeUrlOptions {
  readonly provider: string;
  readonly challenge: string;
  readonly state: string;
  readonly redirectUri: string;
}

export function buildAuthorizeUrl(options: BuildAuthorizeUrlOptions): string {
  const descriptor = PKCE_PROVIDER_DESCRIPTORS[options.provider];
  if (!descriptor) {
    throw new Error(`PKCE login is not supported for provider "${options.provider}"`);
  }
  const params = new URLSearchParams({
    client_id: descriptor.clientId,
    response_type: "code",
    redirect_uri: options.redirectUri,
    scope: descriptor.scope,
    code_challenge: options.challenge,
    code_challenge_method: "S256",
    state: options.state,
  });
  return `${descriptor.authorizeEndpoint}?${params.toString()}`;
}

export interface PkceCaptureResult {
  readonly provider: string;
  readonly code: string;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
}

export class PkceTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`OAuth callback timed out after ${Math.round(timeoutMs / 1000)}s; login was cancelled.`);
    this.name = "PkceTimeoutError";
  }
}

export class PkceCancelledError extends Error {
  constructor(reason = "OAuth login cancelled.") {
    super(reason);
    this.name = "PkceCancelledError";
  }
}

export class PkceStateMismatchError extends Error {
  constructor() {
    super("OAuth state validation failed; the callback was rejected to prevent CSRF.");
    this.name = "PkceStateMismatchError";
  }
}

export class PkceProviderError extends Error {
  constructor(oauthError: string) {
    // Provider-supplied text (error_description) is untrusted and never echoed.
    super(`OAuth provider rejected the authorization: ${oauthError}`);
    this.name = "PkceProviderError";
  }
}

export class PkceBrowserUnavailableError extends Error {
  constructor() {
    super(
      "Browser launch is unavailable in this environment; complete login with 'harness auth login <provider>' in a terminal instead.",
    );
    this.name = "PkceBrowserUnavailableError";
  }
}

export interface PkceLoopbackFlowOptions {
  readonly port?: number;
  readonly host?: string;
  readonly path?: string;
  readonly timeoutMs?: number;
  readonly openExternal?: (url: string) => Promise<void> | void;
  readonly onEvent?: (message: string) => void;
}

/**
 * Interactive loopback PKCE capture for a single OAuth login attempt.
 *
 * Security properties:
 * - the listener binds to `127.0.0.1` only and is verified post-bind;
 * - the callback is single-use: state must match, replays and duplicate
 *   callbacks are rejected with HTTP 409 and never re-resolve;
 * - the lifetime is bounded by an explicit timeout, cancellation, or capture,
 *   and the server is always shut down afterwards;
 * - the authorization code is never echoed into HTML responses, events, or
 *   error messages;
 * - only GET/HEAD requests are accepted (405 otherwise) and request bodies are
 *   never read — the callback contract is the bounded URL query string alone.
 */
export class PkceLoopbackFlow {
  readonly provider: string;
  readonly state: string;
  readonly verifier: string;
  readonly challenge: string;

  private readonly port: number;
  private readonly host: string;
  private readonly path: string;
  private readonly timeoutMs: number;
  private readonly openExternal?: (url: string) => Promise<void> | void;
  private readonly onEvent?: (message: string) => void;

  private server: Server | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private settled = false;
  private resolveCapture: ((result: PkceCaptureResult) => void) | undefined;
  private rejectCapture: ((error: Error) => void) | undefined;

  constructor(provider: string, options: PkceLoopbackFlowOptions = {}) {
    if (!isPkceSupportedProvider(provider)) {
      throw new Error(`PKCE login is not supported for provider "${provider}"`);
    }
    this.provider = provider;
    const pair = generatePkcePair();
    this.verifier = pair.verifier;
    this.challenge = pair.challenge;
    this.state = generateOAuthState();
    this.port =
      typeof options.port === "number" &&
      Number.isInteger(options.port) &&
      options.port > 0 &&
      options.port <= 65535
        ? options.port
        : DEFAULT_LOOPBACK_PORT;
    this.host = options.host ?? DEFAULT_LOOPBACK_HOST;
    this.path = options.path ?? DEFAULT_LOOPBACK_PATH;
    this.timeoutMs =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_PKCE_TIMEOUT_MS;
    this.openExternal = options.openExternal;
    this.onEvent = options.onEvent;
  }

  get redirectUri(): string {
    return `http://${this.host}:${this.port}${this.path}`;
  }

  get boundAddress(): string | undefined {
    const address = this.server?.address();
    return typeof address === "object" && address !== null ? address.address : undefined;
  }

  get authorizeUrl(): string {
    return buildAuthorizeUrl({
      provider: this.provider,
      challenge: this.challenge,
      state: this.state,
      redirectUri: this.redirectUri,
    });
  }

  /**
   * Binds the loopback listener, opens the authorize URL in the user's browser,
   * and resolves with the single-use capture of the authorization code.
   */
  async start(): Promise<PkceCaptureResult> {
    await this.listen();
    this.onEvent?.(
      `Waiting for ${this.provider} authorization at ${this.redirectUri}...`,
    );

    // The capture promise is armed before the browser opens so a fast callback
    // racing the openExternal call is never lost. A no-op rejection handler
    // marks the promise handled for paths where start() throws before the
    // caller can observe it.
    const capturePromise = new Promise<PkceCaptureResult>((resolve, reject) => {
      this.resolveCapture = resolve;
      this.rejectCapture = reject;
      this.timer = setTimeout(() => {
        this.fail(new PkceTimeoutError(this.timeoutMs));
      }, this.timeoutMs);
      this.timer.unref?.();
    });
    capturePromise.catch(() => {});

    try {
      if (this.openExternal) {
        await this.openExternal(this.authorizeUrl);
      }
    } catch {
      this.fail(new PkceBrowserUnavailableError());
      await this.shutdown();
      throw new PkceBrowserUnavailableError();
    }

    return capturePromise;
  }

  /** Explicit cancellation from the user or the host environment. */
  async cancel(reason?: string): Promise<void> {
    this.fail(new PkceCancelledError(reason));
    await this.shutdown();
  }

  /** Idempotent teardown: cancels any pending capture and closes the listener. */
  async dispose(): Promise<void> {
    if (!this.settled) {
      this.fail(new PkceCancelledError("OAuth login disposed."));
    }
    await this.shutdown();
  }

  private async listen(): Promise<void> {
    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    this.server = server;
    server.on("error", () => {
      // Socket-level errors surface through capture rejection or shutdown.
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off("listening", onListening);
        reject(
          new Error(
            `Failed to bind loopback OAuth listener on ${this.host}:${this.port}: ${err.message}`,
          ),
        );
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.port, this.host);
    });

    // Post-bind assertion: the listener must be loopback-only.
    const address = server.address();
    if (
      typeof address !== "object" ||
      address === null ||
      address.address !== this.host ||
      this.host !== DEFAULT_LOOPBACK_HOST
    ) {
      await this.shutdown();
      throw new Error("Loopback OAuth listener must bind to 127.0.0.1 only");
    }
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // Only GET (and HEAD) callbacks are accepted. Request bodies are never
    // read; the callback contract is the bounded URL query string alone.
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      this.respondHtml(res, 405, "Method not allowed", "The OAuth callback endpoint accepts GET requests only; request bodies are not read.");
      return;
    }
    const rawUrl = req.url ?? "/";
    if (rawUrl.length > MAX_CALLBACK_QUERY_CHARS) {
      this.respondHtml(res, 400, "Authentication callback rejected", "Callback request was too large.");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, `http://${DEFAULT_LOOPBACK_HOST}`);
    } catch {
      this.respondHtml(res, 400, "Authentication callback rejected", "Malformed callback URL.");
      return;
    }

    if (parsed.pathname !== this.path) {
      this.respondHtml(res, 404, "Not found", "Unknown OAuth callback path.");
      return;
    }

    if (this.settled) {
      // Single-use: any later hit (replay or duplicate tab) is refused.
      this.respondHtml(res, 409, "Authentication already processed", "This login attempt has already been used; start a new sign-in if needed.");
      return;
    }

    const state = parsed.searchParams.get("state") ?? "";
    const oauthError = (parsed.searchParams.get("error") ?? "").slice(0, MAX_OAUTH_ERROR_CHARS);
    const code = (parsed.searchParams.get("code") ?? "").slice(0, MAX_CAPTURE_CODE_CHARS);

    if (state !== this.state) {
      this.respondHtml(res, 400, "Authentication failed - State mismatch", "The state parameter did not match the expected session state. To protect against CSRF, this authentication request was rejected.");
      this.fail(new PkceStateMismatchError());
      return;
    }

    if (oauthError.length > 0) {
      this.respondHtml(res, 200, "Authentication failed", `The provider reported: ${oauthError}. You can close this tab and retry sign-in.`);
      this.fail(new PkceProviderError(oauthError));
      return;
    }

    if (code.length === 0) {
      this.respondHtml(res, 400, "Authentication failed", "The callback did not include an authorization code.");
      this.fail(new Error("OAuth callback did not include an authorization code."));
      return;
    }

    this.respondHtml(res, 200, "Authentication successful", "Your credentials were handed off to the Koality Harness vault. You may close this tab.");
    this.succeed({
      provider: this.provider,
      code,
      state,
      verifier: this.verifier,
      redirectUri: this.redirectUri,
    });
  }

  private respondHtml(
    res: ServerResponse,
    statusCode: number,
    title: string,
    message: string,
  ): void {
    res.statusCode = statusCode;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    // One-shot responses: the browser reads the page and the socket ends
    // cleanly, so the bounded listener is never pinned open by keep-alive.
    res.setHeader("Connection", "close");
    res.end(
      `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8" />\n<title>${escapeHtml(title)}</title>\n</head>\n<body style="font-family: sans-serif; text-align: center; padding-top: 50px;">\n<h2>${escapeHtml(title)}</h2>\n<p>${escapeHtml(message)}</p>\n</body>\n</html>`,
    );
  }

  private succeed(result: PkceCaptureResult): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.clearTimer();
    this.resolveCapture?.(result);
    this.resolveCapture = undefined;
    this.rejectCapture = undefined;
    // The listener stays up until dispose so replayed callbacks receive an
    // explicit 409 instead of a refused connection; VaultLoginService always
    // disposes the flow when the login call completes.
  }

  private fail(error: Error): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.clearTimer();
    this.rejectCapture?.(error);
    this.resolveCapture = undefined;
    this.rejectCapture = undefined;
    // A failed flow has nothing left to wait for; release the listener.
    void this.shutdown();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private shutdown(): Promise<void> {
    this.clearTimer();
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    const server = this.server;
    if (!server) {
      return Promise.resolve();
    }
    this.server = undefined;
    this.shutdownPromise = (async () => {
      // Keep-alive connections must not pin the bounded listener open.
      server.closeIdleConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeAllConnections?.();
    })();
    return this.shutdownPromise;
  }
}
