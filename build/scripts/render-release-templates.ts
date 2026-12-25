import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * Deterministic, secret-free renderer for the Slice 12 packaging release
 * inputs (Windows Inno Setup script + portable input-bundle README, macOS
 * codesign entitlements + dormant notarization script, Linux deb/rpm build
 * wrapper). Every artifact is a pure function of the validated release
 * version, so re-rendering is byte-identical (`--check-only` proves it).
 *
 * SECURITY INVARIANTS:
 *  - the version string is charset-validated before interpolation;
 *  - Inno Setup strings additionally pass a brace/quote escaper;
 *  - shell artifacts interpolate the version only inside single quotes;
 *  - no secrets are ever read, accepted, or inlined in templates.
 */

export const IDE_PRODUCT_NAME = "Koality Assured IDE";

/**
 * Strict charset for interpolated release values. Anything outside this set
 * (quotes, braces, whitespace, control characters, path separators) fails
 * closed instead of being silently escaped into a template.
 */
const VERSION_CHARSET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export function validateReleaseVersion(value: string): string {
  if (!VERSION_CHARSET_PATTERN.test(value)) {
    throw new Error(`Invalid release version for template rendering: ${JSON.stringify(value)}`);
  }
  return value;
}

export interface ReleaseTemplateContext {
  readonly version: string;
}

/**
 * Inno Setup string escaping: a literal `{` is written `{{` (Inno constants),
 * and a literal `"` inside a quoted string is doubled (Pascal style).
 */
