import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { activate, deactivate } from "../extensions/koality-assured-core/src/extension.ts";
import {
  DEFAULT_MAX_RESULTS,
  DEFAULT_MAX_TRACKED_TERMINALS,
  DEFAULT_OUTPUT_EXCERPT_CHARS,
  RateGate,
  TerminalAgentBridge,
  buildTerminalContextPrompt,
  stripAnsiNoise,
} from "../extensions/koality-assured-core/src/terminal/terminalAgentBridge.ts";
import {
  evaluateDestructiveCommand,
  isDestructiveCommand,
  tokenizeCommand,
} from "../extensions/koality-assured-core/src/terminal/commandGuard.ts";
import {
  StatusBarAlignment,
  TreeItemCollapsibleState,
} from "../extensions/koality-assured-core/src/vscodeApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mockAgentPath = path.join(repoRoot, "tests", "fixtures", "mock-acp-agent.mjs");

const ESC = "\x1b";
const BEL = "\x07";

// ---------------------------------------------------------------------------
// Destructive-command guard (staging UX convenience, NOT a security boundary)
// ---------------------------------------------------------------------------

test("destructive-command guard denylist matches the work-item list by basename", () => {
  for (const command of [
    "rm -rf /",
    "rm -rf ./",
    "rm *",
    "rm",
    "del file.txt",
    "del *.* /q",
    "rmdir /s build",
    "Remove-Item -Recurse -Force src",
    "ri *.log",
    "format C:",
    "mkfs.ext4 /dev/sda1",
    "mkfs -t ext4 /dev/sdb",
    "dd if=zero.bin of=/dev/sda",
    "sudo rm -rf /",
    "/bin/rm -rf /tmp/x",
    "C:\\Windows\\System32\\cmd.exe /c del *",
    "FOO=1 rm secrets",
    "shred -n 1 file",
    "deltree /y temp",
    "cipher /w:C:\\",
    "sh -c 'rm -rf /'",
    "cmd /c rd /s /q .",
  ]) {
    assert.equal(isDestructiveCommand(command), true, `expected destructive: ${command}`);
  }
});

test("destructive-command guard flags find -delete, git clean -f, and wildcard/root targets", () => {
  for (const command of [
    "find . -name '*.tmp' -delete",
    "find / -delete",
    "git clean -fdx",
    "git clean --force",
    "sudo git clean -fd",
  ]) {
    assert.equal(isDestructiveCommand(command), true, `expected destructive: ${command}`);
  }
  const verdict = evaluateDestructiveCommand("rm -rf *");
  assert.match(verdict.reason ?? "", /wildcard|root|recursive/);
});

test("destructive-command guard passes harmless commands (no false positives)", () => {
  for (const command of [
    "ls -la",
    "npm test",
    "git status",
    "node --test tests/osc133.test.mjs",
    "echo hello world",
    "which rm",
    "man rm",
    "echo 'never run rm -rf /'",
    "git rm --cached notes.txt",
    "cargo build",
    "rm --version",
  ]) {
    assert.equal(isDestructiveCommand(command), false, `expected harmless: ${command}`);
  }
  // Wildcards alone are not destructive without a destructive verb.
  assert.equal(isDestructiveCommand("ls *.tmp"), false);
  assert.equal(isDestructiveCommand("echo *"), false);
});

test("tokenizeCommand treats quoted strings as single tokens", () => {
  assert.deepEqual(tokenizeCommand('sh -c "rm -rf /" extra'), [
    "sh",
    "-c",
    "rm -rf /",
    "extra",
  ]);
});

// ---------------------------------------------------------------------------
// Rate gate + ANSI noise stripper
// ---------------------------------------------------------------------------

