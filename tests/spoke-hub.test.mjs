import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeSyncStatus,
  loadSpokeCatalogSnapshot,
  SpokeCliError,
  SpokeManagerService,
} from "../extensions/koality-assured-core/src/spokes/spokeManagerService.ts";
import { WorktreeDiscoveryService } from "../extensions/koality-assured-core/src/spokes/worktreeDiscoveryService.ts";
import { SpokeHubViewProvider } from "../extensions/koality-assured-core/src/views/spokeHubViewProvider.ts";
import { WorktreeViewProvider } from "../extensions/koality-assured-core/src/views/worktreeViewProvider.ts";
import { TreeItemCollapsibleState } from "../extensions/koality-assured-core/src/vscodeApi.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mockCliPath = path.join(repoRoot, "tests", "fixtures", "mock-harness-cli.mjs");

function createMinimalMockVscode() {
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

  return {
    EventEmitter: MockEventEmitter,
    ThemeColor: MockThemeColor,
    ThemeIcon: MockThemeIcon,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState,
  };
}

function runGit(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

test("SpokeManagerService lists harnesses, switches spoke with routing catalog snapshot, and inspects/applies drift", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-spoke-mgr-"));
  try {
    const spokeDir = path.join(tempDir, "security-spoke");
    const routingDir = path.join(spokeDir, "routing");
    mkdirSync(routingDir, { recursive: true });

    writeFileSync(
      path.join(routingDir, "areas.yaml"),
      [
        "areas:",
        "  - id: security",
        "    purpose: Defensive security baselines",
        "    default_agent: security-tooling-operator",
        "    load: via qmd",
        "    write_back: Updated threat model",
        "  - id: docs",
        "    purpose: Standards and policies",
        "    default_agent: document-operator",
        "nested_defaults:",
        "  - path: docs/guidance",
        "    default_agent: document-operator",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(routingDir, "skill-dispatch.md"),
      [
        "---",
        "doc_kind: routing_map",
        "canonical_id: skill-dispatch",
        "---",
        "",
        "# Skill dispatch",
        "",
        "| Skill | Agent | Isolation | Description |",
        "| --- | --- | --- | --- |",
        "| [`threat-model`](../ai-tooling/skills/security/threat-model/SKILL.md) | [`security-tooling-operator`](../ai-tooling/agents/security-tooling-operator/AGENT.md) | `mutate` | Conduct STRIDE threat modeling. |",
        "| [`doc-builder`](../ai-tooling/skills/meta/doc-builder/SKILL.md) | [`document-operator`](../ai-tooling/agents/document-operator/AGENT.md) | `read-only` | Create or revise durable docs. |",
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      path.join(routingDir, "agent-dispatch.md"),
      [
        "---",
        "doc_kind: routing_map",
        "canonical_id: agent-dispatch",
        "---",
        "",
        "## Specialist agents",
        "",
        "| Agent ID | Name | Model tier | Isolation modes | Role / Description |",
        "| --- | --- | --- | --- | --- |",
        "| [`security-tooling-operator`](../ai-tooling/agents/security-tooling-operator/AGENT.md) | Security tooling operator | `standard` | `mutate`, `read-only` | Defensive security specialist. |",
        "| [`document-operator`](../ai-tooling/agents/document-operator/AGENT.md) | Document operator | `standard` | `mutate`, `read-only` | Documentation lifecycle specialist. |",
        "",
        "## Capabilities and tool access",
        "",
        "| Agent | Primary capabilities | Allowed tools | Delegation targets |",
        "| --- | --- | --- | --- |",
        "| [`security-tooling-operator`](../ai-tooling/agents/security-tooling-operator/AGENT.md) | threat-modeling | `read_file` | `router` |",
      ].join("\n"),
      "utf8",
    );

    const configPath = path.join(tempDir, "mock-harness.json");
    const envCapturePath = path.join(tempDir, "captured-env.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        harnesses: [
          {
            id: "core-hub",
            name: "Core Hub",
            path: tempDir,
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
            ref: "v2.1.0",
            dry_run: true,
            branch: "feat/baseline-check",
            base_branch: "v2.1.0",
            updates: ["AGENTS.md", "scripts/routing/generate_routing_index.py"],
            skipped_domain: ["docs/security-policy.md"],
            regenerated_indexes: [],
            warnings: ["Local override kept for docs/security-policy.md"],
          },
          "sec-spoke:apply": {
            ok: true,
            spoke: "Security Spoke",
            spoke_id: "sec-spoke",
            ref: "v2.1.0",
            dry_run: false,
            branch: "feat/baseline-check",
            base_branch: "v2.1.0",
            updates: [],
            skipped_domain: ["docs/security-policy.md"],
            regenerated_indexes: ["routing/area-map.md"],
            warnings: [],
          },
        },
      }),
      "utf8",
    );

    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-secret-should-be-scrubbed";
    try {
      const service = new SpokeManagerService({
        binaryPath: process.execPath,
        argsPrefix: [mockCliPath],
        env: {
          MOCK_HARNESS_CONFIG: configPath,
          MOCK_CAPTURE_ENV_FILE: envCapturePath,
        },
      });

      const listRes = await service.listHarnesses();
      assert.equal(listRes.count, 2);
      assert.equal(listRes.harnesses[0].id, "core-hub");
      assert.equal(listRes.harnesses[0].isActive, true);
      assert.equal(listRes.harnesses[1].id, "sec-spoke");
      assert.equal(listRes.harnesses[1].lastSwitchedAt, null);

      const capturedEnv = JSON.parse(readFileSync(envCapturePath, "utf8"));
      assert.equal(capturedEnv.envKeys.includes("OPENAI_API_KEY"), false);

      const switchRes = await service.switchSpoke("sec-spoke");
      assert.equal(switchRes.activeHarness, "sec-spoke");
      assert.equal(switchRes.record.path, spokeDir);
      assert.equal(switchRes.catalog.hasAreasYaml, true);
      assert.equal(switchRes.catalog.hasSkillDispatch, true);
      assert.equal(switchRes.catalog.hasAgentDispatch, true);
      assert.deepEqual(switchRes.catalog.areaIds, ["security", "docs"]);
      assert.equal(switchRes.catalog.skillDispatchRows.length, 2);
      assert.equal(switchRes.catalog.skillDispatchRows[0].skill, "threat-model");
      assert.equal(
        switchRes.catalog.skillDispatchRows[0].agent,
        "security-tooling-operator",
      );
      assert.equal(switchRes.catalog.agentDispatchRows.length, 2);
      assert.equal(
        switchRes.catalog.agentDispatchRows[0].agentId,
        "security-tooling-operator",
      );
      assert.deepEqual(switchRes.catalog.agentDispatchRows[0].isolationModes, [
        "mutate",
        "read-only",
      ]);

      const drift = await service.inspectDrift("sec-spoke", "v2.1.0");
      assert.equal(drift.ok, true);
      assert.equal(drift.dryRun, true);
      assert.deepEqual(drift.updates, [
        "AGENTS.md",
        "scripts/routing/generate_routing_index.py",
      ]);
      assert.deepEqual(drift.skippedDomain, ["docs/security-policy.md"]);
      assert.equal(drift.warnings.length, 1);
      assert.equal(service.computeSyncStatus(drift), "updates_available");

      const applied = await service.syncBaseline("sec-spoke", "v2.1.0");
      assert.equal(applied.ok, true);
      assert.equal(applied.dryRun, false);
      assert.deepEqual(applied.updates, []);
      assert.deepEqual(applied.regeneratedIndexes, ["routing/area-map.md"]);
      assert.equal(service.computeSyncStatus(applied), "in_sync");
    } finally {
      if (previousOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousOpenAiKey;
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("SpokeManagerService handles diverged status, invalid JSON, missing binary, and unsafe paths", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-spoke-err-"));
  try {
    const divergedConfigPath = path.join(tempDir, "diverged.json");
    writeFileSync(
      divergedConfigPath,
      JSON.stringify({
        syncResults: {
          "broken-spoke:dry": {
            ok: false,
            spoke: "Broken Spoke",
            spoke_id: "broken-spoke",
            ref: "main",
            dry_run: true,
            updates: ["AGENTS.md"],
            skipped_domain: [],
            regenerated_indexes: [],
            warnings: ["Merge conflict in AGENTS.md"],
            error: "merge conflict detected",
          },
        },
        exitCodeFor: { sync: 1 },
      }),
      "utf8",
    );

    const divergedService = new SpokeManagerService({
      binaryPath: process.execPath,
      argsPrefix: [mockCliPath],
      env: { MOCK_HARNESS_CONFIG: divergedConfigPath },
    });
    const divergedResult = await divergedService.inspectDrift("broken-spoke");
    assert.equal(divergedResult.ok, false);
    assert.equal(divergedResult.error, "merge conflict detected");
    assert.equal(computeSyncStatus(divergedResult), "diverged");

    const invalidJsonPath = path.join(tempDir, "invalid.json");
    writeFileSync(
      invalidJsonPath,
      JSON.stringify({ invalidJsonFor: "list" }),
      "utf8",
    );
    const invalidService = new SpokeManagerService({
      binaryPath: process.execPath,
      argsPrefix: [mockCliPath],
      env: { MOCK_HARNESS_CONFIG: invalidJsonPath },
    });
    await assert.rejects(
      () => invalidService.listHarnesses(),
      (err) => err instanceof SpokeCliError && /Invalid JSON/.test(err.message),
    );

    const missingBinService = new SpokeManagerService({
      binaryPath: "nonexistent-koality-harness-bin-xyz",
      pathEnv: tempDir,
    });
    await assert.rejects(() => missingBinService.listHarnesses(), /not found/);

    const uncService = new SpokeManagerService({
      binaryPath: "\\\\fileserver\\share\\harness.exe",
    });
    await assert.rejects(() => uncService.listHarnesses(), /UNC/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("WorktreeDiscoveryService discovers git worktrees, local claims, CLI claims, and falls back gracefully on non-git dirs", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "koality-wt-disc-"));
  try {
    const nonGitDir = path.join(tempDir, "plain-folder");
    mkdirSync(nonGitDir, { recursive: true });

    const discovery = new WorktreeDiscoveryService({
      harnessBinaryPath: "nonexistent-harness-xyz",
      pathEnv: process.env.PATH,
    });
    const nonGitRes = await discovery.discover(nonGitDir);
    assert.equal(nonGitRes.isGitRepo, false);
    assert.deepEqual(nonGitRes.worktrees, []);
    assert.equal(nonGitRes.claimReport.totalClaims, 0);

    const repoDir = path.join(tempDir, "main-repo");
    const wtAlphaDir = path.join(tempDir, "wt-alpha");
    mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.name", "Test User"]);
    runGit(repoDir, ["config", "user.email", "test@example.com"]);
    writeFileSync(path.join(repoDir, "README.md"), "# Test\n", "utf8");
    runGit(repoDir, ["add", "README.md"]);
    runGit(repoDir, ["commit", "-m", "chore: init repo"]);
    runGit(repoDir, ["worktree", "add", "-b", "feat/alpha", wtAlphaDir]);

    const claimsDir = path.join(repoDir, ".git", "worktree-claims");
    mkdirSync(claimsDir, { recursive: true });

    const freshIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const staleIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();

    writeFileSync(
      path.join(claimsDir, "wt-alpha.json"),
      JSON.stringify({
        slug: "wt-alpha",
        branch: "feat/alpha",
        path: wtAlphaDir,
        areas: ["extensions/koality-assured-core", "tests"],
        agent: "harness-operator",
        created_at: freshIso,
      }),
      "utf8",
    );

    writeFileSync(
      path.join(claimsDir, "main-stale.json"),
      JSON.stringify({
        slug: "main-repo",
        branch: "main",
        path: repoDir,
        areas: ["docs"],
        agent: "document-operator",
        created_at: staleIso,
      }),
      "utf8",
    );

    writeFileSync(path.join(claimsDir, "broken.json"), "{corrupted-json", "utf8");

    const fromSecondaryRes = await discovery.discover(wtAlphaDir);
    assert.equal(fromSecondaryRes.isGitRepo, true);
    assert.equal(fromSecondaryRes.worktrees.length, 2);
    assert.equal(
      fromSecondaryRes.warnings.some((w) => w.includes("broken.json")),
      true,
    );

    const canonicalWtAlpha = realpathSync(wtAlphaDir);
    const canonicalRepo = realpathSync(repoDir);
    const alphaEntry = fromSecondaryRes.worktrees.find(
      (wt) => realpathSync(wt.path) === canonicalWtAlpha,
    );
    const mainEntry = fromSecondaryRes.worktrees.find(
      (wt) => realpathSync(wt.path) === canonicalRepo,
    );

    assert.ok(alphaEntry);
    assert.equal(alphaEntry.active, true);
    assert.equal(alphaEntry.branch, "feat/alpha");
    assert.equal(alphaEntry.claims.length, 2);
    assert.equal(alphaEntry.claims[0].area, "extensions/koality-assured-core");
    assert.equal(alphaEntry.claims[0].owner, "harness-operator");
    assert.equal(alphaEntry.claims[0].isStale, undefined);

    assert.ok(mainEntry);
    assert.equal(mainEntry.active, false);
    assert.equal(mainEntry.claims.length, 1);
    assert.equal(mainEntry.claims[0].area, "docs");
    assert.equal(mainEntry.claims[0].isStale, true);
    assert.match(mainEntry.claims[0].staleReason ?? "", /threshold/);

    // Verify CLI-backed claim inspect merging
    const cliConfigPath = path.join(tempDir, "claim-inspect.json");
    writeFileSync(
      cliConfigPath,
      JSON.stringify({
        claimReport: {
          total_claims: 1,
          stale_claims: 1,
          stale_threshold_hours: 24,
          claims: [
            {
              harness_id: "core-hub",
              harness_path: wtAlphaDir,
              slug: "wt-alpha",
              branch: "feat/alpha",
              areas: ["spokes"],
              agent: "cli-agent",
              created_at: staleIso,
              age_human: "2d0h",
              age_hours: 48,
              exists_on_disk: true,
              is_stale: true,
              stale_reason: "CLI stale threshold exceeded",
            },
          ],
          warnings: ["Stale claim from CLI"],
        },
      }),
      "utf8",
    );

    const cliDiscovery = new WorktreeDiscoveryService({
      harnessBinaryPath: process.execPath,
      harnessArgsPrefix: [mockCliPath],
      env: { MOCK_HARNESS_CONFIG: cliConfigPath },
    });
    const cliRes = await cliDiscovery.discover(repoDir);
    assert.equal(cliRes.isGitRepo, true);
    assert.equal(cliRes.claimReport.warnings.includes("Stale claim from CLI"), true);
    const cliAlpha = cliRes.worktrees.find(
      (wt) => realpathSync(wt.path) === canonicalWtAlpha,
    );
    assert.ok(cliAlpha);
    assert.equal(
      cliAlpha.claims.some(
        (c) => c.area === "spokes" && c.owner === "cli-agent" && c.isStale === true,
      ),
      true,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("SpokeHubViewProvider drift preview and WorktreeViewProvider stale claim rendering", () => {
  const mockVscode = createMinimalMockVscode();

  const spokeHub = new SpokeHubViewProvider(
    mockVscode,
    [
      {
        id: "sec",
        name: "Security",
        domain: "security",
        path: "/tmp/sec",
        syncStatus: "updates_available",
      },
    ],
    "sec",
  );

  let refreshCount = 0;
  spokeHub.onDidChangeTreeData(() => {
    refreshCount += 1;
  });

  const driftResult = {
    ok: true,
    spoke: "Security",
    spokeId: "sec",
    ref: "main",
    dryRun: true,
    updates: ["AGENTS.md", "scripts/cli/harness.py"],
    skippedDomain: ["docs/local.md"],
    regeneratedIndexes: [],
    warnings: ["1 skipped domain override"],
  };

  spokeHub.setDriftPreview("sec", driftResult);
  assert.equal(refreshCount, 1);
  assert.deepEqual(spokeHub.getDriftPreview("sec"), driftResult);

  const spokeItem = spokeHub.getTreeItem(spokeHub.getChildren()[0]);
  assert.match(spokeItem.description ?? "", /2 updates/);
  assert.match(spokeItem.description ?? "", /1 warning/);
  assert.match(spokeItem.tooltip ?? "", /Updates \(2\): AGENTS\.md, scripts\/cli\/harness\.py/);
  assert.match(spokeItem.tooltip ?? "", /Skipped Domain \(1\): docs\/local\.md/);

  spokeHub.clearDriftPreview("sec");
  assert.equal(spokeHub.getDriftPreview("sec"), undefined);
  assert.equal(refreshCount, 2);

  const worktreeView = new WorktreeViewProvider(mockVscode, [
    {
      slug: "wt-stale",
      branch: "feat/old-work",
      path: "/tmp/wt-stale",
      active: false,
      claims: [
        {
          area: "spokes",
          owner: "agent-old",
          status: "stale",
          isStale: true,
          staleReason: "claim lock duration exceeds threshold",
        },
        {
          area: "views",
          owner: "agent-live",
          status: "active",
        },
      ],
    },
  ]);

  const wtNodes = worktreeView.getChildren();
  assert.equal(wtNodes.length, 1);
  const wtItem = worktreeView.getTreeItem(wtNodes[0]);
  assert.match(wtItem.tooltip ?? "", /Stale claims: 1/);

  const claimNodes = worktreeView.getChildren(wtNodes[0]);
  assert.equal(claimNodes.length, 2);

  const staleItem = worktreeView.getTreeItem(claimNodes[0]);
  assert.match(staleItem.description ?? "", /STALE/);
  assert.match(staleItem.tooltip ?? "", /Status: stale/);
  assert.match(staleItem.tooltip ?? "", /claim lock duration exceeds threshold/);
  assert.equal(staleItem.contextValue, "claim.stale");
  assert.equal(staleItem.iconPath?.id, "warning");
  assert.equal(staleItem.iconPath?.color?.id, "list.warningForeground");

  const activeItem = worktreeView.getTreeItem(claimNodes[1]);
  assert.equal(activeItem.description, "agent-live · active");
  assert.equal(activeItem.contextValue, "claim");
  assert.equal(activeItem.iconPath?.id, "lock");

  spokeHub.dispose();
  worktreeView.dispose();
});

test("Nadia-06: WorktreeDiscoveryService and loadSpokeCatalogSnapshot reject UNC paths before filesystem access", async () => {
  const uncPaths = [
    "\\\\fileserver\\share\\workspace",
    "//fileserver/share/workspace",
  ];
  const discovery = new WorktreeDiscoveryService({
    harnessBinaryPath: "nonexistent-harness-xyz",
  });
  const mgr = new SpokeManagerService({
    binaryPath: "nonexistent-harness-xyz",
  });

  for (const unc of uncPaths) {
    await assert.rejects(() => discovery.discover(unc), /UNC/);
    await assert.rejects(() => loadSpokeCatalogSnapshot(unc), /UNC/);
    await assert.rejects(() => mgr.loadCatalogSnapshot(unc), /UNC/);
  }
});
