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

  return {
    postedMessages,
    sendFromWebview(payload) {
      assert.equal(typeof messageListener, "function");
      messageListener(payload);
    },
    waitForMessage(predicate, timeoutMs = 4000) {
      const existing = postedMessages.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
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
