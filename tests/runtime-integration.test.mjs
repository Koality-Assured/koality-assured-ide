import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { activate, deactivate } from "../extensions/koality-assured-core/src/extension.ts";
import {
  StatusBarAlignment,
  TreeItemCollapsibleState,
} from "../extensions/koality-assured-core/src/vscodeApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mockAgentPath = path.join(repoRoot, "tests", "fixtures", "mock-acp-agent.mjs");
const mockCliPath = path.join(repoRoot, "tests", "fixtures", "mock-harness-cli.mjs");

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

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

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

  return {
    api,
    registeredWebviewViews,
    statusBarItems,
    infoMessages,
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

  function waitForMessageFromIndex(predicate, startIndex, timeoutMs = 4000) {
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
    waitForMessage(predicate, timeoutMs = 4000) {
      return waitForMessageFromIndex(predicate, 0, timeoutMs);
    },
    waitForNewMessage(predicate, timeoutMs = 4000) {
      return waitForMessageFromIndex(predicate, postedMessages.length, timeoutMs);
    },
  };
}

function waitForSyncCondition(sessionSync, predicate, timeoutMs = 4000) {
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

test("SQLite WAL sync updates ChatViewProvider, StatusBar fuel gauge, and koality.compactSession", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-rt-sync-"));
  const dbPath = path.join(tmpDir, "state.db");
  const mock = createMockVscode();
  const context = { subscriptions: [] };
  let writer = null;

  t.after(async () => {
    await deactivate();
    if (writer?.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const ext = await activate(context, mock.api, {
    stateDbPath: dbPath,
    contextLimitTokens: 1000,
  });

  const webview = attachMockWebview(ext.chatViewProvider);
  assert.equal(ext.agentHost, undefined);
  assert.match(ext.statusBar.contextItem.text, /0 \/ 1000 tokens \(0%\)/);

  const syncedPromise = waitForSyncCondition(
    ext.sessionSync,
    (event) => event.activeSessionId === "sess-rt-1" && event.activeMessages.length === 6
  );

  writer = new DatabaseSync(dbPath);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  writer.exec(HARNESS_SCHEMA_SQL);

  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run(
      "sess-rt-1",
      "Runtime Sync Session",
      repoRoot,
      "anthropic",
      "claude-sonnet",
      "interrupt",
      "2026-12-16T12:00:00Z",
      "2026-12-16T12:00:05Z"
    );

  const insertMsg = writer.prepare(
    "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertMsg.run("m1", "sess-rt-1", 1, "user", "First prompt", 50, 0, null, "2026-12-16T12:00:01Z");
  insertMsg.run("m2", "sess-rt-1", 2, "assistant", "First reply", 100, 50, null, "2026-12-16T12:00:02Z");
  insertMsg.run("m3", "sess-rt-1", 3, "user", "Second prompt", 60, 0, null, "2026-12-16T12:00:03Z");
  insertMsg.run("m4", "sess-rt-1", 4, "assistant", "Second reply", 90, 50, null, "2026-12-16T12:00:04Z");
  insertMsg.run("m5", "sess-rt-1", 5, "user", "Third prompt", 40, 0, null, "2026-12-16T12:00:05Z");
  insertMsg.run("m6", "sess-rt-1", 6, "assistant", "Third reply", 70, 40, null, "2026-12-16T12:00:06Z");

  await syncedPromise;

  assert.equal(ext.getActiveSessionId(), "sess-rt-1");
  const viewMessages = ext.chatViewProvider.getMessages();
  assert.equal(viewMessages.length, 6);
  assert.deepEqual(
    viewMessages.map((m) => [m.role, m.content]),
    [
      ["user", "First prompt"],
      ["assistant", "First reply"],
      ["user", "Second prompt"],
      ["assistant", "Second reply"],
      ["user", "Third prompt"],
      ["assistant", "Third reply"],
    ]
  );
  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "replaceMessages" && msg.messages.length === 6
    )
  );

  // 50+100+50+60+90+50+40+70+40 = 550 / 1000 tokens = 55% (warning)
  assert.match(ext.statusBar.contextItem.text, /550 \/ 1000 tokens \(55%\)/);
  assert.equal(ext.statusBar.contextItem.color?.id, "statusBarItem.warningForeground");

  const checkpoint = await mock.api.commands.executeCommand("koality.compactSession");
  assert.ok(checkpoint);
  assert.equal(checkpoint.sessionId, "sess-rt-1");
  assert.equal(checkpoint.compactedMessageCount, 2);
  assert.equal(checkpoint.retainedMessageCount, 4);
  assert.equal(checkpoint.compactedUpToOrder, 2);
  assert.equal(ext.compactionService.verifyCheckpointDigest(checkpoint, ["m1", "m2"]), true);
  assert.equal(ext.getCompactionCheckpoint("sess-rt-1")?.checkpointId, checkpoint.checkpointId);
  assert.match(ext.statusBar.contextItem.tooltip ?? "", /compacted up to order 2/i);

  const compactedUi = ext.chatViewProvider.getMessages();
  assert.equal(compactedUi.length, 5);
  assert.equal(compactedUi[0].role, "system");
  assert.match(compactedUi[0].content, /Compaction Checkpoint/);
  assert.equal(compactedUi[1].content, "Second prompt");

  const milestone = ext.chatViewProvider.getLatestMilestone();
  assert.ok(milestone.includes(checkpoint.checkpointId));
  assert.ok(milestone.includes(String(checkpoint.compactedMessageCount)));
  assert.ok(milestone.includes(checkpoint.digestSha256.slice(0, 12)));
  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "milestone" && msg.text.includes(checkpoint.checkpointId)
    )
  );

  // Repeat /compact skips already-compacted orders <= 2 and returns undefined
  const repeatCompact = await mock.api.commands.executeCommand("koality.compactSession");
  assert.equal(repeatCompact, undefined);
  assert.match(ext.chatViewProvider.getLatestMilestone(), /beyond order 2/);

  // Adding 2 new WAL messages enables incremental compaction up to order 4
  const nextSynced = waitForSyncCondition(
    ext.sessionSync,
    (event) => event.activeMessages.length === 8
  );
  insertMsg.run("m7", "sess-rt-1", 7, "user", "Fourth prompt", 30, 0, null, "2026-12-16T12:00:07Z");
  insertMsg.run("m8", "sess-rt-1", 8, "assistant", "Fourth reply", 40, 20, null, "2026-12-16T12:00:08Z");
  await nextSynced;

  const secondCheckpoint = await mock.api.commands.executeCommand("koality.compactSession");
  assert.ok(secondCheckpoint);
  assert.equal(secondCheckpoint.compactedMessageCount, 2);
  assert.equal(secondCheckpoint.compactedUpToOrder, 4);
  assert.equal(ext.compactionService.verifyCheckpointDigest(secondCheckpoint, ["m3", "m4"]), true);

  await deactivate();
  assert.equal(mock.statusBarItems.every((item) => item.disposed), true);
});

