import assert from "node:assert/strict";
import test from "node:test";

import { activate, deactivate } from "../extensions/koality-assured-core/src/extension.ts";
import {
  StatusBarAlignment,
  TreeItemCollapsibleState,
} from "../extensions/koality-assured-core/src/vscodeApi.ts";
import {
  DEFAULT_UPDATE_ENDPOINT,
  MAX_RESPONSE_BYTES,
  MIN_CHECK_INTERVAL_MS,
  compareSemver,
  fetchLatestRelease,
  parseLatestReleaseJson,
  parseSemver,
  runUpdateCheck,
  shouldRunAutomaticCheck,
  stripLeadingV,
  UPDATE_STATE_LAST_ATTEMPT_KEY,
  validateReleasePageUrl,
  validateUpdateEndpoint,
} from "../extensions/koality-assured-core/src/update/updateChecker.ts";

// ---------------------------------------------------------------------------
// Semver subset
// ---------------------------------------------------------------------------

test("parseSemver handles core, prerelease, and build metadata strictly", () => {
  const plain = parseSemver("1.2.3");
  assert.ok(plain);
  assert.deepEqual([plain.major, plain.minor, plain.patch], [1, 2, 3]);
  assert.deepEqual(plain.prerelease, []);

  const pre = parseSemver("1.0.0-alpha.1");
  assert.ok(pre);
  assert.deepEqual(pre.prerelease, ["alpha", 1]);

  const build = parseSemver("1.0.0+build.5");
  assert.ok(build);
  assert.deepEqual(build.prerelease, []);
  assert.equal(compareSemver(parseSemver("1.0.0+build.5"), parseSemver("1.0.0")), 0);

  // Malformed inputs are safe (undefined, never thrown).
  assert.equal(parseSemver(""), undefined);
  assert.equal(parseSemver("01.2.3"), undefined);
  assert.equal(parseSemver("1.2"), undefined);
  assert.equal(parseSemver("1.2.3.4"), undefined);
  assert.equal(parseSemver("v1.2.3"), undefined);
  assert.equal(parseSemver("1.2.3-"), undefined);
  assert.equal(parseSemver("1.2.3-01"), undefined);
  assert.equal(parseSemver("not-a-version"), undefined);
});

test("stripLeadingV strips exactly one v/V prefix", () => {
  assert.equal(stripLeadingV("v1.2.3"), "1.2.3");
  assert.equal(stripLeadingV("V1.2.3"), "1.2.3");
  assert.equal(stripLeadingV("1.2.3"), "1.2.3");
  assert.equal(stripLeadingV("vv1.2.3"), "v1.2.3");
});

test("compareSemver orders prereleases per SemVer 2.0.0", () => {
  assert.equal(compareSemver(parseSemver("1.0.0"), parseSemver("1.0.0")), 0);
  assert.equal(compareSemver(parseSemver("2.0.0"), parseSemver("1.9.9")), 1);
  assert.equal(compareSemver(parseSemver("1.0.0"), parseSemver("1.0.1")), -1);
  // prerelease < release
  assert.equal(compareSemver(parseSemver("1.0.0-alpha"), parseSemver("1.0.0")), -1);
  // numeric identifiers compare numerically, and numeric < alphanumeric
  assert.equal(compareSemver(parseSemver("1.0.0-alpha.1"), parseSemver("1.0.0-alpha")), 1);
  assert.equal(compareSemver(parseSemver("1.0.0-alpha.1"), parseSemver("1.0.0-alpha.2")), -1);
  assert.equal(compareSemver(parseSemver("1.0.0-alpha.10"), parseSemver("1.0.0-alpha.2")), 1);
  assert.equal(compareSemver(parseSemver("1.0.0-alpha.1"), parseSemver("1.0.0-alpha.beta")), -1);
  // longer prerelease set with equal prefix wins
  assert.equal(compareSemver(parseSemver("1.0.0-alpha.1.0"), parseSemver("1.0.0-alpha.1")), 1);
  // build metadata is ignored
  assert.equal(compareSemver(parseSemver("1.0.0+a"), parseSemver("1.0.0+b")), 0);
});

