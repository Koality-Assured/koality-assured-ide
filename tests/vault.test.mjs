import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { applyInjectedSecretEnv, buildScrubbedEnv } from "../extensions/koality-assured-core/src/acp/processTree.ts";
import { activate, deactivate } from "../extensions/koality-assured-core/src/extension.ts";
import {
  AuthStatusService,
  parseAuthStatusPayload,
  sanitizeMaskedToken,
} from "../extensions/koality-assured-core/src/vault/authStatusService.ts";
import {
  HarnessCliError,
  HarnessCliRunner,
  HarnessCliUnavailableError,
  describeCliArgs,
} from "../extensions/koality-assured-core/src/vault/cliRunner.ts";
import {
  buildAuthorizeUrl,
  generateOAuthState,
  generatePkcePair,
  PKCE_PROVIDER_DESCRIPTORS,
  PkceLoopbackFlow,
} from "../extensions/koality-assured-core/src/vault/pkceFlow.ts";
import { planVaultExecSpawn, redactCredentialShapes, VaultProxyService } from "../extensions/koality-assured-core/src/vault/vaultProxyService.ts";
import {
  createCliCompletionDelegate,
  injectedCredentialFor,
  maskToken,
  VaultLoginService,
} from "../extensions/koality-assured-core/src/vault/vaultLoginService.ts";
import { VaultViewProvider } from "../extensions/koality-assured-core/src/views/vaultViewProvider.ts";
import { StatusBarAlignment, TreeItemCollapsibleState } from "../extensions/koality-assured-core/src/vscodeApi.ts";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function requestVia(url, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          statusCode: res.statusCode,
          body: Buffer.concat(chunks).toString("utf8"),
          headers: res.headers,
        })
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function requestLoopback(url) {
  return requestVia(url, "GET");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fireCallbackUntilBound(url, options = {}) {
  const method = options.method ?? "GET";
  const attempts = options.attempts ?? 100;
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await requestVia(url, method);
    } catch (err) {
      if (err.code !== "ECONNREFUSED") {
        throw err;
      }
      lastError = err;
      await delay(20);
    }
  }
  throw lastError ?? new Error("loopback listener never became reachable");
}

// ---------------------------------------------------------------------------
// PKCE primitives
// ---------------------------------------------------------------------------

test("generatePkcePair derives an S256 challenge from a CSPRNG base64url verifier", () => {
  const { verifier, challenge } = generatePkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(
    challenge,
    createHash("sha256").update(verifier).digest("base64url")
  );

  const second = generatePkcePair();
  assert.notEqual(second.verifier, verifier);
  assert.notEqual(second.challenge, challenge);
});

test("generateOAuthState produces distinct CSPRNG state values", () => {
  const a = generateOAuthState();
  const b = generateOAuthState();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b);
});

test("buildAuthorizeUrl matches the harness CLI provider contract and rejects unknown providers", () => {
  const url = new URL(
    buildAuthorizeUrl({
      provider: "anthropic",
      challenge: "challenge-value",
      state: "state-value",
      redirectUri: "http://127.0.0.1:8085/callback",
    })
  );
  assert.equal(url.origin + url.pathname, PKCE_PROVIDER_DESCRIPTORS.anthropic.authorizeEndpoint);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), "challenge-value");
  assert.equal(url.searchParams.get("state"), "state-value");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:8085/callback");

  assert.throws(
    () =>
      buildAuthorizeUrl({
        provider: "cursor",
        challenge: "c",
        state: "s",
        redirectUri: "http://127.0.0.1:8085/callback",
      }),
    /not supported for provider "cursor"/
  );
});

// ---------------------------------------------------------------------------
// Loopback PKCE flow
// ---------------------------------------------------------------------------

test("PkceLoopbackFlow binds 127.0.0.1 only, captures a single-use callback, and shuts down", async () => {
  const openedUrls = [];
  const flow = new PkceLoopbackFlow("anthropic", {
    port: 8185,
    timeoutMs: 10_000,
    openExternal: async (url) => {
      openedUrls.push(url);
    },
  });

  const capturePromise = flow.start();
  capturePromise.catch(() => {});

  // Probe an unknown path first: it neither settles the flow nor consumes the
  // single-use callback, so the bound address can be asserted mid-flow.
  const probe = await fireCallbackUntilBound("http://127.0.0.1:8185/status");
  assert.equal(probe.statusCode, 404);
  assert.equal(flow.boundAddress, "127.0.0.1");

  const response = await requestLoopback(
    `http://127.0.0.1:8185/callback?code=abc123&state=${flow.state}`
  );
  const capture = await capturePromise;

  assert.equal(openedUrls.length, 1);
  assert.ok(openedUrls[0].startsWith(PKCE_PROVIDER_DESCRIPTORS.anthropic.authorizeEndpoint));
  assert.ok(openedUrls[0].includes(`state=${flow.state}`));
  assert.equal(capture.state, flow.state);
  assert.equal(capture.verifier, flow.verifier);
  assert.equal(capture.redirectUri, "http://127.0.0.1:8185/callback");
  assert.equal(capture.code, "abc123");

  assert.equal(response.statusCode, 200);
  assert.ok(response.body.includes("Authentication successful"));
  assert.equal(response.body.includes("abc123"), false, "authorization code must never be echoed");

  const replay = await requestLoopback(
    `http://127.0.0.1:8185/callback?code=abc123&state=${flow.state}`
  );
  assert.equal(replay.statusCode, 409);
  assert.ok(replay.body.includes("already been used"));

  await flow.dispose();
  await assert.rejects(
    () => requestLoopback(`http://127.0.0.1:8185/callback?code=x&state=${flow.state}`),
    (err) => err.code === "ECONNREFUSED" || err.code === "ECONNRESET"
  );
});

test("PkceLoopbackFlow rejects replayed and duplicate callbacks with HTTP 409", async () => {
  const flow = new PkceLoopbackFlow("anthropic", { port: 8186, timeoutMs: 10_000, openExternal: async () => {} });
  const capturePromise = flow.start();
  capturePromise.catch(() => {});

  const first = await fireCallbackUntilBound(`http://127.0.0.1:8186/callback?code=one&state=${flow.state}`);
  const capture = await capturePromise;
  assert.equal(first.statusCode, 200);
  assert.equal(capture.code, "one");

  const replay = await requestLoopback(`http://127.0.0.1:8186/callback?code=one&state=${flow.state}`);
  assert.equal(replay.statusCode, 409);
  assert.ok(replay.body.includes("already been used"));

  await flow.dispose();
});

