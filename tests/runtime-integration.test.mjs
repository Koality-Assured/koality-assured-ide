import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
  assert.equal(ext.compactionService.verifyCheckpointDigest(checkpoint, ["m1", "m2"]), true);

  const milestone = ext.chatViewProvider.getLatestMilestone();
  assert.ok(milestone.includes(checkpoint.checkpointId));
  assert.ok(milestone.includes(String(checkpoint.compactedMessageCount)));
  assert.ok(milestone.includes(checkpoint.digestSha256.slice(0, 12)));
  assert.ok(
    webview.postedMessages.some(
      (msg) => msg.type === "milestone" && msg.text.includes(checkpoint.checkpointId)
    )
  );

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