// ---------------------------------------------------------------------------
// Endpoint / release-page URL policies
// ---------------------------------------------------------------------------

test("validateUpdateEndpoint allows https and loopback http only", () => {
  assert.deepEqual(validateUpdateEndpoint(DEFAULT_UPDATE_ENDPOINT), { ok: true });
  assert.deepEqual(validateUpdateEndpoint("http://127.0.0.1:9000/updates.json"), { ok: true });
  assert.deepEqual(validateUpdateEndpoint("http://localhost/updates.json"), { ok: true });
  assert.equal(validateUpdateEndpoint("http://evil.example.com/latest").ok, false);
  assert.equal(validateUpdateEndpoint("ftp://example.com/latest").ok, false);
  assert.equal(validateUpdateEndpoint("https://user:pass@api.github.com/repos/a/b/releases/latest").ok, false);
  assert.equal(validateUpdateEndpoint("not a url").ok, false);
  assert.equal(validateUpdateEndpoint("").ok, false);
});

test("validateReleasePageUrl requires https without userinfo", () => {
  assert.deepEqual(validateReleasePageUrl("https://github.com/a/b/releases/v1.0.0"), { ok: true });
  assert.equal(validateReleasePageUrl("http://github.com/a/b").ok, false);
  assert.equal(validateReleasePageUrl("https://user@github.com/a/b").ok, false);
  assert.equal(validateReleasePageUrl("file:///etc/passwd").ok, false);
});

// ---------------------------------------------------------------------------
// GitHub Releases `latest` JSON parsing (shape verified against the API docs)
// ---------------------------------------------------------------------------

test("parseLatestReleaseJson type-checks the GitHub latest-release shape", () => {
  const good = parseLatestReleaseJson({
    url: "https://api.github.com/repos/a/b/releases/1",
    html_url: "https://github.com/a/b/releases/tag/v1.2.3",
    tag_name: "v1.2.3",
    name: "Release 1.2.3",
    draft: false,
    prerelease: false,
    assets: [],
  });
  assert.ok(good.ok);
  assert.deepEqual(good.release, {
    version: "1.2.3",
    htmlUrl: "https://github.com/a/b/releases/tag/v1.2.3",
  });

  assert.equal(parseLatestReleaseJson("not an object").ok, false);
  assert.equal(parseLatestReleaseJson([]).ok, false);
  assert.equal(parseLatestReleaseJson({}).ok, false);
  assert.equal(parseLatestReleaseJson({ tag_name: 5 }).ok, false);
  assert.equal(parseLatestReleaseJson({ tag_name: "garbage", html_url: "https://x.y/z", draft: false, prerelease: false }).ok, false);
  // drafts and prereleases are never offered as stable updates
  assert.equal(
    parseLatestReleaseJson({ tag_name: "v1.2.3", html_url: "https://x.y/z", draft: true, prerelease: false }).ok,
    false
  );
  assert.equal(
    parseLatestReleaseJson({ tag_name: "v1.2.3-rc.1", html_url: "https://x.y/z", draft: false, prerelease: true }).ok,
    false
  );
  assert.equal(
    parseLatestReleaseJson({ tag_name: "v1.2.3", html_url: "http://x.y/z", draft: false, prerelease: false }).ok,
    false
  );
});

// ---------------------------------------------------------------------------
// Bounded fetch with mock implementations
// ---------------------------------------------------------------------------

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const GOOD_LATEST = {
  tag_name: "v9.9.9",
  html_url: "https://github.com/a/b/releases/tag/v9.9.9",
  draft: false,
  prerelease: false,
};