test("ChatViewProvider prompt submission lazily spawns ACP host, streams updates, and deactivates cleanly", async (t) => {
  const mock = createMockVscode();
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
  });

  const webview = attachMockWebview(ext.chatViewProvider);
  assert.equal(ext.agentHost, undefined);

  const turnDonePromise = webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );
  webview.sendFromWebview({ type: "prompt", text: "hello runtime" });
  await turnDonePromise;

  const host = ext.agentHost;
  assert.ok(host, "Expected HarnessAgentHostService to be lazily initialized on first prompt");
  assert.equal(host.isRunning, true);
  const spawnedPid = host.pid;
  assert.ok(typeof spawnedPid === "number" && spawnedPid > 0);

  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [
      ["user", "hello runtime"],
      ["assistant", "echo:hello runtime"],
    ]
  );

  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "milestone" && msg.text === "Thinking: thinking about: hello runtime"
    )
  );
  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "milestone" && msg.text === "Tool: read_file (in_progress)"
    )
  );
  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "streamChunk" && msg.chunk === "echo:hello runtime"
    )
  );
  assert.ok(webview.postedMessages.some((msg) => msg.type === "streamClear"));

  await deactivate();
  assert.equal(ext.agentHost, undefined);
  assert.equal(host.isRunning, false);
  assert.equal(isPidAlive(spawnedPid), false);
});

test("Missing ACP binary degrades gracefully on prompt submission without crashing activation", async (t) => {
  const mock = createMockVscode();
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: "missing-koality-harness-binary-xyz",
    acpCwd: repoRoot,
  });

  await ext.chatViewProvider.submitPrompt("check missing binary");
  assert.equal(ext.agentHost, undefined);

  const messages = ext.chatViewProvider.getMessages();
  assert.equal(messages[0].role, "user");
  assert.equal(messages[1].role, "system");
  assert.match(messages[1].content, /unavailable/i);
  assert.match(ext.chatViewProvider.getLatestMilestone(), /unavailable/i);

  await deactivate();
});

test("Untrusted workspace blocks spawning ACP host on prompt submission", async (t) => {
  const mock = createMockVscode({ isTrusted: false });
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
  });

  await ext.chatViewProvider.submitPrompt("attempt untrusted run");
  assert.equal(ext.agentHost, undefined);

  const messages = ext.chatViewProvider.getMessages();
  assert.equal(messages[0].role, "user");
  assert.equal(messages[1].role, "system");
  assert.match(messages[1].content, /Workspace is not trusted/);
  assert.match(ext.chatViewProvider.getLatestMilestone(), /Workspace is not trusted/);

  await deactivate();
});

