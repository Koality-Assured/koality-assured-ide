import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export interface UpstreamConfig {
  readonly repository: string;
  readonly tag: string;
}

export interface PrepareOptions {
  readonly repoRoot: string;
  readonly repository: string;
  readonly tag: string;
  readonly targetDir: string;
  readonly patchDir: string;
  readonly skipClone: boolean;
  readonly checkOnly: boolean;
  readonly dryRun: boolean;
}

const TAG_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
const ALLOWED_REPO_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/;
const DEFAULT_EXTENSION_MAIN = "./out/extension.js";
const SCRIPT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadUpstreamConfig(repoRoot: string): UpstreamConfig {
  const configPath = path.join(repoRoot, "build", "upstream.json");
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<UpstreamConfig>;
  if (!raw.repository || !ALLOWED_REPO_PATTERN.test(raw.repository)) {
    throw new Error(`Invalid upstream repository URL in build/upstream.json: ${String(raw.repository)}`);
  }
  if (!raw.tag || !TAG_PATTERN.test(raw.tag)) {
    throw new Error(`Invalid upstream release tag in build/upstream.json: ${String(raw.tag)}`);
  }
  return { repository: raw.repository, tag: raw.tag };
}

export function parseArgs(argv: readonly string[], repoRoot: string): PrepareOptions {
  const defaults = loadUpstreamConfig(repoRoot);
  let tag = defaults.tag;
  let targetDir = path.join(repoRoot, ".upstream", "vscode");
  let patchDir = path.join(repoRoot, "patches");
  let skipClone = false;
  let checkOnly = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      const next = argv[++i];
      if (!next || !TAG_PATTERN.test(next)) {
        throw new Error(`Invalid --tag value: ${String(next)}`);
      }
      tag = next;
    } else if (arg === "--target") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--target requires a directory path");
      }
      targetDir = path.resolve(repoRoot, next);
    } else if (arg === "--patch-dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--patch-dir requires a directory path");
      }
      patchDir = path.resolve(repoRoot, next);
    } else if (arg === "--skip-clone") {
      skipClone = true;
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

  return {
    repoRoot,
    repository: defaults.repository,
    tag,
    targetDir,
    patchDir,
    skipClone,
    checkOnly,
    dryRun,
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: node build/scripts/prepare-source.ts [options]",
      "",
      "Options:",
      "  --tag <semver>       Override upstream Code-OSS release tag from build/upstream.json",
      "  --target <dir>       Target checkout directory (default: .upstream/vscode)",
      "  --patch-dir <dir>    Directory containing differential .patch files (default: patches)",
      "  --skip-clone         Reuse existing target checkout instead of cloning",
      "  --check-only         Verify patches with git apply --check without modifying target",
      "  --dry-run            Print planned actions without executing git or file writes",
      "  -h, --help           Show this help message",
    ].join("\n")
  );
}

function runGit(args: readonly string[], cwd?: string): void {
  execFileSync("git", [...args], {
    cwd,
    shell: false,
    stdio: "inherit",
  });
}

export function listPatchFiles(patchDir: string): string[] {
  if (!existsSync(patchDir)) {
    return [];
  }
  return readdirSync(patchDir)
    .filter((name) => name.endsWith(".patch"))
    .sort()
    .map((name) => path.join(patchDir, name));
}

function ensureUpstreamCheckout(options: PrepareOptions): void {
  const gitDir = path.join(options.targetDir, ".git");
  if (options.skipClone) {
    if (!existsSync(gitDir)) {
      throw new Error(`--skip-clone specified, but no git repository found at ${options.targetDir}`);
    }
    runGit(["checkout", "--", "."], options.targetDir);
    runGit(["clean", "-fd"], options.targetDir);
    return;
  }

  if (existsSync(gitDir)) {
    console.log(`[prepare-source] Resetting existing checkout at ${options.targetDir} to tag ${options.tag}...`);
    runGit(["checkout", "--", "."], options.targetDir);
    runGit(["clean", "-fd"], options.targetDir);
    runGit(["fetch", "--depth", "1", "origin", "tag", options.tag, "--force"], options.targetDir);
    runGit(["checkout", "--detach", `tags/${options.tag}`], options.targetDir);
    return;
  }

  if (existsSync(options.targetDir)) {
    rmSync(options.targetDir, { recursive: true, force: true });
  }
  mkdirSync(path.dirname(options.targetDir), { recursive: true });
  console.log(`[prepare-source] Cloning ${options.repository} (tag ${options.tag}) -> ${options.targetDir}...`);
  runGit(["clone", "--depth", "1", "--branch", options.tag, "--single-branch", options.repository, options.targetDir]);
}

function applyPatches(options: PrepareOptions, patches: readonly string[]): void {
  for (const patchPath of patches) {
    const label = path.relative(options.repoRoot, patchPath);
    if (options.checkOnly) {
      console.log(`[prepare-source] Checking patch: ${label}`);
      runGit(["apply", "--check", "--whitespace=nowarn", patchPath], options.targetDir);
    } else {
      console.log(`[prepare-source] Applying patch: ${label}`);
      runGit(["apply", "--whitespace=nowarn", patchPath], options.targetDir);
    }
  }
}

