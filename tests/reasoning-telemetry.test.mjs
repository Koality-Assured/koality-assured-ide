import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { activate, deactivate } from "../extensions/koality-assured-core/src/extension.ts";
import {
  computeCacheMetering,
  computeMeteringSnapshot,
  describeReasoningControls,
  formatCostUsd,
  normalizeReasoningControls,
  parseReasoningSlashValue,
  resolveContextWindow,
  resolveModelPricing,
  roundCostUsdSixDecimals,
  THINKING_USAGE,
  EFFORT_USAGE,
} from "../extensions/koality-assured-core/src/telemetry/modelCatalog.ts";
import {
  formatLocalHud,
  isLoopbackHttpUrl,
  parseHardwareProfile,
  parseLocalModelsPayload,
  probeLocalEndpoint,
} from "../extensions/koality-assured-core/src/telemetry/localRuntimeHud.ts";
import {
  classifyProviderFailure,
  isDeferralRecoveryStopReason,
  parseSecondaryQuotaState,
  readSecondaryQuotaState,
  resolvePrimaryRepoRoot,
  resolveQuotaStatePath,
  withSecondaryQuotaState,
  MAX_QUOTA_STATE_BYTES,
  FRONTIER_FALLBACK_MODEL_LABEL,
} from "../extensions/koality-assured-core/src/telemetry/frontierDeferral.ts";
import {
  StatusBarAlignment,
  TreeItemCollapsibleState,
} from "../extensions/koality-assured-core/src/vscodeApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mockAgentPath = path.join(repoRoot, "tests", "fixtures", "mock-acp-agent.mjs");