test("fetchLatestRelease: newer/equal/older and failure modes with mock fetch", async () => {
  const good = await fetchLatestRelease(async () => jsonResponse(GOOD_LATEST), DEFAULT_UPDATE_ENDPOINT);
  assert.ok(good.ok);
  assert.equal(good.release.version, "9.9.9");

  // Non-OK status
  const http404 = await fetchLatestRelease(async () => jsonResponse({}, 404), DEFAULT_UPDATE_ENDPOINT);
  assert.deepEqual(http404, { ok: false, reason: "http-404" });

  // Malformed JSON
  const malformed = await fetchLatestRelease(
    async () => new Response("{not json", { status: 200 }),
    DEFAULT_UPDATE_ENDPOINT
  );
  assert.deepEqual(malformed, { ok: false, reason: "malformed-json" });

  // Oversized response (cap enforced mid-stream)
  const oversized = await fetchLatestRelease(
    async () => new Response("x".repeat(64), { status: 200 }),
    DEFAULT_UPDATE_ENDPOINT,
    { maxBytes: 8 }
  );
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reason, "response-too-large");

  // Oversized fallback path (no stream body reader)
  const oversizedText = await fetchLatestRelease(
    async () => ({ ok: true, status: 200, body: null, text: async () => "y".repeat(64) }),
    DEFAULT_UPDATE_ENDPOINT,
    { maxBytes: 8 }
  );
  assert.equal(oversizedText.ok, false);
  assert.equal(oversizedText.reason, "response-too-large");

  // Timeout: the fetch honors the abort signal
  const hanging = await fetchLatestRelease(
    (url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    DEFAULT_UPDATE_ENDPOINT,
    { timeoutMs: 15 }
  );
  assert.equal(hanging.ok, false);
  assert.equal(hanging.reason, "network-error-or-timeout");

  // Endpoint policy is enforced before any network call
  const badEndpoint = await fetchLatestRelease(async () => jsonResponse(GOOD_LATEST), "http://evil.example.com/latest");
  assert.deepEqual(badEndpoint, { ok: false, reason: "endpoint-http-non-loopback" });

  // Redirects are refused (fetch is invoked with redirect: "manual"): the
  // fixed configured endpoint is the whole contract; a redirect target is
  // NEVER fetched — same-host or cross-host alike.
  const redirectCalls = [];
  const redirectTargetFetched = (url) => {
    redirectCalls.push(url);
    return url === DEFAULT_UPDATE_ENDPOINT
      ? Promise.resolve({
          ok: false,
          status: 302,
          redirected: true,
          type: "basic",
          body: null,
          text: async () => "",
        })
      : Promise.reject(new Error(`redirect target fetched: ${url}`));
  };
  const sameHost = await fetchLatestRelease(redirectTargetFetched, DEFAULT_UPDATE_ENDPOINT);
  assert.deepEqual(sameHost, { ok: false, reason: "redirect-refused" });
  assert.deepEqual(redirectCalls, [DEFAULT_UPDATE_ENDPOINT]);
});

test("cross-host redirects are refused and never followed", async () => {
  const endpoint = "https://updates.example.com/releases/latest";
  const calls = [];
  const result = await fetchLatestRelease(
    (url, init) => {
      calls.push({ url, redirect: init?.redirect });
      return Promise.resolve({
        ok: false,
        status: 301,
        redirected: true,
        type: "basic",
        body: null,
        text: async () => "",
      });
    },
    endpoint
  );
  assert.deepEqual(result, { ok: false, reason: "redirect-refused" });
  // Exactly one call, to the configured endpoint, with redirect: "manual".
  assert.deepEqual(calls, [{ url: endpoint, redirect: "manual" }]);
});

test("opaqueredirect responses (synthesized manual redirects) are refused", async () => {
  const result = await fetchLatestRelease(
    async () => ({
      ok: false,
      status: 0,
      redirected: false,
      type: "opaqueredirect",
      body: null,
      text: async () => "",
    }),
    DEFAULT_UPDATE_ENDPOINT
  );
  assert.deepEqual(result, { ok: false, reason: "redirect-refused" });
});

test("MAX_RESPONSE_BYTES and timeout defaults are bounded", () => {
  assert.equal(MAX_RESPONSE_BYTES, 256 * 1024);
  assert.equal(MIN_CHECK_INTERVAL_MS, 24 * 60 * 60 * 1000);
  assert.equal(shouldRunAutomaticCheck(undefined, 1000).shouldCheck, true);
  assert.equal(shouldRunAutomaticCheck(0, MIN_CHECK_INTERVAL_MS - 1).shouldCheck, false);
  assert.equal(shouldRunAutomaticCheck(0, MIN_CHECK_INTERVAL_MS).shouldCheck, true);
});