function overlayBrandingAssets(options: PrepareOptions): void {
  const productSrc = path.join(options.repoRoot, "product.json");
  const productDest = path.join(options.targetDir, "product.json");
  copyFileSync(productSrc, productDest);
  console.log("[prepare-source] Overlaid product.json (Open VSX + zero telemetry)");

  const iconMappings: ReadonlyArray<readonly [string, string]> = [
    ["assets/icons/code.png", "resources/linux/code.png"],
    ["assets/icons/code.ico", "resources/win32/code.ico"],
    ["assets/icons/code_150x150.png", "resources/win32/code_150x150.png"],
    ["assets/icons/code_70x70.png", "resources/win32/code_70x70.png"],
  ];

  for (const [srcRel, destRel] of iconMappings) {
    const src = path.join(options.repoRoot, srcRel);
    const dest = path.join(options.targetDir, destRel);
    if (existsSync(src)) {
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      console.log(`[prepare-source] Overlaid icon: ${destRel}`);
    }
  }
}

export function resolveExtensionEntrypoint(extDir: string): string {
  const pkgPath = path.join(extDir, "package.json");
  let mainRel = DEFAULT_EXTENSION_MAIN;
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { main?: unknown };
    if (typeof pkg.main === "string" && pkg.main.trim().length > 0) {
      mainRel = pkg.main.trim();
    }
  }
  const resolved = path.resolve(extDir, mainRel);
  const rel = path.relative(extDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Invalid built-in extension main entrypoint outside extension directory: ${mainRel}`);
  }
  return resolved;
}

export function buildBuiltinExtension(repoRoot: string): string {
  const extDir = path.join(repoRoot, "extensions", "koality-assured-core");
  const tsconfigPath = path.join(extDir, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    throw new Error(`Missing built-in extension tsconfig at ${tsconfigPath}`);
  }

  const tscPath = path.join(SCRIPT_REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tscPath)) {
    throw new Error(`TypeScript compiler not found at ${tscPath}; run "npm ci" first.`);
  }

  console.log("[prepare-source] Building built-in extension: extensions/koality-assured-core");
  execFileSync(process.execPath, [tscPath, "-p", tsconfigPath], {
    cwd: repoRoot,
    shell: false,
    stdio: "inherit",
  });

  const entrypoint = resolveExtensionEntrypoint(extDir);
  if (!existsSync(entrypoint)) {
    throw new Error(`Built-in extension build succeeded, but entrypoint is missing: ${entrypoint}`);
  }
  return entrypoint;
}

export function overlayBuiltinExtensions(options: PrepareOptions): string | undefined {
  const srcDir = path.join(options.repoRoot, "extensions", "koality-assured-core");
  const destDir = path.join(options.targetDir, "extensions", "koality-assured-core");

  if (!existsSync(srcDir)) {
    return undefined;
  }

  if (options.dryRun || options.checkOnly) {
    if (options.dryRun) {
      console.log(`[prepare-source] Would overlay built-in extension: extensions/koality-assured-core -> ${destDir}`);
    }
    return destDir;
  }

  const entrypoint = resolveExtensionEntrypoint(srcDir);
  if (!existsSync(entrypoint)) {
    throw new Error(
      `Missing compiled built-in extension entrypoint at ${entrypoint}. Run "npm run build:ext" before overlaying.`
    );
  }

  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(srcDir, destDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(srcDir, src);
      const segments = rel ? rel.split(path.sep) : [];
      return !segments.includes("node_modules") && !segments.includes(".git");
    },
  });
  console.log("[prepare-source] Overlaid built-in extension: extensions/koality-assured-core");
  return destDir;
}

export function prepareSource(options: PrepareOptions): void {
  const patches = listPatchFiles(options.patchDir);
  if (patches.length === 0) {
    throw new Error(`No .patch files found in ${options.patchDir}`);
  }

  if (options.dryRun) {
    console.log("[prepare-source] Dry run:");
    console.log(`  Repository: ${options.repository}`);
    console.log(`  Tag:        ${options.tag}`);
    console.log(`  Target:     ${options.targetDir}`);
    console.log(`  Patches:    ${patches.map((p) => path.basename(p)).join(", ")}`);
    console.log("  Extensions: extensions/koality-assured-core");
    return;
  }

  if (options.checkOnly) {
    const gitDir = path.join(options.targetDir, ".git");
    if (!existsSync(gitDir)) {
      throw new Error(`--check-only specified, but no git repository found at ${options.targetDir}`);
    }
    applyPatches(options, patches);
    console.log("[prepare-source] Done.");
    return;
  }

  ensureUpstreamCheckout(options);
  applyPatches(options, patches);
  overlayBrandingAssets(options);
  buildBuiltinExtension(options.repoRoot);
  overlayBuiltinExtensions(options);
  console.log("[prepare-source] Done.");
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const repoRoot = path.resolve(path.dirname(currentFile), "..", "..");
  const options = parseArgs(process.argv.slice(2), repoRoot);
  prepareSource(options);
}