test("RateGate admits up to maxEvents per sliding window then drops", () => {
  let now = 0;
  const gate = new RateGate({ maxEvents: 3, windowMs: 1_000, now: () => now });
  assert.equal(gate.tryConsume(), true);
  assert.equal(gate.tryConsume(), true);
  assert.equal(gate.tryConsume(), true);
  assert.equal(gate.tryConsume(), false);
  now = 999;
  assert.equal(gate.tryConsume(), false);
  now = 1_000;
  assert.equal(gate.tryConsume(), true);
});

test("stripAnsiNoise removes OSC/CSI noise and keeps clean text", () => {
  assert.equal(
    stripAnsiNoise(`${ESC}]133;C${BEL}${ESC}[31mred${ESC}[0m plain${ESC}]0;title${BEL} tail`),
    "red plain tail"
  );
  // Truncated escape at stream end: dropped, never emitted raw.
  assert.equal(stripAnsiNoise("ok" + ESC + "]133;D;1"), "ok");
  assert.equal(stripAnsiNoise("plain"), "plain");
});

// ---------------------------------------------------------------------------
// Bridge: fallback (OSC 133 data-stream) path
// ---------------------------------------------------------------------------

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
    for (const listener of [...this.#listeners]) {
      listener(data);
    }
  }
  get listenerCount() {
    return this.#listeners.size;
  }
  dispose() {
    this.#listeners.clear();
  }
}

function createBridgeVscode(options = {}) {
  const emitters = {
    onDidWriteTerminalData: new MockEventEmitter(),
    onDidChangeTerminalShellIntegration: new MockEventEmitter(),
    onDidStartTerminalShellExecution: new MockEventEmitter(),
    onDidEndTerminalShellExecution: new MockEventEmitter(),
  };
  const api = {
    window: {
      onDidWriteTerminalData: options.disableFallback ? undefined : emitters.onDidWriteTerminalData.event,
      onDidChangeTerminalShellIntegration: options.disableNative
        ? undefined
        : emitters.onDidChangeTerminalShellIntegration.event,
      onDidStartTerminalShellExecution: options.disableNative
        ? undefined
        : emitters.onDidStartTerminalShellExecution.event,
      onDidEndTerminalShellExecution: options.disableNative
        ? undefined
        : emitters.onDidEndTerminalShellExecution.event,
      activeTerminal: options.activeTerminal,
    },
    commands: {
      registerCommand() {
        return { dispose() {} };
      },
      async executeCommand() {
        return undefined;
      },
    },
    workspace: { isTrusted: options.isTrusted ?? true },
  };
  return { api, emitters };
}

function fallbackSession(command, output, exitCode) {
  return (
    `${ESC}]133;A${BEL}` +
    `${ESC}]133;B;cmd=${command}${BEL}` +
    `${ESC}]133;C${BEL}` +
    `${output}` +
    `${ESC}]133;D;${exitCode}${BEL}`
  );
}

function waitForBridgeResults(results, predicate, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clearInterval(interval);
      reject(new Error(`timed out waiting for bridge result after ${timeoutMs}ms`));
    }, timeoutMs);
    const interval = setInterval(() => {
      const found = results.find(predicate);
      if (found) {
        clearTimeout(timer);
        clearInterval(interval);
        resolve(found);
      }
    }, 5);
  });
}

test("bridge fallback path parses split OSC 133 data and delivers a structured result", async () => {
  const { api, emitters } = createBridgeVscode();
  const results = [];
  const bridge = new TerminalAgentBridge(api, {
    mode: "all",
    onCommandResult: (result) => results.push(result),
  });
  const terminal = { name: "bash" };
  const data = fallbackSession("npm test", "1 failing\n", 1);
  // Split across chunk boundaries.
  emitters.onDidWriteTerminalData.fire({ terminal, data: data.slice(0, 12) });
  emitters.onDidWriteTerminalData.fire({ terminal, data: data.slice(12, 33) });
  emitters.onDidWriteTerminalData.fire({ terminal, data: data.slice(33) });

  assert.equal(results.length, 1);
  const result = results[0];
  assert.equal(result.command, "npm test");
  assert.equal(result.exitCode, 1);
  assert.equal(result.outputExcerpt, "1 failing\n");
  assert.equal(result.outputTruncated, false);
  assert.equal(result.source, "osc133");
  assert.equal(typeof result.completedAt, "number");

  const stats = bridge.getStats();
  assert.equal(stats.fallbackAttached, true);
  assert.equal(stats.nativeAttached, true); // "all" attaches both paths
  assert.equal(stats.trackedTerminals, 1);
  assert.equal(stats.resultsDelivered, 1);
  bridge.dispose();
});

