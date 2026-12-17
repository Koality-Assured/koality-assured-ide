import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildBuiltinExtension,
  listPatchFiles,
  loadUpstreamConfig,
  overlayBuiltinExtensions,
  parseArgs,
  prepareSource,
} from "../build/scripts/prepare-source.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("loadUpstreamConfig pins a stable release tag", () => {
  const cfg = loadUpstreamConfig(repoRoot);
  assert.equal(cfg.repository, "https://github.com/microsoft/vscode.git");
  assert.match(cfg.tag, /^[0-9]+\.[0-9]+\.[0-9]+$/);
  assert.notEqual(cfg.tag, "main");
});

test("parseArgs accepts overrides and rejects invalid tags", () => {
  const opts = parseArgs(["--tag", "1.147.0", "--dry-run", "--skip-clone"], repoRoot);
  assert.equal(opts.tag, "1.147.0");
  assert.equal(opts.dryRun, true);
  assert.equal(opts.skipClone, true);
  assert.throws(() => parseArgs(["--tag", "main"], repoRoot), /Invalid --tag/);
});

test("differential patches exist and dry-run succeeds", () => {
  const patches = listPatchFiles(path.join(repoRoot, "patches")).map((p) => path.basename(p));
  assert.ok(patches.includes("disable-telemetry.patch"));
  assert.ok(patches.includes("branding.patch"));

  const telemetryPatch = readFileSync(path.join(repoRoot, "patches", "disable-telemetry.patch"), "utf8");
  assert.match(telemetryPatch, /NullTelemetryService/);
  assert.match(telemetryPatch, /supportsTelemetry/);

  const brandingPatch = readFileSync(path.join(repoRoot, "patches", "branding.patch"), "utf8");
  assert.match(brandingPatch, /Koality Assured IDE/);

  const opts = parseArgs(["--dry-run"], repoRoot);
  assert.doesNotThrow(() => prepareSource(opts));
  assert.equal(existsSync(path.join(repoRoot, "assets", "icons", "code.ico")), true);
});

test("CI workflow runs npm run build:ext in lint-and-test", () => {
  const ciYaml = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ciYaml, /npm run build:ext/);
});

test("overlayBuiltinExtensions fails fast when compiled entrypoint is missing and skips non-mutating modes", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "koality-prep-repo-"));
  const tempTarget = mkdtempSync(path.join(os.tmpdir(), "koality-prep-target-"));

  try {
    mkdirSync(path.join(tempRoot, "build"), { recursive: true });
    writeFileSync(
      path.join(tempRoot, "build", "upstream.json"),
      JSON.stringify({ repository: "https://github.com/microsoft/vscode.git", tag: "1.147.0" }),
      "utf8"
    );
    const extDir = path.join(tempRoot, "extensions", "koality-assured-core");
    mkdirSync(path.join(extDir, "src"), { recursive: true });
    writeFileSync(
      path.join(extDir, "package.json"),
      JSON.stringify({ name: "koality-assured-core", main: "./out/extension.js" }),
      "utf8"
    );
    writeFileSync(
      path.join(extDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "out",
        },
        include: ["src/**/*.ts"],
      }),
      "utf8"
    );
    writeFileSync(path.join(extDir, "src", "extension.ts"), "export function activate(): void {}\n", "utf8");

    const dryOpts = parseArgs(["--target", tempTarget, "--dry-run"], tempRoot);
    assert.doesNotThrow(() => overlayBuiltinExtensions(dryOpts));
    assert.equal(existsSync(path.join(tempTarget, "extensions")), false);

    const checkOpts = parseArgs(["--target", tempTarget, "--check-only"], tempRoot);
    assert.doesNotThrow(() => overlayBuiltinExtensions(checkOpts));
    assert.equal(existsSync(path.join(tempTarget, "extensions")), false);

    const realOpts = parseArgs(["--target", tempTarget], tempRoot);
    assert.throws(() => overlayBuiltinExtensions(realOpts), /Missing compiled built-in extension entrypoint/);

    const builtEntrypoint = buildBuiltinExtension(tempRoot);
    assert.equal(existsSync(builtEntrypoint), true);

    const copiedDir = overlayBuiltinExtensions(realOpts);
    assert.equal(existsSync(path.join(copiedDir, "out", "extension.js")), true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(tempTarget, { recursive: true, force: true });
  }
});

