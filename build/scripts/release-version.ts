import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export interface TagVersion {
  readonly raw: string;
  readonly version: string;
}

export interface ReleaseVersionSources {
  readonly packageVersion: string;
  readonly extensionVersion: string;
}

export type ReleaseVersionCheck =
  | { readonly ok: true; readonly version: string; readonly sources: ReleaseVersionSources }
  | { readonly ok: false; readonly error: string };

/**
 * Strict SemVer 2.0.0 (no leading "v", no build metadata accepted in
 * package manifests). Used by the tag checker to fail closed on malformed
 * input instead of comparing garbage.
 */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/**
 * Parses a release tag of the form `v1.2.3` / `v1.2.3-rc.1`. The leading "v"
 * is REQUIRED: the release workflow triggers exclusively on `v*` tags, so a
 * bare `1.2.3` tag is treated as a mismatch and fails closed.
 */
export function parseReleaseTag(tag: string): TagVersion | undefined {
  if (!/^v/.test(tag)) {
    return undefined;
  }
  const version = tag.slice(1);
  if (!SEMVER_PATTERN.test(version)) {
    return undefined;
  }
  return { raw: tag, version };
}

export function readPackageVersion(repoRoot: string): string {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  if (typeof pkg.version !== "string" || !SEMVER_PATTERN.test(pkg.version)) {
    throw new Error(`Invalid or missing "version" in root package.json: ${String(pkg.version)}`);
  }
  return pkg.version;
}

export function readExtensionVersion(repoRoot: string): string {
  const pkg = JSON.parse(
    readFileSync(path.join(repoRoot, "extensions", "koality-assured-core", "package.json"), "utf8")
  ) as { version?: unknown };
  if (typeof pkg.version !== "string" || !SEMVER_PATTERN.test(pkg.version)) {
    throw new Error(
      `Invalid or missing "version" in extensions/koality-assured-core/package.json: ${String(pkg.version)}`
    );
  }
  return pkg.version;
}

/**
 * Fail-closed consistency gate: the pushed release tag, the root package.json
 * version, and the built-in extension manifest version must all be exactly
 * equal (including any prerelease suffix). Any deviation is a hard error.
 */
export function checkReleaseVersion(
  tag: string,
  sources: ReleaseVersionSources
): ReleaseVersionCheck {
  const parsed = parseReleaseTag(tag);
  if (!parsed) {
    return {
      ok: false,
      error:
        `release tag "${tag}" is not a valid v-prefixed SemVer tag ` +
        '(expected e.g. "v1.2.3" or "v1.2.3-rc.1")',
    };
  }
  if (sources.packageVersion !== parsed.version) {
    return {
      ok: false,
      error: `version mismatch: tag ${parsed.raw} != package.json version ${sources.packageVersion}`,
    };
  }
  if (sources.extensionVersion !== parsed.version) {
    return {
      ok: false,
      error: `version mismatch: tag ${parsed.raw} != extensions/koality-assured-core version ${sources.extensionVersion}`,
    };
  }
  return {
    ok: true,
    version: parsed.version,
    sources: { ...sources },
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: node build/scripts/release-version.ts --tag <vSemVer> [options]",
      "",
      "Fail-closed consistency check between the pushed release tag, the root",
      "package.json version, and the built-in extension manifest version.",
      "",
      "Options:",
      "  --tag <vSemVer>    Release tag to verify (required; e.g. v0.1.0)",
      "  --check-only       Same as the default action (the script is read-only)",
      "  --dry-run          Print what would be checked without reading manifests",
      "  -h, --help         Show this help message",
    ].join("\n")
  );
}

export interface ReleaseVersionCliOptions {
  readonly tag?: string;
  readonly dryRun: boolean;
}

export function parseArgs(argv: readonly string[]): ReleaseVersionCliOptions {
  let tag: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--tag requires a value");
      }
      tag = next;
    } else if (arg === "--check-only") {
      // No-op: the script is inherently read-only.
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
  return { tag, dryRun };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const options = parseArgs(process.argv.slice(2));
  const tag = options.tag as string;
  if (options.dryRun) {
    console.log("[release-version] Dry run:");
    console.log(`  Tag:                  ${tag}`);
    console.log(`  Root package.json:    version to compare`);
    console.log(`  Extension manifest:   extensions/koality-assured-core/package.json`);
    console.log("[release-version] No manifests were read (dry run).");
    process.exit(0);
  }
  const repoRoot = path.resolve(path.dirname(currentFile), "..", "..");
  const sources: ReleaseVersionSources = {
    packageVersion: readPackageVersion(repoRoot),
    extensionVersion: readExtensionVersion(repoRoot),
  };
  const result = checkReleaseVersion(tag, sources);
  if (!result.ok) {
    console.error(`[release-version] FAIL: ${result.error}`);
    process.exit(1);
  }
  console.log(`[release-version] OK: tag, package.json, and extension manifest all at ${result.version}`);
}