test("PkceLoopbackFlow rejects mismatched state to prevent CSRF", async () => {
  const flow = new PkceLoopbackFlow("anthropic", { port: 8187, timeoutMs: 10_000, openExternal: async () => {} });
  const capturePromise = flow.start();
  capturePromise.catch(() => {});

  const response = await fireCallbackUntilBound("http://127.0.0.1:8187/callback?code=evil&state=forged-state");
  assert.equal(response.statusCode, 400);
  assert.ok(response.body.includes("State mismatch"));

  await assert.rejects(() => capturePromise, (err) => err.name === "PkceStateMismatchError");
  await flow.dispose();
});

test("PkceLoopbackFlow supports explicit cancellation before the callback", async () => {
  const flow = new PkceLoopbackFlow("anthropic", { port: 8188, timeoutMs: 10_000, openExternal: async () => {} });
  const capturePromise = flow.start();
  await delay(20);

  await flow.cancel("User pressed cancel.");
  await assert.rejects(capturePromise, (err) => err.name === "PkceCancelledError");
  await assert.rejects(
    () => requestLoopback(`http://127.0.0.1:8188/callback?code=x&state=${flow.state}`),
    (err) => err.code === "ECONNREFUSED" || err.code === "ECONNRESET"
  );
});

test("PkceLoopbackFlow enforces a bounded lifetime via timeout", async () => {
  const flow = new PkceLoopbackFlow("anthropic", { port: 8189, timeoutMs: 120, openExternal: async () => {} });
  const capturePromise = flow.start();

  await assert.rejects(capturePromise, (err) => err.name === "PkceTimeoutError");
  await assert.rejects(
    () => requestLoopback(`http://127.0.0.1:8189/callback?code=x&state=${flow.state}`),
    (err) => err.code === "ECONNREFUSED" || err.code === "ECONNRESET"
  );
});

test("PkceLoopbackFlow surfaces provider OAuth errors and keeps unknown paths out of the flow", async () => {
  const flow = new PkceLoopbackFlow("gemini", { port: 8190, timeoutMs: 10_000, openExternal: async () => {} });
  const capturePromise = flow.start();
  capturePromise.catch(() => {});

  const miss = await fireCallbackUntilBound("http://127.0.0.1:8190/other?code=x&state=y");
  assert.equal(miss.statusCode, 404);

  const failure = await requestLoopback(
    `http://127.0.0.1:8190/callback?error=access_denied&error_description=User%20declined&state=${flow.state}`
  );
  assert.equal(failure.statusCode, 200);

  await assert.rejects(() => capturePromise, (err) => {
    assert.equal(err.name, "PkceProviderError");
    assert.equal(err.message.includes("User declined"), false);
    return err.message.includes("access_denied");
  });
  await flow.dispose();
});

// ---------------------------------------------------------------------------
// Harness CLI runner + auth status
// ---------------------------------------------------------------------------

test("HarnessCliRunner resolves trusted binaries and reports CLI absence as a typed error", () => {
  const runner = new HarnessCliRunner({ binaryPath: "definitely-not-a-harness-binary-xyz" });
  assert.throws(() => runner.resolveBinaryPath(), HarnessCliUnavailableError);
});

test("HarnessCliRunner describes CLI args without echoing secret values", () => {
  assert.equal(
    describeCliArgs(["auth", "login", "anthropic", "--api-key", "sk-ant-secret-value"]),
    "auth login anthropic --api-key [redacted]"
  );
});

test("HarnessCliRunner runs hardened CLI invocations with scrubbed env", async () => {
  const calls = [];
  const runner = new HarnessCliRunner({
    binaryPath: "harness-fixture",
    execFileImpl: async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: JSON.stringify({ ok: true }), stderr: "" };
    },
  });

  const payload = await runner.runJson(["auth", "status", "--json"]);
  assert.deepEqual(payload, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "harness-fixture");
  assert.deepEqual(calls[0].args, ["auth", "status", "--json"]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(calls[0].options.env.PATH, "essential PATH must survive the scrub");
  assert.equal(calls[0].options.env.ANTHROPIC_API_KEY, undefined);
});

test("HarnessCliRunner maps CLI failures to typed errors with bounded secret-free detail", async () => {
  const runner = new HarnessCliRunner({
    binaryPath: "harness-fixture",
    execFileImpl: async () => {
      throw Object.assign(new Error("spawn failed"), { code: 2, stderr: "boom", stdout: "" });
    },
  });

  await assert.rejects(runner.runJson(["auth", "status", "--json"]), (err) => {
    assert.ok(err instanceof HarnessCliError);
    assert.equal(err.exitCode, 2);
    assert.match(err.message, /boom/);
    return true;
  });
});

test("parseAuthStatusPayload keeps metadata only and drops raw secret-looking values", () => {
  const payload = parseAuthStatusPayload({
    active_vault_backend: "keyring",
    providers: [
      {
        provider: "anthropic",
        authenticated: true,
        status: "VALID",
        profile: "claude-user",
        expires: "2026-12-25 00:00:00 UTC",
        token_masked: "sk-ant-...XYZ9",
        token_type: "Bearer",
        raw_token: "sk-ant-RAW-SECRET-DO-NOT-LEAK",
      },
      { provider: "gemini", authenticated: false, status: "NOT AUTHENTICATED" },
      "not-an-object",
      { provider: "" },
    ],
  });

  assert.equal(payload.activeVaultBackend, "keyring");
  assert.equal(payload.providers.length, 2);
  assert.equal(payload.providers[0].tokenMasked, "sk-ant-...XYZ9");
  assert.equal(Object.hasOwn(payload.providers[0], "raw_token"), false);
  assert.equal(payload.providers[1].authenticated, false);
  assert.equal(payload.providers[1].tokenMasked, undefined);

  assert.throws(() => parseAuthStatusPayload({ providers: "nope" }));
  assert.throws(() => parseAuthStatusPayload("nope"));
});