// ---------------------------------------------------------------------------
// runUpdateCheck orchestration (consent gate, interval floor, notification)
// ---------------------------------------------------------------------------

function createMockVscodeForUpdate({ infoChoice = undefined } = {}) {
  const infoMessages = [];
  const warningMessages = [];
  const openedUrls = [];
  const api = {
    window: {
      showInformationMessage: async (message, ...items) => {
        infoMessages.push({ message, items });
        return infoChoice;
      },
      showWarningMessage: async (message) => {
        warningMessages.push(message);
        return undefined;
      },
    },
    env: {
      openExternal: async (uri) => {
        openedUrls.push(String(uri));
        return true;
      },
    },
    Uri: {
      parse: (value) => ({ scheme: "https", toString: () => value }),
    },
  };
  return { api, infoMessages, warningMessages, openedUrls };
}

function createMockGlobalState() {
  const store = new Map();
  return {
    get: (key, fallback) => (store.has(key) ? store.get(key) : fallback),
    update: async (key, value) => {
      store.set(key, value);
    },
    store,
  };
}

function baseDeps(overrides = {}) {
  const mock = createMockVscodeForUpdate();
  let fetchCalls = 0;
  return {
    mock,
    fetchCalls: () => fetchCalls,
    deps: {
      vscode: mock.api,
      enabled: false,
      endpoint: DEFAULT_UPDATE_ENDPOINT,
      currentVersion: "1.0.0",
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse(GOOD_LATEST);
      },
      now: () => 1_000_000,
      ...overrides,
    },
  };
}

test("consent gate: automatic checks require explicit opt-in; manual bypasses it", async () => {
  const { mock, fetchCalls, deps } = baseDeps();
  const skipped = await runUpdateCheck(deps);
  assert.deepEqual(skipped, { kind: "skipped", reason: "update-check-disabled" });
  assert.equal(fetchCalls(), 0);
  assert.equal(mock.infoMessages.length, 0);

  const manual = await runUpdateCheck({ ...deps, manual: true });
  assert.equal(manual.kind, "notification");
  assert.equal(fetchCalls(), 1);
});

test("interval floor: automatic checks honor the persisted last-attempt; manual bypasses", async () => {
  const globalState = createMockGlobalState();
  const now = 10_000_000;
  const { mock, fetchCalls, deps } = baseDeps({ enabled: true, now: () => now, intervalMs: 1000 });
  deps.globalState = globalState;

  await globalState.update(UPDATE_STATE_LAST_ATTEMPT_KEY, now - 500);
  const floored = await runUpdateCheck(deps);
  assert.deepEqual(floored, { kind: "skipped", reason: "interval-floor" });
  assert.equal(fetchCalls(), 0);

  const manual = await runUpdateCheck({ ...deps, manual: true });
  assert.equal(manual.kind, "notification");
  assert.equal(fetchCalls(), 1);
  assert.equal(globalState.store.get(UPDATE_STATE_LAST_ATTEMPT_KEY), now);

  // After the interval elapses, an automatic check proceeds.
  const later = await runUpdateCheck({ ...deps, now: () => now + 1001 });
  assert.equal(later.kind, "notification");
  assert.equal(fetchCalls(), 2);
  assert.equal(mock.infoMessages.length, 2);
});

test("attempt timestamp is recorded before the network call (failures respect the floor)", async () => {
  const globalState = createMockGlobalState();
  const { deps } = baseDeps({ enabled: true });
  deps.globalState = globalState;
  let networkCalls = 0;
  deps.fetchImpl = async () => {
    // The floor must already be armed when the network call starts.
    const armed = globalState.store.get(UPDATE_STATE_LAST_ATTEMPT_KEY) !== undefined;
    if (armed) {
      networkCalls += 1;
    }
    return jsonResponse({}, 500);
  };
  const outcome = await runUpdateCheck(deps);
  assert.equal(outcome.kind, "none");
  assert.equal(networkCalls, 1);
  assert.equal(globalState.store.get(UPDATE_STATE_LAST_ATTEMPT_KEY), 1_000_000);

  // The immediate automatic retry stays floored even though the fetch failed.
  const retry = await runUpdateCheck(deps);
  assert.deepEqual(retry, { kind: "skipped", reason: "interval-floor" });
  assert.equal(networkCalls, 1);
});

