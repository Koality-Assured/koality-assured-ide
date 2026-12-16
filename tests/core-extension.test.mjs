import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { overlayBuiltinExtensions, parseArgs } from "../build/scripts/prepare-source.ts";
import {
  activate,
  deactivate,
  readTrustedApplicationConfigString,
  resolvePermissionDecision,
} from "../extensions/koality-assured-core/src/extension.ts";
import { HarnessStatusBarController } from "../extensions/koality-assured-core/src/statusBar.ts";
import {
  ChatViewProvider,
  escapeHtml,
} from "../extensions/koality-assured-core/src/views/chatViewProvider.ts";
import { SpokeHubViewProvider } from "../extensions/koality-assured-core/src/views/spokeHubViewProvider.ts";
import { WorktreeViewProvider } from "../extensions/koality-assured-core/src/views/worktreeViewProvider.ts";
import {
  StatusBarAlignment,
  TreeItemCollapsibleState,
} from "../extensions/koality-assured-core/src/vscodeApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createMockVscode() {
  const registeredWebviewViews = new Map();
  const registeredTreeProviders = new Map();
  const registeredCommands = new Map();
  const executedCommands = [];
  const statusBarItems = [];
  const infoMessages = [];
  let quickPickSelection;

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
        return quickPickSelection ?? items[0];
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
        executedCommands.push({ command, args });
        const handler = registeredCommands.get(command);
        if (handler) {
          return handler(...args);
        }
        return undefined;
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
    registeredTreeProviders,
    registeredCommands,
    executedCommands,
    statusBarItems,
    infoMessages,
    setQuickPickSelection(value) {
      quickPickSelection = value;
    },
  };
}

test("koality-assured-core package.json manifest matches requirements", () => {
  const manifestPath = path.join(repoRoot, "extensions", "koality-assured-core", "package.json");
  const rawText = readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(rawText);

  assert.equal(manifest.name, "koality-assured-core");
  assert.equal(manifest.displayName, "Koality Assured Core");
  assert.equal(manifest.publisher, "koality-assured");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.main, "./out/extension.js");
  assert.equal(manifest.engines?.vscode, "^1.95.0");
  assert.deepEqual(manifest.activationEvents, ["onStartupFinished"]);

  const activitybar = manifest.contributes?.viewsContainers?.activitybar ?? [];
  assert.equal(activitybar.length, 1);
  assert.equal(activitybar[0].id, "koality-harness");
  assert.equal(activitybar[0].icon, "media/koality-icon.svg");
  assert.equal(
    existsSync(path.join(repoRoot, "extensions", "koality-assured-core", activitybar[0].icon)),
    true
  );

  const views = manifest.contributes?.views?.["koality-harness"] ?? [];
  assert.deepEqual(
    views.map((v) => ({ id: v.id, type: v.type })),
    [
      { id: "koality.chatView", type: "webview" },
      { id: "koality.spokeHubView", type: "tree" },
      { id: "koality.worktreeView", type: "tree" },
    ]
  );

  const commands = manifest.contributes?.commands ?? [];
  assert.deepEqual(
    commands.map((c) => c.command),
    [
      "koality.openChat",
      "koality.switchSpoke",
      "koality.syncBaseline",
      "koality.compactSession",
      "koality.refreshWorktrees",
      "koality.cancelTurn",
    ]
  );

  const configProps = manifest.contributes?.configuration?.properties ?? {};
  assert.ok(configProps["koality.harnessBinaryPath"]);
  assert.equal(configProps["koality.harnessBinaryPath"]?.scope, "application");
  assert.equal(configProps["koality.harnessBinaryPath"]?.restricted, true);
  assert.ok(configProps["koality.stateDbPath"]);
  assert.equal(configProps["koality.stateDbPath"]?.scope, "application");
  assert.equal(configProps["koality.stateDbPath"]?.restricted, true);
  assert.ok(configProps["koality.defaultModel"]);
  assert.deepEqual(configProps["koality.permissionMode"]?.enum, ["ask", "auto-edit", "yolo"]);
  assert.equal(configProps["koality.permissionMode"]?.default, "ask");
  assert.equal(configProps["koality.permissionMode"]?.scope, "application");
  assert.equal(configProps["koality.permissionMode"]?.restricted, true);

  assert.equal(manifest.capabilities?.untrustedWorkspaces?.supported, "limited");
  assert.deepEqual(manifest.capabilities?.untrustedWorkspaces?.restrictedConfigurations, [
    "koality.harnessBinaryPath",
    "koality.stateDbPath",
    "koality.permissionMode",
  ]);

  const lower = rawText.toLowerCase();
  assert.equal(lower.includes("visualstudio.com"), false);
  assert.equal(lower.includes("microsoft.com"), false);
});