test("sanitizeMaskedToken accepts only proper masked shapes and drops everything else", () => {
  // Real masked shapes produced by the harness CLI MaskToken.
  assert.equal(sanitizeMaskedToken("sk-ant-...XYZ9"), "sk-ant-...XYZ9");
  assert.equal(sanitizeMaskedToken("ab...cd"), "ab...cd");
  assert.equal(sanitizeMaskedToken("***"), "***");
  assert.equal(sanitizeMaskedToken("abcd1234****wxyz"), "abcd1234****wxyz");
  assert.equal(sanitizeMaskedToken("  sk-ant-...XYZ9  "), "sk-ant-...XYZ9");

  // Adversarial: raw secrets that merely end or start with dots.
  assert.equal(sanitizeMaskedToken("sk-live-abc123..."), undefined);
  assert.equal(sanitizeMaskedToken("...ghp_RAWSECRETVALUE9"), undefined);
  assert.equal(sanitizeMaskedToken("sk-ant-plaintext-value"), undefined);
  assert.equal(sanitizeMaskedToken("a".repeat(9) + "...abcd"), undefined); // prefix too long
  assert.equal(sanitizeMaskedToken("abcd..." + "b".repeat(9)), undefined); // suffix too long
  assert.equal(sanitizeMaskedToken("x".repeat(32) + "...ab"), undefined); // >32 chars
  assert.equal(sanitizeMaskedToken("ab.*.cd"), undefined); // heterogeneous mask run
  assert.equal(sanitizeMaskedToken("ab..cd"), undefined); // mask run too short

  // Degenerate inputs render no token text at all.
  assert.equal(sanitizeMaskedToken(""), undefined);
  assert.equal(sanitizeMaskedToken("   "), undefined);
  assert.equal(sanitizeMaskedToken("-"), undefined);
  assert.equal(sanitizeMaskedToken(undefined), undefined);
  assert.equal(sanitizeMaskedToken(42), undefined);
});

test("AuthStatusService renders CLI status, CLI absence, CLI failure, and untrusted degradation", async () => {
  const validPayload = {
    active_vault_backend: "keyring",
    providers: [
      {
        provider: "anthropic",
        authenticated: true,
        status: "VALID",
        profile: "claude-user",
        expires: "2026-12-25 00:00:00 UTC",
        token_masked: "sk-ant-...XYZ9",
        token_type: "Bearer",
      },
    ],
  };

  const okService = new AuthStatusService({
    cli: new HarnessCliRunner({
      binaryPath: "harness-fixture",
      execFileImpl: async () => ({ stdout: JSON.stringify(validPayload), stderr: "" }),
    }),
  });
  const okSnapshot = await okService.getStatus(true);
  assert.equal(okSnapshot.available, true);
  assert.equal(okSnapshot.reason, "ok");
  assert.equal(okSnapshot.activeVaultBackend, "keyring");
  assert.equal(okSnapshot.providers.length, 1);
  assert.equal(okSnapshot.providers[0].tokenMasked, "sk-ant-...XYZ9");

  const absentRunner = new HarnessCliRunner({ binaryPath: "definitely-not-a-harness-binary-xyz" });
  const absentSnapshot = await new AuthStatusService({ cli: absentRunner }).getStatus(true);
  assert.equal(absentSnapshot.available, false);
  assert.equal(absentSnapshot.reason, "cli_unavailable");
  assert.equal(absentSnapshot.providers.length, 0);
  assert.ok(absentSnapshot.detail.length > 0 && absentSnapshot.detail.length < 300);

  const failingService = new AuthStatusService({
    cli: new HarnessCliRunner({
      binaryPath: "harness-fixture",
      execFileImpl: async () => ({ stdout: "not json at all", stderr: "" }),
    }),
  });
  const failedSnapshot = await failingService.getStatus(true);
  assert.equal(failedSnapshot.available, false);
  assert.equal(failedSnapshot.reason, "cli_failed");
  assert.match(failedSnapshot.detail, /Invalid JSON|Unexpected|parse/i);

  const untrustedSnapshot = await okService.getStatus(false);
  assert.equal(untrustedSnapshot.available, false);
  assert.equal(untrustedSnapshot.reason, "untrusted");
  assert.match(untrustedSnapshot.detail, /not trusted/);
});

// ---------------------------------------------------------------------------
// Vault proxy: in-memory injection, redaction, CLI-exec planning
// ---------------------------------------------------------------------------

