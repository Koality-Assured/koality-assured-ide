import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { loadUpstreamConfig, listPatchFiles } from "./prepare-source.ts";
import { readExtensionVersion, readPackageVersion } from "./release-version.ts";

/**
 * Deterministic release-manifest generator (Slice 12 supply-chain provenance).
 * Records the reproducible-audit inputs of a release into a single JSON
 * artifact:
 *
 *   - the release tag and the versions it must match (fail-closed elsewhere
 *     via build/scripts/release-version.ts);
 *   - the pinned upstream Code-OSS repository + tag from build/upstream.json;
 *   - the sorted patch list applied to the upstream tree;
 *   - the built-in extension identity + entrypoint.
 *
 * The output contains NO timestamps and NO machine-specific data (no
 * absolute paths, no git SHAs of the release itself), so the same inputs
 * always render the same bytes — `--check-only` re-renders and compares.
 */

export const RELEASE_MANIFEST_SCHEMA = "koality-release-manifest/1";
export const RELEASE_MANIFEST_FILENAME = "release-manifest.json";

export interface ReleaseManifest {
  readonly schema: string;
  readonly tag: string;
  readonly versions: {
    readonly ide: string;
    readonly extension: string;
    readonly upstream: string;
  };
  readonly upstream: {
    readonly repository: string;
    readonly tag: string;
  };
  readonly patches: readonly string[];
  readonly extension: {
    readonly name: string;
    readonly publisher: string;
    readonly entrypoint: string;
  };
}

export function buildReleaseManifest(
  tag: string,
  repoRoot: string,
  patchDir: string
): ReleaseManifest {
  const upstream = loadUpstreamConfig(repoRoot);
  const patches = listPatchFiles(patchDir).map((patch) => path.basename(patch)).sort();
  let extensionPublisher = "";
  let extensionName = "";
  let extensionEntrypoint = "";
  const extPkgPath = path.join(repoRoot, "extensions", "koality-assured-core", "package.json");
  if (existsSync(extPkgPath)) {
    const extPkg = JSON.parse(readFileSync(extPkgPath, "utf8")) as {
      name?: unknown;
      publisher?: unknown;
      main?: unknown;
    };
    extensionName = typeof extPkg.name === "string" ? extPkg.name : "";
    extensionPublisher = typeof extPkg.publisher === "string" ? extPkg.publisher : "";
    extensionEntrypoint = typeof extPkg.main === "string" ? extPkg.main : "";
  }
  return {
    schema: RELEASE_MANIFEST_SCHEMA,
    tag,
    versions: {
      ide: readPackageVersion(repoRoot),
      extension: readExtensionVersion(repoRoot),
      upstream: upstream.tag,
    },
    upstream: {
      repository: upstream.repository,
      tag: upstream.tag,
    },
    patches,
    extension: {
      name: extensionName,
      publisher: extensionPublisher,
      entrypoint: extensionEntrypoint,
    },
  };
}

export function renderReleaseManifest(manifest: ReleaseManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function printUsage(): void {
  console.log(
    [
      "Usage: node build/scripts/release-manifest.ts --tag <vSemVer> [options]",
      "",
      "Generates the deterministic release-provenance manifest",
      "(upstream pin, patch list, versions, extension identity).",
      "",
      "Options:",
      "  --tag <vSemVer>    Release tag to record (required; e.g. v0.1.0)",
      "  --out <file>       Manifest output path (default: dist/release-manifest.json)",
      "  --patch-dir <dir>  Directory containing .patch files (default: patches)",
      "  --check-only       Verify an existing manifest matches the re-render",
      "  --dry-run          Print the manifest to stdout without writing",
      "  -h, --help         Show this help message",
    ].join("\n")
  );
}

export interface ManifestCliOptions {
  readonly tag: string;
  readonly out: string;
  readonly patchDir: string;
  readonly checkOnly: boolean;
  readonly dryRun: boolean;
}

export function parseArgs(argv: readonly string[], repoRoot: string): ManifestCliOptions {
  let tag: string | undefined;
  let out: string | undefined;
  let patchDir = path.join(repoRoot, "patches");
  let checkOnly = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--tag requires a value");
      }
      tag = next;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--out requires a file path");
      }
      out = path.resolve(repoRoot, next);
    } else if (arg === "--patch-dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--patch-dir requires a directory path");
      }
      patchDir = path.resolve(repoRoot, next);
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
  if (!tag) {
    throw new Error("--tag <vSemVer> is required");
  }
  return {
    tag,
    out: out ?? path.join(repoRoot, "dist", RELEASE_MANIFEST_FILENAME),
    patchDir,
    checkOnly,
    dryRun,
  };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const repoRoot = path.resolve(path.dirname(currentFile), "..", "..");
  const options = parseArgs(process.argv.slice(2), repoRoot);
  const manifest = buildReleaseManifest(options.tag, repoRoot, options.patchDir);
  const content = renderReleaseManifest(manifest);
  if (options.dryRun) {
    console.log("[release-manifest] Dry run:");
    console.log(content);
    process.exit(0);
  }
  if (options.checkOnly) {
    if (!existsSync(options.out)) {
      console.error(`[release-manifest] FAIL: manifest not found at ${options.out}`);
      process.exit(1);
    }
    const onDisk = readFileSync(options.out, "utf8");
    if (onDisk !== content) {
      console.error(
        `[release-manifest] FAIL: ${options.out} does not match the deterministic re-render.`
      );
      process.exit(1);
    }
    console.log(`[release-manifest] OK: ${options.out} matches the deterministic re-render.`);
    process.exit(0);
  }
  const outDir = path.dirname(options.out);
  if (!existsSync(outDir)) {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(outDir, { recursive: true });
  }
  writeFileSync(options.out, content, "utf8");
  console.log(`[release-manifest] Wrote ${options.out}.`);
}
