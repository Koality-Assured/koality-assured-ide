import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkReleaseVersion,
  parseReleaseTag,
  readExtensionVersion,
  readPackageVersion,
} from "../build/scripts/release-version.ts";
import {
  ARTIFACT_IDS,
  checkReleaseArtifacts,
  escapeInnoSetupText,
  escapeShellSingleQuoted,
  parseArgs as parseRenderArgs,
  renderReleaseArtifacts,
  renderReleaseArtifact,
  validateReleaseVersion,
  writeReleaseArtifacts,
} from "../build/scripts/render-release-templates.ts";
import {
  computeChecksumEntries,
  formatChecksumLine,
  listChecksumInputs,
  parseChecksumLine,
  renderChecksumsFile,
  verifyChecksumsFile,
  DEFAULT_CHECKSUMS_FILENAME,
} from "../build/scripts/write-checksums.ts";
import {
  buildReleaseManifest,
  RELEASE_MANIFEST_SCHEMA,
  renderReleaseManifest,
} from "../build/scripts/release-manifest.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Version stamp consistency checker
// ---------------------------------------------------------------------------

test("release-version: matching tag, package, and extension versions pass", () => {
  const result = checkReleaseVersion("v0.1.0", {
    packageVersion: "0.1.0",
    extensionVersion: "0.1.0",
  });
  assert.deepEqual(result, {
    ok: true,
    version: "0.1.0",
    sources: { packageVersion: "0.1.0", extensionVersion: "0.1.0" },
  });
  // Prerelease tags must match the manifest exactly (including the suffix).
  assert.deepEqual(
    checkReleaseVersion("v1.2.3-rc.1", {
      packageVersion: "1.2.3-rc.1",
      extensionVersion: "1.2.3-rc.1",
    }),
    {
      ok: true,
      version: "1.2.3-rc.1",
      sources: { packageVersion: "1.2.3-rc.1", extensionVersion: "1.2.3-rc.1" },
    }
  );
});

test("release-version: mismatches and malformed tags fail closed", () => {
  const mismatch = checkReleaseVersion("v0.2.0", {
    packageVersion: "0.1.0",
    extensionVersion: "0.1.0",
  });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /0\.2\.0 != package\.json version 0\.1\.0/);

  const extensionMismatch = checkReleaseVersion("v0.1.0", {
    packageVersion: "0.1.0",
    extensionVersion: "0.1.1",
  });
  assert.equal(extensionMismatch.ok, false);
  assert.match(extensionMismatch.error, /extensions\/koality-assured-core version 0\.1\.1/);

  const bareTag = checkReleaseVersion("0.1.0", {
    packageVersion: "0.1.0",
    extensionVersion: "0.1.0",
  });
  assert.equal(bareTag.ok, false);
  assert.match(bareTag.error, /not a valid v-prefixed SemVer tag/);

  for (const badTag of ["v", "v01.2.3", "v1.2", "v1.2.3.4", "release-1", "v1.2.3-"]) {
    assert.equal(parseReleaseTag(badTag), undefined, `expected ${badTag} to be rejected`);
  }
  assert.equal(parseReleaseTag("v1.2.3")?.version, "1.2.3");
});

test("release-version: repo manifests actually match the version checker", () => {
  const packageVersion = readPackageVersion(repoRoot);
  const extensionVersion = readExtensionVersion(repoRoot);
  assert.equal(packageVersion, "0.1.0");
  assert.equal(extensionVersion, "0.1.0");
  assert.equal(checkReleaseVersion("v0.1.0", {
    packageVersion,
    extensionVersion,
  }).ok, true);
});

// ---------------------------------------------------------------------------
// Deterministic template renderer (.iss + companions)
// ---------------------------------------------------------------------------

test("template renderer: charset validation fails closed on hostile values", () => {
  for (const bad of ['1.0.0"', "1.0.0}", "{1.0.0", "1.0.0\nrm -rf", "1 0 0", "", "a".repeat(65)]) {
    assert.throws(() => validateReleaseVersion(bad), /Invalid release version/);
  }
  assert.equal(validateReleaseVersion("0.1.0"), "0.1.0");
  assert.equal(validateReleaseVersion("0.1.0-rc.1"), "0.1.0-rc.1");
});

test("template renderer: Inno Setup and shell escaping", () => {
  assert.equal(escapeInnoSetupText('a"b'), 'a""b');
  // Each literal `{` doubles; a closing brace is written literally.
  assert.equal(escapeInnoSetupText("{app}"), "{{app}");
  assert.equal(escapeInnoSetupText('x{y"z'), 'x{{y""z');
  assert.equal(escapeShellSingleQuoted("it's"), `'it'\\''s'`);
});