test("bridge excerpt bounding keeps the TAIL (4 KiB default) with an honest truncation flag", () => {
  const { api, emitters } = createBridgeVscode();
  const results = [];
  const bridge = new TerminalAgentBridge(api, {
    mode: "all",
    onCommandResult: (result) => results.push(result),
  });
  const terminal = { name: "bash" };
  const head = "HEAD-NOISE-".repeat(800); // 8,800 chars
  emitters.onDidWriteTerminalData.fire({
    terminal,
    data: fallbackSession("build", head + "TAIL-MARKER", 0),
  });
  const result = results[0];
  assert.equal(result.outputExcerpt.length, DEFAULT_OUTPUT_EXCERPT_CHARS);
  assert.equal(result.outputExcerpt.startsWith("HEAD-NOISE-"), false);
  assert.ok(result.outputExcerpt.endsWith("TAIL-MARKER"));
  assert.equal(result.outputTruncated, true);
  bridge.dispose();
});

test("bridge bounds memory: result list, tracked terminals, and per-terminal rate cap", () => {
  let now = 0;
  const { api, emitters } = createBridgeVscode();
  const results = [];
  const bridge = new TerminalAgentBridge(api, {
    mode: "all",
    maxResults: 3,
    maxTrackedTerminals: 2,
    maxEventsPerWindow: 2,
    rateWindowMs: 1_000,
    now: () => now,
    onCommandResult: (result) => results.push(result),
  });
  const terminalA = { name: "a" };
  const terminalB = { name: "b" };
  const terminalC = { name: "c" };

  for (let i = 0; i < 10; i += 1) {
    emitters.onDidWriteTerminalData.fire({ terminal: terminalA, data: fallbackSession(`cmd-${i}`, "x", 0) });
  }
  // Terminal B tracked; terminal C exceeds the cap and is dropped.
  emitters.onDidWriteTerminalData.fire({ terminal: terminalB, data: fallbackSession("b", "x", 0) });
  emitters.onDidWriteTerminalData.fire({ terminal: terminalC, data: fallbackSession("c", "x", 0) });

  const stats = bridge.getStats();
  assert.equal(results.length, 3); // maxResults: 3 (newest kept: cmd-8, cmd-9, b)
  assert.equal(results.filter((r) => r.command === "b").length, 1);
  assert.equal(results.some((r) => r.command === "c"), false);
  assert.equal(stats.trackedTerminals, 2);
  assert.equal(stats.droppedTerminals, 1);
  // Default bounds sanity: 12 distinct terminals cap at the tracked limit.
  const defaultBridge = new TerminalAgentBridge(api, { mode: "all" });
  for (let i = 0; i < 12; i += 1) {
    emitters.onDidWriteTerminalData.fire({ terminal: { name: `t${i}` }, data: fallbackSession("x", "y", 0) });
  }
  const defaultStats = defaultBridge.getStats();
  assert.equal(defaultStats.trackedTerminals, DEFAULT_MAX_TRACKED_TERMINALS);
  assert.equal(defaultStats.droppedTerminals, 12 - DEFAULT_MAX_TRACKED_TERMINALS);
  defaultBridge.dispose();
  // Rate cap: 10 fired, only 2 delivered for terminal A (within the window).
  assert.equal(results.filter((r) => r.command?.startsWith("cmd-")).length, 2);
  assert.ok(stats.droppedEvents >= 8 + 1); // 8 rate-dropped for A + 1 terminal-capped for C
  bridge.dispose();
});