test("prepareSource builds and overlays extension in non-dry-run mode and skips build in check-only", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "koality-prep-full-repo-"));
  const tempTarget = mkdtempSync(path.join(os.tmpdir(), "koality-prep-full-target-"));

  try {
    mkdirSync(path.join(tempRoot, "build"), { recursive: true });
    writeFileSync(
      path.join(tempRoot, "build", "upstream.json"),
      JSON.stringify({ repository: "https://github.com/microsoft/vscode.git", tag: "1.147.0" }),
      "utf8"
    );
    writeFileSync(path.join(tempRoot, "product.json"), JSON.stringify({ nameShort: "Koality" }), "utf8");

    mkdirSync(path.join(tempRoot, "patches"), { recursive: true });
    writeFileSync(
      path.join(tempRoot, "patches", "sample.patch"),
      [
        "diff --git a/README.md b/README.md",
        "index 0000000..1111111 100644",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1 +1 @@",
        "-upstream",
        "+koality",
        "",
      ].join("\n"),
      "utf8"
    );

    const extDir = path.join(tempRoot, "extensions", "koality-assured-core");
    mkdirSync(path.join(extDir, "src"), { recursive: true });
    writeFileSync(
      path.join(extDir, "package.json"),
      JSON.stringify({ name: "koality-assured-core", main: "./out/extension.js" }),
      "utf8"
    );
    writeFileSync(
      path.join(extDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          rootDir: "src",
          outDir: "out",
        },
        include: ["src/**/*.ts"],
      }),
      "utf8"
    );
    writeFileSync(path.join(extDir, "src", "extension.ts"), "export const ready = true;\n", "utf8");

    execFileSync("git", ["init"], { cwd: tempTarget, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempTarget, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tempTarget, stdio: "ignore" });
    writeFileSync(path.join(tempTarget, "README.md"), "upstream\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: tempTarget, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tempTarget, stdio: "ignore" });

    const checkOpts = parseArgs(["--target", tempTarget, "--skip-clone", "--check-only"], tempRoot);
    assert.doesNotThrow(() => prepareSource(checkOpts));
    assert.equal(existsSync(path.join(extDir, "out", "extension.js")), false);

    const applyOpts = parseArgs(["--target", tempTarget, "--skip-clone"], tempRoot);
    assert.doesNotThrow(() => prepareSource(applyOpts));
    assert.equal(existsSync(path.join(tempTarget, "extensions", "koality-assured-core", "out", "extension.js")), true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(tempTarget, { recursive: true, force: true });
  }
});

test("prepareSource --check-only does not mutate dirty/untracked files with or without --skip-clone", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "koality-prep-check-repo-"));
  const tempTarget = mkdtempSync(path.join(os.tmpdir(), "koality-prep-check-target-"));
  const nonGitTarget = mkdtempSync(path.join(os.tmpdir(), "koality-prep-check-nongit-"));

  try {
    mkdirSync(path.join(tempRoot, "build"), { recursive: true });
    writeFileSync(
      path.join(tempRoot, "build", "upstream.json"),
      JSON.stringify({ repository: "https://github.com/microsoft/vscode.git", tag: "1.147.0" }),
      "utf8"
    );

    const patchDir = path.join(tempRoot, "patches");
    mkdirSync(patchDir, { recursive: true });
    writeFileSync(
      path.join(patchDir, "sample.patch"),
      [
        "diff --git a/README.md b/README.md",
        "index 0000000..1111111 100644",
        "--- a/README.md",
        "+++ b/README.md",
        "@@ -1 +1 @@",
        "-upstream",
        "+koality",
        "",
      ].join("\n"),
      "utf8"
    );

    execFileSync("git", ["init"], { cwd: tempTarget, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempTarget, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tempTarget, stdio: "ignore" });
    writeFileSync(path.join(tempTarget, "README.md"), "upstream\n", "utf8");
    writeFileSync(path.join(tempTarget, "tracked.txt"), "clean\n", "utf8");
    execFileSync("git", ["add", "README.md", "tracked.txt"], { cwd: tempTarget, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tempTarget, stdio: "ignore" });

    // Create dirty tracked change and untracked file
    writeFileSync(path.join(tempTarget, "tracked.txt"), "dirty-uncommitted\n", "utf8");
    writeFileSync(path.join(tempTarget, "untracked.txt"), "keep-me\n", "utf8");

    assert.throws(
      () =>
        prepareSource({
          repoRoot: tempRoot,
          repository: "https://github.com/microsoft/vscode.git",
          tag: "1.147.0",
          targetDir: nonGitTarget,
          patchDir,
          skipClone: false,
          checkOnly: true,
          dryRun: false,
        }),
      /--check-only specified, but no git repository found/
    );

    for (const skipClone of [false, true]) {
      assert.doesNotThrow(() =>
        prepareSource({
          repoRoot: tempRoot,
          repository: "https://github.com/microsoft/vscode.git",
          tag: "1.147.0",
          targetDir: tempTarget,
          patchDir,
          skipClone,
          checkOnly: true,
          dryRun: false,
        })
      );
      assert.equal(readFileSync(path.join(tempTarget, "tracked.txt"), "utf8"), "dirty-uncommitted\n");
      assert.equal(readFileSync(path.join(tempTarget, "untracked.txt"), "utf8"), "keep-me\n");
      assert.equal(readFileSync(path.join(tempTarget, "README.md"), "utf8"), "upstream\n");
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    rmSync(tempTarget, { recursive: true, force: true });
    rmSync(nonGitTarget, { recursive: true, force: true });
  }
});