test("Mid-turn cancel sends session/cancel without stopping ACP host and unblocks queued prompts", async (t) => {
  const mock = createMockVscode({ isTrusted: true });
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
  });

  const webview = attachMockWebview(ext.chatViewProvider);

  const slowThoughtSeen = webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Thinking: working slowly..."
  );
  const turnActiveSeen = webview.waitForMessage(
    (msg) => msg.type === "turnState" && msg.active === true
  );

  webview.sendFromWebview({ type: "prompt", text: "[slow-turn]" });
  webview.sendFromWebview({ type: "prompt", text: "follow up after cancel" });

  await slowThoughtSeen;
  await turnActiveSeen;

  const host = ext.agentHost;
  assert.ok(host);
  const originalPid = host.pid;
  assert.ok(typeof originalPid === "number" && originalPid > 0);
  assert.equal(ext.chatViewProvider.isTurnActive(), true);

  const cancelledMilestoneSeen = webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn cancelled."
  );
  const followUpCompleteSeen = webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );

  webview.sendFromWebview({ type: "cancel" });
  await cancelledMilestoneSeen;
  await followUpCompleteSeen;

  assert.equal(ext.chatViewProvider.isTurnActive(), false);
  assert.equal(ext.agentHost, host);
  assert.equal(host.isRunning, true);
  assert.equal(host.pid, originalPid);
  assert.equal(isPidAlive(originalPid), true);

  assert.ok(
    webview.postedMessages.some((msg) => msg.type === "turnState" && msg.active === false)
  );
  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [
      ["user", "[slow-turn]"],
      ["user", "follow up after cancel"],
      ["assistant", "echo:follow up after cancel"],
    ]
  );

  await deactivate();
});

test("Queued prompts dispatch in strict user/assistant turn order without reordering", async (t) => {
  const mock = createMockVscode({ isTrusted: true });
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
  });

  const webview = attachMockWebview(ext.chatViewProvider);
  let completedTurns = 0;
  const bothComplete = webview.waitForMessage((msg) => {
    if (msg.type === "milestone" && msg.text === "Turn complete.") {
      completedTurns += 1;
      return completedTurns === 2;
    }
    return false;
  });

  webview.sendFromWebview({ type: "prompt", text: "first turn" });
  webview.sendFromWebview({ type: "prompt", text: "second turn" });

  await bothComplete;

  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [
      ["user", "first turn"],
      ["assistant", "echo:first turn"],
      ["user", "second turn"],
      ["assistant", "echo:second turn"],
    ]
  );

  await deactivate();
});

test("Per-turn correlation token prevents late cancel() rejection from resetting a later turn", async (t) => {
  const mock = createMockVscode({ isTrusted: true });
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
  });

  const webview = attachMockWebview(ext.chatViewProvider);

  // Establish ACP host/session first so we can wrap host.cancel cleanly
  const warmupDone = webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );
  webview.sendFromWebview({ type: "prompt", text: "warmup" });
  await warmupDone;

  const host = ext.agentHost;
  assert.ok(host);
  const origCancel = host.cancel.bind(host);

  let cancelCallCount = 0;
  let rejectTurn1Cancel;
  const turn1CancelPromise = new Promise((_, reject) => {
    rejectTurn1Cancel = reject;
  });
  let releaseTurn2Cancel;
  const turn2CancelGate = new Promise((resolve) => {
    releaseTurn2Cancel = resolve;
  });

  host.cancel = async (sessionId) => {
    cancelCallCount += 1;
    if (cancelCallCount === 1) {
      await origCancel(sessionId);
      return turn1CancelPromise;
    }
    await turn2CancelGate;
    return origCancel(sessionId);
  };

  // Start Turn 1 ([slow-turn]) and cancel it while its cancel() promise stays pending
  const turn1Thought = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Thinking: working slowly..."
  );
  const turn1Cancelled = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn cancelled."
  );

  webview.sendFromWebview({ type: "prompt", text: "[slow-turn]" });
  await turn1Thought;
  const turn1CancelPromiseExec = mock.api.commands.executeCommand("koality.cancelTurn");
  await turn1Cancelled;

  // Start Turn 2 ([slow-turn]) and initiate cancel on Turn 2
  const turn2Thought = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Thinking: working slowly..."
  );
  webview.sendFromWebview({ type: "prompt", text: "[slow-turn]" });
  await turn2Thought;

  const turn2Cancelled = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn cancelled."
  );
  const turn2CancelPromiseExec = mock.api.commands.executeCommand("koality.cancelTurn");

  // Reject Turn 1's stale cancel() promise while Turn 2 is cancelling
  rejectTurn1Cancel(new Error("late turn 1 cancel failure"));
  assert.equal(await turn1CancelPromiseExec, false);

  // A duplicate cancel on Turn 2 must still see Turn 2 as already cancelling (not reset!)
  assert.equal(await mock.api.commands.executeCommand("koality.cancelTurn"), true);
  assert.equal(cancelCallCount, 2);

  releaseTurn2Cancel();
  assert.equal(await turn2CancelPromiseExec, true);
  await turn2Cancelled;
  assert.equal(ext.chatViewProvider.getLatestMilestone(), "Turn cancelled.");

  await deactivate();
});