const HARNESS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  busy_mode TEXT NOT NULL DEFAULT 'interrupt',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  message_order INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  provider_data TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_order ON messages(session_id, message_order);
`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FALLBACK_PATTERN = escapeRegExp(FRONTIER_FALLBACK_MODEL_LABEL);

function createMockVscode(options = {}) {
  const registeredWebviewViews = new Map();
  const registeredTreeProviders = new Map();
  const registeredCommands = new Map();
  const statusBarItems = [];
  const infoMessages = [];
  const isTrusted = options.isTrusted ?? true;

  class MockEventEmitter {
    #listeners = new Set();

    event = (listener) => {
      this.#listeners.add(listener);
      return {
        dispose: () => {
          this.#listeners.delete(listener);
        },
      };
    };

    fire(data) {
      for (const listener of this.#listeners) {
        listener(data);
      }
    }

    dispose() {
      this.#listeners.clear();
    }
  }

  class MockThemeColor {
    constructor(id) {
      this.id = id;
    }
  }

  class MockThemeIcon {
    constructor(id, color) {
      this.id = id;
      this.color = color;
    }
  }

  class MockTreeItem {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  }

  const workspaceStateStore = new Map();

  const api = {
    window: {
      registerWebviewViewProvider(viewId, provider) {
        registeredWebviewViews.set(viewId, provider);
        return {
          dispose: () => {
            registeredWebviewViews.delete(viewId);
          },
        };
      },
      registerTreeDataProvider(viewId, provider) {
        registeredTreeProviders.set(viewId, provider);
        return {
          dispose: () => {
            registeredTreeProviders.delete(viewId);
          },
        };
      },
      createStatusBarItem(alignment, priority) {
        const item = {
          alignment,
          priority,
          text: "",
          tooltip: undefined,
          command: undefined,
          color: undefined,
          backgroundColor: undefined,
          name: undefined,
          visible: false,
          disposed: false,
          show() {
            this.visible = true;
          },
          hide() {
            this.visible = false;
          },
          dispose() {
            this.disposed = true;
          },
        };
        statusBarItems.push(item);
        return item;
      },
      async showInformationMessage(message) {
        infoMessages.push(message);
        return undefined;
      },
      async showWarningMessage(message) {
        infoMessages.push(message);
        return undefined;
      },
      async showQuickPick(items) {
        return items[0];
      },
    },
    commands: {
      registerCommand(command, callback) {
        registeredCommands.set(command, callback);
        return {
          dispose: () => {
            registeredCommands.delete(command);
          },
        };
      },
      async executeCommand(command, ...args) {
        const handler = registeredCommands.get(command);
        if (handler) {
          return handler(...args);
        }
        return undefined;
      },
    },
    workspace: {
      isTrusted,
      getConfiguration() {
        return {
          get(_section, defaultValue) {
            return defaultValue;
          },
          inspect() {
            return undefined;
          },
        };
      },
    },
    EventEmitter: MockEventEmitter,
    ThemeColor: MockThemeColor,
    ThemeIcon: MockThemeIcon,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState,
    StatusBarAlignment,
  };

  const context = {
    subscriptions: [],
    workspaceState: {
      get(key, defaultValue) {
        return workspaceStateStore.has(key) ? workspaceStateStore.get(key) : defaultValue;
      },
      update(key, value) {
        workspaceStateStore.set(key, value);
        return Promise.resolve();
      },
    },
  };

  return {
    api,
    context,
    registeredWebviewViews,
    registeredCommands,
    statusBarItems,
    infoMessages,
    workspaceStateStore,
  };
}

function attachMockWebview(chatViewProvider) {
  const postedMessages = [];
  const waiters = new Set();
  let messageListener;
  const webviewView = {
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-webview://test",
      postMessage(msg) {
        postedMessages.push(msg);
        for (const waiter of waiters) {
          waiter(msg);
        }
        return true;
      },
      onDidReceiveMessage(listener) {
        messageListener = listener;
        return { dispose() {} };
      },
    },
  };

  chatViewProvider.resolveWebviewView(webviewView, {}, { isCancellationRequested: false });

  function waitForMessageFromIndex(predicate, startIndex, timeoutMs = 6000) {
    for (let index = startIndex; index < postedMessages.length; index += 1) {
      const candidate = postedMessages[index];
      if (predicate(candidate)) {
        return Promise.resolve(candidate);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(onMessage);
        reject(new Error(`Timed out waiting for webview postMessage after ${timeoutMs}ms`));
      }, timeoutMs);

      function onMessage(msg) {
        if (!predicate(msg)) {
          return;
        }
        clearTimeout(timer);
        waiters.delete(onMessage);
        resolve(msg);
      }

      waiters.add(onMessage);
    });
  }

  return {
    postedMessages,
    sendFromWebview(payload) {
      assert.equal(typeof messageListener, "function");
      messageListener(payload);
    },
    waitForMessage(predicate, timeoutMs = 6000) {
      return waitForMessageFromIndex(predicate, 0, timeoutMs);
    },
    waitForNewMessage(predicate, timeoutMs = 6000) {
      return waitForMessageFromIndex(predicate, postedMessages.length, timeoutMs);
    },
  };
}

function waitForSyncCondition(sessionSync, predicate, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sessionSync.off("change", onChange);
      reject(new Error(`Timed out waiting for SessionStoreSyncService update after ${timeoutMs}ms`));
    }, timeoutMs);

    function onChange(event) {
      if (!predicate(event)) {
        return;
      }
      clearTimeout(timer);
      sessionSync.off("change", onChange);
      resolve(event);
    }

    sessionSync.on("change", onChange);
  });
}

// ---------------------------------------------------------------------------
// Catalog-driven gauge + savings math
// ---------------------------------------------------------------------------

test("model catalog mirrors CLI context ceilings with the 128k degraded default", () => {
  assert.equal(resolveContextWindow("claude-sonnet-4-5", "anthropic"), 200_000);
  assert.equal(resolveContextWindow("claude-3-5-haiku", "claude"), 200_000);
  assert.equal(resolveContextWindow("qwen2.5-coder:14b", "local"), 32_768);
  assert.equal(resolveContextWindow("qwen-something", "anthropic"), 32_768);
  assert.equal(resolveContextWindow("gemini-2.5-flash", "gemini"), 1_000_000);
  assert.equal(resolveContextWindow("gpt-4", "openai"), 8_192);
  assert.equal(resolveContextWindow("gpt-3.5-turbo", "openai"), 16_385);
  assert.equal(resolveContextWindow("gpt-4o", "openai"), 128_000);
  assert.equal(resolveContextWindow("o1-mini", "openai"), 128_000);
  assert.equal(resolveContextWindow("o3", "openai"), 200_000);
  // Unknown model / provider degrades to the CLI default (model_catalog.go:98).
  assert.equal(resolveContextWindow("mystery-model", ""), 128_000);
});

test("pricing resolves published models and returns undefined (n/a) for unknown ones", () => {
  const sonnet = resolveModelPricing("claude-sonnet-4-5", "anthropic");
  assert.equal(sonnet.inputCostPerM, 3.0);
  assert.equal(sonnet.outputCostPerM, 15.0);
  assert.equal(sonnet.cachedInputCostPerM, 0.3);

  const haiku = resolveModelPricing("some-claude-haiku-v9", "anthropic");
  assert.equal(haiku.cachedInputCostPerM, 0.08);

  const local = resolveModelPricing("qwen2.5-coder:14b", "local");
  assert.equal(local.inputCostPerM, 0.0);
  assert.equal(local.outputCostPerM, 0.0);

  // Never fabricate a price for a fully unknown model.
  assert.equal(resolveModelPricing("mystery-model", "acme"), undefined);
});

test("cache metering computes hit ratio and dollar savings from cached vs input rates", () => {
  const sonnet = resolveModelPricing("claude-sonnet-4-5", "anthropic");
  const cache = computeCacheMetering(8_000, 10_000, sonnet);
  assert.equal(cache.hitRatio, 0.8);
  // 8000 x (3.00 - 0.30) / 1_000_000
  assert.ok(Math.abs(cache.savingsUsd - 0.0216) < 1e-9);
  assert.equal(formatCostUsd(cache.savingsUsd), "$0.0216");

  // Unknown cached tokens or unknown cached rate -> never fabricated.
  assert.deepEqual(computeCacheMetering(null, 10_000, sonnet), { hitRatio: null, savingsUsd: null });
  const gptTurbo = resolveModelPricing("gpt-4-turbo", "openai");
  assert.deepEqual(computeCacheMetering(5_000, 10_000, gptTurbo), { hitRatio: null, savingsUsd: null });
  assert.deepEqual(computeCacheMetering(5_000, 10_000, undefined), { hitRatio: null, savingsUsd: null });

  // Ratio is bounded at 100%.
  assert.equal(computeCacheMetering(12_000, 10_000, sonnet).hitRatio, 1);
});

test("cost math rounds to six decimals like the CLI before display formatting", () => {
  // Raw $0.0000495: the CLI's math.Round(cost*1e6)/1e6 (model_catalog.go:173-174)
  // lifts it to $0.00005, which formats as $0.0001; raw toFixed(4) collapsed
  // to $0.0000.
  const crafted = { contextWindow: 128_000, inputCostPerM: 49.5, outputCostPerM: 0, cachedInputCostPerM: 0 };
  const cache = computeCacheMetering(1, 1, crafted);
  assert.ok(Math.abs(cache.savingsUsd - 0.00005) < 1e-12);
  assert.equal(formatCostUsd(cache.savingsUsd), "$0.0001");

  // Boundary suite straddling the 4th decimal after 6-decimal rounding.
  const cases = [
    [0.0000495, "$0.0001"],
    [0.00004949, "$0.0000"],
    [0.00005, "$0.0001"],
    [0.00015, "$0.0001"],
    [0.000249499, "$0.0002"],
    [0.0002495, "$0.0003"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(formatCostUsd(roundCostUsdSixDecimals(raw)), expected, `raw ${raw}`);
  }
});

test("metering snapshot renders known-model cost and n/a for unknown models", () => {
  const known = computeMeteringSnapshot({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    inputTokens: 250,
    outputTokens: 80,
    cachedTokens: null,
    fallbackCeilingTokens: 128_000,
  });
  assert.equal(known.ceilingKnown, true);
  assert.equal(known.ceilingTokens, 200_000);
  // (250 x 3.00 + 80 x 15.00) / 1e6, rendered with the CLI's $%.4f format.
  assert.equal(known.costText, formatCostUsd((250 * 3.0 + 80 * 15.0) / 1_000_000));
  assert.equal(known.cacheHitText, "n/a");
  assert.equal(known.savingsText, "n/a");
  assert.match(known.tooltip, /claude-sonnet-4-5 \(anthropic\)/);
  assert.match(known.tooltip, /not reported by the current harness CLI/);

  const withCache = computeMeteringSnapshot({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    inputTokens: 10_000,
    outputTokens: 0,
    cachedTokens: 8_000,
  });
  assert.equal(withCache.cacheHitText, "80%");
  assert.equal(withCache.savingsText, "$0.0216");

  const unknown = computeMeteringSnapshot({
    provider: "",
    model: "mystery-model",
    inputTokens: 500,
    outputTokens: 100,
    fallbackCeilingTokens: 128_000,
  });
  assert.equal(unknown.costText, "n/a");
  assert.equal(unknown.cacheHitText, "n/a");
  assert.equal(unknown.savingsText, "n/a");
  assert.equal(unknown.ceilingKnown, false);
  assert.equal(unknown.ceilingTokens, 128_000);

  const local = computeMeteringSnapshot({
    provider: "local",
    model: "qwen2.5-coder:14b",
    inputTokens: 4_000,
    outputTokens: 800,
  });
  assert.equal(local.costText, "$0.0000");
});

// ---------------------------------------------------------------------------
// Reasoning controls (CLI ResolveThinking parity)
// ---------------------------------------------------------------------------

test("reasoning normalization mirrors the CLI ResolveThinking cases", () => {
  assert.deepEqual(normalizeReasoningControls({ thinkingBudget: 4096 }), {
    thinkingBudget: 4096,
    effort: "medium",
  });
  assert.deepEqual(normalizeReasoningControls({ effort: "high" }), {
    thinkingBudget: 16_384,
    effort: "high",
  });
  assert.deepEqual(normalizeReasoningControls({ effort: "low" }), {
    thinkingBudget: 2_048,
    effort: "low",
  });
  assert.deepEqual(normalizeReasoningControls({ thinkingBudget: 8192 }), {
    thinkingBudget: 8192,
    effort: "medium",
  });
  assert.deepEqual(normalizeReasoningControls({ effort: "off" }), { thinkingBudget: 0, effort: "" });
  assert.deepEqual(normalizeReasoningControls({ thinkingBudget: 0, effort: "" }), {
    thinkingBudget: 0,
    effort: "",
  });
  assert.deepEqual(normalizeReasoningControls({ effort: "invalid-effort" }), {
    thinkingBudget: 0,
    effort: "",
  });
  assert.deepEqual(normalizeReasoningControls({ effort: "ultra-high" }), {
    thinkingBudget: 0,
    effort: "",
  });
  assert.equal(describeReasoningControls({ thinkingBudget: 0, effort: "" }), "off");
  assert.equal(describeReasoningControls({ thinkingBudget: 8192, effort: "medium" }), "8192 tokens (medium)");
});

test("reasoning slider bounds clamp budgets into 1,024-32,768", () => {
  assert.deepEqual(normalizeReasoningControls({ thinkingBudget: 500 }), {
    thinkingBudget: 1_024,
    effort: "low",
  });
  assert.deepEqual(normalizeReasoningControls({ thinkingBudget: 40_000 }), {
    thinkingBudget: 32_768,
    effort: "high",
  });
  assert.deepEqual(normalizeReasoningControls({ thinkingBudget: -5 }), {
    thinkingBudget: 0,
    effort: "",
  });
});

test("slash command parsing mirrors the CLI /thinking and /effort semantics", () => {
  const set = (result) => {
    assert.equal(result.ok, true);
    assert.equal(result.action, "set");
    return result.state;
  };
  assert.deepEqual(set(parseReasoningSlashValue("thinking", "8192")), {
    thinkingBudget: 8192,
    effort: "medium",
  });
  assert.deepEqual(set(parseReasoningSlashValue("thinking", "off")), { thinkingBudget: 0, effort: "" });
  assert.deepEqual(set(parseReasoningSlashValue("thinking", "low")), {
    thinkingBudget: 2_048,
    effort: "low",
  });
  assert.deepEqual(set(parseReasoningSlashValue("thinking", "500")), {
    thinkingBudget: 1_024,
    effort: "low",
  });
  assert.deepEqual(set(parseReasoningSlashValue("thinking", "40000")), {
    thinkingBudget: 32_768,
    effort: "high",
  });
  assert.deepEqual(set(parseReasoningSlashValue("effort", "high")), {
    thinkingBudget: 16_384,
    effort: "high",
  });
  assert.deepEqual(set(parseReasoningSlashValue("effort", "off")), { thinkingBudget: 0, effort: "" });

  // Bare "/thinking" and "/effort" show the current value instead of changing it.
  assert.deepEqual(parseReasoningSlashValue("thinking", ""), { ok: true, action: "show" });
  assert.deepEqual(parseReasoningSlashValue("effort", ""), { ok: true, action: "show" });

  assert.deepEqual(parseReasoningSlashValue("thinking", "abc"), { ok: false, usage: THINKING_USAGE });
  assert.deepEqual(parseReasoningSlashValue("effort", "ultra"), { ok: false, usage: EFFORT_USAGE });
});

// ---------------------------------------------------------------------------
// Local LLM HUD
// ---------------------------------------------------------------------------

test("loopback guard refuses non-loopback probe targets without any network call", async () => {
  assert.equal(isLoopbackHttpUrl("http://127.0.0.1:11434/v1/models"), true);
  assert.equal(isLoopbackHttpUrl("http://localhost:8080/v1/models"), true);
  assert.equal(isLoopbackHttpUrl("http://[::1]:11434/v1/models"), true);
  // The whole 127.0.0.0/8 block counts as loopback.
  assert.equal(isLoopbackHttpUrl("http://127.64.2.9:8080/v1/models"), true);
  assert.equal(isLoopbackHttpUrl("http://128.0.0.1:8080/v1/models"), false);
  assert.equal(isLoopbackHttpUrl("https://example.com/v1/models"), false);
  assert.equal(isLoopbackHttpUrl("http://192.168.1.10:11434/v1/models"), false);
  assert.equal(isLoopbackHttpUrl("not a url"), false);

  let fetchCalls = 0;
  const result = await probeLocalEndpoint(
    () => {
      fetchCalls += 1;
      throw new Error("must not be called");
    },
    { target: { label: "bad", url: "http://10.0.0.5:11434/v1/models" } }
  );
  assert.equal(fetchCalls, 0);
  assert.equal(result.status, "offline");
  assert.match(result.errorSummary ?? "", /non-loopback/);
});

test("probes refuse redirects without following them off loopback", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, redirect: init?.redirect });
    if (url === "http://127.0.0.1:11434/v1/models") {
      // Loopback endpoint redirecting off-box.
      return { ok: false, status: 302, headers: { get: () => "http://10.0.0.9:9/v1/models" } };
    }
    throw new Error("non-loopback request must never be sent");
  };
  const result = await probeLocalEndpoint(fetchImpl, {
    target: { label: "Ollama", url: "http://127.0.0.1:11434/v1/models" },
  });
  assert.equal(result.status, "offline");
  assert.match(result.errorSummary ?? "", /redirect refused/);
  assert.deepEqual(result.models, []);
  // Only the initial loopback request happened; the redirect target was
  // never fetched, and the request pinned redirect: "manual".
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:11434/v1/models");
  assert.equal(requests[0].redirect, "manual");
});

test("probeLocalEndpoint parses dual-shape model payloads with a bounded list", async () => {
  const openAiShaped = JSON.stringify({
    data: Array.from({ length: 100 }, (_, i) => ({ id: `model-${i}` })),
  });
  const result = await probeLocalEndpoint(
    async () => ({ ok: true, status: 200, text: async () => openAiShaped }),
    { target: { label: "Ollama", url: "http://127.0.0.1:11434/v1/models" } }
  );
  assert.equal(result.status, "online");
  assert.equal(result.models.length, 64);
  assert.equal(result.modelsTruncated, true);

  const ollamaShaped = await probeLocalEndpoint(
    async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ models: [{ name: "smollm2:360m" }] }) }),
    { target: { label: "Ollama", url: "http://127.0.0.1:11434/v1/models" } }
  );
  assert.deepEqual(ollamaShaped.models, ["smollm2:360m"]);
  assert.equal(ollamaShaped.modelsTruncated, false);
});

test("probeLocalEndpoint surfaces bounded offline reasons for HTTP errors and timeouts", async () => {
  const httpError = await probeLocalEndpoint(
    async () => ({ ok: false, status: 503, text: async () => "server error" }),
    { target: { label: "llama-server", url: "http://127.0.0.1:8080/v1/models" } }
  );
  assert.equal(httpError.status, "offline");
  assert.equal(httpError.errorSummary, "HTTP 503");
  assert.deepEqual(httpError.models, []);

  const timeout = await probeLocalEndpoint(
    () => new Promise(() => {}),
    { target: { label: "Ollama", url: "http://127.0.0.1:11434/v1/models" }, timeoutMs: 40 }
  );
  assert.equal(timeout.status, "offline");
  assert.match(timeout.errorSummary ?? "", /timed out after 40ms/);

  const unreachable = await probeLocalEndpoint(
    async () => {
      throw new Error("ECONNREFUSED with body content that must not leak");
    },
    { target: { label: "Ollama", url: "http://127.0.0.1:11434/v1/models" } }
  );
  assert.equal(unreachable.status, "offline");
  assert.equal(unreachable.errorSummary, "unreachable");
});

test("parseLocalModelsPayload bounds oversized bodies and tolerates garbage", () => {
  const garbage = parseLocalModelsPayload("<html>not json</html>");
  assert.deepEqual(garbage.models, []);

  const oversized = parseLocalModelsPayload(
    `${JSON.stringify({ data: [{ id: "a" }] })}${" ".repeat(300_000)}`
  );
  assert.equal(oversized.truncated, true);

  assert.deepEqual(parseLocalModelsPayload(JSON.stringify({ data: [{ id: "m1" }, { name: "m2" }, "junk"] })).models, [
    "m1",
    "m2",
  ]);
});

test("hardware profile parsing and HUD rendering use CLI-declared labels only", () => {
  const profile = parseHardwareProfile({
    action: "onboarding",
    hardware: {
      tier: "Tier B",
      tier_description: "Standard GPU Workstation (10-12 GB VRAM)",
      gpu_name: "NVIDIA GeForce RTX 3060",
      vram_gb: 12,
      system_one_models: [
        { name: "laya-modernbert-large", role: "System 1 non-autoregressive decision engine (421M, ~15-35ms)" },
        { name: "smollm2:360m", role: "FSM grammar-constrained fast triage SLM (360M, ~30-50ms)" },
      ],
    },
  });
  assert.equal(profile.tier, "Tier B");
  assert.equal(profile.systemOneModels.length, 2);

  const hud = formatLocalHud(
    [
      {
        label: "Ollama",
        url: "http://127.0.0.1:11434/v1/models",
        status: "online",
        models: ["qwen2.5-coder:14b", "smollm2:360m"],
        modelsTruncated: false,
      },
      {
        label: "llama-server",
        url: "http://127.0.0.1:8080/v1/models",
        status: "offline",
        models: [],
        modelsTruncated: false,
        errorSummary: "timed out after 2000ms",
      },
    ],
    profile
  );
  assert.match(hud, /Ollama http:\/\/127\.0\.0\.1:11434\/v1\/models: ONLINE \(2 model\(s\)\)/);
  assert.match(hud, /llama-server http:\/\/127\.0\.0\.1:8080\/v1\/models: OFFLINE \(timed out after 2000ms\)/);
  assert.match(hud, /Hardware tier: Tier B - Standard GPU Workstation \(10-12 GB VRAM\); GPU: NVIDIA GeForce RTX 3060/);
  assert.match(hud, /System 1 sub-50ms triage candidates \(declared by harness, not measured\)/);
  assert.match(hud, /smollm2:360m \(FSM grammar-constrained fast triage SLM \(360M, ~30-50ms\)\)/);
  assert.match(hud, /Loaded triage candidates: smollm2:360m \[declared sub-50ms\]/);
  // No measured-latency fabrication: HUD never claims a measured ms value.
  assert.doesNotMatch(hud, /measured: \d+ms/);
});

test("HUD degrades honestly when the harness CLI is unavailable", () => {
  const hud = formatLocalHud([
    {
      label: "Ollama",
      url: "http://127.0.0.1:11434/v1/models",
      status: "offline",
      models: [],
      modelsTruncated: false,
      errorSummary: "unreachable",
    },
  ]);
  assert.match(hud, /OFFLINE \(unreachable\)/);
  assert.doesNotMatch(hud, /Hardware tier:/);
  assert.doesNotMatch(hud, /System 1/);
});

// ---------------------------------------------------------------------------
// Provider failure vs deferral classification (honest, quota-gated)
// ---------------------------------------------------------------------------

test("generic provider failures never claim deferral or a fallback target", () => {
  // Over ACP, 401/500-shaped failures look identical to a 429: the CLI
  // collapses every ProviderError to -32000 "provider request failed"
  // (acp.go:414-419). The classification must therefore stay generic.
  for (const detail of [
    "Koality Harness prompt failed: ACP RPC error -32000: provider request failed",
  ]) {
    const state = classifyProviderFailure(detail);
    assert.equal(state.kind, "generic_failure");
    assert.match(state.notice ?? "", /no deferral or fallback claim is made/);
    assert.doesNotMatch(state.notice ?? "", new RegExp(FALLBACK_PATTERN));
    assert.doesNotMatch(state.notice ?? "", /circuit breaker fallback/i);
    assert.doesNotMatch(state.notice ?? "", /429/);
  }

  assert.deepEqual(classifyProviderFailure("Koality Harness ACP unavailable: spawn failed"), {
    kind: "other",
  });

  assert.equal(isDeferralRecoveryStopReason("end_turn"), true);
  assert.equal(isDeferralRecoveryStopReason("cancelled"), false);
  assert.equal(isDeferralRecoveryStopReason("max_tokens"), false);
});

test("only the CLI quota state file upgrades a failure to the deferral badge", () => {
  const generic = classifyProviderFailure(
    "Koality Harness prompt failed: ACP RPC error -32000: provider request failed"
  );
  // No quota signal / not exhausted: stays generic.
  assert.equal(withSecondaryQuotaState(generic, null).kind, "generic_failure");
  assert.equal(
    withSecondaryQuotaState(generic, { exhausted: false, remainingSec: 0 }).kind,
    "generic_failure"
  );

  // Quota-confirmed lockout: deferral badge with the CLI fallback target.
  const deferred = withSecondaryQuotaState(generic, { exhausted: true, remainingSec: 600 });
  assert.equal(deferred.kind, "quota_deferred");
  assert.match(deferred.notice ?? "", new RegExp(FALLBACK_PATTERN));
  assert.match(deferred.notice ?? "", /resets in 10m/);
  assert.match(deferred.notice ?? "", /scratch\/quota_state\.json/);
  assert.match(deferred.notice ?? "", /harness deferral/);
  // The generic badge is not shown alongside the deferral badge.
  assert.doesNotMatch(deferred.notice ?? "", /no deferral or fallback claim/);

  // Non-provider failures never upgrade.
  assert.equal(withSecondaryQuotaState({ kind: "other" }, { exhausted: true, remainingSec: 600 }).kind, "other");
});

test("quota state parsing mirrors the CLI checkSecondaryAvailability semantics", () => {
  const now = 1_000;
  assert.deepEqual(
    parseSecondaryQuotaState(JSON.stringify({ exhausted: true, reset_at: 1_300 }), now),
    { exhausted: true, remainingSec: 300 }
  );
  // Elapsed lockout reads as available (the CLI clears it lazily).
  assert.deepEqual(
    parseSecondaryQuotaState(JSON.stringify({ exhausted: true, reset_at: 900 }), now),
    { exhausted: false, remainingSec: 0 }
  );
  assert.deepEqual(parseSecondaryQuotaState(JSON.stringify({ exhausted: false }), now), {
    exhausted: false,
    remainingSec: 0,
  });
  assert.deepEqual(parseSecondaryQuotaState(JSON.stringify({ exhausted: true }), now), {
    exhausted: false,
    remainingSec: 0,
  });
  assert.equal(parseSecondaryQuotaState("garbage", now), null);
  assert.equal(parseSecondaryQuotaState("x".repeat(MAX_QUOTA_STATE_BYTES + 1), now), null);
});

test("subsecond now uses the CLI's integer-second arithmetic, never Math.round", () => {
  // deferral.go:179-186: now := float64(time.Now().Unix()) (integer seconds);
  // remaining := int(reset_at - now) truncates. With reset_at=1001 and a
  // fractional now of 1000.6 the CLI reports ~1 second left and stays
  // exhausted; Math.round(1001 - 1000.6) = 0 would clear the badge early.
  assert.deepEqual(
    parseSecondaryQuotaState(JSON.stringify({ exhausted: true, reset_at: 1001 }), 1000.6),
    { exhausted: true, remainingSec: 1 }
  );
  assert.deepEqual(
    parseSecondaryQuotaState(JSON.stringify({ exhausted: true, reset_at: 1000 }), 999.6),
    { exhausted: true, remainingSec: 1 }
  );
  // reset_at reached under integer seconds -> available, matching the CLI.
  assert.deepEqual(
    parseSecondaryQuotaState(JSON.stringify({ exhausted: true, reset_at: 1000 }), 1000.6),
    { exhausted: false, remainingSec: 0 }
  );
});

test("quota state path is contained in the workspace root", () => {
  const root = path.resolve("some-root");
  const quotaPath = resolveQuotaStatePath("some-root");
  assert.ok(quotaPath);
  assert.equal(quotaPath, path.join(root, "scratch", "quota_state.json"));
  assert.equal(path.relative(root, quotaPath).startsWith(".."), false);
  assert.equal(resolveQuotaStatePath("  "), undefined);
});

test("quota state read finds active lockouts and degrades with reasons on real files", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const root = mkdtempSync(path.join(os.tmpdir(), "koality-quota-read-"));
  t.after(async () => {
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, "scratch"), { recursive: true });
  const nowSec = 5_000;
  const quotaPath = path.join(root, "scratch", "quota_state.json");

  writeFileSync(quotaPath, JSON.stringify({ exhausted: true, reset_at: nowSec + 600 }), "utf8");
  const found = await readSecondaryQuotaState(root, {
    nowSec,
    resolvePrimaryRoot: async () => root,
  });
  assert.deepEqual(found.state, { exhausted: true, remainingSec: 600 });
  assert.equal(found.rootSource, "primary-repo-root");

  // git unavailable -> workspace-root fallback, equally contained.
  const fallback = await readSecondaryQuotaState(root, {
    nowSec,
    resolvePrimaryRoot: async () => undefined,
  });
  assert.equal(fallback.rootSource, "workspace-root-fallback");
  assert.deepEqual(fallback.state, { exhausted: true, remainingSec: 600 });

  rmSync(quotaPath);
  const absent = await readSecondaryQuotaState(root, {
    nowSec,
    resolvePrimaryRoot: async () => root,
  });
  assert.equal(absent.state, null);
  assert.match(absent.degradeReason ?? "", /not found/);

  writeFileSync(quotaPath, "garbage", "utf8");
  const garbage = await readSecondaryQuotaState(root, {
    nowSec,
    resolvePrimaryRoot: async () => root,
  });
  assert.equal(garbage.state, null);
  assert.match(garbage.degradeReason ?? "", /not parseable/);
});

test("quota state read is byte-bounded: oversized files are refused with one capped read", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const root = mkdtempSync(path.join(os.tmpdir(), "koality-quota-cap-"));
  t.after(async () => {
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, "scratch"), { recursive: true });
  const quotaPath = path.join(root, "scratch", "quota_state.json");
  const nowSec = 5_000;
  const options = { nowSec, resolvePrimaryRoot: async () => root };

  // 16 MiB file: the reader opens with a fixed 4,096-byte buffer and refuses
  // when the first read fills the cap; the truncated content is never parsed.
  writeFileSync(quotaPath, Buffer.alloc(16 * 1024 * 1024, 0x61));
  const allocations = [];
  const originalAlloc = Buffer.alloc;
  Buffer.alloc = function patchedAlloc(size, ...rest) {
    allocations.push(size);
    return originalAlloc.call(Buffer, size, ...rest);
  };
  try {
    const big = await readSecondaryQuotaState(root, options);
    assert.equal(big.state, null);
    assert.match(big.degradeReason ?? "", /fills the bounded read cap/);
  } finally {
    Buffer.alloc = originalAlloc;
  }
  assert.ok(allocations.length >= 1, "expected at least one allocation during the read");
  assert.ok(
    allocations.every((size) => size <= MAX_QUOTA_STATE_BYTES),
    `read must allocate a fixed bounded buffer (saw ${allocations.join(",")})`
  );

  // Multibyte payload just over 4096 BYTES but far under 4096 code units:
  // the cap is bytes, not JS string length.
  const overBytesNote = "é".repeat(2035); // 4,070 bytes
  const overText = JSON.stringify({ note: overBytesNote, exhausted: true, reset_at: 96_000 });
  assert.equal(Buffer.byteLength(overText, "utf8") > MAX_QUOTA_STATE_BYTES, true);
  assert.equal(overText.length < MAX_QUOTA_STATE_BYTES, true);
  writeFileSync(quotaPath, overText, "utf8");
  const over = await readSecondaryQuotaState(root, options);
  assert.equal(over.state, null);
  assert.match(over.degradeReason ?? "", /fills the bounded read cap/);

  // Just under the cap: parses fine.
  const underNote = "é".repeat(1_900); // 3,800 bytes
  const underText = JSON.stringify({ note: underNote, exhausted: true, reset_at: 96_000 });
  assert.equal(Buffer.byteLength(underText, "utf8") <= MAX_QUOTA_STATE_BYTES, true);
  writeFileSync(quotaPath, underText, "utf8");
  const under = await readSecondaryQuotaState(root, options);
  assert.deepEqual(under.state, { exhausted: true, remainingSec: 91_000 });

  // Exactly the cap: fills the buffer -> refused, per the never-parse rule.
  let exactNote = "";
  let exactText = "";
  for (let chars = 1; chars < 4_096; chars += 1) {
    exactText = JSON.stringify({ note: "a".repeat(chars), exhausted: true, reset_at: 96_000 });
    if (Buffer.byteLength(exactText, "utf8") === MAX_QUOTA_STATE_BYTES) {
      exactNote = "a".repeat(chars);
      break;
    }
  }
  assert.equal(Buffer.byteLength(exactText, "utf8"), MAX_QUOTA_STATE_BYTES);
  assert.ok(exactNote.length > 0);
  writeFileSync(quotaPath, exactText, "utf8");
  const exact = await readSecondaryQuotaState(root, options);
  assert.equal(exact.state, null);
  assert.match(exact.degradeReason ?? "", /fills the bounded read cap/);
});

test("junctioned scratch cannot redirect the quota-state read outside the root", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, statSync } =
    await import("node:fs");
  const os = await import("node:os");
  const root = mkdtempSync(path.join(os.tmpdir(), "koality-junction-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "koality-junction-out-"));
  t.after(async () => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  mkdirSync(path.join(outside, "scratch"), { recursive: true });
  const sentinelPath = path.join(outside, "scratch", "quota_state.json");
  const sentinel = JSON.stringify({ exhausted: true, reset_at: 9_999_999 });
  writeFileSync(sentinelPath, sentinel, "utf8");
  const sentinelBefore = statSync(sentinelPath);

  symlinkSync(path.join(outside, "scratch"), path.join(root, "scratch"), "junction");
  const options = { nowSec: 5_000, resolvePrimaryRoot: async () => root };

  // Outside file visible through the junction: physical containment refuses.
  const through = await readSecondaryQuotaState(root, options);
  assert.equal(through.state, null);
  assert.match(through.degradeReason ?? "", /outside the resolved root/);

  // Sentinel untouched: the outside file was never consumed or modified.
  assert.equal(readFileSync(sentinelPath, "utf8"), sentinel);
  const sentinelAfter = statSync(sentinelPath);
  assert.equal(sentinelAfter.mtimeMs, sentinelBefore.mtimeMs);
  assert.equal(sentinelAfter.size, sentinelBefore.size);

  // Outside file removed: the junction ancestor itself is a reparse point.
  rmSync(sentinelPath);
  const dangling = await readSecondaryQuotaState(root, options);
  assert.equal(dangling.state, null);
  assert.match(dangling.degradeReason ?? "", /reparse point/);
});

test("check/use race: scratch swapped to an outside junction between validation and open is refused", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, statSync } =
    await import("node:fs");
  const os = await import("node:os");
  const root = mkdtempSync(path.join(os.tmpdir(), "koality-race-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "koality-race-out-"));
  t.after(async () => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // A contained, harmless state file (no active lockout).
  mkdirSync(path.join(root, "scratch"), { recursive: true });
  writeFileSync(
    path.join(root, "scratch", "quota_state.json"),
    JSON.stringify({ exhausted: false }),
    "utf8"
  );
  // Outside sentinel carrying an ACTIVE lockout: if the raced read happened,
  // the old validate-then-open-then-read code would have surfaced it.
  mkdirSync(path.join(outside, "scratch"), { recursive: true });
  const sentinelPath = path.join(outside, "scratch", "quota_state.json");
  const sentinel = JSON.stringify({ exhausted: true, reset_at: 9_999_999 });
  writeFileSync(sentinelPath, sentinel, "utf8");
  const sentinelBefore = statSync(sentinelPath);

  // Observe handle activity through the reader's openImpl seam: the refused
  // path must open + close the handle (metadata only) and NEVER read content
  // into a buffer.
  const { open: realOpen } = await import("node:fs/promises");
  const reads = [];
  const closes = [];
  const opens = [];
  const openImpl = async (filePath) => {
    opens.push(filePath);
    const handle = await realOpen(filePath, "r");
    const boundRead = handle.read.bind(handle);
    const boundClose = handle.close.bind(handle);
    handle.read = (buffer, offset, length, position) => {
      reads.push({ length, position });
      return boundRead(buffer, offset, length, position);
    };
    handle.close = () => {
      closes.push(handle.fd);
      return boundClose();
    };
    return handle;
  };
  const quotaPath = path.join(root, "scratch", "quota_state.json");

  const result = await readSecondaryQuotaState(root, {
    nowSec: 5_000,
    resolvePrimaryRoot: async () => root,
    openImpl,
    preOpen: () => {
      // Deterministically reproduce the race: replace scratch with an
      // outside junction exactly between validation and open.
      rmSync(path.join(root, "scratch"), { recursive: true, force: true });
      symlinkSync(path.join(outside, "scratch"), path.join(root, "scratch"), "junction");
    },
  });

  assert.equal(result.state, null);
  assert.match(
    result.degradeReason ?? "",
    /reparse point|outside the resolved root/
  );
  // Exactly one open, of the (now-junctioned) quota-state path.
  assert.deepEqual(opens, [quotaPath]);
  // Outside bytes never entered a buffer: zero content reads on the fd.
  assert.deepEqual(reads, []);
  // The refused handle was closed exactly once (metadata-only access).
  assert.equal(closes.length, 1);
  // The outside sentinel was untouched.
  assert.equal(readFileSync(sentinelPath, "utf8"), sentinel);
  const sentinelAfter = statSync(sentinelPath);
  assert.equal(sentinelAfter.mtimeMs, sentinelBefore.mtimeMs);
  assert.equal(sentinelAfter.size, sentinelBefore.size);

  // Regression through the SAME instrumented reader: with the junction
  // cleaned up, the contained state still parses normally (one bounded read,
  // one close).
  rmSync(path.join(root, "scratch"), { recursive: true, force: true });
  mkdirSync(path.join(root, "scratch"), { recursive: true });
  writeFileSync(
    path.join(root, "scratch", "quota_state.json"),
    JSON.stringify({ exhausted: true, reset_at: 9_000 }),
    "utf8"
  );
  const normal = await readSecondaryQuotaState(root, {
    nowSec: 5_000,
    resolvePrimaryRoot: async () => root,
    openImpl,
  });
  assert.deepEqual(normal.state, { exhausted: true, remainingSec: 4_000 });
  assert.equal(reads.length, 1);
  assert.ok(reads[0].length <= 4_096);
  assert.equal(closes.length, 2);
});

test("primary root resolution mirrors GetPrimaryRepoRoot fast path and git probe", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const primary = mkdtempSync(path.join(os.tmpdir(), "koality-primary-"));
  const noGitRoot = mkdtempSync(path.join(os.tmpdir(), "koality-nogit-"));
  t.after(async () => {
    rmSync(primary, { recursive: true, force: true });
    rmSync(noGitRoot, { recursive: true, force: true });
  });

  // Fast path (status.go:49-53): a .git directory means this checkout IS the
  // primary repo; git is never invoked.
  mkdirSync(path.join(primary, ".git"));
  let execCalls = 0;
  const fastPath = await resolvePrimaryRepoRoot(primary, {
    execFileImpl: async () => {
      execCalls += 1;
      return { stdout: "" };
    },
  });
  assert.equal(fastPath.primaryRoot, path.resolve(primary));
  assert.equal(fastPath.source, "git-entry-fast-path");
  assert.equal(execCalls, 0);

  // Absolute common dir printed from a linked worktree (status.go:73-81).
  const absolute = await resolvePrimaryRepoRoot(noGitRoot, {
    execFileImpl: async () => ({ stdout: `${path.join(primary, ".git")}\n` }),
  });
  assert.equal(absolute.primaryRoot, path.resolve(primary));
  assert.equal(absolute.source, "git-common-dir");

  // Relative ".git" printed from the primary checkout itself.
  const relative = await resolvePrimaryRepoRoot(noGitRoot, {
    execFileImpl: async () => ({ stdout: ".git\n" }),
  });
  assert.equal(relative.primaryRoot, path.resolve(noGitRoot));
  assert.equal(relative.source, "git-common-dir");

  // Unusable output or failing git degrades to undefined (caller falls back).
  assert.equal(
    await resolvePrimaryRepoRoot(noGitRoot, {
      execFileImpl: async () => ({ stdout: "refs/heads/main" }),
    }),
    undefined
  );
  assert.equal(
    await resolvePrimaryRepoRoot(noGitRoot, {
      execFileImpl: async () => {
        throw new Error("git failed");
      },
    }),
    undefined
  );
  assert.equal(
    await resolvePrimaryRepoRoot(noGitRoot, {
      execFileImpl: async () => ({ stdout: "line1\nline2" }),
    }),
    undefined
  );

  // git binary absent -> undefined.
  assert.equal(
    await resolvePrimaryRepoRoot(noGitRoot, {
      gitBinaryPath: "definitely-not-a-real-git-binary-xyz",
    }),
    undefined
  );
});

test("linked-worktree session reads quota state from the CLI's primary root", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
  } catch {
    t.skip("git is unavailable; primary-root fixture cannot run");
    return;
  }
  const base = mkdtempSync(path.join(os.tmpdir(), "koality-worktree-"));
  t.after(async () => {
    rmSync(base, { recursive: true, force: true });
  });
  const primary = path.join(base, "primary");
  const worktree = path.join(base, "wt");
  mkdirSync(primary, { recursive: true });
  const run = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });
  run(["init"], primary);
  run(["-c", "user.name=koality-test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "init"], primary);
  run(["worktree", "add", "-b", "quota-fix-branch", worktree], primary);

  const nowSec = Math.floor(Date.now() / 1000);
  mkdirSync(path.join(primary, "scratch"), { recursive: true });
  writeFileSync(
    path.join(primary, "scratch", "quota_state.json"),
    JSON.stringify({ exhausted: true, reset_at: nowSec + 600 }),
    "utf8"
  );

  // The CLI resolves the primary root; the IDE must too.
  const resolution = await resolvePrimaryRepoRoot(worktree);
  assert.ok(resolution);
  assert.equal(path.resolve(resolution.primaryRoot), path.resolve(primary));

  const viaWorktree = await readSecondaryQuotaState(worktree, { nowSec });
  assert.equal(viaWorktree.rootSource, "primary-repo-root");
  assert.deepEqual(viaWorktree.state, { exhausted: true, remainingSec: 600 });

  // The naive workspace-root lookup (the pre-fix behavior) misses the state:
  // the worktree itself has no scratch/quota_state.json.
  const naive = await readSecondaryQuotaState(worktree, {
    nowSec,
    resolvePrimaryRoot: async () => undefined,
  });
  assert.equal(naive.rootSource, "workspace-root-fallback");
  assert.equal(naive.state, null);
});

test("git-absent fallback reads quota state from the contained workspace root", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const root = mkdtempSync(path.join(os.tmpdir(), "koality-fallback-"));
  t.after(async () => {
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(path.join(root, "scratch"), { recursive: true });
  const nowSec = 5_000;
  writeFileSync(
    path.join(root, "scratch", "quota_state.json"),
    JSON.stringify({ exhausted: true, reset_at: nowSec + 600 }),
    "utf8"
  );
  const result = await readSecondaryQuotaState(root, {
    nowSec,
    gitBinaryPath: "definitely-not-a-real-git-binary-xyz",
  });
  assert.equal(result.rootSource, "workspace-root-fallback");
  assert.deepEqual(result.state, { exhausted: true, remainingSec: 600 });
});

// ---------------------------------------------------------------------------
// Integration: control row -> workspaceState -> session/new payload -> agent echo
// ---------------------------------------------------------------------------

test("chat control row updates reasoning state, persists it, and changes the session/new payload", async (t) => {
  const mock = createMockVscode();
  let ext;
  t.after(async () => {
    await deactivate();
  });

  ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
  });
  const webview = attachMockWebview(ext.chatViewProvider);

  // Seeded from persisted state (default off) and rendered into the control row.
  assert.deepEqual(ext.getReasoningControls(), { thinkingBudget: 0, effort: "" });
  assert.match(ext.chatViewProvider.renderHtml({ nonce: "n1" }), /id="thinking-slider"/);
  assert.match(ext.chatViewProvider.renderHtml({ nonce: "n1" }), /id="effort-select"/);

  // Slider drag -> budget 8192 with CLI-derived effort.
  webview.sendFromWebview({ type: "reasoningChange", source: "budget", value: 8192 });
  assert.deepEqual(ext.getReasoningControls(), { thinkingBudget: 8192, effort: "medium" });
  const stateMessage = await webview.waitForMessage(
    (msg) => msg.type === "reasoningState" && msg.thinkingBudget === 8192
  );
  assert.equal(stateMessage.effort, "medium");
  assert.equal(stateMessage.description, "8192 tokens (medium)");
  assert.deepEqual(mock.workspaceStateStore.get("koality.reasoningControls"), {
    thinkingBudget: 8192,
    effort: "medium",
  });

  // Effort selector -> high preset budget.
  webview.sendFromWebview({ type: "reasoningChange", source: "effort", value: "high" });
  assert.deepEqual(ext.getReasoningControls(), { thinkingBudget: 16_384, effort: "high" });

  // Slash command parity.
  webview.sendFromWebview({ type: "reasoningCommand", text: "/effort low" });
  assert.deepEqual(ext.getReasoningControls(), { thinkingBudget: 2_048, effort: "low" });
  webview.sendFromWebview({ type: "reasoningCommand", text: "/thinking" });
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "thinking: 2048 tokens (low)"
  );
  webview.sendFromWebview({ type: "reasoningCommand", text: "/thinking bogus" });
  await webview.waitForMessage((msg) => msg.type === "milestone" && msg.text === THINKING_USAGE);

  // Prompt -> session/new payload carries the forwarded reasoning metadata and
  // the mock agent (which mirrors the real CLI's tolerance for unknown fields)
  // echoes it back in the transcript.
  webview.sendFromWebview({ type: "prompt", text: "check payload" });
  await webview.waitForMessage(
    (msg) => msg.type === "streamChunk" && msg.chunk.includes("[reasoning:2048/low]")
  );
  await webview.waitForMessage((msg) => msg.type === "milestone" && msg.text === "Turn complete.");
  assert.ok(ext.agentHost);
  assert.deepEqual(ext.agentHost.lastSessionNewParams.reasoning, {
    thinkingBudget: 2_048,
    effort: "low",
  });
  assert.equal(ext.agentHost.lastSessionNewParams.cwd, process.cwd());
  const transcript = ext.chatViewProvider.getMessages();
  assert.ok(
    transcript.some(
      (msg) => msg.role === "assistant" && msg.content.includes("echo:check payload [reasoning:2048/low]")
    )
  );
  // Honest-gap disclosure is surfaced in the milestone channel.
  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "milestone" && /does not yet consume these fields/.test(msg.text)
    )
  );

  // Turning reasoning off stops forwarding it (the live session is reused, so
  // no session/new is re-sent; the echo shows no reasoning tag).
  webview.sendFromWebview({ type: "reasoningChange", source: "effort", value: "off" });
  assert.deepEqual(ext.getReasoningControls(), { thinkingBudget: 0, effort: "" });
  const paramsBefore = ext.agentHost.lastSessionNewParams;
  webview.sendFromWebview({ type: "prompt", text: "payload off" });
  await webview.waitForMessage(
    (msg) => msg.type === "streamChunk" && msg.chunk.includes("echo:payload off")
  );
  await webview.waitForNewMessage((msg) => msg.type === "milestone" && msg.text === "Turn complete.");
  assert.equal(ext.agentHost.lastSessionNewParams, paramsBefore);
  // The live mock session was created while reasoning was on, so its echo
  // still carries the creation-time tag; what changed is that the NEXT
  // session/new will not forward reasoning (state is off).
  const transcriptAfterOff = ext.chatViewProvider.getMessages();
  assert.ok(
    transcriptAfterOff.some((msg) => msg.role === "assistant" && msg.content.includes("echo:payload off"))
  );
});

test("generic provider failure (mock 429-shaped -32000) shows the generic badge only, then recovery clears it", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  // Clean workspace root so the CLI quota state file cannot leak state in.
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "koality-failure-"));
  const mock = createMockVscode();
  t.after(async () => {
    await deactivate();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    workspaceRoot,
  });
  const webview = attachMockWebview(ext.chatViewProvider);
  const deferralItem = mock.statusBarItems.find((item) => item.name === "Koality Frontier Deferral");
  const failureItem = mock.statusBarItems.find((item) => item.name === "Koality Provider Failure");
  assert.ok(deferralItem);
  assert.ok(failureItem);
  assert.equal(deferralItem.visible, false);
  assert.equal(failureItem.visible, false);

  // The mock -32000 is indistinguishable from a 401/500 (acp.go:414-419), so
  // it must activate the GENERIC badge: no fallback claim, no breaker claim.
  webview.sendFromWebview({ type: "prompt", text: "[429] quota please" });
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && (msg.text ?? "").includes("no deferral or fallback claim")
  );

  assert.equal(failureItem.visible, true);
  assert.match(failureItem.tooltip ?? "", /provider request failed upstream/i);
  assert.doesNotMatch(failureItem.tooltip ?? "", new RegExp(FALLBACK_PATTERN));
  assert.equal(deferralItem.visible, false);
  assert.equal(deferralItem.tooltip ?? "", "");
  const systemNotice = ext.chatViewProvider
    .getMessages()
    .find((msg) => msg.role === "system" && (msg.content ?? "").includes("no deferral or fallback claim"));
  assert.ok(systemNotice);
  assert.doesNotMatch(systemNotice.content, new RegExp(FALLBACK_PATTERN));

  // Recovery: the next successful end_turn clears both badges.
  webview.sendFromWebview({ type: "prompt", text: "recover now" });
  await webview.waitForMessage(
    (msg) => msg.type === "streamChunk" && msg.chunk.includes("echo:recover now")
  );
  await webview.waitForNewMessage((msg) => msg.type === "milestone" && msg.text === "Turn complete.");
  assert.equal(failureItem.visible, false);
  assert.equal(deferralItem.visible, false);
});

test("quota-state-confirmed 429 activates the deferral badge naming the CLI fallback target", async (t) => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const os = await import("node:os");
  const workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "koality-quota-"));
  mkdirSync(path.join(workspaceRoot, "scratch"), { recursive: true });
  const resetAt = Math.floor(Date.now() / 1000) + 600;
  writeFileSync(
    path.join(workspaceRoot, "scratch", "quota_state.json"),
    JSON.stringify({ exhausted: true, provider: "claude", reset_at: resetAt, reset_seconds: 600 }),
    "utf8"
  );
  const mock = createMockVscode();
  t.after(async () => {
    await deactivate();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    workspaceRoot,
  });
  const webview = attachMockWebview(ext.chatViewProvider);
  const deferralItem = mock.statusBarItems.find((item) => item.name === "Koality Frontier Deferral");
  const failureItem = mock.statusBarItems.find((item) => item.name === "Koality Provider Failure");
  assert.ok(deferralItem);
  assert.ok(failureItem);

  // Failure event only: the CLI's quota state file confirms the lockout, so
  // the deferral badge with the CLI fallback target is the honest surface.
  webview.sendFromWebview({ type: "prompt", text: "[429] quota please" });
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && (msg.text ?? "").includes(FRONTIER_FALLBACK_MODEL_LABEL)
  );

  assert.equal(deferralItem.visible, true);
  assert.match(deferralItem.tooltip ?? "", new RegExp(FALLBACK_PATTERN));
  assert.match(deferralItem.tooltip ?? "", /resets in 10m/);
  assert.match(deferralItem.tooltip ?? "", /scratch\/quota_state\.json/);
  assert.equal(failureItem.visible, false);
  const systemNotice = ext.chatViewProvider
    .getMessages()
    .find((msg) => msg.role === "system" && (msg.content ?? "").includes(FRONTIER_FALLBACK_MODEL_LABEL));
  assert.ok(systemNotice);

  // Recovery: the next successful end_turn clears the badge.
  webview.sendFromWebview({ type: "prompt", text: "recover now" });
  await webview.waitForMessage(
    (msg) => msg.type === "streamChunk" && msg.chunk.includes("echo:recover now")
  );
  await webview.waitForNewMessage((msg) => msg.type === "milestone" && msg.text === "Turn complete.");
  assert.equal(deferralItem.visible, false);
});

// ---------------------------------------------------------------------------
// Integration: catalog-driven fuel gauge + cache metering from the session store
// ---------------------------------------------------------------------------

test("fuel gauge extends with catalog ceiling, session cost, and cache n/a honesty", async (t) => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const os = await import("node:os");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-metering-"));
  const dbPath = path.join(tmpDir, "state.db");
  const mock = createMockVscode();
  let writer = null;
  t.after(async () => {
    await deactivate();
    if (writer?.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const ext = await activate(mock.context, mock.api, {
    stateDbPath: dbPath,
    contextLimitTokens: 1000,
  });
  attachMockWebview(ext.chatViewProvider);

  const synced = waitForSyncCondition(
    ext.sessionSync,
    (event) => event.activeSessionId === "sess-meter-1" && event.activeMessages.length === 4
  );

  writer = new DatabaseSync(dbPath);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  writer.exec(HARNESS_SCHEMA_SQL);
  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-meter-1",
      "Metering Session",
      repoRoot,
      "anthropic",
      "claude-sonnet-4-5",
      "interrupt",
      "2026-12-24T10:00:00Z",
      "2026-12-24T10:00:04Z"
    );
  const insertMsg = writer.prepare(
    "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertMsg.run("mm1", "sess-meter-1", 1, "user", "prompt one", 100, 0, null, "2026-12-24T10:00:01Z");
  insertMsg.run("mm2", "sess-meter-1", 2, "assistant", "reply one", 50, 50, null, "2026-12-24T10:00:02Z");
  insertMsg.run("mm3", "sess-meter-1", 3, "user", "prompt two", 60, 0, null, "2026-12-24T10:00:03Z");
  insertMsg.run("mm4", "sess-meter-1", 4, "assistant", "reply two", 40, 30, null, "2026-12-24T10:00:04Z");

  await synced;

  // totalInput 250, totalOutput 80 -> cost = (250*3.00 + 80*15.00)/1e6.
  const expected = computeMeteringSnapshot({
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    inputTokens: 250,
    outputTokens: 80,
    cachedTokens: null,
    fallbackCeilingTokens: 1000,
  });
  // Gauge denominator keeps the configured limit (1000); the catalog ceiling
  // and cost render as additional segments.
  assert.match(ext.statusBar.contextItem.text, /330 \/ 1000 tokens \(33%\)/);
  assert.match(ext.statusBar.contextItem.text, new RegExp(`ceiling 200000 · ${expected.costText.replace("$", "\\$")}`));
  assert.match(ext.statusBar.contextItem.tooltip ?? "", /Cached input rate/);
  const cacheItem = mock.statusBarItems.find((item) => item.name === "Koality Prompt Cache");
  assert.ok(cacheItem);
  assert.equal(cacheItem.text, "$(flame) cache n/a");
  assert.match(cacheItem.tooltip ?? "", /not reported by the current harness CLI/);
});

// ---------------------------------------------------------------------------
// Integration: manual local runtime probe
// ---------------------------------------------------------------------------

test("koality.probeLocalRuntime probes loopback endpoints only on explicit command", async (t) => {
  const mock = createMockVscode();
  t.after(async () => {
    await deactivate();
  });

  const fetchCalls = [];
  const fetchImpl = async (url) => {
    fetchCalls.push(url);
    if (url.startsWith("http://127.0.0.1:11434")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ data: [{ id: "qwen2.5-coder:14b" }, { id: "smollm2:360m" }, { id: "nomic-embed-text" }] }),
      };
    }
    return { ok: false, status: 503, text: async () => "" };
  };
  const hardwareLoader = async () => ({
    action: "onboarding",
    hardware: {
      tier: "Tier B",
      tier_description: "Standard GPU Workstation (10-12 GB VRAM)",
      gpu_name: "NVIDIA GeForce RTX 3060",
      vram_gb: 12,
      system_one_models: [
        { name: "laya-modernbert-large", role: "System 1 non-autoregressive decision engine (421M, ~15-35ms)" },
        { name: "smollm2:360m", role: "FSM grammar-constrained fast triage SLM (360M, ~30-50ms)" },
      ],
    },
  });

  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    localProbeFetch: fetchImpl,
    localHardwareProfileLoader: hardwareLoader,
  });
  const webview = attachMockWebview(ext.chatViewProvider);

  // No startup network scans: activation must not probe.
  assert.deepEqual(fetchCalls, []);

  const hud = await mock.api.commands.executeCommand("koality.probeLocalRuntime");
  assert.deepEqual(fetchCalls, [
    "http://127.0.0.1:11434/v1/models",
    "http://127.0.0.1:8080/v1/models",
  ]);
  assert.match(hud, /Ollama http:\/\/127\.0\.0\.1:11434\/v1\/models: ONLINE \(3 model\(s\)\)/);
  assert.match(hud, /llama-server http:\/\/127\.0\.0\.1:8080\/v1\/models: OFFLINE \(HTTP 503\)/);
  assert.match(hud, /Hardware tier: Tier B/);
  assert.match(hud, /Loaded triage candidates: smollm2:360m \[declared sub-50ms\]/);
  assert.equal(typeof ext.probeLocalRuntime, "function");
  assert.match(ext.chatViewProvider.getLatestMilestone(), /1\/2 runtime endpoint\(s\) online/);
  const hudMessage = await webview.waitForMessage(
    (msg) => msg.type === "localHud" && msg.text.includes("Local LLM HUD")
  );
  assert.match(hudMessage.text, /Ollama/);
});
