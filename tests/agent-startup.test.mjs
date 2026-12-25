import assert from "node:assert/strict";
import test from "node:test";

import {
  activate,
  executeAgentStartupFocus,
} from "../extensions/koality-assured-core/src/extension.ts";
import {
  StatusBarAlignment,
  TreeItemCollapsibleState,
} from "../extensions/koality-assured-core/src/vscodeApi.ts";

function createAgentFirstMockVscode({ trusted = true, startupMode = "agent" } = {}) {
  const registeredWebviewViews = new Map();
  const registeredTreeProviders = new Map();
  const registeredCommands = new Map();
  const executedCommands = [];
  const statusBarItems = [];
  const warnings = [];
  const infoMessages = [];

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

  const configInspection = {
    startupMode: { key: "startupMode", defaultValue: "agent", globalValue: startupMode },
  };

  const api = {
    window: {
      registerWebviewViewProvider(viewId, provider) {
        registeredWebviewViews.set(viewId, provider);
        return { dispose: () => registeredWebviewViews.delete(viewId) };
      },
      registerTreeDataProvider(viewId, provider) {
        registeredTreeProviders.set(viewId, provider);
        return { dispose: () => registeredTreeProviders.delete(viewId) };
      },
      createStatusBarItem(alignment, priority) {
        const item = {
          alignment,
          priority,
          text: "",
          tooltip: undefined,
          command: undefined,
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
        warnings.push(message);
        return undefined;
      },
      async showQuickPick(items) {
        return items[0];
      },
    },
    commands: {
      registerCommand(command, callback) {
        registeredCommands.set(command, callback);
        return { dispose: () => registeredCommands.delete(command) };
      },
      async executeCommand(command, ...args) {
        executedCommands.push({ command, args });
        const handler = registeredCommands.get(command);
        if (handler) {
          return handler(...args);
        }
        return undefined;
      },
    },
    workspace: {
      isTrusted: trusted,
      workspaceFolders: [{ uri: { fsPath: "C:/Code/KA/koality-assured-ide" } }],
      getConfiguration() {
        return {
          get(key, defaultValue) {
            const inspected = configInspection[key];
            if (inspected && typeof inspected.globalValue !== "undefined") {
              return inspected.globalValue;
            }
            return defaultValue;
          },
          inspect(key) {
            return configInspection[key];
          },
        };
      },
    },
    EventEmitter: MockEventEmitter,
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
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
    StatusBarAlignment,
  };

  return {
    api,
    executedCommands,
    statusBarItems,
    warnings,
    infoMessages,
    registeredCommands,
  };
}

const ACTIVATE_OPTIONS = { enableSessionSync: false, enableSpokeDiscovery: false };

test("activation boots agent-first: reveals harness view and focuses Agent Chat by default", async () => {
  const mock = createAgentFirstMockVscode({ trusted: true, startupMode: "agent" });
  const context = { subscriptions: [] };

  await activate(context, mock.api, ACTIVATE_OPTIONS);

  assert.deepEqual(
    mock.executedCommands.map((entry) => entry.command),
    [
      "workbench.view.extension.koality-harness",
      "koality.chatView.focus",
    ]
  );

  const agentItem = mock.statusBarItems.find((item) => item.name === "Koality Agent Mode");
  assert.ok(agentItem, "expected a dedicated agent mode status bar item");
  assert.equal(agentItem.visible, true);
  assert.match(agentItem.text, /Agent/);
  assert.equal(agentItem.command, "koality.openChat");
});

test("activation skips the agent-first boot when koality.startupMode is editor", async () => {
  const mock = createAgentFirstMockVscode({ trusted: true, startupMode: "editor" });
  const context = { subscriptions: [] };

  await activate(context, mock.api, ACTIVATE_OPTIONS);

  assert.equal(
    mock.executedCommands.some((entry) => entry.command === "workbench.view.extension.koality-harness"),
    false
  );
  assert.equal(
    mock.executedCommands.some((entry) => entry.command === "koality.chatView.focus"),
    false
  );

  const agentItem = mock.statusBarItems.find((item) => item.name === "Koality Agent Mode");
  assert.ok(agentItem);
  assert.match(agentItem.text, /Editor/);
});

test("untrusted workspaces stay safe: no workbench commands are executed on activation", async () => {
  const mock = createAgentFirstMockVscode({ trusted: false, startupMode: "agent" });
  const context = { subscriptions: [] };

  await activate(context, mock.api, ACTIVATE_OPTIONS);

  assert.equal(mock.executedCommands.length, 0);
});

test("invalid koality.startupMode values fall back to the agent default", async () => {
  const mock = createAgentFirstMockVscode({ trusted: true, startupMode: "command-palette" });
  const context = { subscriptions: [] };

  await activate(context, mock.api, ACTIVATE_OPTIONS);

  assert.deepEqual(
    mock.executedCommands.map((entry) => entry.command),
    [
      "workbench.view.extension.koality-harness",
      "koality.chatView.focus",
    ]
  );
  const agentItem = mock.statusBarItems.find((item) => item.name === "Koality Agent Mode");
  assert.match(agentItem.text, /Agent/);
});

test("agent-first boot degrades gracefully when the workbench rejects view commands", async () => {
  const mock = createAgentFirstMockVscode({ trusted: true, startupMode: "agent" });
  mock.api.commands.executeCommand = async (command) => {
    mock.executedCommands.push({ command, args: [] });
    if (command === "workbench.view.extension.koality-harness") {
      throw new Error("command 'workbench.view.extension.koality-harness' not found");
    }
    return undefined;
  };
  const context = { subscriptions: [] };

  await assert.doesNotReject(
    () => activate(context, mock.api, ACTIVATE_OPTIONS)
  );
  assert.deepEqual(
    mock.executedCommands.map((entry) => entry.command),
    ["workbench.view.extension.koality-harness"]
  );
});

test("executeAgentStartupFocus is a no-op when the commands surface is unavailable", async () => {
  const trustedApi = {
    workspace: { isTrusted: true },
    commands: undefined,
  };
  assert.equal(await executeAgentStartupFocus(trustedApi, "agent"), false);

  const missingWorkspaceApi = { commands: { executeCommand: async () => undefined } };
  assert.equal(await executeAgentStartupFocus(missingWorkspaceApi, "agent"), false);

  assert.equal(
    await executeAgentStartupFocus(
      { workspace: { isTrusted: true }, commands: { executeCommand: async () => undefined } },
      "editor"
    ),
    false
  );
});