export function escapeInnoSetupText(value: string): string {
  return value.replace(/\{/g, "{{").replace(/"/g, '""');
}

/** POSIX shell single-quote escaping for interpolated values in .sh templates. */
export function escapeShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// --- Template bodies (pure functions of the context) ------------------------

function renderInnoSetup(context: ReleaseTemplateContext): string {
  const version = escapeInnoSetupText(validateReleaseVersion(context.version));
  const name = escapeInnoSetupText(IDE_PRODUCT_NAME);
  return [
    "; Koality Assured IDE - Windows installer definition (GENERATED FILE).",
    "; Rendered deterministically by build/scripts/render-release-templates.ts;",
    "; do not edit by hand - re-render instead.",
    ";",
    "; DORMANT RELEASE INPUT: compiling this script with Inno Setup (ISCC) is",
    "; gated on the full Code-OSS product build, which happens in the",
    "; upstream-prepared .upstream/vscode tree, outside this repository's CI.",
    "; Only release INPUTS produced by this repository are referenced below;",
    "; product-build artifacts are appended by the product pipeline (residual,",
    "; see docs/release-engineering.md).",
    "",
    "#define MyAppName \"" + name + "\"",
    "#define MyAppVersion \"" + version + "\"",
    "",
    "[Setup]",
    "; Stable AppId across releases: literal braces are escaped as {{ in Inno Setup.",
    "AppId={{9A1B2C3D-0000-4000-8000-2C3D4E5F6A7B}_is1",
    "AppName={#MyAppName}",
    "AppVersion={#MyAppVersion}",
    "AppVerName={#MyAppName} {#MyAppVersion}",
    "DefaultDirName={autopf}\\{#MyAppName}",
    "DisableProgramGroupPage=yes",
    "; Output goes next to the other release artifacts, unattended.",
    "OutputDir=..\\..\\dist",
    "OutputBaseFilename=koality-assured-ide-" + version + "-windows-setup",
    "Compression=lzma",
    "SolidCompression=yes",
    "ArchitecturesInstallIn64BitMode=x64compatible",
    "; Authenticode signing (DORMANT): requires the WINDOWS_CERT_THUMBPRINT and",
    "; WINDOWS_TIMESTAMP_URL secrets/variables in the release pipeline. The",
    "; pipeline must pass Sign Tool flags via ISCC \"/S\" parameters; nothing is",
    "; signed at render time.",
    "",
    "[Files]",
    "; Release inputs produced by this repository's pipeline:",
    'Source: "..\\dist\\koality-assured-core-' + version + '.vsix"; DestDir: "{app}\\release-inputs"; Flags: ignoreversion',
    "; PRODUCT-BUILD ARTIFACTS (residual): the product pipeline appends the",
    "; Code-OSS product build outputs here (app binaries, resources, license",
    "; files) before compiling this script with ISCC.",
    "",
  ].join("\n");
}

function renderPortableReadme(context: ReleaseTemplateContext): string {
  const version = validateReleaseVersion(context.version);
  return [
    `${IDE_PRODUCT_NAME} ${version} - Windows portable input bundle`,
    "============================================================",
    "",
    "GENERATED FILE (build/scripts/render-release-templates.ts).",
    "",
    "HONEST SCOPE: this zip is an input bundle, NOT a runnable",
    "portable product. It contains:",
    "",
    "  - koality-assured-core-<version>.vsix",
    "      the built-in Koality Harness system extension packaged",
    "      from this repository.",
    "",
    "  - release-manifest.json",
    "      provenance inputs (upstream tag, patch list, versions).",
    "",
    "RESIDUAL: a self-contained portable product (full Code-OSS",
    "build with the extension pre-installed) requires the product",
    "build in the upstream-prepared .upstream/vscode tree and is",
    "outside this repository's CI. The Inno Setup script rendered",
    "next to this bundle defines the future installer inputs.",
    "",
    "Verify the bundle against SHA256SUMS.txt before use.",
    "",
  ].join("\n");
}

function renderMacosEntitlements(context: ReleaseTemplateContext): string {
  // The entitlements are version-independent; the context is part of the
  // uniform renderer signature.
  void context;
  // Static, deterministic entitlements for an Electron-based product build
  // (hardened runtime). The notarization pipeline consumes this file when it
  // is actually activated with APPLE_IDENTITY.
  return [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
    "<plist version=\"1.0\">",
    "  <dict>",
    "    <key>com.apple.security.cs.allow-jit</key>",
    "    <true/>",
    "    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>",
    "    <true/>",
    "    <key>com.apple.security.cs.allow-dyld-environment-variables</key>",
    "    <true/>",
    "    <key>com.apple.security.cs.disable-library-validation</key>",
    "    <true/>",
    "    <key>com.apple.security.device.audio-input</key>",
    "    <true/>",
    "  </dict>",
    "</plist>",
    "",
  ].join("\n");
}

function renderMacosNotarize(context: ReleaseTemplateContext): string {
  const version = escapeShellSingleQuoted(validateReleaseVersion(context.version));
  return [
    "#!/usr/bin/env bash",
    "# Koality Assured IDE - macOS codesign + notarization (GENERATED FILE).",
    "# Rendered deterministically by build/scripts/render-release-templates.ts.",
    "#",
    `# Target release: ${version} (universal DMG: darwin-arm64 + darwin-x64 merged`,
    "# with lipo into a universal .app before staging).",
    "#",
    "# DORMANT STEP - fails closed without the following environment inputs",
    "# (repository secrets in the release pipeline; NEVER hardcode them):",
    "#   APPLE_IDENTITY                  Developer ID Application identity",
    "#                                   (10-char hash or full name)",
    "#   APPLE_NOTARY_APPLE_ID           App Store Connect / Apple ID e-mail",
    "#   APPLE_NOTARY_APPLE_ID_PASSWORD  App-specific password for notarytool",
    "#   APPLE_NOTARY_TEAM_ID            Team ID for notarytool",
    "#",
    "# Usage: notarize-dmg.sh <staged.dmg> <staged.app>",
    "set -euo pipefail",
    "",
    "DMG_PATH=\"${1:-}\"",
    "APP_PATH=\"${2:-}\"",
    "",
    "if [ -z \"${DMG_PATH}\" ] || [ -z \"${APP_PATH}\" ]; then",
    "  echo \"usage: notarize-dmg.sh <staged.dmg> <staged.app>\" >&2",
    "  exit 2",
    "fi",
    "if [ ! -f \"${DMG_PATH}\" ]; then",
    "  echo \"fail-closed: DMG not found: ${DMG_PATH}\" >&2",
    "  exit 2",
    "fi",
    "if [ ! -d \"${APP_PATH}\" ]; then",
    "  echo \"fail-closed: staged .app bundle not found: ${APP_PATH}\" >&2",
    "  exit 2",
    "fi",
    ": \"${APPLE_IDENTITY:?fail-closed: APPLE_IDENTITY must be set (Developer ID Application identity)}\"",
    ": \"${APPLE_NOTARY_APPLE_ID:?fail-closed: APPLE_NOTARY_APPLE_ID must be set}\"",
    ": \"${APPLE_NOTARY_APPLE_ID_PASSWORD:?fail-closed: APPLE_NOTARY_APPLE_ID_PASSWORD must be set (app-specific password)}\"",
    ": \"${APPLE_NOTARY_TEAM_ID:?fail-closed: APPLE_NOTARY_TEAM_ID must be set}\"",
    "",
    "# 1. Codesign the staged bundle (hardened runtime + RFC 3161-equivalent",
    "#    Apple timestamp service).",
    "codesign --force --deep --options runtime --timestamp \\",
    "  --entitlements entitlements.plist --sign \"${APPLE_IDENTITY}\" \"${APP_PATH}\"",
    "codesign --verify --strict --verbose=2 \"${APP_PATH}\"",
    "",
    "# 2. Submit the DMG for notarization and wait for Apple's verdict.",
    "xcrun notarytool submit \"${DMG_PATH}\" \\",
    "  --apple-id \"${APPLE_NOTARY_APPLE_ID}\" \\",
    "  --team-id \"${APPLE_NOTARY_TEAM_ID}\" \\",
    "  --password \"${APPLE_NOTARY_APPLE_ID_PASSWORD}\" \\",
    "  --wait",
    "",
    "# 3. Staple the ticket so offline verification works, then validate.",
    "xcrun stapler staple \"${DMG_PATH}\"",
    "xcrun stapler validate \"${DMG_PATH}\"",
    "",
    "echo \"notarization complete: ${DMG_PATH}\"",
    "",
  ].join("\n");
}

function renderLinuxPackage(context: ReleaseTemplateContext): string {
  const version = escapeShellSingleQuoted(validateReleaseVersion(context.version));
  return [
    "#!/usr/bin/env bash",
    "# Koality Assured IDE - Linux deb/rpm package build wrapper (GENERATED FILE).",
    "# Rendered deterministically by build/scripts/render-release-templates.ts.",
    "#",
    `# Target release: ${version}.`,
    "#",
    "# TOOLCHAIN (verified at upstream pin 1.147.0, build/gulpfile.vscode.linux.ts):",
    "#   vscode-linux-{arch}-prepare-deb / vscode-linux-{arch}-build-deb",
    "#   vscode-linux-{arch}-prepare-rpm / vscode-linux-{arch}-build-rpm",
    "# These tasks produce .deb and .rpm artifacts from the product build in the",
    "# prepared tree. They are DORMANT here: they require the Code-OSS product",
    "# build (see docs/release-engineering.md).",
    "#",
    "# NO APPIMAGE TASK EXISTS AT THIS UPSTREAM PIN (residual): AppImage assembly",
    "# needs a third-party appimagetool/AppDir recipe on top of the product build;",
    "# it is documented as a residual in docs/release-engineering.md.",
    "#",
    "# Usage: build-release-packages.sh [--upstream-dir <dir>] [--arch x64|arm64] [--out-dir <dir>]",
    "set -euo pipefail",
    "",
    "# Release version this wrapper was rendered for (informational stamp; the",
    "# gulp tasks take their version from the upstream product build).",
    `RELEASE_VERSION=${version}`,
    "",
    "UPSTREAM_DIR=\".upstream/vscode\"",
    "ARCH=\"x64\"",
    "OUT_DIR=\"dist\"",
    "",
    "while [ \"$#\" -gt 0 ]; do",
    "  case \"$1\" in",
    "    --upstream-dir) UPSTREAM_DIR=\"$2\"; shift 2 ;;",
    "    --arch) ARCH=\"$2\"; shift 2 ;;",
    "    --out-dir) OUT_DIR=\"$2\"; shift 2 ;;",
    "    *) echo \"unknown argument: $1\" >&2; exit 2 ;;",
    "  esac",
    "done",
    "",
    "case \"${ARCH}\" in",
    "  x64|arm64) ;;",
    "  *) echo \"fail-closed: unsupported arch '${ARCH}' (use x64 or arm64)\" >&2; exit 2 ;;",
    "esac",
    "",
    "if [ ! -f \"${UPSTREAM_DIR}/package.json\" ]; then",
    "  echo \"fail-closed: prepared upstream tree not found at ${UPSTREAM_DIR}; run 'npm run prepare-source' first\" >&2",
    "  exit 2",
    "fi",
    "command -v node >/dev/null 2>&1 || { echo \"fail-closed: node is required\" >&2; exit 2; }",
    "command -v gulp >/dev/null 2>&1 || { echo \"fail-closed: gulp is required (upstream dev dependency)\" >&2; exit 2; }",
    "",
    "echo \"Building Linux deb/rpm packages for release ${RELEASE_VERSION} (arch ${ARCH})...\"",
    "( cd \"${UPSTREAM_DIR}\" && gulp \"vscode-linux-${ARCH}-prepare-deb\" \"vscode-linux-${ARCH}-build-deb\" \\",
    "    \"vscode-linux-${ARCH}-prepare-rpm\" \"vscode-linux-${ARCH}-build-rpm\" )",
    "",
    "mkdir -p \"${OUT_DIR}\"",
    "cp \"${UPSTREAM_DIR}\"/.build/linux/deb/${ARCH}/*.deb \"${OUT_DIR}/\" 2>/dev/null \\",
    "  || { echo \"fail-closed: no .deb output found under ${UPSTREAM_DIR}/.build/linux/deb\" >&2; exit 3; }",
    "cp \"${UPSTREAM_DIR}\"/.build/linux/rpm/${ARCH}/*.rpm \"${OUT_DIR}/\" 2>/dev/null \\",
    "  || { echo \"fail-closed: no .rpm output found under ${UPSTREAM_DIR}/.build/linux/rpm\" >&2; exit 3; }",
    "",
    "echo \"Linux package build complete; artifacts in ${OUT_DIR}\"",
    "",
  ].join("\n");
}

// --- Registry ---------------------------------------------------------------

export const ARTIFACT_IDS = [
  "inno-setup",
  "portable-readme",
  "macos-entitlements",
  "macos-notarize",
  "linux-package",
] as const;

export type ReleaseArtifactId = (typeof ARTIFACT_IDS)[number];

export interface RenderedArtifact {
  readonly id: ReleaseArtifactId;
  readonly relativePath: string;
  readonly content: string;
}

const RENDERERS: Record<ReleaseArtifactId, (context: ReleaseTemplateContext) => string> = {
  "inno-setup": renderInnoSetup,
  "portable-readme": renderPortableReadme,
  "macos-entitlements": renderMacosEntitlements,
  "macos-notarize": renderMacosNotarize,
  "linux-package": renderLinuxPackage,
};

function artifactRelativePath(id: ReleaseArtifactId, context: ReleaseTemplateContext): string {
  const version = validateReleaseVersion(context.version);
  switch (id) {
    case "inno-setup":
      return path.join("windows", `koality-assured-ide-${version}.iss`);
    case "portable-readme":
      return path.join("windows", "PORTABLE-INPUTS-README.txt");
    case "macos-entitlements":
      return path.join("macos", "entitlements.plist");
    case "macos-notarize":
      return path.join("macos", "notarize-dmg.sh");
    case "linux-package":
      return path.join("linux", "build-release-packages.sh");
  }
}

export function renderReleaseArtifact(
  id: ReleaseArtifactId,
  context: ReleaseTemplateContext
): RenderedArtifact {
  const renderer = RENDERERS[id];
  if (!renderer) {
    throw new Error(`Unknown release artifact id: ${String(id)}`);
  }
  return {
    id,
    relativePath: artifactRelativePath(id, context),
    content: renderer(context),
  };
}

export function renderReleaseArtifacts(
  context: ReleaseTemplateContext,
  only?: readonly ReleaseArtifactId[]
): RenderedArtifact[] {
  validateReleaseVersion(context.version);
  const ids = only && only.length > 0 ? only : [...ARTIFACT_IDS];
  for (const id of ids) {
    if (!ARTIFACT_IDS.includes(id)) {
      throw new Error(`Unknown --only artifact id: ${String(id)}`);
    }
  }
  return ids.map((id) => renderReleaseArtifact(id, context));
}

/** Writes artifacts under `outDir` (mkdir -p semantics). Returns written paths. */
export function writeReleaseArtifacts(
  outDir: string,
  artifacts: readonly RenderedArtifact[]
): string[] {
  const written: string[] = [];
  for (const artifact of artifacts) {
    const target = path.join(outDir, artifact.relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, artifact.content, "utf8");
    written.push(target);
  }
  return written;
}

/**
 * `--check-only`: verifies that the files on disk are byte-identical to the
 * deterministic re-render. Fails closed (throws) on missing or drifting files.
 */
export function checkReleaseArtifacts(
  outDir: string,
  artifacts: readonly RenderedArtifact[]
): void {
  const problems: string[] = [];
  for (const artifact of artifacts) {
    const target = path.join(outDir, artifact.relativePath);
    if (!existsSync(target)) {
      problems.push(`missing: ${artifact.relativePath}`);
      continue;
    }
    const onDisk = readFileSync(target, "utf8");
    if (onDisk !== artifact.content) {
      problems.push(`drift: ${artifact.relativePath} does not match the deterministic re-render`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `release artifact check failed:\n  - ${problems.join("\n  - ")}`
    );
  }
}

function printUsage(): void {
  console.log(
    [
      "Usage: node build/scripts/render-release-templates.ts [options]",
      "",
      "Renders the deterministic Slice 12 packaging release inputs",
      "(Inno Setup script, portable bundle README, macOS entitlements",
      "+ dormant notarization script, Linux deb/rpm build wrapper).",
      "",
      "Options:",
      "  --version <v>      Release version to stamp (required; e.g. 0.1.0)",
      "  --out-dir <dir>    Output root (default: dist/release)",
      "  --only <artifact>  Render only the given artifact id (repeatable)",
      "  --check-only       Verify on-disk files match the re-render; fail closed",
      "  --dry-run          Print rendered artifacts to stdout without writing",
      "  -h, --help         Show this help message",
      "",
      `Artifact ids: ${ARTIFACT_IDS.join(", ")}`,
    ].join("\n")
  );
}

export interface RenderCliOptions {
  readonly version: string;
  readonly outDir: string;
  readonly only: ReleaseArtifactId[];
  readonly checkOnly: boolean;
  readonly dryRun: boolean;
}

export function parseArgs(
  argv: readonly string[],
  defaultOutDir: string,
  repoRoot: string = path.resolve(defaultOutDir, "..", "..")
): RenderCliOptions {
  let version: string | undefined;
  let outDir = defaultOutDir;
  const only: ReleaseArtifactId[] = [];
  let checkOnly = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--version requires a value");
      }
      version = next;
    } else if (arg === "--out-dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--out-dir requires a directory path");
      }
      outDir = path.resolve(repoRoot, next);
    } else if (arg === "--only") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--only requires an artifact id");
      }
      only.push(next as ReleaseArtifactId);
    } else if (arg === "--check-only") {
      checkOnly = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!version) {
    throw new Error("--version <release version> is required");
  }
  return { version, outDir, only, checkOnly, dryRun };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const repoRoot = path.resolve(path.dirname(currentFile), "..", "..");
  const options = parseArgs(process.argv.slice(2), path.join(repoRoot, "dist", "release"));
  const context: ReleaseTemplateContext = { version: options.version };
  const artifacts = renderReleaseArtifacts(context, options.only);
  if (options.dryRun) {
    console.log("[render-release-templates] Dry run:");
    for (const artifact of artifacts) {
      console.log(`--- ${artifact.relativePath} ---`);
      console.log(artifact.content);
    }
    process.exit(0);
  }
  if (options.checkOnly) {
    try {
      checkReleaseArtifacts(options.outDir, artifacts);
    } catch (err) {
      console.error(`[render-release-templates] FAIL: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    console.log(
      `[render-release-templates] OK: ${artifacts.length} artifact(s) match the deterministic re-render.`
    );
    process.exit(0);
  }
  const written = writeReleaseArtifacts(options.outDir, artifacts);
  for (const target of written) {
    console.log(`[render-release-templates] Wrote ${target}`);
  }
}
