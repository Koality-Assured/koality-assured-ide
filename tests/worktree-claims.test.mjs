import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { spawnAgentTask } from "../extensions/koality-assured-core/src/worktrees/agentTaskSpawnService.ts";
import { WorktreeClaimWatcher } from "../extensions/koality-assured-core/src/worktrees/claimWatcher.ts";
import {
  computeClaimContention,
  normalizeClaimAreaPath,
} from "../extensions/koality-assured-core/src/worktrees/claimContention.ts";
import {
  buildWorktreeVirtualUriString,
  parseWorktreeVirtualUri,
  resolveWorktreeFilePath,
  WorktreeDocumentAccessError,
  WorktreeDocumentService,
} from "../extensions/koality-assured-core/src/worktrees/worktreeDocumentProvider.ts";
import { WorktreeViewProvider } from "../extensions/koality-assured-core/src/views/worktreeViewProvider.ts";
import { TreeItemCollapsibleState } from "../extensions/koality-assured-core/src/vscodeApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mockCliPath = path.join(repoRoot, "tests", "fixtures", "mock-harness-cli.mjs");

function createWorktreeMockVscode(options = {}) {
  const isTrusted = options.isTrusted ?? true;
  const infoMessages = [];
  const shownDocuments = [];
  const quickPickCalls = [];
  const registeredFsProviders = new Map();
  const openedDocuments = [];
  const registeredCommands = new Map();
  const editorListeners = { active: [], visible: [] };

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

  function parseUriString(value) {
    const withoutScheme = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
    const scheme = value.slice(0, value.indexOf(":"));
    const authorityEnd = withoutScheme.indexOf("/");
    const authority = authorityEnd === -1 ? withoutScheme : withoutScheme.slice(0, authorityEnd);
    const uriPath = authorityEnd === -1 ? "/" : withoutScheme.slice(authorityEnd);
    return {
      scheme,
      authority,
      path: uriPath,
      fsPath: undefined,
      toString: () => value,
    };
  }

  const api = {
    window: {
      registerWebviewViewProvider() {
        return { dispose() {} };
      },
      registerTreeDataProvider() {
        return { dispose() {} };
      },
      createStatusBarItem() {
        return {
          text: "",
          tooltip: undefined,
          command: undefined,
          color: undefined,
          backgroundColor: undefined,
          name: undefined,
          show() {},
          hide() {},
          dispose() {},
        };
      },
      async showInformationMessage(message) {
        infoMessages.push(message);
        return undefined;
      },
      async showWarningMessage(message) {
        infoMessages.push(message);
        return undefined;
      },
      async showQuickPick(items, opts) {
        quickPickCalls.push(opts?.placeHolder ?? "");
        return items[0];
      },
      showTextDocument: async (document, docOptions) => {
        shownDocuments.push({ document, options: docOptions });
        return document;
      },
      onDidChangeActiveTextEditor(listener) {
        editorListeners.active.push(listener);
        return { dispose() {} };
      },
      onDidChangeVisibleTextEditors(listener) {
        editorListeners.visible.push(listener);
        return { dispose() {} };
      },
      activeTextEditor: options.activeTextEditor,
      visibleTextEditors: options.visibleTextEditors ?? [],
    },
    commands: {
      registerCommand(command, callback) {
        registeredCommands.set(command, callback);
        return { dispose() {} };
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
      workspaceFolders: options.workspaceFolders ?? [],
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
      registerFileSystemProvider(scheme, provider) {
        registeredFsProviders.set(scheme, provider);
        return {
          dispose: () => {
            registeredFsProviders.delete(scheme);
          },
        };
      },
      async openTextDocument(target) {
        if (typeof target !== "string" && target.scheme === "koality") {
          const provider = registeredFsProviders.get("koality");
          if (!provider) {
            throw new Error("No provider registered for scheme koality");
          }
          const bytes = await provider.readFile(target);
          const text = Buffer.from(bytes).toString("utf8");
          const doc = {
            uri: target,
            fileName: target.toString(),
            isDirty: false,
            getText: () => text,
          };
          openedDocuments.push(doc);
          return doc;
        }
        // The developer's own (possibly dirty) buffer.
        const fsPath =
          typeof target === "string" ? target : (target.fsPath ?? target.path ?? "");
        const dirtyContent = options.dirtyBuffers?.[fsPath] ?? null;
        const doc = {
          uri: typeof target === "string" ? { scheme: "file", fsPath, path: fsPath, toString: () => fsPath } : target,
          fileName: fsPath,
          isDirty: dirtyContent !== null,
          getText: () => dirtyContent ?? "",
        };
        openedDocuments.push(doc);
        return doc;
      },
    },
    Uri: {
      parse: parseUriString,
      file: (fsPath) => ({
        scheme: "file",
        fsPath,
        path: fsPath.replace(/\\/g, "/"),
        toString: () => `file:///${fsPath.replace(/\\/g, "/")}`,
      }),
    },
    EventEmitter: MockEventEmitter,
    ThemeColor: MockThemeColor,
    ThemeIcon: MockThemeIcon,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState,
    StatusBarAlignment: { Left: 1, Right: 2 },
  };

  return {
    api,
    infoMessages,
    shownDocuments,
    quickPickCalls,
    registeredFsProviders,
    openedDocuments,
    registeredCommands,
    editorListeners,
  };
}

function createDocumentServiceMock() {
  class MockEventEmitter {
    #listeners = new Set();

    event = (listener) => {
      this.#listeners.add(listener);
      return { dispose: () => this.#listeners.delete(listener) };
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

  return {
    EventEmitter: MockEventEmitter,
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
    ThemeIcon: class {
      constructor(id, color) {
        this.id = id;
        this.color = color;
      }
    },
    TreeItem: class {
      constructor(label, state) {
        this.label = label;
        this.collapsibleState = state;
      }
    },
    TreeItemCollapsibleState,
  };
}

function virtualUri(scheme, authority, uriPath) {
  return { scheme, authority, path: uriPath, toString: () => `${scheme}://${authority}${uriPath}` };
}

function koalityRead(service, uriPath) {
  return service.readFile(virtualUri("koality", "worktree", uriPath));
}

test("WorktreeDocumentService serves contained worktree files and rejects traversal, drive-relative, UNC, and symlink escapes", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-doc-"));
  try {
    const wtRoot = path.join(tempDir, "wt-agent");
    const srcDir = path.join(wtRoot, "src");
    const outsideDir = path.join(tempDir, "outside");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(wtRoot, "README.md"), "# agent worktree\n", "utf8");
    writeFileSync(path.join(srcDir, "main.ts"), "export {};\n", "utf8");
    writeFileSync(path.join(outsideDir, "secret.txt"), "outside\n", "utf8");

    // Symlink/junction pointing outside the worktree (junction on win32
    // requires no elevated privileges; plain symlink elsewhere).
    const linkPath = path.join(wtRoot, "link");
    try {
      symlinkSync(outsideDir, linkPath, "junction");
    } catch (err) {
      if (process.platform !== "win32") {
        symlinkSync(outsideDir, linkPath, "dir");
      } else if (err.code !== "EPERM") {
        throw err;
      }
    }

    const mock = createDocumentServiceMock();
    const service = new WorktreeDocumentService(mock, {
      resolveWorktreeRoot: (id) => (id === "wt-agent" ? wtRoot : undefined),
    });

    // Happy paths.
    const readme = await koalityRead(service, "/wt-agent/README.md");
    assert.equal(Buffer.from(readme).toString("utf8"), "# agent worktree\n");
    const nested = await koalityRead(service, "/wt-agent/src/main.ts");
    assert.equal(Buffer.from(nested).toString("utf8"), "export {};\n");

    const statInfo = await service.stat(virtualUri("koality", "worktree", "/wt-agent/README.md"));
    assert.equal(statInfo.type, 1);
    assert.equal(statInfo.size, "# agent worktree\n".length);

    const dirEntries = await service.readDirectory(virtualUri("koality", "worktree", "/wt-agent"));
    const entriesByName = new Map(dirEntries.map(([name, type]) => [name, type]));
    assert.equal(entriesByName.get("README.md"), 1);
    assert.equal(entriesByName.get("src"), 2);
    if (entriesByName.has("link")) {
      assert.ok([1, 64].includes(entriesByName.get("link")));
    }

    // URI parsing + containment resolution units.
    assert.deepEqual(parseWorktreeVirtualUri({ scheme: "koality", authority: "worktree", path: "/wt-agent/src/main.ts" }), {
      worktreeId: "wt-agent",
      relativePath: "src/main.ts",
    });
    assert.equal(
      resolveWorktreeFilePath(wtRoot, "src/main.ts"),
      path.resolve(wtRoot, "src", "main.ts"),
    );
    assert.throws(
      () => resolveWorktreeFilePath(wtRoot, "../escape.txt"),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "traversal",
    );
    assert.throws(
      () => resolveWorktreeFilePath("\\\\unc\\share\\wt", "x.txt"),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "traversal",
    );
    assert.throws(
      () => parseWorktreeVirtualUri({ scheme: "file", authority: "worktree", path: "/x/y" }),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "invalid-uri",
    );
    assert.throws(
      () => parseWorktreeVirtualUri({ scheme: "koality", authority: "worktree", path: "/" }),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "invalid-uri",
    );

    // Traversal rejections.
    for (const bad of [
      "/wt-agent/../secret.txt",
      "/wt-agent/src/../../secret.txt",
      "/wt-agent/%2e%2e/secret.txt",
      "/wt-agent/C:/Windows/win.ini",
      "/wt-agent/C:evil.txt",
    ]) {
      await assert.rejects(
        () => koalityRead(service, bad),
        (err) => err instanceof WorktreeDocumentAccessError && err.code === "traversal",
      );
    }

    // Absolute escape that stays lexically inside must still be rejected
    // when the physical target leaves the worktree via a symlink.
    await assert.rejects(
      () => koalityRead(service, "/wt-agent/link/secret.txt"),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "symlink-escape",
    );

    // Unknown worktree ids fail closed.
    await assert.rejects(
      () => koalityRead(service, "/wt-unknown/README.md"),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "unknown-worktree",
    );

    // Read-only enforcement.
    for (const op of [
      () => service.writeFile(virtualUri("koality", "worktree", "/wt-agent/README.md"), new Uint8Array()),
      () => service.delete(virtualUri("koality", "worktree", "/wt-agent/README.md")),
      () => service.rename(virtualUri("koality", "worktree", "/wt-agent/README.md"), virtualUri("koality", "worktree", "/wt-agent/x.md")),
      () => service.createDirectory(virtualUri("koality", "worktree", "/wt-agent/newdir")),
    ]) {
      assert.throws(
        op,
        (err) => err instanceof WorktreeDocumentAccessError && err.code === "read-only",
      );
    }

    // Bounded reads: hard rejection above the configured limit.
    writeFileSync(path.join(wtRoot, "big.txt"), "x".repeat(32), "utf8");
    const rejecting = new WorktreeDocumentService(mock, {
      resolveWorktreeRoot: () => wtRoot,
      rejectFilesOverBytes: 16,
    });
    await assert.rejects(
      () => koalityRead(rejecting, "/wt-agent/big.txt"),
      (err) => err instanceof WorktreeDocumentAccessError && err.code === "too-large",
    );

    // Bounded reads: soft truncation with a clear placeholder marker.
    const truncating = new WorktreeDocumentService(mock, {
      resolveWorktreeRoot: () => wtRoot,
      maxFileBytes: 8,
    });
    const truncated = await koalityRead(truncating, "/wt-agent/big.txt");
    const truncatedText = Buffer.from(truncated).toString("utf8");
    assert.equal(truncatedText.startsWith("xxxxxxxx"), true);
    assert.match(truncatedText, /\.\.\.\[virtual worktree document truncated at 8 of 32 bytes\]/);

    // Bounded root listing (dotfiles and non-regular entries excluded).
    assert.deepEqual(service.listRootFiles(wtRoot), ["README.md", "big.txt"]);
    assert.deepEqual(service.listRootFiles("//unc/share/wt"), []);
    assert.deepEqual(service.listRootFiles(""), []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("computeClaimContention badges intersecting claims only and skips non-path areas", () => {
  const workspaceRoot = path.resolve("/repo-root");
  const worktrees = [
    {
      slug: "wt-tests",
      branch: "feat/tests",
      path: "/repo-root/scratch/worktrees/wt-tests",
      active: false,
      claims: [
        { area: "tests", owner: "agent-a", status: "active" },
        { area: "**", owner: "agent-a", status: "active" },
      ],
    },
    {
      slug: "wt-docs",
      branch: "feat/docs",
      path: "/repo-root/scratch/worktrees/wt-docs",
      active: false,
      claims: [{ area: "docs", owner: "agent-b", status: "active" }],
    },
  ];

  const intersecting = computeClaimContention(
    worktrees,
    [path.join(workspaceRoot, "tests", "a.test.ts"), path.join(workspaceRoot, "docs", "guide.md")],
    { workspaceRoot },
  );
  assert.equal(intersecting.length, 2);
  const testsMatch = intersecting.find((m) => m.worktreeSlug === "wt-tests");
  assert.deepEqual(testsMatch?.areas, ["tests"]);
  assert.equal(testsMatch?.matchedFiles.length, 1);

  const disjoint = computeClaimContention(
    worktrees,
    [path.join(workspaceRoot, "src", "unrelated.ts")],
    { workspaceRoot },
  );
  assert.deepEqual(disjoint, []);

  // UNC editor paths and wildcard-only claims never badge.
  const uncEditors = computeClaimContention(worktrees, ["\\\\server\\share\\tests\\a.ts"], {
    workspaceRoot,
  });
  assert.deepEqual(uncEditors, []);

  // Absolute claimed areas match too.
  assert.equal(
    normalizeClaimAreaPath("C:/repo/tests", workspaceRoot)?.toLowerCase(),
    path.normalize("C:/repo/tests").toLowerCase(),
  );
  assert.equal(normalizeClaimAreaPath("", workspaceRoot), undefined);
  assert.equal(normalizeClaimAreaPath("../escape", workspaceRoot), path.resolve(workspaceRoot, "../escape"));
});

test("Workspaces & Agent Claims drawer renders main workspace, agent worktrees, claim age, and contention badges", () => {
  const mock = createDocumentServiceMock();
  const view = new WorktreeViewProvider(
    mock,
    [
      {
        slug: "wt-agent",
        branch: "feat/agent",
        path: "/repo/scratch/worktrees/wt-agent",
        active: false,
        claims: [{ area: "tests", owner: "agent-a", status: "active", ageHuman: "5m" }],
      },
      {
        slug: "wt-main",
        branch: "main",
        path: "/repo",
        active: true,
        claims: [{ area: "docs", owner: "agent-b", status: "stale", isStale: true, staleReason: "claim lock duration exceeds threshold" }],
      },
    ],
    { mainWorkspaceName: "Main Workspace" },
  );

  view.setMainWorkspace({
    name: "Main Workspace",
    path: "/repo",
    branch: "main",
    slug: "wt-main",
    claims: [{ area: "docs", owner: "agent-b", status: "stale", isStale: true, ageHuman: "2d1h" }],
  });

  const roots = view.getChildren();
  assert.equal(roots.length, 2);
  assert.equal(roots[0].kind, "workspace");
  assert.equal(roots[1].kind, "worktree");
  assert.equal(roots[1].worktree.slug, "wt-agent");

  const workspaceItem = view.getTreeItem(roots[0]);
  assert.equal(workspaceItem.label, "Main Workspace");
  assert.match(workspaceItem.description ?? "", /main workspace/);
  assert.equal(workspaceItem.contextValue, "workspace.main");
  const wsClaimNodes = view.getChildren(roots[0]);
  assert.equal(wsClaimNodes.length, 1);
  const wsClaimItem = view.getTreeItem(wsClaimNodes[0]);
  assert.match(wsClaimItem.description ?? "", /STALE/);
  assert.match(wsClaimItem.tooltip ?? "", /Age: 2d1h/);

  // Claim age tooltip on agent worktree claims.
  const claimNodes = view.getChildren(roots[1]);
  assert.equal(view.getTreeItem(claimNodes[0]).tooltip?.includes("Age: 5m"), true);

  // No contention by default; disjoint badge suppressed.
  const plainItem = view.getTreeItem(roots[1]);
  assert.equal(plainItem.contextValue, "worktree");
  assert.equal(plainItem.description?.includes("contention"), false);

  // Contention badge when the claim intersects an open editor file.
  view.setContention([
    { worktreeSlug: "wt-agent", areas: ["tests"], matchedFiles: ["/repo/tests/a.test.ts"] },
  ]);
  const contendedRoots = view.getChildren();
  const contendedItem = view.getTreeItem(contendedRoots[1]);
  assert.equal(contendedItem.contextValue, "worktree.contention");
  assert.match(contendedItem.description ?? "", /⚠ contention/);
  assert.match(contendedItem.tooltip ?? "", /Contention: agent claim covers tests/);
  assert.equal(contendedItem.iconPath?.id, "warning");
  assert.equal(contendedItem.iconPath?.color?.id, "list.warningForeground");

  view.setContention([]);
  assert.equal(view.getTreeItem(view.getChildren()[1]).contextValue, "worktree");

  // CLI-absent degradation: no main workspace -> legacy single-node list.
  const legacy = new WorktreeViewProvider(mock, [
    {
      slug: "solo",
      branch: "feat/solo",
      path: "/repo/scratch/worktrees/solo",
      active: false,
      claims: [],
    },
  ]);
  assert.equal(legacy.getChildren().length, 1);
  assert.equal(legacy.getMainWorkspace(), undefined);
  assert.equal(legacy.getTreeItem(legacy.getChildren()[0]).collapsibleState, TreeItemCollapsibleState.None);
});

test("WorktreeClaimWatcher emits one debounced change per burst and stays inert for missing dirs", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-watch-"));
  try {
    const claimsDir = path.join(tempDir, "claims");
    const missingDir = path.join(tempDir, "does-not-exist");
    mkdirSync(claimsDir, { recursive: true });

    let changes = 0;
    const watcher = new WorktreeClaimWatcher({
      claimDirs: [claimsDir, missingDir],
      onChange: () => {
        changes += 1;
      },
      debounceMs: 60,
    });
    watcher.start();
    // Starting twice is a no-op (bounded watcher set, no duplicates).
    watcher.start();

    writeFileSync(path.join(claimsDir, "a.claim.json"), "{}", "utf8");
    writeFileSync(path.join(claimsDir, "b.claim.json"), "{}", "utf8");
    rmSync(path.join(claimsDir, "a.claim.json"), { force: true });

    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(changes >= 1, "expected at least one debounced change");
    assert.ok(changes <= 3, `expected debounced burst coalescing, got ${changes}`);

    watcher.dispose();
    const afterDispose = changes;
    writeFileSync(path.join(claimsDir, "c.claim.json"), "{}", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(changes, afterDispose);

    // A watcher with only missing dirs never fires and never throws.
    const inert = new WorktreeClaimWatcher({ claimDirs: [missingDir], onChange: () => {} });
    inert.start();
    inert.dispose();
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("spawnAgentTask creates an isolated scratch/worktrees/<slug> worktree + claim manifest without touching the developer's dirty tree", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-spawn-"));
  try {
    const repoDir = path.join(tempDir, "main-repo");
    mkdirSync(path.join(repoDir, "docs"), { recursive: true });

    const runGit = (args, cwd = repoDir) =>
      execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

    runGit(["init", "-b", "main"]);
    runGit(["config", "user.name", "Test User"]);
    runGit(["config", "user.email", "test@example.com"]);
    writeFileSync(path.join(repoDir, "README.md"), "# main\n", "utf8");
    writeFileSync(path.join(repoDir, "docs", "spec.md"), "# spec\n", "utf8");
    runGit(["add", "README.md", "docs/spec.md"]);
    runGit(["commit", "-m", "chore: init"]);

    // Simulate the developer's dirty buffer: uncommitted tracked changes.
    const dirtyPath = path.join(repoDir, "docs", "spec.md");
    writeFileSync(dirtyPath, "# spec\n...uncommitted developer edits...\n", "utf8");

    // 1. Validation failures fail closed.
    await assert.rejects(
      () =>
        spawnAgentTask({
          workspaceRoot: repoDir,
          slug: "Bad Slug!",
          areas: ["docs"],
          harnessBinaryPath: "nonexistent-harness-xyz",
        }),
      /kebab-case/,
    );
    await assert.rejects(
      () =>
        spawnAgentTask({
          workspaceRoot: repoDir,
          slug: "docs-task",
          areas: [],
          harnessBinaryPath: "nonexistent-harness-xyz",
        }),
      /--areas/,
    );
    await assert.rejects(
      () =>
        spawnAgentTask({
          workspaceRoot: "\\\\server\\share\\repo",
          slug: "docs-task",
          areas: ["docs"],
        }),
      /UNC/,
    );

    // 2. CLI absent: hardened local fallback creates the worktree + claim.
    const result = await spawnAgentTask({
      workspaceRoot: repoDir,
      slug: "docs-task",
      areas: ["docs"],
      agent: "koality-ide",
      harnessBinaryPath: "nonexistent-harness-xyz",
      gitBinaryPath: "git",
    });
    assert.equal(result.mode, "local-fallback");
    assert.equal(result.slug, "docs-task");
    assert.match(result.branch, /^agent\/\d{4}-\d{2}-\d{2}-docs-task$/);

    const wtPath = path.join(repoDir, "scratch", "worktrees", "docs-task");
    assert.equal(realpathSync(wtPath), realpathSync(result.path));
    assert.equal(
      readFileSync(path.join(wtPath, "docs", "spec.md"), "utf8").replace(/\r\n/g, "\n"),
      "# spec\n",
      "worktree must contain the committed content, not the dirty buffer",
    );

    const claim = JSON.parse(
      readFileSync(path.join(repoDir, "scratch", "worktrees", "docs-task.claim.json"), "utf8"),
    );
    assert.equal(claim.slug, "docs-task");
    assert.equal(claim.agent, "koality-ide");
    assert.deepEqual(claim.areas, ["docs"]);
    assert.equal(claim.exists_on_disk, true);

    // The developer's dirty working tree is untouched.
    assert.equal(
      readFileSync(dirtyPath, "utf8"),
      "# spec\n...uncommitted developer edits...\n",
    );

    // 3. Duplicate slug is refused.
    await assert.rejects(
      () =>
        spawnAgentTask({
          workspaceRoot: repoDir,
          slug: "docs-task",
          areas: ["docs"],
          harnessBinaryPath: "nonexistent-harness-xyz",
        }),
      /already exists/,
    );

    // 4. CLI delegation: mock harness branch returns the git.Claim JSON shape.
    const cliConfigPath = path.join(tempDir, "spawn-cli.json");
    writeFileSync(
      cliConfigPath,
      JSON.stringify({
        spawnClaim: {
          slug: "cli-task",
          branch: "agent/2026-12-24-cli-task",
          areas: ["tests"],
          agent: "harness-operator",
          created_at: "2026-12-24T00:00:00Z",
          path: path.join(repoDir, "scratch", "worktrees", "cli-task"),
          exists_on_disk: true,
        },
      }),
      "utf8",
    );
    const cliResult = await spawnAgentTask({
      workspaceRoot: repoDir,
      slug: "cli-task",
      areas: ["tests"],
      agent: "harness-operator",
      harnessBinaryPath: process.execPath,
      harnessArgsPrefix: [mockCliPath],
      env: { MOCK_HARNESS_CONFIG: cliConfigPath },
    });
    assert.equal(cliResult.mode, "harness-cli");
    assert.equal(cliResult.branch, "agent/2026-12-24-cli-task");
    assert.equal(cliResult.agent, "harness-operator");

    // 5. CLI present but refusing surfaces the refusal verbatim.
    const refusingConfig = path.join(tempDir, "spawn-refusing.json");
    writeFileSync(
      refusingConfig,
      JSON.stringify({ exitCodeFor: { branch: 1 }, failWithMessage: "overlapping areas with active claims\n" }),
      "utf8",
    );
    await assert.rejects(
      () =>
        spawnAgentTask({
          workspaceRoot: repoDir,
          slug: "cli-blocked",
          areas: ["tests"],
          harnessBinaryPath: process.execPath,
          harnessArgsPrefix: [mockCliPath],
          env: { MOCK_HARNESS_CONFIG: refusingConfig },
        }),
      /overlapping areas/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("Slice 8 runtime wiring: drawer, contention badge, spawn isolation, and hot-switch virtual docs leave the dirty buffer untouched", async (t) => {
  const { activate, deactivate } = await import(
    "../extensions/koality-assured-core/src/extension.ts"
  );

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-rt-"));
  const repoDir = path.join(tempDir, "main-repo");

  const runGit = (args, cwd = repoDir) =>
    execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

  mkdirSync(path.join(repoDir, "tests"), { recursive: true });
  runGit(["init", "-b", "main"]);
  runGit(["config", "user.name", "Test User"]);
  runGit(["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(repoDir, "README.md"), "# main workspace\n", "utf8");
  writeFileSync(path.join(repoDir, "tests", "suite.test.ts"), "test('main', () => {});\n", "utf8");
  runGit(["add", "README.md", "tests/suite.test.ts"]);
  runGit(["commit", "-m", "chore: init"]);

  // Simulate the developer's dirty buffer: uncommitted working-tree change.
  const dirtyFile = path.join(repoDir, "tests", "suite.test.ts");
  const dirtyContent = "test('main', () => {});\n// developer uncommitted edits\n";
  writeFileSync(dirtyFile, dirtyContent, "utf8");

  // Pre-existing agent worktree with a claim over tests/.
  runGit(["worktree", "add", "-b", "feat/agent", "scratch/worktrees/wt-agent"]);
  const wtAgentDir = path.join(repoDir, "scratch", "worktrees", "wt-agent");
  writeFileSync(
    path.join(wtAgentDir, "README.md"),
    "# agent worktree content\n",
    "utf8",
  );
  mkdirSync(path.join(repoDir, ".git", "worktree-claims"), { recursive: true });
  writeFileSync(
    path.join(repoDir, ".git", "worktree-claims", "wt-agent.json"),
    JSON.stringify({
      slug: "wt-agent",
      branch: "feat/agent",
      path: wtAgentDir,
      areas: ["tests"],
      agent: "harness-operator",
      created_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    }),
    "utf8",
  );

  const mock = createWorktreeMockVscode({
    isTrusted: true,
    workspaceFolders: [{ uri: { fsPath: repoDir }, name: "main-repo" }],
    activeTextEditor: {
      document: {
        uri: { scheme: "file", fsPath: dirtyFile, toString: () => dirtyFile },
        fileName: dirtyFile,
        isDirty: true,
      },
    },
    dirtyBuffers: { [dirtyFile]: dirtyContent },
  });

  const context = { subscriptions: [] };
  t.after(async () => {
    await deactivate();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const ext = await activate(context, mock.api, {
    enableSessionSync: false,
    workspaceRoot: repoDir,
  });

  // The virtual document provider is registered and trust-gated in.
  const fsProvider = mock.registeredFsProviders.get("koality");
  assert.ok(fsProvider, "expected koality:// file system provider registration");

  // 1. Drawer: main workspace + agent worktrees after explicit refresh.
  const discovery = await mock.api.commands.executeCommand("koality.refreshWorktrees");
  assert.equal(discovery.isGitRepo, true);
  const rootNodes = ext.worktreeViewProvider.getChildren();
  assert.equal(rootNodes[0].kind, "workspace");
  assert.equal(rootNodes[0].workspace.slug, "main-repo");
  assert.equal(
    rootNodes.slice(1).some((node) => node.kind === "worktree" && node.worktree.slug === "wt-agent"),
    true,
  );
  assert.match(ext.statusBar.worktreeItem.text, /main-repo \(main\)/);

  // 2. Area contention badge: claim area "tests" intersects the active editor.
  const contention = ext.worktreeViewProvider.getContention();
  assert.equal(contention.length, 1);
  assert.equal(contention[0].worktreeSlug, "wt-agent");
  assert.deepEqual(contention[0].areas, ["tests"]);
  assert.match(ext.statusBar.worktreeItem.text, /⚠ 1 claim\(s\), 1 file\(s\)/);

  // 3. Spawning an agent task creates scratch/worktrees/<slug> and refreshes
  //    the drawer, without disturbing the developer's dirty buffer.
  const spawnResult = await mock.api.commands.executeCommand("koality.spawnAgentTask", {
    slug: "docs-task",
    areas: ["docs"],
  });
  assert.equal(spawnResult.mode, "local-fallback");
  assert.equal(
    readFileSync(path.join(repoDir, "scratch", "worktrees", "docs-task.claim.json"), "utf8").includes('"slug": "docs-task"'),
    true,
  );
  assert.equal(readFileSync(dirtyFile, "utf8"), dirtyContent);
  assert.equal(mock.api.workspace.workspaceFolders[0].uri.fsPath, repoDir);
  assert.ok(
    ext.worktreeViewProvider
      .getChildren()
      .some((node) => node.kind === "worktree" && node.worktree.slug === "docs-task"),
  );

  // 4. Hot-switch: open a virtual doc from the agent worktree; the editor
  //    shows the worktree content and the dirty buffer stays open and dirty.
  const uriString = await mock.api.commands.executeCommand(
    "koality.openWorktreeFile",
    "wt-agent",
    "README.md"
  );
  assert.equal(uriString, buildWorktreeVirtualUriString("wt-agent", "README.md"));
  assert.equal(mock.shownDocuments.length, 1);
  const opened = mock.shownDocuments[0].document;
  assert.equal(opened.getText(), "# agent worktree content\n");
  assert.equal(mock.shownDocuments[0].options.preview, true);
  assert.equal(opened.isDirty, false);
  assert.match(ext.chatViewProvider.getLatestMilestone(), /dirty buffers unchanged/);
  assert.equal(mock.api.workspace.workspaceFolders[0].uri.fsPath, repoDir);
  assert.equal(readFileSync(dirtyFile, "utf8"), dirtyContent);

  // 5. Containment enforcement through the open command.
  mock.shownDocuments.length = 0;
  const blocked = await mock.api.commands.executeCommand(
    "koality.openWorktreeFile",
    "wt-agent",
    "../README.md"
  );
  assert.equal(blocked, undefined);
  assert.equal(mock.shownDocuments.length, 0);
  assert.ok(mock.infoMessages.some((m) => /Could not open worktree document/.test(m)));

  // 6. Unknown worktree ids fail closed.
  const unknownSlug = await mock.api.commands.executeCommand(
    "koality.openWorktreeFile",
    "no-such-worktree",
    "README.md"
  );
  assert.equal(unknownSlug, undefined);
  assert.ok(mock.infoMessages.some((m) => /Unknown worktree/.test(m)));

  await deactivate();
});

test("Slice 8 degrades closed in untrusted workspaces: no fs provider, no contention badges, no spawn, no virtual docs", async (t) => {
  const { activate, deactivate } = await import(
    "../extensions/koality-assured-core/src/extension.ts"
  );

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-untrusted-"));
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(path.join(repoDir, "tests"), { recursive: true });

  const mock = createWorktreeMockVscode({
    isTrusted: false,
    workspaceFolders: [{ uri: { fsPath: repoDir }, name: "repo" }],
    activeTextEditor: {
      document: {
        uri: { scheme: "file", fsPath: path.join(repoDir, "tests", "a.ts"), toString: () => path.join(repoDir, "tests", "a.ts") },
        fileName: path.join(repoDir, "tests", "a.ts"),
        isDirty: true,
      },
    },
  });

  t.after(async () => {
    await deactivate();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const ext = await activate({ subscriptions: [] }, mock.api, {
    enableSessionSync: false,
    workspaceRoot: repoDir,
  });

  await mock.api.commands.executeCommand("koality.refreshWorktrees");
  assert.deepEqual(ext.worktreeViewProvider.getChildren(), []);
  assert.deepEqual(ext.worktreeViewProvider.getContention(), []);
  assert.equal(ext.worktreeViewProvider.getMainWorkspace(), undefined);
  assert.equal(ext.statusBar.worktreeItem.text.includes("⚠"), false);
  assert.match(ext.statusBar.worktreeItem.text, /untrusted/);
  assert.equal(mock.registeredFsProviders.has("koality"), false);

  const spawned = await mock.api.commands.executeCommand("koality.spawnAgentTask", {
    slug: "blocked-task",
    areas: ["tests"],
  });
  assert.equal(spawned, undefined);
  assert.ok(mock.infoMessages.some((m) => /not trusted.*spawning is disabled/i.test(m)));

  const opened = await mock.api.commands.executeCommand("koality.openWorktreeFile", "wt", "a.ts");
  assert.equal(opened, undefined);
  assert.ok(mock.infoMessages.some((m) => /not trusted.*virtual worktree documents/i.test(m)));

  await deactivate();
});

test("koality.openWorktreeFile quick-picks agent worktrees and root files when invoked without arguments", async (t) => {
  const { activate, deactivate } = await import(
    "../extensions/koality-assured-core/src/extension.ts"
  );

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-qp-"));
  const repoDir = path.join(tempDir, "repo");

  const runGit = (args, cwd = repoDir) =>
    execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

  mkdirSync(repoDir, { recursive: true });
  runGit(["init", "-b", "main"]);
  runGit(["config", "user.name", "Test User"]);
  runGit(["config", "user.email", "test@example.com"]);
  writeFileSync(path.join(repoDir, "README.md"), "# main\n", "utf8");
  runGit(["add", "README.md"]);
  runGit(["commit", "-m", "chore: init"]);
  runGit(["worktree", "add", "-b", "feat/agent", "scratch/worktrees/wt-qp"]);
  // Distinct worktree content so the virtual doc read proves hot-switch.
  writeFileSync(
    path.join(repoDir, "scratch", "worktrees", "wt-qp", "README.md"),
    "# worktree readme\n",
    "utf8",
  );
  writeFileSync(path.join(repoDir, "scratch", "worktrees", "wt-qp", "notes.md"), "# notes\n", "utf8");

  const mock = createWorktreeMockVscode({
    isTrusted: true,
    workspaceFolders: [{ uri: { fsPath: repoDir }, name: "repo" }],
  });

  t.after(async () => {
    await deactivate();
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const ext = await activate({ subscriptions: [] }, mock.api, {
    enableSessionSync: false,
    workspaceRoot: repoDir,
  });
  await mock.api.commands.executeCommand("koality.refreshWorktrees");

  const opened = await mock.api.commands.executeCommand("koality.openWorktreeFile");
  assert.equal(opened, buildWorktreeVirtualUriString("wt-qp", "README.md"));
  assert.equal(mock.quickPickCalls.includes("Select agent worktree"), true);
  assert.equal(mock.quickPickCalls.includes("Select file in wt-qp"), true);
  assert.equal(mock.shownDocuments.length, 1);
  assert.equal(mock.shownDocuments[0].document.getText(), "# worktree readme\n");
  assert.ok(ext.worktreeViewProvider.getMainWorkspace());

  await deactivate();
});