test("notification is information-only and never fires for equal/older releases", async () => {
  const { mock, deps } = baseDeps({ enabled: true });

  // Up-to-date: silent none.
  const equal = await runUpdateCheck({ ...deps, fetchImpl: async () => jsonResponse({ ...GOOD_LATEST, tag_name: "v1.0.0" }) });
  assert.deepEqual(equal, { kind: "none", reason: "up-to-date" });
  assert.equal(mock.infoMessages.length, 0);

  // Older: silent none.
  const older = await runUpdateCheck({ ...deps, fetchImpl: async () => jsonResponse({ ...GOOD_LATEST, tag_name: "v0.9.0" }) });
  assert.deepEqual(older, { kind: "none", reason: "up-to-date" });

  // Newer: information notification + explicit open action.
  const newer = await runUpdateCheck(deps);
  assert.equal(newer.kind, "notification");
  assert.equal(newer.version, "9.9.9");
  assert.equal(mock.infoMessages.length, 1);
  assert.match(mock.infoMessages[0].message, /v9\.9\.9 is available \(current v1\.0\.0\)/);
  assert.deepEqual(mock.infoMessages[0].items, ["Open Release Page"]);
  assert.equal(mock.openedUrls.length, 0, "nothing opens without the user's click");

  const clicked = createMockVscodeForUpdate({ infoChoice: "Open Release Page" });
  await runUpdateCheck({ ...deps, vscode: clicked.api });
  assert.deepEqual(clicked.openedUrls, ["https://github.com/a/b/releases/tag/v9.9.9"]);
});

test("rejecting notification host degrades to a resolved outcome (throws-nothing contract)", async () => {
  const rejectingApi = createMockVscodeForUpdate().api;
  rejectingApi.window.showInformationMessage = async () => {
    throw new Error("UI disposed");
  };
  const outcome = await runUpdateCheck({ ...baseDeps().deps, vscode: rejectingApi, manual: true });
  // The update WAS found; the display failure must not reject the command.
  assert.equal(outcome.kind, "notification");
  assert.equal(outcome.version, "9.9.9");
});

test("rejecting openExternal after user click also degrades (result still recorded)", async () => {
  const clicked = createMockVscodeForUpdate({ infoChoice: "Open Release Page" });
  clicked.api.env.openExternal = async () => {
    throw new Error("browser launch failed");
  };
  const outcome = await runUpdateCheck({ ...baseDeps().deps, vscode: clicked.api, manual: true });
  assert.equal(outcome.kind, "notification");
  assert.equal(outcome.version, "9.9.9");
  // The failure surfaced as a bounded warning (never a rejection).
  assert.equal(clicked.warningMessages.length, 1);
});

test("unknown current version, bad endpoint, and malformed responses fail safe", async () => {
  const { mock, deps, fetchCalls } = baseDeps({ enabled: true });

  const unknownVersion = await runUpdateCheck({ ...deps, currentVersion: "garbage" });
  assert.deepEqual(unknownVersion, { kind: "skipped", reason: "unknown-current-version" });
  assert.equal(fetchCalls(), 0);

  const badEndpoint = await runUpdateCheck({ ...deps, endpoint: "http://evil.example.com/latest" });
  assert.deepEqual(badEndpoint, { kind: "skipped", reason: "endpoint-http-non-loopback" });

  const malformed = await runUpdateCheck({
    ...deps,
    manual: true,
    fetchImpl: async () => new Response("[", { status: 200 }),
  });
  assert.deepEqual(malformed, { kind: "none", reason: "malformed-json" });
  assert.equal(mock.infoMessages.length, 0);

  // Malformed latest tag (from a compromised/misconfigured endpoint): no notification.
  const badTag = await runUpdateCheck({
    ...deps,
    manual: true,
    fetchImpl: async () => jsonResponse({ ...GOOD_LATEST, tag_name: "not-semver" }),
  });
  assert.equal(badTag.kind, "none");
  assert.equal(mock.infoMessages.length, 0);
});