test("bridge mode 'off' attaches nothing; mode 'native' degrades to fallback without native events", () => {
  const off = createBridgeVscode();
  const offBridge = new TerminalAgentBridge(off.api, { mode: "off" });
  assert.equal(offBridge.getStats().fallbackAttached, false);
  assert.equal(offBridge.getStats().nativeAttached, false);
  off.emitters.onDidWriteTerminalData.fire({
    terminal: { name: "t" },
    data: fallbackSession("x", "y", 1),
  });
  assert.equal(offBridge.getResults().length, 0);
  offBridge.dispose();

  const degraded = createBridgeVscode({ disableNative: true });
  const degradedBridge = new TerminalAgentBridge(degraded.api, { mode: "native" });
  assert.equal(degradedBridge.getStats().fallbackAttached, true);
  assert.equal(degradedBridge.getStats().nativeAttached, false);
  degradedBridge.dispose();
});

// ---------------------------------------------------------------------------
// Bridge: native shell-integration path
// ---------------------------------------------------------------------------

test("bridge native path uses shell integration events with bounded read() excerpts", async () => {
  const { api, emitters } = createBridgeVscode();
  const results = [];
  const bridge = new TerminalAgentBridge(api, {
    mode: "native",
    onCommandResult: (result) => results.push(result),
  });
  const terminal = { name: "pwsh" };
  emitters.onDidChangeTerminalShellIntegration.fire({
    terminal,
    shellIntegration: { executeCommand: () => ({}) },
  });
  const execution = {
    commandLine: "npm test",
    read: async function* () {
      yield `${ESC}[31m`;
      yield "out-".repeat(5_000); // 15,000 chars > excerpt cap
      yield "END";
    },
  };
  emitters.onDidStartTerminalShellExecution.fire({ terminal, execution });
  emitters.onDidEndTerminalShellExecution.fire({ terminal, execution: { ...execution, exitCode: 1 } });
  await waitForBridgeResults(results, () => results.length > 0);

  const result = results[0];
  assert.equal(result.command, "npm test");
  assert.equal(result.exitCode, 1);
  assert.equal(result.source, "native");
  assert.equal(result.outputExcerpt.length, DEFAULT_OUTPUT_EXCERPT_CHARS);
  assert.ok(result.outputExcerpt.endsWith("END"));
  assert.equal(result.outputTruncated, true);
  bridge.dispose();
});