test("Hung-turn and startup cancellation recover cleanly and unblock queued prompts", async (t) => {
  const mock = createMockVscode({ isTrusted: true });
  const context = { subscriptions: [] };

  t.after(async () => {
    await deactivate();
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
    cancelGraceTimeoutMs: 100,
  });

  const webview = attachMockWebview(ext.chatViewProvider);

  // 1. Startup cancel before ACP host initialization completes
  const startupCancelled = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn cancelled."
  );
  const startupPromptDone = ext.chatViewProvider.submitPrompt("cancel during startup");
  const startupCancelResult = await mock.api.commands.executeCommand("koality.cancelTurn");
  assert.equal(startupCancelResult, true);
  await startupPromptDone;
  await startupCancelled;
  assert.equal(ext.chatViewProvider.isTurnActive(), false);
  assert.equal(ext.agentHost, undefined);

  // 2. Hung-turn cancel ([hang]) triggers bounded grace stop and unblocks queued prompt
  const hangRunning = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Running prompt via Koality Harness ACP..."
  );
  const hangCancelled = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn cancelled."
  );
  const afterHangDone = webview.waitForNewMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );

  webview.sendFromWebview({ type: "prompt", text: "[hang]" });
  await hangRunning;
  const hungPid = ext.agentHost?.pid;
  assert.ok(typeof hungPid === "number" && hungPid > 0);

  webview.sendFromWebview({ type: "prompt", text: "after hang" });
  webview.sendFromWebview({ type: "cancel" });

  await hangCancelled;
  await afterHangDone;

  assert.equal(ext.chatViewProvider.isTurnActive(), false);
  assert.equal(isPidAlive(hungPid), false);
  assert.equal(ext.agentHost?.isRunning, true);
  assert.notEqual(ext.agentHost?.pid, hungPid);
  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [
      ["user", "cancel during startup"],
      ["user", "[hang]"],
      ["user", "after hang"],
      ["assistant", "echo:after hang"],
    ]
  );

  // 3. Live Workspace Trust revocation blocks subsequent prompt execution
  mock.api.workspace.isTrusted = false;
  await ext.chatViewProvider.submitPrompt("after trust revoked");
  const msgs = ext.chatViewProvider.getMessages();
  assert.equal(msgs[msgs.length - 1].role, "system");
  assert.match(msgs[msgs.length - 1].content, /Workspace is not trusted/);

  await deactivate();
});