test("manual command without openExternal degrades to a warning with the URL", async () => {
  const api = createMockVscodeForUpdate({ infoChoice: "Open Release Page" }).api;
  api.env = undefined; // no openExternal capability in this host
  const warnings = [];
  const originalWarn = api.window.showWarningMessage;
  api.window.showWarningMessage = async (message) => {
    warnings.push(message);
    return undefined;
  };
  void originalWarn;

  const outcome = await runUpdateCheck({
    ...baseDeps().deps,
    vscode: api,
    manual: true,
  });
  assert.equal(outcome.kind, "notification");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Release page: https:\/\/github\.com\/a\/b/);
});

// ---------------------------------------------------------------------------
// Extension wiring (activate → koality.checkForUpdates)
// ---------------------------------------------------------------------------

test("extension wiring: koality.checkForUpdates manual command notifies; default config never fetches", async () => {
  const infoMessages = [];
  const fetchCalls = [];
  let updateCheckEnabled = false;

  function createExtensionMockVscode() {
    const registeredCommands = new Map();
    const api = {
      window: {
        registerWebviewViewProvider: () => ({ dispose() {} }),
        registerTreeDataProvider: () => ({ dispose() {} }),
        createStatusBarItem: () => ({
          text: "",
          show() {},
          hide() {},
          dispose() {},
        }),
        showInformationMessage: async (message, ...items) => {
          infoMessages.push({ message, items });
          return undefined;
        },
        showWarningMessage: async (message) => {
          infoMessages.push({ message, items: [] });
          return undefined;
        },
        showQuickPick: async () => undefined,
      },
      commands: {
        registerCommand: (command, callback) => {
          registeredCommands.set(command, callback);
          return { dispose() {} };
        },
        executeCommand: async (command, ...args) => {
          const handler = registeredCommands.get(command);
          return handler ? handler(...args) : undefined;
        },
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, fallback) => {
            if (key === "updateCheckEnabled") {
              return updateCheckEnabled;
            }
            return fallback;
          },
          inspect: () => undefined,
        }),
      },
      env: {
        openExternal: async () => true,
      },
      Uri: {
        parse: (value) => ({ scheme: "https", toString: () => value }),
      },
      EventEmitter: class {
        event() {
          return { dispose() {} };
        }
        fire() {}
        dispose() {}
      },
      ThemeColor: class {
        constructor(id) {
          this.id = id;
        }
      },
      ThemeIcon: class {},
      TreeItem: class {},
      TreeItemCollapsibleState,
      StatusBarAlignment,
    };
    return { api, registeredCommands };
  }

  const mock = createExtensionMockVscode();
  try {
    const ext = await activate(
      { subscriptions: [] },
      mock.api,
      {
        enableSessionSync: false,
        enableSpokeDiscovery: false,
        ideVersion: "1.0.0",
        updateFetch: async (url) => {
          fetchCalls.push(url);
          return jsonResponse(GOOD_LATEST);
        },
      }
    );

    // Default config (opt-in off): no fetch, no notification, from activation
    // or from the manual command's gate (manual bypasses the gate itself but
    // the fetch still happens; here we assert the automatic path is inert).
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(fetchCalls.length, 0);
    assert.equal(
      infoMessages.some((m) => /available/.test(m.message)),
      false
    );

    // Flip the explicit opt-in; the manual command is the user action and
    // must notify with the bounded, information-only message.
    updateCheckEnabled = true;
    const outcome = await mock.api.commands.executeCommand("koality.checkForUpdates");
    assert.equal(outcome.kind, "notification");
    assert.equal(outcome.version, "9.9.9");
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0], DEFAULT_UPDATE_ENDPOINT);
    assert.ok(
      infoMessages.some(
        (m) =>
          /v9\.9\.9 is available \(current v1\.0\.0\)/.test(m.message) &&
          m.items.includes("Open Release Page")
      )
    );
    assert.equal(typeof ext.checkForUpdates, "function");
  } finally {
    await deactivate();
  }
});