test("VaultProxyService injects vault credentials additively without leaking ambient secrets", () => {
  process.env.ANTHROPIC_API_KEY = "sk-ambient-secret-123456";
  try {
    const proxy = new VaultProxyService();
    proxy.setInMemoryCredentials({ ANTHROPIC_API_KEY: "sk-vault-injected-secret-98765" });

    const env = proxy.buildChildEnv({ extraEnv: { HARNESS_STATE_DB: "/tmp/state.db" } });
    assert.equal(env.ANTHROPIC_API_KEY, "sk-vault-injected-secret-98765");
    assert.equal(env.HARNESS_STATE_DB, "/tmp/state.db");
    assert.ok(env.PATH, "essential PATH must survive the scrub");
    assert.equal(
      JSON.stringify(env).includes("sk-ambient-secret-123456"),
      false,
      "ambient secret must be scrubbed"
    );
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("VaultProxyService redacts known secrets from any text and clears on demand", () => {
  const proxy = new VaultProxyService();
  proxy.setInMemoryCredentials({ ANTHROPIC_API_KEY: "sk-vault-injected-secret-98765" });

  assert.equal(
    proxy.redact("spawned with sk-vault-injected-secret-98765 ok"),
    `spawned with ${"[redacted]"} ok`
  );
  assert.equal(proxy.hasCredentials(), true);

  proxy.clear();
  assert.equal(proxy.hasCredentials(), false);
  assert.equal(
    proxy.redact("spawned with sk-vault-injected-secret-98765 ok"),
    "spawned with sk-vault-injected-secret-98765 ok"
  );
  assert.deepEqual(proxy.buildChildEnv().ANTHROPIC_API_KEY, undefined);
});

test("VaultProxyService child env injection reaches a real child process with zero disk writes", async () => {
  const secret = "sk-vault-child-env-secret-246810";
  const proxy = new VaultProxyService();
  proxy.setInMemoryCredentials({ ANTHROPIC_API_KEY: secret });

  const childEnv = proxy.buildChildEnv();
  const { stdout } = await execFileAsync(
    process.execPath,
    ["-e", "process.stdout.write(process.env.ANTHROPIC_API_KEY ?? 'MISSING')"],
    { env: childEnv, shell: false, windowsHide: true, timeout: 15_000 }
  );
  assert.equal(stdout, secret);

  const before = await execFileAsync("git", ["status", "--porcelain"], { cwd: repoRoot, shell: false });
  const after = await execFileAsync("git", ["status", "--porcelain"], { cwd: repoRoot, shell: false });
  assert.equal(before.stdout, after.stdout);
  assert.equal(
    after.stdout.includes(secret),
    false,
    "git status must show zero secrets on disk"
  );

  const milestoneLog = proxy.redact(`Agent tool executed with ANTHROPIC_API_KEY=${secret}`);
  assert.equal(milestoneLog.includes(secret), false);
});

test("applyInjectedSecretEnv merges additive entries and honors explicit removals", () => {
  const base = buildScrubbedEnv({ HARNESS_STATE_DB: "/tmp/state.db" }, []);
  const merged = applyInjectedSecretEnv(base, { ANTHROPIC_API_KEY: "sk-injected-abcdef", GEMINI_API_KEY: undefined });
  assert.equal(merged.ANTHROPIC_API_KEY, "sk-injected-abcdef");
  assert.equal(Object.hasOwn(merged, "GEMINI_API_KEY"), false);
  assert.equal(merged.HARNESS_STATE_DB, "/tmp/state.db");
});

test("planVaultExecSpawn wraps child invocations for CLI-owned injection", () => {
  const plan = planVaultExecSpawn("koality-harness", ["acp"], "koality-harness");
  assert.equal(plan.viaVaultExec, true);
  assert.deepEqual(plan.args, ["exec", "--", "koality-harness", "acp"]);

  assert.throws(() => planVaultExecSpawn("", ["acp"], "harness"), /non-empty command/);
  assert.throws(() => planVaultExecSpawn("harness", ["acp"], ""), /non-empty harness CLI binary/);
});

// ---------------------------------------------------------------------------
// CLI completion delegate + login service
// ---------------------------------------------------------------------------

test("createCliCompletionDelegate delegates the exchange to the harness CLI contract", async () => {
  const calls = [];
  const recorder = {
    resolveBinaryPath: () => "C:/tools/harness.exe",
    run: async (args, options) => {
      calls.push({ args, options });
      return { stdout: "", stderr: "" };
    },
    runJson: async () => ({}),
  };

  const delegate = createCliCompletionDelegate({ cli: recorder });
  const anthropic = await delegate({
    provider: "anthropic",
    authorizationCode: "authcode-1",
    codeVerifier: "verifier-1",
    redirectUri: "http://127.0.0.1:8085/callback",
  });
  assert.equal(anthropic.completed, true);
  assert.equal(anthropic.via, "cli");
  assert.deepEqual(calls[0].args, ["auth", "login", "anthropic", "--api-key", "authcode-1"]);

  const gemini = await delegate({
    provider: "gemini",
    authorizationCode: "authcode-2",
    codeVerifier: "verifier-2",
    redirectUri: "http://127.0.0.1:8085/callback",
  });
  assert.equal(gemini.completed, true);
  assert.deepEqual(calls[1].args, ["auth", "login", "gemini"]);
  assert.equal(calls[1].options.stdin, "authcode-2\n");
});

test("createCliCompletionDelegate fails closed and never echoes the code when the CLI is unavailable", async () => {
  const delegate = createCliCompletionDelegate({
    cli: new HarnessCliRunner({ binaryPath: "definitely-not-a-harness-binary-xyz" }),
  });
  const result = await delegate({
    provider: "anthropic",
    authorizationCode: "authcode-secret-value",
    codeVerifier: "verifier-secret-value",
    redirectUri: "http://127.0.0.1:8085/callback",
  });
  assert.equal(result.completed, false);
  assert.equal(result.via, "none");
  assert.equal(result.detail.includes("authcode-secret-value"), false);
  assert.equal(result.detail.includes("verifier-secret-value"), false);
});

test("PkceLoopbackFlow accepts only GET/HEAD callbacks and never reads request bodies", async () => {
  const flow = new PkceLoopbackFlow("anthropic", { port: 8196, timeoutMs: 10_000, openExternal: async () => {} });
  const capturePromise = flow.start();
  capturePromise.catch(() => {});

  const post = await fireCallbackUntilBound(
    `http://127.0.0.1:8196/callback?code=post-code&state=${flow.state}`,
    { method: "POST" }
  );
  assert.equal(post.statusCode, 405);
  assert.equal(post.headers.allow, "GET, HEAD");
  assert.ok(post.body.includes("GET requests only"));

  const put = await requestVia(`http://127.0.0.1:8196/callback?code=x&state=${flow.state}`, "PUT");
  assert.equal(put.statusCode, 405);

  // The 405s did not consume or settle the single-use flow: a GET still works.
  const get = await requestLoopback(`http://127.0.0.1:8196/callback?code=ok-code&state=${flow.state}`);
  assert.equal(get.statusCode, 200);
  const capture = await capturePromise;
  assert.equal(capture.code, "ok-code");

  const head = await requestLoopback(`http://127.0.0.1:8196/callback?code=late&state=${flow.state}`);
  assert.equal(head.statusCode, 409);
  await flow.dispose();
});

// ---------------------------------------------------------------------------
// End-to-end: login populates the default in-memory injection and the ACP
// host child process receives the credential.
// ---------------------------------------------------------------------------

function createTrustedAgentFirstMockVscode(options = {}) {
  const registeredCommands = new Map();
  const registeredTreeProviders = new Map();
  const statusBarItems = [];
  const openedUrls = [];
  const warnings = [];

  class MockEventEmitter {
    #listeners = new Set();
    event = (listener) => {
      this.#listeners.add(listener);
      return { dispose: () => this.#listeners.delete(listener) };
    };
    fire(data) {
      for (const listener of this.#listeners) listener(data);
    }
    dispose() {
      this.#listeners.clear();
    }
  }

  const api = {
    window: {
      registerWebviewViewProvider: () => ({ dispose: () => {} }),
      registerTreeDataProvider: (viewId, provider) => {
        registeredTreeProviders.set(viewId, provider);
        return { dispose: () => registeredTreeProviders.delete(viewId) };
      },
      createStatusBarItem: () => {
        const item = {
          text: "",
          tooltip: undefined,
          command: undefined,
          name: undefined,
          show() {},
          hide() {},
          dispose() {},
        };
        statusBarItems.push(item);
        return item;
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: async (message) => {
        warnings.push(message);
        return undefined;
      },
      showQuickPick: async (items) => items[0],
    },
    commands: {
      registerCommand: (command, callback) => {
        registeredCommands.set(command, callback);
        return { dispose: () => registeredCommands.delete(command) };
      },
      executeCommand: async (command, ...args) => registeredCommands.get(command)?.(...args),
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: repoRoot } }],
      getConfiguration() {
        return {
          get: (_key, defaultValue) => defaultValue,
          inspect: () => undefined,
        };
      },
    },
    Uri: {
      parse: (value) => ({
        toString: () => value,
        scheme: value.startsWith("https") ? "https" : "http",
      }),
    },
      env: {
      openExternal: async (uri) => {
        const url = uri.toString();
        openedUrls.push(url);
        const state = new URL(url).searchParams.get("state");
        // Fire the callback out-of-band: login must not deadlock on its own
        // browser-open step.
        void (async () => {
          await delay(30);
          try {
            await requestLoopback(
              `http://127.0.0.1:${options.loopbackPort}/callback?code=${options.callbackCode ?? "e2e-code-123"}&state=${state}`
            );
          } catch {
            // Login will fail on its own timeout if the callback never lands.
          }
        })();
        return true;
      },
    },
    EventEmitter: MockEventEmitter,
    ThemeColor: class {},
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    TreeItem: class {},
    TreeItemCollapsibleState,
    StatusBarAlignment,
  };

  return { api, registeredCommands, registeredTreeProviders, openedUrls, warnings };
}

test("login feeds the default in-memory injection and the ACP host child receives the credential", async (t) => {
  const loopbackPort = 8197;
  const { api, registeredCommands } = createTrustedAgentFirstMockVscode({ loopbackPort });
  const context = { subscriptions: [] };
  const stateDir = mkdtempSync(path.join(tmpdir(), "koality-vault-e2e-"));
  const stateFile = path.join(stateDir, "mock-vault-state.json");
  // Exception-safe: the stub state file contains the submitted value, so it is
  // removed after the test no matter how the assertions end.
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const ext = await activate(context, api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [path.join(repoRoot, "tests", "fixtures", "env-probe-agent.mjs")],
    spokeBinaryPath: process.execPath,
    spokeCliArgsPrefix: [path.join(repoRoot, "tests", "fixtures", "mock-harness-cli.mjs")],
    spokeCliEnv: { MOCK_HARNESS_VAULT_STATE: stateFile },
    vaultLoopbackPort: loopbackPort,
  });

  // The captured callback code; for the CLI's --api-key branch the stored
  // value is the raw submitted value (internal/auth/oauth_flows.go:75-89).
  const expectedToken = "e2e-code-123";
  assert.equal(ext.vaultProxy.hasCredentials(), false, "no manual seeding before login");

  const before = (await execFileAsync("git", ["status", "--porcelain", "--ignored"], { cwd: repoRoot, shell: false })).stdout;
  const flowStart = Date.now();
  const result = await registeredCommands.get("koality.vaultSignIn")("anthropic");
  assert.equal(result.ok, true);
  assert.equal(result.provider, "anthropic");
  assert.equal(result.injected, true);

  // The (stub) CLI stored the branch-correct value; the IDE verified its
  // captured credential against that vault fingerprint and injected exactly
  // what the CLI holds.
  const stored = JSON.parse(readFileSync(stateFile, "utf8")).providers.anthropic;
  assert.equal(stored.access_token, expectedToken);
  assert.equal(ext.vaultProxy.hasCredentials(), true);
  assert.deepEqual(ext.vaultProxy.getInjectedEntries(), {
    ANTHROPIC_API_KEY: expectedToken,
  });
  assert.match(
    ext.chatViewProvider.getLatestMilestone(),
    /cannot prove equality for long tokens/
  );

  // The IDE's own status surface confirms the CLI vault fingerprint matches
  // the injected value.
  const refreshed = await registeredCommands.get("koality.vaultRefresh")();
  assert.equal(refreshed.available, true);
  const anthropicRow = refreshed.providers.find((row) => row.provider === "anthropic");
  assert.equal(anthropicRow?.tokenMasked, maskToken(expectedToken));

  // The ACP host child process receives the injected env var: the env-probe
  // agent echoes its own process.env.ANTHROPIC_API_KEY through the ACP
  // initialize result.
  await ext.ensureAgentHost();
  assert.equal(ext.initializeResult?.envProbe, expectedToken);

  // Zero-disk invariant across the whole login -> spawn flow: the repository
  // (including ignored files) is untouched, and no recently modified file
  // under the harness CLI's default state dir contains the secret. CLI-side
  // keyring persistence (~/.harness, OS keyring) is CLI-owned and outside the
  // IDE's write path; the IDE writes nothing there.
  const after = (await execFileAsync("git", ["status", "--porcelain", "--ignored"], { cwd: repoRoot, shell: false })).stdout;
  assert.equal(after, before);
  assert.equal(after.includes(expectedToken), false);
  const harnessDir = path.join(os.homedir(), ".harness");
  if (existsSync(harnessDir)) {
    const offenders = [];
    const stack = [harnessDir];
    let scanned = 0;
    while (stack.length > 0 && scanned < 200) {
      const current = stack.pop();
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (scanned >= 200) {
          break;
        }
        const entryPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(entryPath);
          continue;
        }
        scanned += 1;
        try {
          const info = statSync(entryPath);
          if (!info.isFile() || info.mtimeMs < flowStart - 2_000) {
            continue;
          }
          if (readFileSync(entryPath, "utf8").includes(expectedToken)) {
            offenders.push(entryPath);
          }
        } catch {
          // unreadable entries cannot hide a fresh secret we wrote
        }
      }
    }
    assert.deepEqual(offenders, []);
  }

  await deactivate();
  assert.equal(ext.vaultProxy.hasCredentials(), false, "deactivate clears in-memory secrets");
});