test("Runtime retains agentCapabilities, forwards koality.defaultModel, and handles live config reload", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-rt-model-"));
  const modelAgentPath = path.join(tmpDir, "model-agent.mjs");
  writeFileSync(
    modelAgentPath,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { close: {} },
        },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "unsolicited-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "should be dropped" },
        },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-model:" + (msg.params?.model ?? "none") },
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "used=" + msg.params.sessionId },
        },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    }) + "\\n");
  }
});
`,
    "utf8",
  );

  const mock = createMockVscode({ isTrusted: true });
  const configListeners = [];
  let defaultModel = "claude-opus-4";
  let binaryPath = process.execPath;
  mock.api.window.showInformationMessage = async (message, ...items) => {
    mock.infoMessages.push(message);
    return items.includes("Restart Host") ? "Restart Host" : undefined;
  };
  mock.api.workspace = {
    isTrusted: true,
    onDidChangeConfiguration(listener) {
      configListeners.push(listener);
      return { dispose() {} };
    },
    getConfiguration() {
      return {
        get(key, fallback) {
          if (key === "defaultModel") return defaultModel;
          return fallback;
        },
        inspect(key) {
          if (key === "harnessBinaryPath") {
            return { key: "koality.harnessBinaryPath", defaultValue: "koality-harness", globalValue: binaryPath };
          }
          if (key === "permissionMode") {
            return { key: "koality.permissionMode", defaultValue: "ask", globalValue: "ask" };
          }
          return undefined;
        },
      };
    },
  };

  t.after(async () => {
    await deactivate();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const ext = await activate({ subscriptions: [] }, mock.api, {
    enableSessionSync: false,
    acpBinaryArgs: [modelAgentPath],
    acpCwd: repoRoot,
  });

  await ext.ensureAgentHost();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ext.chatViewProvider.getStreamBuffer(), "");
  assert.equal(ext.chatViewProvider.getMessages().length, 0);

  await ext.chatViewProvider.submitPrompt("check model");
  assert.equal(ext.agentCapabilities?.loadSession, true);
  assert.equal(ext.agentCapabilities?.promptCapabilities?.image, true);
  assert.equal(ext.getActiveSessionId(), "sess-model:claude-opus-4");
  assert.equal(ext.chatViewProvider.getMessages()[1].content, "used=sess-model:claude-opus-4");

  // Changing harnessBinaryPath while running prompts Restart Host and stops the host
  binaryPath = "/nonexistent/updated-harness";
  for (const listener of configListeners) {
    listener({ affectsConfiguration: (section) => section === "koality" });
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(mock.infoMessages.some((m) => /harnessBinaryPath/.test(m)));
  assert.equal(ext.agentHost, undefined);
  assert.equal(ext.agentCapabilities, undefined);

  await deactivate();
});

test("Runtime keeps acpSessionId and sessionSync aligned, drops unset updates, and caps turn buffer", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-rt-sync-align-"));
  const dbPath = path.join(tmpDir, "state.db");
  const writer = new DatabaseSync(dbPath);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  writer.exec(HARNESS_SCHEMA_SQL);
  writer
    .prepare(
      "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("sess-db-1", "DB Session 1", repoRoot, "anthropic", "claude", "interrupt", "2026-12-16T10:00:00Z", "2026-12-16T10:00:00Z");
  writer
    .prepare(
      "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("db-m1", "sess-db-1", 1, "user", "Pre-existing DB msg", 10, 5, null, "2026-12-16T10:00:01Z");

  const mock = createMockVscode({ isTrusted: true });
  t.after(async () => {
    await deactivate();
    if (writer.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const ext = await activate({ subscriptions: [] }, mock.api, {
    stateDbPath: dbPath,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
    contextLimitTokens: 1000,
    maxAssistantTurnChars: 45,
  });

  // Pre-populated DB hydrated on startup
  assert.equal(ext.getActiveSessionId(), "sess-db-1");
  assert.equal(ext.chatViewProvider.getMessages().length, 1);

  // Submitting prompt creates ACP session sess-1 and binds sessionSync.activeSessionId to sess-1
  // Even a long prompt response is capped to maxAssistantTurnChars (45)
  const longText = "A".repeat(80);
  await ext.chatViewProvider.submitPrompt(longText);
  assert.equal(ext.getActiveSessionId(), "sess-1");

  const msgsAfterTurn = ext.chatViewProvider.getMessages();
  const lastAssistant = msgsAfterTurn[msgsAfterTurn.length - 1];
  assert.equal(lastAssistant.role, "assistant");
  assert.equal(lastAssistant.content.length, 45);
  assert.ok(lastAssistant.content.endsWith("...[stream output truncated]"));

  // WAL write to sess-db-1 while active ACP session is sess-1 must NOT clobber sess-1 transcript
  writer
    .prepare(
      "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .run("db-m2", "sess-db-1", 2, "assistant", "Background DB write", 20, 10, null, "2026-12-16T10:00:02Z");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ext.getActiveSessionId(), "sess-1");

  // Switching to sess-db-1 via setActiveSessionId updates UI and resets acpSessionId so next prompt does not reuse sess-1
  ext.setActiveSessionId("sess-db-1");
  assert.equal(ext.getActiveSessionId(), "sess-db-1");
  assert.equal(ext.chatViewProvider.getMessages()[0].content, "Pre-existing DB msg");

  await ext.chatViewProvider.submitPrompt("fresh turn after switch");
  assert.equal(ext.getActiveSessionId(), "sess-2");

  // setActiveSessionId(null) clears messages, stream, and status bar
  ext.setActiveSessionId(null);
  assert.equal(ext.getActiveSessionId(), null);
  assert.deepEqual(ext.chatViewProvider.getMessages(), []);
  assert.equal(ext.chatViewProvider.getStreamBuffer(), "");
  assert.match(ext.statusBar.contextItem.text, /0 \/ 1000 tokens \(0%\)/);

  await deactivate();
});

test("koality.switchSession, koality.newSession, and koality.closeSession manage DB and ACP sessions", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-rt-sessions-"));
  const dbPath = path.join(tmpDir, "state.db");
  const writer = new DatabaseSync(dbPath);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  writer.exec(HARNESS_SCHEMA_SQL);

  const insertSession = writer.prepare(
    "INSERT INTO sessions (id, title, cwd, provider, model, busy_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertSession.run("sess-alpha", "Alpha Session", repoRoot, "anthropic", "claude", "interrupt", "2026-12-16T10:00:00Z", "2026-12-16T10:00:00Z");
  insertSession.run("sess-beta", "Beta Session", repoRoot, "openai", "gpt-5", "queue", "2026-12-16T11:00:00Z", "2026-12-16T11:00:00Z");

  const insertMsg = writer.prepare(
    "INSERT INTO messages (id, session_id, message_order, role, content, input_tokens, output_tokens, provider_data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  insertMsg.run("a1", "sess-alpha", 1, "user", "Alpha question", 50, 0, null, "2026-12-16T10:00:01Z");
  insertMsg.run("b1", "sess-beta", 1, "user", "Beta question", 250, 50, null, "2026-12-16T11:00:01Z");
  insertMsg.run("b2", "sess-beta", 2, "assistant", "Beta answer", 200, 100, null, "2026-12-16T11:00:02Z");

  let pickedLabel;
  const mock = createMockVscode({ isTrusted: true });
  const quickPickItemsSeen = [];
  mock.api.window.showQuickPick = async (items) => {
    quickPickItemsSeen.push(...items);
    if (pickedLabel) {
      return items.find((item) => (typeof item === "string" ? item === pickedLabel : item.label === pickedLabel || item.description === pickedLabel)) ?? items[0];
    }
    return items[0];
  };

  t.after(async () => {
    await deactivate();
    if (writer.isOpen) {
      writer.close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const ext = await activate({ subscriptions: [] }, mock.api, {
    stateDbPath: dbPath,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [mockAgentPath],
    acpCwd: repoRoot,
    contextLimitTokens: 1000,
  });

  // Initial active session is sess-beta (most recent updated_at)
  assert.equal(ext.getActiveSessionId(), "sess-beta");
  assert.match(ext.statusBar.contextItem.text, /600 \/ 1000 tokens \(60%\)/);

  // Switch via QuickPick to sess-alpha
  pickedLabel = "Alpha Session";
  const switchedId = await mock.api.commands.executeCommand("koality.switchSession");
  assert.equal(switchedId, "sess-alpha");
  assert.equal(quickPickItemsSeen.length, 2);
  assert.equal(ext.getActiveSessionId(), "sess-alpha");
  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [["user", "Alpha question"]]
  );
  assert.match(ext.statusBar.contextItem.text, /50 \/ 1000 tokens \(5%\)/);

  // Ensure ACP host is running, then switch to "seeded-session" (replayed via host.loadSession)
  await ext.ensureAgentHost();
  const seededSwitched = await mock.api.commands.executeCommand("koality.switchSession", "seeded-session");
  assert.equal(seededSwitched, "seeded-session");
  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [
      ["user", "previous question"],
      ["assistant", "previous answer"],
    ]
  );

  // Start a new session without reloading extension host
  const newSessionId = await mock.api.commands.executeCommand("koality.newSession");
  assert.ok(typeof newSessionId === "string" && newSessionId.startsWith("sess-"));
  assert.equal(ext.getActiveSessionId(), newSessionId);
  assert.deepEqual(ext.chatViewProvider.getMessages(), []);
  assert.match(ext.statusBar.contextItem.text, /0 \/ 1000 tokens \(0%\)/);

  // Prompt inside the new session works
  await ext.chatViewProvider.submitPrompt("hello new session");
  assert.deepEqual(
    ext.chatViewProvider.getMessages().map((m) => [m.role, m.content]),
    [
      ["user", "hello new session"],
      ["assistant", "echo:hello new session"],
    ]
  );

  // Close the active session cleanly
  const closed = await mock.api.commands.executeCommand("koality.closeSession");
  assert.equal(closed, true);
  assert.equal(ext.getActiveSessionId(), null);
  assert.deepEqual(ext.chatViewProvider.getMessages(), []);

  await deactivate();
});

test("Runtime wires WorktreeDiscoveryService and SpokeManagerService across git, non-git, and CLI sync flows", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-rt-spokes-"));
  const repoDir = path.join(tmpDir, "repo");
  const wtDir = path.join(tmpDir, "wt-feature");
  const nonGitDir = path.join(tmpDir, "non-git");
  const spokeDir = path.join(tmpDir, "sec-spoke");

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(nonGitDir, { recursive: true });
  mkdirSync(path.join(spokeDir, "routing"), { recursive: true });

  const runGit = (cwd, args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(repoDir, "README.md"), "# Spoke Repo\n", "utf8");
  runGit(repoDir, ["add", "README.md"]);
  runGit(repoDir, ["commit", "-m", "chore: init"]);
  runGit(repoDir, ["worktree", "add", "-b", "feat/runtime-wt", wtDir]);

  const claimsDir = path.join(repoDir, ".git", "worktree-claims");
  mkdirSync(claimsDir, { recursive: true });
  writeFileSync(
    path.join(claimsDir, "wt-feature.json"),
    JSON.stringify({
      slug: "wt-feature",
      branch: "feat/runtime-wt",
      path: wtDir,
      areas: ["extensions/koality-assured-core"],
      agent: "leo",
      created_at: new Date().toISOString(),
    }),
    "utf8"
  );

  writeFileSync(
    path.join(spokeDir, "routing", "areas.yaml"),
    "areas:\n  - id: security\n    purpose: Security checks\n",
    "utf8"
  );

  const cliConfigPath = path.join(tmpDir, "harness-cli.json");
  writeFileSync(
    cliConfigPath,
    JSON.stringify({
      harnesses: [
        {
          id: "core",
          name: "Core Hub",
          path: repoDir,
          domain: "core",
          registered_at: "2026-12-01T00:00:00Z",
          last_switched_at: "2026-12-10T00:00:00Z",
          is_active: true,
          live: true,
        },
        {
          id: "sec-spoke",
          name: "Security Spoke",
          path: spokeDir,
          domain: "security",
          registered_at: "2026-12-05T00:00:00Z",
          last_switched_at: null,
          is_active: false,
          live: true,
        },
      ],
      syncResults: {
        "sec-spoke:dry": {
          ok: true,
          spoke: "Security Spoke",
          spoke_id: "sec-spoke",
          ref: "main",
          dry_run: true,
          updates: ["AGENTS.md"],
          skipped_domain: [],
          regenerated_indexes: [],
          warnings: [],
        },
        "sec-spoke:apply": {
          ok: true,
          spoke: "Security Spoke",
          spoke_id: "sec-spoke",
          ref: "main",
          dry_run: false,
          updates: [],
          skipped_domain: [],
          regenerated_indexes: ["routing/area-map.md"],
          warnings: [],
        },
      },
    }),
    "utf8"
  );

  t.after(async () => {
    await deactivate();
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // 1. Git worktree + mock CLI discovery, switchSpoke, and syncBaseline
  const mock = createMockVscode({ isTrusted: true });
  mock.api.workspace.workspaceFolders = [{ uri: { fsPath: wtDir }, name: "wt-feature" }];
  const ext = await activate({ subscriptions: [] }, mock.api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    spokeBinaryPath: process.execPath,
    spokeCliArgsPrefix: [mockCliPath],
    spokeCliEnv: { MOCK_HARNESS_CONFIG: cliConfigPath },
  });

  const discoveryRes = await mock.api.commands.executeCommand("koality.refreshWorktrees");
  assert.equal(discoveryRes.isGitRepo, true);
  assert.equal(ext.worktreeViewProvider.getWorktrees().length, 2);
  const activeWt = ext.worktreeViewProvider.getWorktrees().find((w) => w.active);
  assert.equal(activeWt?.branch, "feat/runtime-wt");
  assert.equal(activeWt?.claims.length, 1);
  assert.match(ext.statusBar.worktreeItem.text, /wt-feature \(feat\/runtime-wt\)/);

  const switched = await mock.api.commands.executeCommand("koality.switchSpoke", "sec-spoke");
  assert.equal(switched?.id, "sec-spoke");
  assert.match(ext.statusBar.spokeItem.text, /Security Spoke/);
  assert.deepEqual(ext.spokeManager.getLastCatalogSnapshot()?.areaIds, ["security"]);

  const syncRes = await mock.api.commands.executeCommand("koality.syncBaseline", "sec-spoke");
  assert.equal(syncRes?.ok, true);
  assert.equal(ext.spokeHubViewProvider.getSpokes().find((s) => s.id === "sec-spoke")?.syncStatus, "in_sync");
  assert.ok(ext.spokeHubViewProvider.getDriftPreview("sec-spoke"));

  await deactivate();

  // 2. Non-git workspace degrades gracefully without crashing
  const nonGitMock = createMockVscode({ isTrusted: true });
  nonGitMock.api.workspace.workspaceFolders = [{ uri: { fsPath: nonGitDir }, name: "non-git" }];
  const nonGitExt = await activate({ subscriptions: [] }, nonGitMock.api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    spokeBinaryPath: "nonexistent-harness-xyz",
  });
  const nonGitRes = await nonGitMock.api.commands.executeCommand("koality.refreshWorktrees");
  assert.equal(nonGitRes?.isGitRepo, false);
  assert.deepEqual(nonGitExt.worktreeViewProvider.getWorktrees(), []);
  assert.match(nonGitExt.statusBar.worktreeItem.text, /no-git/);

  await deactivate();
});

test("Nadia-03/Nadia-06: Runtime gates inactive/wrong-session permissions, closes superseded sessions, handles newSession errors, and checks startingHost on config change", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-rt-nadia-"));
  const agentPath = path.join(tmpDir, "nadia-agent.mjs");
  writeFileSync(
    agentPath,
    `