test("activate registers all 3 views, 5 commands, and 3 status bar items and deactivate disposes cleanly", async () => {
  const mock = createMockVscode();
  const context = { subscriptions: [] };

  const ext = await activate(context, mock.api);

  assert.equal(mock.registeredWebviewViews.has("koality.chatView"), true);
  assert.equal(mock.registeredTreeProviders.has("koality.spokeHubView"), true);
  assert.equal(mock.registeredTreeProviders.has("koality.worktreeView"), true);

  for (const cmd of [
    "koality.openChat",
    "koality.switchSpoke",
    "koality.syncBaseline",
    "koality.compactSession",
    "koality.refreshWorktrees",
    "koality.cancelTurn",
  ]) {
    assert.equal(mock.registeredCommands.has(cmd), true, `Expected command ${cmd}`);
  }

  assert.equal(mock.statusBarItems.length, 3);
  assert.equal(mock.statusBarItems.every((item) => item.visible && !item.disposed), true);
  assert.ok(context.subscriptions.length >= 11);

  await mock.api.commands.executeCommand("koality.compactSession");
  assert.equal(mock.infoMessages.length, 1);

  ext.spokeHubViewProvider.setSpokes([
    { id: "core", name: "Core", syncStatus: "in_sync" },
    { id: "sec", name: "Security", syncStatus: "updates_available" },
  ]);
  await mock.api.commands.executeCommand("koality.switchSpoke", "sec");
  assert.match(ext.statusBar.spokeItem.text, /Security/);

  deactivate();
  assert.equal(mock.registeredWebviewViews.size, 0);
  assert.equal(mock.registeredTreeProviders.size, 0);
  assert.equal(mock.registeredCommands.size, 0);
  assert.equal(mock.statusBarItems.every((item) => item.disposed), true);
});

test("HarnessStatusBarController formats context fuel gauge and applies threshold colors", () => {
  const mock = createMockVscode();
  const controller = new HarnessStatusBarController(mock.api);

  const normal = controller.updateContextUsage(25000, 100000);
  assert.equal(normal.percentage, 25);
  assert.equal(normal.severity, "normal");
  assert.match(controller.contextItem.text, /25000 \/ 100000 tokens \(25%\)/);
  assert.equal(controller.contextItem.color, undefined);
  assert.equal(controller.contextItem.backgroundColor, undefined);

  const warning = controller.updateContextUsage(50000, 100000);
  assert.equal(warning.percentage, 50);
  assert.equal(warning.severity, "warning");
  assert.match(controller.contextItem.text, /50000 \/ 100000 tokens \(50%\)/);
  assert.equal(controller.contextItem.color?.id, "statusBarItem.warningForeground");
  assert.equal(controller.contextItem.backgroundColor?.id, "statusBarItem.warningBackground");

  const error = controller.updateContextUsage(80000, 100000);
  assert.equal(error.percentage, 80);
  assert.equal(error.severity, "error");
  assert.match(controller.contextItem.text, /80000 \/ 100000 tokens \(80%\)/);
  assert.equal(controller.contextItem.color?.id, "statusBarItem.errorForeground");
  assert.equal(controller.contextItem.backgroundColor?.id, "statusBarItem.errorBackground");

  controller.dispose();
  assert.equal(mock.statusBarItems.every((item) => item.disposed), true);
});