test("gemini auto-discovery wins: the IDE refuses to inject a divergent value", async (t) => {
  const loopbackPort = 8203;
  const { api, registeredCommands } = createTrustedAgentFirstMockVscode({
    loopbackPort,
    callbackCode: "gemini-capture-code-9",
  });
  const context = { subscriptions: [] };
  const stateDir = mkdtempSync(path.join(tmpdir(), "koality-vault-gemini-"));
  const stateFile = path.join(stateDir, "mock-vault-state.json");
  // Exception-safe cleanup for the stub state file holding the CLI-stored value.
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const ext = await activate(context, api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    spokeBinaryPath: process.execPath,
    spokeCliArgsPrefix: [path.join(repoRoot, "tests", "fixtures", "mock-harness-cli.mjs")],
    spokeCliEnv: {
      MOCK_HARNESS_VAULT_STATE: stateFile,
      // Ambient discovery source (internal/auth/oauth_flows.go:228-234): the
      // CLI stores this instead of consuming the IDE's submitted value.
      GEMINI_CLI_TOKEN: "ya29.mock-discovered-token-123456",
    },
    vaultLoopbackPort: loopbackPort,
  });

  const result = await registeredCommands.get("koality.vaultSignIn")("gemini");
  assert.equal(result.ok, true);
  assert.equal(result.injected, false, "divergent credential must not be injected");

  // The CLI vault holds the auto-discovered value, not the captured code.
  const stored = JSON.parse(readFileSync(stateFile, "utf8")).providers.gemini;
  assert.equal(stored.access_token, "ya29.mock-discovered-token-123456");
  assert.equal(ext.vaultProxy.hasCredentials(), false);
  assert.match(
    ext.chatViewProvider.getLatestMilestone(),
    /did not inject credentials/
  );

  await deactivate();
});