import { createInterface } from "node:readline";
const closedSessions = [];
let lastIdlePermDecision = null;
let sessionSeq = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.id === "perm-idle-sess") {
      lastIdlePermDecision = msg.result?.decision ?? null;
    }
    return;
  }
  if (msg.method === "initialize") {
    const delay = process.argv.includes("--delay-init") ? 150 : 0;
    const reply = () => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {} },
          },
        },
      }) + "\\n");
    };
    if (delay > 0) {
      setTimeout(reply, delay);
    } else {
      reply();
    }
  } else if (msg.method === "session/new") {
    if (process.env.FAIL_NEW_SESSION === "1") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "session creation rejected" },
      }) + "\\n");
      return;
    }
    sessionSeq += 1;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-n-" + sessionSeq },
    }) + "\\n");
  } else if (msg.method === "session/close") {
    closedSessions.push(msg.params.sessionId);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32001, message: "session not found" },
    }) + "\\n");
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "[get-closed]") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify(closedSessions) },
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
    if (text === "[wrong-session-perm]") {
      // Request permission for sess-n-3 while active extension session is sess-n-2
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: "perm-wrong-sess",
        method: "session/request_permission",
        params: {
          sessionId: "sess-n-3",
          toolCall: { toolCallId: "t-wrong", name: "edit_file", rawInput: { path: "README.md" } },
        },
      }) + "\\n");
      const permResp = await new Promise((resolve) => {
        const onLine = (respLine) => {
          const parsed = JSON.parse(respLine);
          if (parsed.id === "perm-wrong-sess") {
            rl.off("line", onLine);
            resolve(parsed);
          }
        };
        rl.on("line", onLine);
      });
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "wrong-perm=" + permResp.result?.decision },
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
    if (text === "[trigger-idle-perm]") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: "perm-idle-sess",
          method: "session/request_permission",
          params: {
            sessionId: msg.params.sessionId,
            toolCall: { toolCallId: "t-idle", name: "edit_file", rawInput: { path: "README.md" } },
          },
        }) + "\\n");
      }, 15);
      return;
    }
    if (text === "[get-idle-perm]") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "idle-perm=" + String(lastIdlePermDecision) },
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    "utf8"
  );

  const mock = createMockVscode({ isTrusted: true });
  const warningPrompts = [];
  mock.api.window.showWarningMessage = async (msg) => {
    warningPrompts.push(msg);
    return "Allow Once";
  };

  t.after(async () => {
    await deactivate();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const ext = await activate({ subscriptions: [] }, mock.api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [agentPath],
    acpCwd: repoRoot,
  });

  // 1. Start session, then verify wrong-session permission request fails closed without prompting
  const s1 = await mock.api.commands.executeCommand("koality.newSession");
  assert.equal(s1, null); // host not started yet
  await ext.chatViewProvider.submitPrompt("hello");
  assert.equal(ext.getActiveSessionId(), "sess-n-1");

  const host = ext.agentHost;
  assert.ok(host);

  // Switch to a second session WITHOUT closing sess-n-1 via setActiveSessionId?
  // First create sess-n-2 while keeping sess-n-1 closed via koality.newSession,
  // and verify creating sess-n-2 closes sess-n-1 cleanly.
  const s2 = await mock.api.commands.executeCommand("koality.newSession");
  assert.equal(s2, "sess-n-2");
  await ext.chatViewProvider.submitPrompt("[get-closed]");
  const closedReply = ext.chatViewProvider.getMessages().at(-1)?.content ?? "[]";
  assert.deepEqual(JSON.parse(closedReply), ["sess-n-1"]);

  // Verify wrong-session permission request (sess-n-3 while active extension session is sess-n-2) fails closed
  await host.newSession(repoRoot, []); // creates sess-n-3 on host without updating acpSessionId (still sess-n-2)
  await ext.chatViewProvider.submitPrompt("[wrong-session-perm]");
  assert.equal(ext.chatViewProvider.getMessages().at(-1)?.content, "wrong-perm=deny");
  assert.equal(warningPrompts.length, 0);

  // Verify idle permission request (activeTurn === undefined) also fails closed without prompting
  await ext.chatViewProvider.submitPrompt("[trigger-idle-perm]");
  await new Promise((r) => setTimeout(r, 45));
  await ext.chatViewProvider.submitPrompt("[get-idle-perm]");
  assert.equal(ext.chatViewProvider.getMessages().at(-1)?.content, "idle-perm=deny");
  assert.equal(warningPrompts.length, 0);

  // 3. Switching session also closes superseded sess-n-2 cleanly
  await mock.api.commands.executeCommand("koality.switchSession", "other-local-sess");
  const s4 = await mock.api.commands.executeCommand("koality.newSession");
  assert.equal(s4, "sess-n-4");
  await ext.chatViewProvider.submitPrompt("[get-closed]");
  const closedAfterSwitch = ext.chatViewProvider.getMessages().at(-1)?.content ?? "[]";
  assert.deepEqual(JSON.parse(closedAfterSwitch), ["sess-n-1", "sess-n-2"]);

  // 4. koality.newSession catches newSession RPC failures cleanly without unhandled rejection
  const origNewSession = host.newSession.bind(host);
  host.newSession = async () => {
    throw new Error("boom-new-session");
  };
  const failedNew = await mock.api.commands.executeCommand("koality.newSession");
  assert.equal(failedNew, null);
  assert.match(ext.chatViewProvider.getLatestMilestone(), /Failed to start new ACP session: boom-new-session/);
  host.newSession = origNewSession;
  await deactivate();

  // 5. handleRuntimeConfigChange checks startingHost mid-startup and prompts Restart Host
  const startupMock = createMockVscode({ isTrusted: true });
  const startupConfigListeners = [];
  let startupBinary = process.execPath;
  startupMock.api.window.showInformationMessage = async (msg, ...items) => {
    startupMock.infoMessages.push(msg);
    return items.includes("Restart Host") ? "Restart Host" : undefined;
  };
  startupMock.api.workspace = {
    isTrusted: true,
    onDidChangeConfiguration(listener) {
      startupConfigListeners.push(listener);
      return { dispose() {} };
    },
    getConfiguration() {
      return {
        get: (_k, d) => d,
        inspect(key) {
          if (key === "harnessBinaryPath") {
            return { key: "koality.harnessBinaryPath", defaultValue: "koality-harness", globalValue: startupBinary };
          }
          if (key === "permissionMode") {
            return { key: "koality.permissionMode", defaultValue: "ask", globalValue: "ask" };
          }
          return undefined;
        },
      };
    },
  };

  const startupExt = await activate({ subscriptions: [] }, startupMock.api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    acpBinaryArgs: [agentPath, "--delay-init"],
    acpCwd: repoRoot,
  });

  // Trigger startup, wait briefly so host is in startingHost (awaiting delayed initialize)
  const ensurePromise = startupExt.ensureAgentHost();
  await new Promise((r) => setTimeout(r, 30));
  startupBinary = "/nonexistent/reloaded-harness";
  for (const listener of startupConfigListeners) {
    listener({ affectsConfiguration: (s) => s === "koality" });
  }
  await assert.rejects(() => ensurePromise, /cancelled|stopped/i);
  assert.ok(startupMock.infoMessages.some((m) => /harnessBinaryPath/.test(m)));
  await deactivate();
});
