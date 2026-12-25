import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * Deterministic, `sha256sum`-compatible checksum writer for the release
 * pipeline (Slice 12). Produces `SHA256SUMS.txt` in the standard GNU
 * coreutils text-mode format:
 *
 *     <64-char lowercase hex digest>  <relative path>
 *
 * (two spaces between digest and path), sorted lexicographically by path so
 * the output is byte-stable across platforms. `--check-only` re-derives the
 * digests and fails closed on any mismatch or missing file.
 */

export const DEFAULT_CHECKSUMS_FILENAME = "SHA256SUMS.txt";

export interface ChecksumEntry {
  readonly digest: string;
  readonly relativePath: string;
}

export function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

/** `sha256sum` text-mode line: `<digest>  <path>` (two spaces). */
export function formatChecksumLine(entry: ChecksumEntry): string {
  return `${entry.digest}  ${entry.relativePath}`;
}

export function parseChecksumLine(line: string): ChecksumEntry | undefined {
  // Strict text-mode: exactly two spaces separating digest and path.
  const match = /^([0-9a-f]{64})[ ]{2}(.+)$/.exec(line);
  if (!match) {
    return undefined;
  }
  return { digest: match[1], relativePath: match[2] };
}

/**
 * Lists files under `dir` recursively, returning paths relative to `dir`,
 * sorted lexicographically. The checksums file itself is excluded so a
 * re-run is stable.
 */
export function listChecksumInputs(dir: string, exclude?: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const entryPath = path.join(current, name);
      const relative = path.relative(dir, entryPath).split(path.sep).join("/");
      if (exclude && relative === exclude) {
        continue;
      }
      if (statSync(entryPath).isDirectory()) {
        walk(entryPath);
      } else {
        out.push(relative);
      }
    }
  };
  walk(dir);
  return out.sort();
}

export function computeChecksumEntries(dir: string, files?: readonly string[]): ChecksumEntry[] {
  const relatives = files ?? listChecksumInputs(dir);
  return relatives
    .map((relative) => ({ digest: sha256File(path.join(dir, relative)), relativePath: relative }))
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
}

export function renderChecksumsFile(entries: readonly ChecksumEntry[]): string {
  return `${entries.map(formatChecksumLine).join("\n")}\n`;
}

/**
 * Fail-closed verification: every listed file must exist and hash to the
 * recorded digest. Unknown extra files are allowed (the release dir may gain
 * SHA256SUMS.txt.sig) but unparseable lines are errors.
 */
export function verifyChecksumsFile(dir: string, checksumsPath: string): string[] {
  const raw = readFileSync(checksumsPath, "utf8");
  const lines = raw.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error("checksums file is empty");
  }
  const verified: string[] = [];
  for (const line of lines) {
    const parsed = parseChecksumLine(line);
    if (!parsed) {
      throw new Error(`malformed checksum line (expected "<hex64>  <path>"): ${JSON.stringify(line)}`);
    }
    const target = path.join(dir, parsed.relativePath);
    if (!existsSync(target)) {
      throw new Error(`checksum target missing: ${parsed.relativePath}`);
    }
    const actual = sha256File(target);
    if (actual !== parsed.digest) {
      throw new Error(
        `checksum mismatch for ${parsed.relativePath}: expected ${parsed.digest}, got ${actual}`
      );
    }
    verified.push(parsed.relativePath);
  }
  return verified;
}

function printUsage(): void {
  console.log(
    [
      "Usage: node build/scripts/write-checksums.ts --input-dir <dir> [options]",
      "",
      "Writes a sorted, sha256sum-compatible SHA256SUMS.txt covering every file",
      "under the input directory (the checksums file itself is excluded).",
      "",
      "Options:",
      "  --input-dir <dir>   Directory of files to hash (required)",
      "  --output <file>     Checksums file path (default: <input-dir>/SHA256SUMS.txt)",
      "  --check-only        Verify an existing checksums file instead of writing",
      "  --dry-run           Print the would-be checksums file to stdout",
      "  -h, --help          Show this help message",
    ].join("\n")
  );
}

export interface ChecksumCliOptions {
  readonly inputDir: string;
  readonly output: string;
  readonly checkOnly: boolean;
  readonly dryRun: boolean;
}

export function parseArgs(argv: readonly string[], repoRoot: string): ChecksumCliOptions {
  let inputDir: string | undefined;
  let output: string | undefined;
  let checkOnly = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--input-dir") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--input-dir requires a directory path");
      }
      inputDir = path.resolve(repoRoot, next);
    } else if (arg === "--output") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--output requires a file path");
      }
      output = path.resolve(repoRoot, next);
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
  if (!inputDir) {
    throw new Error("--input-dir <dir> is required");
  }
  if (!existsSync(inputDir) || !statSync(inputDir).isDirectory()) {
    throw new Error(`--input-dir is not a directory: ${inputDir}`);
  }
  const outputResolved = output ?? path.join(inputDir, DEFAULT_CHECKSUMS_FILENAME);
  return { inputDir, output: outputResolved, checkOnly, dryRun };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(currentFile)) {
  const repoRoot = path.resolve(path.dirname(currentFile), "..", "..");
  const options = parseArgs(process.argv.slice(2), repoRoot);
  const fileName = path.relative(options.inputDir, options.output).split(path.sep).join("/");
  if (options.checkOnly) {
    try {
      const verified = verifyChecksumsFile(options.inputDir, options.output);
      console.log(`[write-checksums] OK: ${verified.length} file(s) verified.`);
    } catch (err) {
      console.error(`[write-checksums] FAIL: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  } else {
    // The checksums file and its detached Cosign signature
    // (<checksums>.sig, created AFTER checksumming) can never be covered by
    // the file itself; both are excluded so re-runs stay stable.
    const signatureName = `${fileName}.sig`;
    const entries = computeChecksumEntries(options.inputDir, [
      ...listChecksumInputs(options.inputDir).filter(
        (relative) => relative !== fileName && relative !== signatureName
      ),
    ]);
    const content = renderChecksumsFile(entries);
    if (options.dryRun) {
      console.log("[write-checksums] Dry run:");
      console.log(content);
      process.exit(0);
    }
    writeFileSync(options.output, content, "utf8");
    console.log(`[write-checksums] Wrote ${options.output} (${entries.length} file(s)).`);
  }
}