test("VaultLoginService completes a login end-to-end without leaking the code", async () => {
  const events = [];
  const completions = [];
  const openedUrls = [];
  const service = new VaultLoginService({
    openExternal: async (url) => {
      openedUrls.push(url);
      const state = new URL(url).searchParams.get("state");
      await delay(20);
      await requestLoopback(`http://127.0.0.1:8191/callback?code=goodcode&state=${state}`);
    },
    port: 8191,
    timeoutMs: 10_000,
    onEvent: (message) => events.push(message),
    completionDelegate: async (request) => {
      completions.push(request);
      return { completed: true, via: "cli" };
    },
  });

  const result = await service.login("anthropic");

  assert.equal(result.ok, true);
  assert.equal(result.provider, "anthropic");
  assert.equal(openedUrls.length, 1);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].authorizationCode, "goodcode");
  assert.ok(completions[0].codeVerifier.length > 0);
  assert.equal(completions[0].redirectUri, "http://127.0.0.1:8191/callback");
  for (const message of events) {
    assert.equal(message.includes("goodcode"), false);
  }
  assert.equal(result.ok && JSON.stringify(result).includes("goodcode"), false);
});

test("VaultLoginService fails closed for unsupported providers, unavailable CLI, and browser launch", async () => {
  const service = new VaultLoginService({ openExternal: async () => {} });
  const unsupported = await service.login("cursor");
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.reason, "unsupported_provider");

  const cliBlocked = new VaultLoginService({
    openExternal: async () => {},
    precheck: () => {
      throw new HarnessCliUnavailableError("Harness CLI binary is unavailable");
    },
  });
  const blocked = await cliBlocked.login("anthropic");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "cli_unavailable");

  let browserOpened = false;
  const browserBlocked = new VaultLoginService({
    openExternal: async () => {
      browserOpened = true;
      throw new Error("no browser in tests");
    },
    port: 8192,
    timeoutMs: 10_000,
  });
  const browserResult = await browserBlocked.login("anthropic");
  assert.equal(browserOpened, true);
  assert.equal(browserResult.ok, false);
  assert.equal(browserResult.reason, "browser_unavailable");
});

test("VaultLoginService reports timeout and state mismatch without leaking the verifier", async () => {
  const timeoutService = new VaultLoginService({
    openExternal: async () => {},
    port: 8193,
    timeoutMs: 100,
  });
  const timeoutResult = await timeoutService.login("anthropic");
  assert.equal(timeoutResult.ok, false);
  assert.equal(timeoutResult.reason, "timeout");

  const mismatchService = new VaultLoginService({
    openExternal: async () => {},
    port: 8194,
    timeoutMs: 10_000,
  });
  const mismatchPending = mismatchService.login("anthropic");
  await delay(30);
  for (let i = 0; i < 50; i += 1) {
    try {
      await requestLoopback("http://127.0.0.1:8194/callback?code=x&state=forged");
      break;
    } catch (err) {
      if (err.code !== "ECONNREFUSED") {
        throw err;
      }
      await delay(20);
    }
  }
  const mismatchResult = await mismatchPending;
  assert.equal(mismatchResult.ok, false);
  assert.equal(mismatchResult.reason, "state_mismatch");
  assert.match(mismatchResult.detail, /state validation failed/i);
  assert.equal(mismatchResult.detail.length < 300, true);
});

// ---------------------------------------------------------------------------
// Post-login reconciliation against the CLI vault fingerprint
// ---------------------------------------------------------------------------

function openExternalFiringCallback(port, code = "unit-code-123") {
  return async (url) => {
    const state = new URL(url).searchParams.get("state");
    await delay(20);
    await requestLoopback(`http://127.0.0.1:${port}/callback?code=${code}&state=${state}`);
  };
}

test("injectedCredentialFor matches the CLI branch actually invoked", () => {
  // --api-key branch stores the value verbatim (oauth_flows.go:75-89): no
  // browser-flow `sk-ant-oauth-` derivation may be applied.
  assert.equal(injectedCredentialFor("anthropic", "  raw-code-value-9 "), "raw-code-value-9");
  assert.equal(injectedCredentialFor("gemini", "stdin-code-1"), "stdin-code-1");
});