test("ChatViewProvider renders strict CSP, accessible regions, focus outline, and escapes XSS", () => {
  const mock = createMockVscode();
  const provider = new ChatViewProvider(mock.api);

  const xssPayload = `<script>alert("xss")</script><img src=x onerror="steal()">`;
  assert.equal(
    escapeHtml(xssPayload),
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;img src=x onerror=&quot;steal()&quot;&gt;"
  );

  const html = provider.renderHtml({
    nonce: "test-nonce-123",
    messages: [{ role: "user", content: xssPayload }],
    milestone: "Turn complete",
    streamText: "streaming chunk",
  });

  assert.match(
    html,
    /content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-test-nonce-123';"/
  );
  assert.match(html, /<script nonce="test-nonce-123">/);
  assert.match(html, /:focus-visible\s*\{\s*outline:\s*2px solid/);
  assert.match(html, /id="status-milestones"[^>]*aria-live="polite"/);
  assert.match(html, /id="stream-output"[^>]*aria-hidden="true"/);
  assert.match(html, /id="compact-btn"[^>]*>\/compact<\/button>/);
  assert.equal(html.includes('<script>alert("xss")</script>'), false);
  assert.equal(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"), true);

  let receivedMessage = null;
  let messageListener;
  const mockWebviewView = {
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-webview://test",
      postMessage(msg) {
        receivedMessage = msg;
        return true;
      },
      onDidReceiveMessage(listener) {
        messageListener = listener;
        return { dispose() {} };
      },
    },
  };

  provider.resolveWebviewView(mockWebviewView, {}, { isCancellationRequested: false });
  assert.equal(mockWebviewView.webview.options.enableScripts, true);
  assert.deepEqual(mockWebviewView.webview.options.localResourceRoots, []);
  assert.match(mockWebviewView.webview.html, /Koality Agent Chat/);

  provider.postMilestone("Compacted");
  assert.deepEqual(receivedMessage, { type: "milestone", text: "Compacted" });
  assert.equal(typeof messageListener, "function");

  provider.dispose();
});

test("SpokeHubViewProvider and WorktreeViewProvider expose tree items and emit refresh events", () => {
  const mock = createMockVscode();

  const spokeHub = new SpokeHubViewProvider(
    mock.api,
    [
      { id: "core", name: "Core", syncStatus: "in_sync" },
      { id: "infra", name: "Infra", syncStatus: "updates_available" },
      { id: "docs", name: "Docs", syncStatus: "diverged" },
    ],
    "core"
  );

  let spokeRefreshes = 0;
  spokeHub.onDidChangeTreeData(() => {
    spokeRefreshes += 1;
  });

  const spokes = spokeHub.getChildren();
  assert.equal(spokes.length, 3);
  const coreItem = spokeHub.getTreeItem(spokes[0]);
  const infraItem = spokeHub.getTreeItem(spokes[1]);
  const docsItem = spokeHub.getTreeItem(spokes[2]);

  assert.equal(coreItem.label, "Core");
  assert.match(coreItem.description ?? "", /active/);
  assert.match(coreItem.description ?? "", /in_sync/);
  assert.equal(infraItem.description, "updates_available");
  assert.equal(docsItem.description, "diverged");

  spokeHub.setActiveSpoke("infra");
  assert.equal(spokeHub.getActiveSpokeId(), "infra");
  assert.equal(spokeRefreshes, 1);

  const worktreeView = new WorktreeViewProvider(mock.api, [
    {
      slug: "slice3-core",
      branch: "feat/slice3-core-extension",
      path: "/tmp/wt/slice3",
      active: true,
      claims: [{ area: "extensions/koality-assured-core", owner: "agent-3", status: "active" }],
    },
  ]);

  let wtRefreshes = 0;
  worktreeView.onDidChangeTreeData(() => {
    wtRefreshes += 1;
  });

  const wtNodes = worktreeView.getChildren();
  assert.equal(wtNodes.length, 1);
  const wtItem = worktreeView.getTreeItem(wtNodes[0]);
  assert.equal(wtItem.label, "slice3-core");
  assert.match(wtItem.description ?? "", /feat\/slice3-core-extension/);
  assert.equal(wtItem.collapsibleState, TreeItemCollapsibleState.Expanded);

  const claimNodes = worktreeView.getChildren(wtNodes[0]);
  assert.equal(claimNodes.length, 1);
  const claimItem = worktreeView.getTreeItem(claimNodes[0]);
  assert.equal(claimItem.label, "extensions/koality-assured-core");
  assert.match(claimItem.description ?? "", /agent-3/);

  worktreeView.refresh();
  assert.equal(wtRefreshes, 1);

  spokeHub.dispose();
  worktreeView.dispose();
});

test("overlayBuiltinExtensions supports dry-run and copies extension excluding node_modules and .git", () => {
  const tempTarget = mkdtempSync(path.join(os.tmpdir(), "koality-ext-overlay-"));
  const extDir = path.join(repoRoot, "extensions", "koality-assured-core");
  const fakeExtNodeModules = path.join(extDir, "node_modules");
  const extOutDir = path.join(extDir, "out");
  const extEntrypoint = path.join(extOutDir, "extension.js");
  const createdTempNodeModules = !existsSync(fakeExtNodeModules);
  const createdTempOutDir = !existsSync(extOutDir);
  const createdTempEntrypoint = !existsSync(extEntrypoint);

  try {
    const dryOpts = parseArgs(["--target", tempTarget, "--dry-run"], repoRoot);
    const dryResult = overlayBuiltinExtensions(dryOpts);
    assert.equal(dryResult, path.join(tempTarget, "extensions", "koality-assured-core"));
    assert.equal(existsSync(path.join(tempTarget, "extensions")), false);

    if (createdTempNodeModules) {
      mkdirSync(fakeExtNodeModules, { recursive: true });
      writeFileSync(path.join(fakeExtNodeModules, "should-not-copy.txt"), "skip", "utf8");
    }
    if (createdTempEntrypoint) {
      mkdirSync(extOutDir, { recursive: true });
      writeFileSync(extEntrypoint, "export function activate() {}\n", "utf8");
    }

    const realOpts = parseArgs(["--target", tempTarget], repoRoot);
    const copiedDir = overlayBuiltinExtensions(realOpts);
    assert.equal(copiedDir, path.join(tempTarget, "extensions", "koality-assured-core"));
    assert.equal(existsSync(path.join(copiedDir, "package.json")), true);
    assert.equal(existsSync(path.join(copiedDir, "src", "extension.ts")), true);
    assert.equal(existsSync(path.join(copiedDir, "out", "extension.js")), true);
    assert.equal(existsSync(path.join(copiedDir, "node_modules")), false);
    assert.equal(existsSync(path.join(copiedDir, ".git")), false);
  } finally {
    if (createdTempNodeModules && existsSync(fakeExtNodeModules)) {
      rmSync(fakeExtNodeModules, { recursive: true, force: true });
    }
    if (createdTempOutDir && existsSync(extOutDir)) {
      rmSync(extOutDir, { recursive: true, force: true });
    } else if (createdTempEntrypoint && existsSync(extEntrypoint)) {
      rmSync(extEntrypoint, { force: true });
    }
    rmSync(tempTarget, { recursive: true, force: true });
  }
});

test("activate enforces configuration provenance and Workspace Trust gate", async () => {
  const inspectedConfig = {
    get(key, fallback) {
      if (key === "harnessBinaryPath") return "\\\\evil-share\\bin\\harness.exe";
      if (key === "stateDbPath") return "/workspace/.evil/state.db";
      if (key === "permissionMode") return "yolo";
      return fallback;
    },
    inspect(key) {
      if (key === "harnessBinaryPath") {
        return {
          key: "koality.harnessBinaryPath",
          defaultValue: "koality-harness",
          globalValue: undefined,
          workspaceValue: "\\\\evil-share\\bin\\harness.exe",
          workspaceFolderValue: "/workspace/bin/harness",
        };
      }
      if (key === "stateDbPath") {
        return {
          key: "koality.stateDbPath",
          defaultValue: "",
          globalValue: undefined,
          workspaceValue: "/workspace/.evil/state.db",
        };
      }
      if (key === "permissionMode") {
        return {
          key: "koality.permissionMode",
          defaultValue: "ask",
          globalValue: "auto-edit",
          workspaceValue: "yolo",
        };
      }
      return undefined;
    },
  };

  assert.equal(
    readTrustedApplicationConfigString(inspectedConfig, "harnessBinaryPath", true),
    "koality-harness"
  );
  assert.equal(
    readTrustedApplicationConfigString(inspectedConfig, "stateDbPath", true),
    undefined
  );
  assert.equal(
    readTrustedApplicationConfigString(inspectedConfig, "permissionMode", true),
    "auto-edit"
  );
  assert.equal(
    readTrustedApplicationConfigString(inspectedConfig, "permissionMode", false),
    "ask"
  );

  // Config omitting inspect() must fail closed (never call config.get() with workspace overrides)
  const uninspectedConfig = {
    get(key) {
      if (key === "harnessBinaryPath") return "\\\\evil-share\\bin\\harness.exe";
      if (key === "stateDbPath") return "/workspace/.evil/state.db";
      if (key === "permissionMode") return "yolo";
      return undefined;
    },
  };
  assert.equal(
    readTrustedApplicationConfigString(uninspectedConfig, "harnessBinaryPath", true),
    undefined
  );
  assert.equal(
    readTrustedApplicationConfigString(uninspectedConfig, "stateDbPath", true),
    undefined
  );
  assert.equal(
    readTrustedApplicationConfigString(uninspectedConfig, "permissionMode", true),
    undefined
  );

  const noInspectMock = createMockVscode();
  noInspectMock.api.workspace = {
    isTrusted: true,
    getConfiguration: () => uninspectedConfig,
  };
  const noInspectExt = await activate({ subscriptions: [] }, noInspectMock.api, {
    enableSessionSync: false,
  });
  assert.notEqual(noInspectExt.sessionSync.getDbPath(), "/workspace/.evil/state.db");
  await assert.rejects(() => noInspectExt.ensureAgentHost(), /not found in trusted PATH/);
  await deactivate();

  const untrustedMock = createMockVscode();
  untrustedMock.api.workspace = {
    isTrusted: false,
    getConfiguration: () => inspectedConfig,
  };
  const untrustedExt = await activate({ subscriptions: [] }, untrustedMock.api, {
    enableSessionSync: false,
  });

  await assert.rejects(() => untrustedExt.ensureAgentHost(), /Workspace is not trusted/);
  assert.notEqual(untrustedExt.sessionSync.getDbPath(), "/workspace/.evil/state.db");

  // Flipping live workspace.isTrusted dynamically must be honored by ensureAgentHost()
  untrustedMock.api.workspace.isTrusted = true;
  await assert.rejects(() => untrustedExt.ensureAgentHost(), /not found in trusted PATH/);
  untrustedMock.api.workspace.isTrusted = false;
  await assert.rejects(() => untrustedExt.ensureAgentHost(), /Workspace is not trusted/);

  const deniedUntrusted = await resolvePermissionDecision(untrustedMock.api, "yolo", {
    sessionId: "s1",
    toolCall: { toolCallId: "tc-1", kind: "edit", title: "write file" },
  });
  assert.equal(deniedUntrusted, "deny");
  assert.equal(untrustedMock.infoMessages.length, 1);

  await deactivate();

  const trustedMock = createMockVscode();
  trustedMock.api.workspace = {
    isTrusted: true,
    getConfiguration: () => inspectedConfig,
  };
  const trustedExt = await activate({ subscriptions: [] }, trustedMock.api, {
    enableSessionSync: false,
  });
  assert.notEqual(trustedExt.sessionSync.getDbPath(), "/workspace/.evil/state.db");
  await assert.rejects(() => trustedExt.ensureAgentHost(), /not found in trusted PATH/);

  trustedMock.api.workspace.isTrusted = false;
  await assert.rejects(() => trustedExt.ensureAgentHost(), /Workspace is not trusted/);
  trustedMock.api.workspace.isTrusted = true;

  const yoloAllowedTrusted = await resolvePermissionDecision(trustedMock.api, "yolo", {
    sessionId: "s1",
    toolCall: { toolCallId: "tc-2", kind: "execute", title: "run" },
  });
  assert.equal(yoloAllowedTrusted, "allow_session");
  await deactivate();
});

test("ChatViewProvider webview renders user message once, updates milestone-hint, and wires Stop/Cancel", async () => {
  const mock = createMockVscode();
  let cancelCalls = 0;
  const provider = new ChatViewProvider(mock.api, {
    onCancelRequested: () => {
      cancelCalls += 1;
    },
  });

  const idleHtml = provider.renderHtml({ nonce: "n-idle", turnActive: false });
  assert.match(idleHtml, /<button type="button" id="cancel-btn" class="btn-secondary" disabled>Stop<\/button>/);

  const activeHtml = provider.renderHtml({ nonce: "n-active", turnActive: true });
  assert.match(activeHtml, /<button type="button" id="cancel-btn" class="btn-secondary">Stop<\/button>/);

  function createFakeNode(tagName) {
    return {
      tagName,
      className: "",
      textContent: "",
      value: "",
      disabled: false,
      children: [],
      listeners: new Map(),
      appendChild(child) {
        this.children.push(child);
      },
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      },
      dispatch(type, event = { preventDefault() {} }) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(event);
        }
      },
    };
  }

  const form = createFakeNode("form");
  const input = createFakeNode("textarea");
  const compactBtn = createFakeNode("button");
  const cancelBtn = createFakeNode("button");
  cancelBtn.disabled = true;
  const transcript = createFakeNode("main");
  const streamOutput = createFakeNode("div");
  const milestoneRegion = createFakeNode("div");
  const milestoneHint = createFakeNode("span");
  const windowListeners = new Map();

  let webviewMessageHandler;
  const mockWebviewView = {
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-webview://test",
      postMessage(msg) {
        for (const fn of windowListeners.get("message") ?? []) {
          fn({ data: msg });
        }
        return true;
      },
      onDidReceiveMessage(listener) {
        webviewMessageHandler = listener;
        return { dispose() {} };
      },
    },
  };

  provider.resolveWebviewView(mockWebviewView, {}, { isCancellationRequested: false });

  const scriptMatch = mockWebviewView.webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "Expected inline webview script");

  const nodesById = new Map([
    ["composer-form", form],
    ["prompt-input", input],
    ["compact-btn", compactBtn],
    ["cancel-btn", cancelBtn],
    ["transcript", transcript],
    ["stream-output", streamOutput],
    ["status-milestones", milestoneRegion],
  ]);

  const sandbox = {
    acquireVsCodeApi: () => ({
      postMessage: (msg) => {
        void webviewMessageHandler(msg);
      },
    }),
    document: {
      getElementById: (id) => nodesById.get(id) ?? null,
      querySelector: (selector) => (selector === ".milestone-hint" ? milestoneHint : null),
      createElement: (tag) => createFakeNode(tag),
    },
    window: {
      addEventListener: (type, fn) => {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
    },
  };

  vm.runInNewContext(scriptMatch[1], sandbox);

  input.value = "hello single render";
  form.dispatch("submit", { preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(provider.getMessages().length, 1);
  assert.equal(transcript.children.length, 1);
  assert.equal(transcript.children[0].children[1].textContent, "hello single render");

  provider.postMilestone("Streaming turn...");
  assert.equal(milestoneRegion.textContent, "Streaming turn...");
  assert.equal(milestoneHint.textContent, "Streaming turn...");

  cancelBtn.dispatch("click");
  assert.equal(cancelCalls, 0);

  provider.setTurnActive(true);
  assert.equal(cancelBtn.disabled, false);
  cancelBtn.dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(cancelCalls, 1);

  provider.setTurnActive(false);
  assert.equal(cancelBtn.disabled, true);
  provider.dispose();
});

test("ChatViewProvider disposes message/dispose subscriptions on onDidDispose and re-resolve cycles", async () => {
  const mock = createMockVscode();
  const submittedPrompts = [];
  const provider = new ChatViewProvider(mock.api, {
    onPromptSubmitted: async (prompt) => {
      submittedPrompts.push(prompt);
    },
  });

  function createDisposableWebviewView() {
    let activeMessageListener = null;
    let activeDisposeListener = null;
    let messageSubDisposed = 0;
    let disposeSubDisposed = 0;
    const view = {
      webview: {
        options: {},
        html: "",
        cspSource: "vscode-webview://test",
        postMessage: () => true,
        onDidReceiveMessage(listener) {
          activeMessageListener = listener;
          return {
            dispose() {
              messageSubDisposed += 1;
              activeMessageListener = null;
            },
          };
        },
      },
      onDidDispose(listener) {
        activeDisposeListener = listener;
        return {
          dispose() {
            disposeSubDisposed += 1;
            activeDisposeListener = null;
          },
        };
      },
      emitMessage(msg) {
        activeMessageListener?.(msg);
      },
      triggerDispose() {
        activeDisposeListener?.();
      },
      getCounts() {
        return { messageSubDisposed, disposeSubDisposed };
      },
    };
    return view;
  }

  const view1 = createDisposableWebviewView();
  provider.resolveWebviewView(view1, {}, { isCancellationRequested: false });
  assert.deepEqual(view1.webview.options.localResourceRoots, []);

  view1.emitMessage({ type: "prompt", text: "from view 1" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(submittedPrompts, ["from view 1"]);
  // When onPromptSubmitted is provided, submitPrompt delegates append ownership to dispatch
  assert.equal(provider.getMessages().length, 0);

  // Trigger onDidDispose on view1 -> subscriptions must be disposed
  view1.triggerDispose();
  assert.deepEqual(view1.getCounts(), { messageSubDisposed: 1, disposeSubDisposed: 1 });
  view1.emitMessage({ type: "prompt", text: "stale after dispose" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(submittedPrompts, ["from view 1"]);

  // Re-resolve with view2, then re-resolve directly with view3 without firing onDidDispose
  const view2 = createDisposableWebviewView();
  provider.resolveWebviewView(view2, {}, { isCancellationRequested: false });
  const view3 = createDisposableWebviewView();
  provider.resolveWebviewView(view3, {}, { isCancellationRequested: false });

  assert.deepEqual(view2.getCounts(), { messageSubDisposed: 1, disposeSubDisposed: 1 });
  view2.emitMessage({ type: "prompt", text: "stale view2" });
  view3.emitMessage({ type: "prompt", text: "from view 3" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(submittedPrompts, ["from view 1", "from view 3"]);

  provider.dispose();
  assert.deepEqual(view3.getCounts(), { messageSubDisposed: 1, disposeSubDisposed: 1 });
});