test("bridge native path skips executions whose exit code has not resolved", async () => {
  const { api, emitters } = createBridgeVscode();
  const results = [];
  const bridge = new TerminalAgentBridge(api, {
    mode: "native",
    onCommandResult: (result) => results.push(result),
  });
  const execution = { commandLine: "yes", exitCode: undefined };
  emitters.onDidEndTerminalShellExecution.fire({ terminal: { name: "t" }, execution });
  emitters.onDidEndTerminalShellExecution.fire({
    terminal: { name: "t" },
    execution: { ...execution, exitCode: 0 },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(results.length, 1);
  assert.equal(results[0].exitCode, 0);
  bridge.dispose();
});

test("bridge 'all' mode does not double-report terminals with native shell integration", () => {
  const { api, emitters } = createBridgeVscode();
  const results = [];
  const bridge = new TerminalAgentBridge(api, {
    mode: "all",
    onCommandResult: (result) => results.push(result),
  });
  const nativeTerminal = { name: "native", shellIntegration: { executeCommand: () => ({}) } };
  const plainTerminal = { name: "plain" };
  emitters.onDidWriteTerminalData.fire({
    terminal: nativeTerminal,
    data: fallbackSession("double", "x", 1),
  });
  emitters.onDidWriteTerminalData.fire({
    terminal: plainTerminal,
    data: fallbackSession("single", "x", 1),
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].command, "single");
  bridge.dispose();
});

test("buildTerminalContextPrompt emits a bounded structured JSON block", () => {
  const prompt = buildTerminalContextPrompt({
    command: "npm test",
    exitCode: 1,
    durationMs: 1234,
    outputExcerpt: "x".repeat(99_999),
    outputTruncated: true,
    source: "osc133",
    completedAt: 42,
  });
  assert.ok(prompt.startsWith("[terminal context]"));
  assert.ok(prompt.includes("[/terminal context]"));
  const start = prompt.indexOf("{");
  const end = prompt.lastIndexOf("}");
  const parsed = JSON.parse(prompt.slice(start, end + 1));
  assert.equal(parsed.command, "npm test");
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.durationMs, 1234);
  assert.equal(parsed.outputExcerpt.length, DEFAULT_OUTPUT_EXCERPT_CHARS);
  assert.equal(parsed.outputTruncated, true);
  assert.match(parsed.outputNote, /stdout\/stderr are not separable/);
  // Never claims auto-execution.
  assert.match(prompt, /no command was or will be auto-run/);
});

// ---------------------------------------------------------------------------
// Extension integration: feed → milestone → agent prompt payload
// ---------------------------------------------------------------------------

function createMockVscode(options = {}) {
  const registeredWebviewViews = new Map();
  const registeredTreeProviders = new Map();
  const registeredCommands = new Map();
  const statusBarItems = [];
  const infoMessages = [];
  const isTrusted = options.isTrusted ?? true;
  const clipboardWrites = [];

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
    get listenerCount() {
      return this.#listeners.size;
    }
    dispose() {
      this.#listeners.clear();
    }
  }

  const terminalEmitters = {
    onDidWriteTerminalData: new MockEventEmitter(),
    onDidChangeTerminalShellIntegration: new MockEventEmitter(),
    onDidStartTerminalShellExecution: new MockEventEmitter(),
    onDidEndTerminalShellExecution: new MockEventEmitter(),
  };
  const nativeExecutions = [];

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
      get activeTerminal() {
        return options.activeTerminal;
      },
      onDidWriteTerminalData: terminalEmitters.onDidWriteTerminalData.event,
      onDidChangeTerminalShellIntegration: terminalEmitters.onDidChangeTerminalShellIntegration.event,
      onDidStartTerminalShellExecution: terminalEmitters.onDidStartTerminalShellExecution.event,
      onDidEndTerminalShellExecution: terminalEmitters.onDidEndTerminalShellExecution.event,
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
    env: {
      clipboard: {
        writeText(value) {
          clipboardWrites.push(value);
          return Promise.resolve();
        },
      },
    },
    EventEmitter: MockEventEmitter,
    ThemeColor: class MockThemeColor {
      constructor(id) {
        this.id = id;
      }
    },
    ThemeIcon: class MockThemeIcon {
      constructor(id, color) {
        this.id = id;
        this.color = color;
      }
    },
    TreeItem: class MockTreeItem {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    TreeItemCollapsibleState,
    StatusBarAlignment,
  };

  const context = {
    subscriptions: [],
    workspaceState: {
      store: new Map(),
      get(key, defaultValue) {
        return this.store.has(key) ? this.store.get(key) : defaultValue;
      },
      update(key, value) {
        this.store.set(key, value);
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
    clipboardWrites,
    terminalEmitters,
    nativeExecutions,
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
  function waitForMessageFromIndex(predicate, startIndex, timeoutMs = 6_000) {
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
    waitForMessage(predicate, timeoutMs = 6_000) {
      return waitForMessageFromIndex(predicate, 0, timeoutMs);
    },
    waitForNewMessage(predicate, timeoutMs = 6_000) {
      return waitForMessageFromIndex(predicate, postedMessages.length, timeoutMs);
    },
  };
}

test("activate wires the terminal bridge: failing command posts a rate-capped milestone", async (t) => {
  const mock = createMockVscode();
  t.after(async () => {
    await deactivate();
  });
  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  assert.ok(ext.terminalBridge);
  assert.equal(ext.terminalBridge.getStats().mode, "all");
  assert.equal(ext.terminalBridge.getStats().fallbackAttached, true);
  const webview = attachMockWebview(ext.chatViewProvider);

  const terminal = { name: "bash" };
  mock.terminalEmitters.onDidWriteTerminalData.fire({
    terminal,
    data: fallbackSession("npm test", "failing\n", 1),
  });
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "terminal: npm test exited 1"
  );
  assert.equal(ext.getTerminalResults().length, 1);

  // Zero-exit commands do not post milestones.
  const before = webview.postedMessages.length;
  mock.terminalEmitters.onDidWriteTerminalData.fire({
    terminal,
    data: fallbackSession("echo ok", "ok\n", 0),
  });
  assert.equal(webview.postedMessages.length, before);
  assert.equal(ext.getTerminalResults().length, 2);

  // Milestone rate cap: the gate allows 10 per minute; fire 20 failing commands.
  for (let i = 0; i < 20; i += 1) {
    mock.terminalEmitters.onDidWriteTerminalData.fire({
      terminal,
      data: fallbackSession(`cmd-${i}`, "x", 1),
    });
  }
  const terminalMilestones = webview.postedMessages.filter(
    (msg) => msg.type === "milestone" && typeof msg.text === "string" && msg.text.startsWith("terminal: ")
  );
  assert.ok(
    terminalMilestones.length <= 10,
    `expected <= 10 terminal milestones, got ${terminalMilestones.length}`
  );
  // Results stay bounded regardless.
  assert.ok(ext.getTerminalResults().length <= DEFAULT_MAX_RESULTS);
});

test("sendTerminalContextToAgent injects the bounded JSON block through the existing prompt path", async (t) => {
  const mock = createMockVscode();
  t.after(async () => {
    await deactivate();
  });
  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  const webview = attachMockWebview(ext.chatViewProvider);

  mock.terminalEmitters.onDidWriteTerminalData.fire({
    terminal: { name: "bash" },
    data: fallbackSession("npm test", "AssertionError: expected true", 1),
  });

  const sent = await mock.api.commands.executeCommand("koality.sendTerminalContextToAgent");
  assert.equal(sent, true);
  await webview.waitForMessage((msg) => msg.type === "message" && msg.role === "user");
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );

  const transcript = ext.chatViewProvider.getMessages();
  const userMessage = transcript.find((m) => m.role === "user");
  assert.ok(userMessage);
  assert.match(userMessage.content, /\[terminal context\]/);
  assert.match(userMessage.content, /"exitCode":\s*1/);
  assert.match(userMessage.content, /"command":\s*"npm test"/);
  assert.match(userMessage.content, /AssertionError: expected true/);
  // The mock agent echoed the whole prompt back; the agent received the block.
  assert.ok(
    transcript.some(
      (m) => m.role === "assistant" && m.content.includes("echo:[terminal context]")
    )
  );

  // No results -> honest failure, nothing sent.
  const mock2 = createMockVscode();
  t.after(async () => {
    await deactivate();
  });
  const ext2 = await activate(mock2.context, mock2.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  const sent2 = await mock2.api.commands.executeCommand("koality.sendTerminalContextToAgent");
  assert.equal(sent2, false);
  assert.ok(
    mock2.infoMessages.some((message) => /No terminal command results captured yet/.test(message))
  );
  assert.equal(ext2.getTerminalResults().length, 0);
});

test("staged destructive command never auto-runs; harmless staged command runs natively", async (t) => {
  const nativeExecutions = [];
  const activeTerminal = {
    name: "bash",
    shellIntegration: {
      executeCommand(commandLine) {
        nativeExecutions.push(commandLine);
        return { commandLine };
      },
    },
  };
  const mock = createMockVscode({ activeTerminal });
  t.after(async () => {
    await deactivate();
  });
  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  const webview = attachMockWebview(ext.chatViewProvider);

  // Staging UX renders the chip row and keyboard affordances.
  const html = ext.chatViewProvider.renderHtml({ nonce: "n1" });
  assert.match(html, /id="staged-row"/);
  assert.match(html, /runStagedCommand/);

  // Harmless staged command -> executed via native shell integration.
  webview.sendFromWebview({ type: "runStagedCommand", command: "npm test" });
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Staged command sent to terminal: npm test"
  );
  assert.deepEqual(nativeExecutions, ["npm test"]);

  // Destructive staged command -> NOT auto-run; degrade path only.
  webview.sendFromWebview({ type: "runStagedCommand", command: "rm -rf /" });
  await webview.waitForMessage(
    (msg) =>
      msg.type === "milestone" &&
      /Staged command NOT executed .*destructive-command guard/.test(msg.text)
  );
  assert.deepEqual(nativeExecutions, ["npm test"]);
  assert.deepEqual(mock.clipboardWrites, ["rm -rf /"]);

  // Degradation surface: "not a security boundary" is stated in the milestone.
  assert.ok(
    webview.postedMessages.some(
      (msg) =>
        msg.type === "milestone" &&
        typeof msg.text === "string" &&
        msg.text.includes("not a security boundary")
    )
  );
});

test("staging without native shell integration degrades to clipboard + open terminal", async (t) => {
  const mock = createMockVscode({ activeTerminal: undefined });
  t.after(async () => {
    await deactivate();
  });
  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  const webview = attachMockWebview(ext.chatViewProvider);
  webview.sendFromWebview({ type: "runStagedCommand", command: "ls -la" });
  await webview.waitForMessage(
    (msg) =>
      msg.type === "milestone" &&
      /Staged command NOT executed \(native shell integration unavailable\)/.test(msg.text)
  );
  assert.deepEqual(mock.clipboardWrites, ["ls -la"]);
});

test("terminal feed fails closed in untrusted workspaces", async (t) => {
  const mock = createMockVscode({ isTrusted: false });
  t.after(async () => {
    await deactivate();
  });
  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  // Bridge never registered untrusted, even with the mode override.
  assert.equal(ext.terminalBridge, undefined);
  assert.equal(ext.getTerminalResults().length, 0);
  // Terminal events are not consumed.
  mock.terminalEmitters.onDidWriteTerminalData.fire({
    terminal: { name: "bash" },
    data: fallbackSession("npm test", "x", 1),
  });
  assert.equal(mock.terminalEmitters.onDidWriteTerminalData.listenerCount, 0);
  const sent = await mock.api.commands.executeCommand("koality.sendTerminalContextToAgent");
  assert.equal(sent, false);
  assert.ok(
    mock.infoMessages.some((message) => /not trusted/.test(message))
  );
  const staged = await mock.api.commands.executeCommand(
    "koality.runStagedTerminalCommand",
    "ls -la"
  );
  assert.deepEqual(staged, { ran: false, mode: "blocked" });
  assert.deepEqual(mock.clipboardWrites, []);
});

test("chat composer staging plumbing stays CSP/XSS safe: untrusted excerpts are escaped", async (t) => {
  const mock = createMockVscode();
  t.after(async () => {
    await deactivate();
  });
  const ext = await activate(mock.context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    terminalAgentBridgeMode: "all",
  });
  const webview = attachMockWebview(ext.chatViewProvider);
  const hostile = '<script>alert("xss")</script>';
  mock.terminalEmitters.onDidWriteTerminalData.fire({
    terminal: { name: "bash" },
    data: fallbackSession(hostile, `${hostile}boom`, 1),
  });
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text.startsWith("terminal: ")
  );
  // The milestone text (textContent channels only) carries it raw but every
  // HTML render path must escape it.
  const html = ext.chatViewProvider.renderHtml({ nonce: "n2" });
  assert.equal(html.includes("<script>alert"), false);
  assert.ok(html.includes("&lt;script&gt;"));
});