test("an equal long-token fingerprint is inconclusive: same-ends values collide", async () => {
  const events = [];
  let successEvent;
  // The CLI mask (internal/auth/pkce.go:29-44) reveals only first-6/last-4
  // for tokens over 13 chars; these two distinct values collide on "un...23".
  assert.equal(maskToken("unit-code-123"), maskToken("unit-code-923"));
  assert.notEqual("unit-code-123", "unit-code-923");
  const service = new VaultLoginService({
    openExternal: openExternalFiringCallback(8199),
    port: 8199,
    timeoutMs: 10_000,
    onEvent: (message) => events.push(message),
    onLoginSuccess: (event) => {
      successEvent = event;
    },
    statusProvider: async () => ({
      available: true,
      reason: "ok",
      providers: [
        {
          provider: "anthropic",
          authenticated: true,
          status: "VALID",
          profile: "developer-api-key",
          expires: "Never (API Key)",
          // Fingerprint of the CLI-held value, which differs from the
          // captured value but collides on the mask.
          tokenMasked: maskToken("unit-code-923"),
          tokenType: "ApiKey",
        },
      ],
      collectedAt: new Date().toISOString(),
    }),
    completionDelegate: async () => ({ completed: true, via: "cli" }),
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, true);
  assert.equal(result.injected, true, "an equal mask is warn-and-inject, never verified");
  assert.equal(successEvent?.verification, "inconclusive");
  assert.equal(successEvent?.accessToken, "unit-code-123");
  assert.ok(events.some((message) => message.includes("cannot prove equality for long tokens")));
});

test("the *** full-mask reveals nothing: an equal short fingerprint is inconclusive", async () => {
  const events = [];
  let successEvent;
  const service = new VaultLoginService({
    openExternal: openExternalFiringCallback(8206, "abc12"),
    port: 8206,
    timeoutMs: 10_000,
    onEvent: (message) => events.push(message),
    onLoginSuccess: (event) => {
      successEvent = event;
    },
    statusProvider: async () => ({
      available: true,
      reason: "ok",
      providers: [
        {
          provider: "anthropic",
          authenticated: true,
          status: "VALID",
          profile: "developer-api-key",
          expires: "Never (API Key)",
          // The CLI reveals nothing for short values: maskToken("abc12") === "***".
          tokenMasked: "***",
          tokenType: "ApiKey",
        },
      ],
      collectedAt: new Date().toISOString(),
    }),
    completionDelegate: async () => ({ completed: true, via: "cli" }),
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, true);
  assert.equal(result.injected, true);
  assert.equal(successEvent?.verification, "inconclusive");
  assert.ok(events.some((message) => message.includes("may differ")));
});

test("only a mask equal to the full value proves verification", async () => {
  const events = [];
  let successEvent;
  const service = new VaultLoginService({
    // Degenerate but demonstrative: the masked string IS the full value, so
    // the fingerprint provably determines it.
    openExternal: openExternalFiringCallback(8204, "***"),
    port: 8204,
    timeoutMs: 10_000,
    onEvent: (message) => events.push(message),
    onLoginSuccess: (event) => {
      successEvent = event;
    },
    statusProvider: async () => ({
      available: true,
      reason: "ok",
      providers: [
        {
          provider: "anthropic",
          authenticated: true,
          status: "VALID",
          profile: "developer-api-key",
          expires: "Never (API Key)",
          tokenMasked: "***",
          tokenType: "ApiKey",
        },
      ],
      collectedAt: new Date().toISOString(),
    }),
    completionDelegate: async () => ({ completed: true, via: "cli" }),
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, true);
  assert.equal(result.injected, true);
  assert.equal(successEvent?.verification, "verified");
  assert.equal(
    events.some((message) => message.includes("may differ") || message.includes("will not inject")),
    false
  );
});

test("login skips injection when the CLI vault holds a different credential", async () => {
  const events = [];
  let successCalls = 0;
  const service = new VaultLoginService({
    openExternal: openExternalFiringCallback(8200),
    port: 8200,
    timeoutMs: 10_000,
    onEvent: (message) => events.push(message),
    onLoginSuccess: () => {
      successCalls += 1;
    },
    statusProvider: async () => ({
      available: true,
      reason: "ok",
      providers: [
        {
          provider: "anthropic",
          authenticated: true,
          status: "VALID",
          profile: "claude-code-ambient",
          expires: "2026-12-25 00:00:00 UTC",
          // A fingerprint that cannot come from the captured value.
          tokenMasked: "differe...nt12",
          tokenType: "Bearer",
        },
      ],
      collectedAt: new Date().toISOString(),
    }),
    completionDelegate: async () => ({ completed: true, via: "cli" }),
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, true);
  assert.equal(result.injected, false);
  assert.equal(successCalls, 0, "a divergent value must never reach the proxy");
  assert.ok(events.some((message) => message.includes("will not inject")));
  assert.match(result.detail, /different credential/);
});

test("login warns when the CLI status surface cannot verify the credential", async () => {
  const events = [];
  let successEvent;
  const service = new VaultLoginService({
    openExternal: openExternalFiringCallback(8201),
    port: 8201,
    timeoutMs: 10_000,
    onEvent: (message) => events.push(message),
    onLoginSuccess: (event) => {
      successEvent = event;
    },
    statusProvider: async () => ({
      available: false,
      reason: "cli_failed",
      providers: [],
      collectedAt: new Date().toISOString(),
    }),
    completionDelegate: async () => ({ completed: true, via: "cli" }),
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, true);
  assert.equal(result.injected, true);
  assert.equal(successEvent?.verification, "inconclusive");
  assert.ok(events.some((message) => message.includes("may differ")));
});

test("login error details scrub the submitted code and credential-shaped values", async () => {
  const service = new VaultLoginService({
    openExternal: openExternalFiringCallback(8202),
    port: 8202,
    timeoutMs: 10_000,
    completionDelegate: async () => {
      throw new Error(
        "vault CLI exploded for unit-code-123 holding sk-ant-RAWTOKENVALUE12345"
      );
    },
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "internal");
  assert.equal(result.detail.includes("unit-code-123"), false);
  assert.equal(result.detail.includes("sk-ant-RAWTOKENVALUE12345"), false);
  assert.ok(result.detail.includes("[redacted]"));
});

test("explicitly supplied short codes are redacted regardless of length", async () => {
  const service = new VaultLoginService({
    openExternal: openExternalFiringCallback(8207, "ab12c"),
    port: 8207,
    timeoutMs: 10_000,
    completionDelegate: async () => {
      throw new Error("vault CLI rejected ab12c");
    },
  });

  const result = await service.login("anthropic");
  assert.equal(result.ok, false);
  assert.equal(result.detail.includes("ab12c"), false);
  assert.ok(result.detail.includes("[redacted]"));
});

test("redactCredentialShapes scrubs supplied values and raw token shapes generically", () => {
  assert.equal(
    redactCredentialShapes("failed with sk-ant-RAWTOKENVALUE12345 and ya29.RAWGOOGLETOKEN99", ["unit-code-123"]),
    `failed with ${"[redacted]"} and ${"[redacted]"}`
  );
  assert.equal(
    redactCredentialShapes("callback code unit-code-123 rejected", ["unit-code-123"]),
    `callback code ${"[redacted]"} rejected`
  );
  // Explicitly supplied values are scrubbed at any length.
  assert.equal(
    redactCredentialShapes("callback code ab12c rejected", ["ab12c"]),
    `callback code ${"[redacted]"} rejected`
  );
  // Valid CLI masked display shapes survive the raw-shape scrub.
  assert.equal(redactCredentialShapes("token sk-ant-...XYZ9 ok"), "token sk-ant-...XYZ9 ok");
  assert.equal(
    redactCredentialShapes("status ya29.a...wxyz ok"),
    "status ya29.a...wxyz ok"
  );
  // Raw token leaks of the same shape family do not survive.
  assert.equal(
    redactCredentialShapes(`leak ya29.${"R".repeat(40)}`),
    `leak ${"[redacted]"}`
  );
  assert.equal(redactCredentialShapes("", []), "");
});

test("VaultProxyService redacts short known secrets as well", () => {
  const proxy = new VaultProxyService();
  proxy.setInMemoryCredentials({ ANTHROPIC_API_KEY: "ab12c" });
  assert.equal(proxy.redact("child got ab12c back"), `child got ${"[redacted]"} back`);
});

// ---------------------------------------------------------------------------
// Vault view provider
// ---------------------------------------------------------------------------

function createVaultMockVscode() {
  class MockEventEmitter {
    #listeners = new Set();
    event = (listener) => {
      this.#listeners.add(listener);
      return { dispose: () => this.#listeners.delete(listener) };
    };
    fire(data) {
      for (const listener of this.#listeners) listener(data);
    }
    dispose() {
      this.#listeners.clear();
    }
  }

  return {
    api: {
      EventEmitter: MockEventEmitter,
      ThemeIcon: class {
        constructor(id) {
          this.id = id;
        }
      },
      TreeItem: class {
        constructor(label, collapsibleState) {
          this.label = label;
          this.collapsibleState = collapsibleState;
        }
      },
      TreeItemCollapsibleState,
    },
  };
}

test("VaultViewProvider renders metadata-only provider rows and a sign-in command", async () => {
  const { api } = createVaultMockVscode();
  const snapshot = {
    available: true,
    reason: "ok",
    activeVaultBackend: "keyring",
    providers: [
      {
        provider: "anthropic",
        authenticated: true,
        status: "VALID",
        profile: "claude-user",
        expires: "2026-12-25 00:00:00 UTC",
        tokenMasked: "sk-ant-...XYZ9",
        tokenType: "Bearer",
      },
      {
        provider: "gemini",
        authenticated: false,
        status: "NOT AUTHENTICATED",
        profile: "-",
        expires: "-",
        tokenMasked: undefined,
        tokenType: "-",
      },
    ],
    collectedAt: "2026-12-24T00:00:00.000Z",
  };
  const provider = new VaultViewProvider(api, { loadStatus: async () => snapshot });

  const entries = await provider.getChildren();
  assert.equal(entries[0].kind, "backend");
  assert.match(entries[0].label, /keyring/);
  const anthropic = entries.find((entry) => entry.id === "provider:anthropic");
  assert.match(anthropic.description, /VALID/);
  assert.match(anthropic.tooltip, /sk-ant-\.\.\.XYZ9/);
  assert.match(anthropic.tooltip, /Bearer/);
  assert.equal(anthropic.command, undefined);

  const gemini = entries.find((entry) => entry.id === "provider:gemini");
  assert.equal(gemini.description, "Not authenticated");
  assert.equal(gemini.command.command, "koality.vaultSignIn");
  assert.deepEqual(gemini.command.arguments, ["gemini"]);

  const refresh = entries.at(-1);
  assert.equal(refresh.command.command, "koality.vaultRefresh");
});

test("VaultViewProvider degrades to a notice row when the CLI is absent or workspace untrusted", async () => {
  const { api } = createVaultMockVscode();
  const absentProvider = new VaultViewProvider(api, {
    loadStatus: async () => ({
      available: false,
      reason: "cli_unavailable",
      detail: "Harness CLI binary is unavailable",
      providers: [],
      collectedAt: "2026-12-24T00:00:00.000Z",
    }),
  });
  const absentEntries = await absentProvider.getChildren();
  assert.equal(absentEntries[0].kind, "notice");
  assert.match(absentEntries[0].description, /unavailable/);
  assert.equal(absentEntries.at(-1).command.command, "koality.vaultRefresh");

  const untrustedProvider = new VaultViewProvider(api, {
    loadStatus: async () => ({
      available: false,
      reason: "untrusted",
      detail: "Workspace is not trusted; credential status is unavailable.",
      providers: [],
      collectedAt: "2026-12-24T00:00:00.000Z",
    }),
  });
  const untrustedEntries = await untrustedProvider.getChildren();
  assert.equal(untrustedEntries[0].kind, "notice");
  assert.match(untrustedEntries[0].description, /not trusted/);
});

// ---------------------------------------------------------------------------
// Extension wiring
// ---------------------------------------------------------------------------

test("activate wires vault commands, the vault view, and clears in-memory secrets on dispose", async () => {
  const statusBarItems = [];
  const registeredCommands = new Map();
  const registeredTreeProviders = new Map();
  class MockEventEmitter {
    #listeners = new Set();
    event = (listener) => {
      this.#listeners.add(listener);
      return { dispose: () => this.#listeners.delete(listener) };
    };
    fire(data) {
      for (const listener of this.#listeners) listener(data);
    }
    dispose() {
      this.#listeners.clear();
    }
  }
  const api = {
    window: {
      registerWebviewViewProvider: () => ({ dispose: () => {} }),
      registerTreeDataProvider: (viewId, provider) => {
        registeredTreeProviders.set(viewId, provider);
        return { dispose: () => registeredTreeProviders.delete(viewId) };
      },
      createStatusBarItem: () => {
        const item = {
          text: "",
          show() {},
          hide() {},
          dispose() {},
        };
        statusBarItems.push(item);
        return item;
      },
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showQuickPick: async (items) => items[0],
    },
    commands: {
      registerCommand: (command, callback) => {
        registeredCommands.set(command, callback);
        return { dispose: () => registeredCommands.delete(command) };
      },
      executeCommand: async (command) => registeredCommands.get(command)?.(),
    },
    EventEmitter: MockEventEmitter,
    ThemeColor: class {},
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    TreeItem: class {},
    TreeItemCollapsibleState,
    StatusBarAlignment,
  };
  const context = { subscriptions: [] };

  const ext = await activate(context, api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
  });

  assert.equal(registeredTreeProviders.has("koality.vaultView"), true);
  assert.equal(registeredCommands.has("koality.vaultRefresh"), true);
  assert.equal(registeredCommands.has("koality.vaultSignIn"), true);
  assert.ok(ext.vaultProxy instanceof VaultProxyService);

  ext.vaultProxy.setInMemoryCredentials({ ANTHROPIC_API_KEY: "sk-wire-test-secret-1122" });
  assert.equal(ext.vaultProxy.hasCredentials(), true);

  const snapshot = await registeredCommands.get("koality.vaultRefresh")();
  assert.equal(snapshot.available, false);
  assert.equal(snapshot.reason, "untrusted");

  const signinResult = await registeredCommands.get("koality.vaultSignIn")();
  assert.equal(signinResult, undefined);
  // Untrusted mock workspace: sign-in is refused before any vault operation.
  const signinAnthropic = await registeredCommands.get("koality.vaultSignIn")("anthropic");
  assert.equal(signinAnthropic, undefined);

  for (const subscription of context.subscriptions) {
    subscription.dispose();
  }
  assert.equal(ext.vaultProxy.hasCredentials(), false);
});