test("template renderer: output is deterministic and escapes the version", () => {
  const artifacts1 = renderReleaseArtifacts({ version: "1.2.3" });
  const artifacts2 = renderReleaseArtifacts({ version: "1.2.3" });
  assert.deepEqual(
    artifacts1.map((a) => [a.id, a.relativePath, a.content]),
    artifacts2.map((a) => [a.id, a.relativePath, a.content])
  );
  assert.deepEqual(
    artifacts1.map((a) => a.id),
    [...ARTIFACT_IDS]
  );

  const inno = artifacts1.find((a) => a.id === "inno-setup");
  assert.ok(inno);
  assert.match(inno.content, /#define MyAppVersion "1\.2\.3"/);
  assert.match(inno.content, /koality-assured-core-1\.2\.3\.vsix/);
  // The stable AppId braces are Inno-escaped ({{ ... }) and contain no version.
  assert.match(inno.content, /AppId=\{\{9A1B2C3D-0000-4000-8000-2C3D4E5F6A7B\}_is1/);
  // No secrets and no absolute paths are ever inlined.
  assert.equal(inno.content.includes("SECRET"), false);
  assert.equal(inno.content.match(/[A-Za-z]:\\/g), null);

  const notarize = artifacts1.find((a) => id(a) === "macos-notarize");
  assert.ok(notarize);
  assert.match(notarize.content, /^#!\/usr\/bin\/env bash/);
  assert.match(notarize.content, /xcrun notarytool submit/);
  assert.match(notarize.content, /APPLE_IDENTITY:\?fail-closed/);
  assert.equal(notarize.content.includes("APPLE_NOTARY_APPLE_ID_PASSWORD"), true);

  const linux = artifacts1.find((a) => a.id === "linux-package");
  assert.ok(linux);
  assert.match(linux.content, /vscode-linux-\$\{ARCH\}-build-deb/);
  assert.match(linux.content, /NO APPIMAGE TASK EXISTS AT THIS UPSTREAM PIN/);

  const entitlements = artifacts1.find((a) => a.id === "macos-entitlements");
  assert.ok(entitlements);
  assert.match(entitlements.content, /com\.apple\.security\.cs\.allow-jit/);

  const readme = artifacts1.find((a) => a.id === "portable-readme");
  assert.ok(readme);
  assert.match(readme.content, /Windows portable input bundle/);

  function id(artifact) {
    return artifact.id;
  }
});

test("template renderer: write, --check-only pass, and drift/missing fail closed", () => {
  const outDir = mkdtempSync(path.join(os.tmpdir(), "koality-render-"));
  try {
    const artifacts = renderReleaseArtifacts({ version: "2.0.0" });
    const written = writeReleaseArtifacts(outDir, artifacts);
    assert.equal(written.length, artifacts.length);
    for (const target of written) {
      assert.equal(existsSync(target), true);
    }
    // Deterministic re-render matches disk.
    assert.doesNotThrow(() => checkReleaseArtifacts(outDir, artifacts));

    // Drift fails closed.
    const innoPath = path.join(outDir, "windows", "koality-assured-ide-2.0.0.iss");
    writeFileSync(innoPath, readFileSync(innoPath, "utf8").replace("2.0.0", "9.9.9"), "utf8");
    assert.throws(() => checkReleaseArtifacts(outDir, artifacts), /drift/);
    writeFileSync(innoPath, artifacts.find((a) => a.id === "inno-setup").content, "utf8");

    // Missing file fails closed.
    rmSync(innoPath);
    assert.throws(() => checkReleaseArtifacts(outDir, artifacts), /missing/);

    // Unknown --only id and bad version throw.
    assert.throws(
      () => renderReleaseArtifacts({ version: "1.0.0" }, ["nope"]),
      /Unknown --only artifact id/
    );
    assert.throws(() => renderReleaseArtifact("inno-setup", { version: "bad value" }), /Invalid release version/);

    // parseArgs CLI conventions.
    const args = parseRenderArgs(
      ["--version", "1.0.0", "--out-dir", "build/x", "--only", "inno-setup", "--check-only"],
      path.join(repoRoot, "dist", "release"),
      repoRoot
    );
    assert.equal(args.version, "1.0.0");
    assert.equal(args.outDir, path.join(repoRoot, "build", "x"));
    assert.deepEqual(args.only, ["inno-setup"]);
    assert.equal(args.checkOnly, true);
    assert.throws(() => parseRenderArgs([], repoRoot), /--version <release version> is required/);
    assert.throws(
      () => parseRenderArgs(["--version", "1.0.0", "--bogus"], repoRoot),
      /Unknown argument/
    );
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Checksum writer (sha256sum-compatible)
// ---------------------------------------------------------------------------

test("checksum writer: sorted sha256sum-compatible format, verify, and fail-closed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "koality-checksums-"));
  try {
    mkdirSync(path.join(dir, "sub"), { recursive: true });
    writeFileSync(path.join(dir, "b.txt"), "beta", "utf8");
    writeFileSync(path.join(dir, "a.txt"), "alpha", "utf8");
    writeFileSync(path.join(dir, "sub", "c.txt"), "gamma", "utf8");

    const files = listChecksumInputs(dir, DEFAULT_CHECKSUMS_FILENAME);
    assert.deepEqual(files, ["a.txt", "b.txt", "sub/c.txt"]);

    const entries = computeChecksumEntries(dir, files);
    const content = renderChecksumsFile(entries);
    // Deterministic, sorted, digest + two spaces + relative path, trailing newline.
    assert.equal(content.split("\n")[0].endsWith("  a.txt"), true);
    assert.equal(content.split("\n")[1].endsWith("  b.txt"), true);
    assert.equal(content.split("\n")[2].endsWith("  sub/c.txt"), true);
    assert.equal(content.endsWith("\n"), true);
    assert.match(content.split("\n")[0], /^[0-9a-f]{64}[ ]{2}a\.txt$/);

    // Digest sanity: re-hashing the file reproduces the recorded digest.
    const { createHash } = await import("node:crypto");
    const expectedAlpha = createHash("sha256").update("alpha").digest("hex");
    const alphaLine = entries.find((e) => e.relativePath === "a.txt");
    assert.equal(alphaLine.digest, expectedAlpha);
    assert.equal(formatChecksumLine(alphaLine), `${expectedAlpha}  a.txt`);

    // Round-trip verification passes; any tamper fails closed.
    const checksumsPath = path.join(dir, DEFAULT_CHECKSUMS_FILENAME);
    writeFileSync(checksumsPath, content, "utf8");
    assert.doesNotThrow(() => verifyChecksumsFile(dir, checksumsPath));

    // Craft a valid-format but wrong-digest line set; verification fails closed.
    writeFileSync(
      checksumsPath,
      content.replace(/^([0-9a-f]{2})/, "ff"),
      "utf8"
    );
    assert.throws(() => verifyChecksumsFile(dir, checksumsPath), /checksum mismatch/);
    // Missing target fails closed.
    writeFileSync(checksumsPath, content, "utf8");
    rmSync(path.join(dir, "a.txt"));
    assert.throws(() => verifyChecksumsFile(dir, checksumsPath), /checksum target missing/);

    // Malformed line fails closed.
    writeFileSync(path.join(dir, "a.txt"), "alpha", "utf8");
    writeFileSync(checksumsPath, "z  a.txt\n", "utf8");
    assert.throws(() => verifyChecksumsFile(dir, checksumsPath), /malformed checksum line/);

    // parseChecksumLine strictness.
    assert.equal(parseChecksumLine(`${"a".repeat(64)}  x/y.txt`)?.relativePath, "x/y.txt");
    assert.equal(parseChecksumLine(`${"a".repeat(64)} x/y.txt`), undefined);
    assert.equal(parseChecksumLine(`ZZ${"a".repeat(62)}  x.txt`), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Release manifest (provenance inputs)
// ---------------------------------------------------------------------------

test("release manifest: deterministic render from real repo inputs", () => {
  const manifest = buildReleaseManifest("v0.1.0", repoRoot, path.join(repoRoot, "patches"));
  assert.equal(manifest.schema, RELEASE_MANIFEST_SCHEMA);
  assert.equal(manifest.tag, "v0.1.0");
  assert.equal(manifest.versions.ide, "0.1.0");
  assert.equal(manifest.versions.extension, "0.1.0");
  assert.equal(manifest.versions.upstream, "1.147.0");
  assert.equal(manifest.upstream.repository, "https://github.com/microsoft/vscode.git");
  assert.deepEqual(manifest.patches, ["branding.patch", "disable-telemetry.patch"]);
  assert.equal(manifest.extension.name, "koality-assured-core");
  assert.equal(manifest.extension.publisher, "koality-assured");
  assert.equal(manifest.extension.entrypoint, "./out/extension.js");

  // Deterministic: identical inputs render identical bytes; no timestamps,
  // no absolute paths.
  const content1 = renderReleaseManifest(manifest);
  const content2 = renderReleaseManifest(buildReleaseManifest("v0.1.0", repoRoot, path.join(repoRoot, "patches")));
  assert.equal(content1, content2);
  assert.equal(content1.endsWith("\n"), true);
  assert.equal(content1.includes("C:\\"), false);
  assert.match(content1, /"schema": "koality-release-manifest\/1"/);
});

test("release manifest: empty patch directory yields an empty sorted list", () => {
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), "koality-manifest-"));
  try {
    const manifest = buildReleaseManifest("v9.9.9", repoRoot, emptyDir);
    assert.deepEqual(manifest.patches, []);
    assert.equal(manifest.tag, "v9.9.9");
    // versions are still the real repo versions (fail-closed inputs exist)
    assert.equal(manifest.versions.ide, "0.1.0");
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});
