/**
 * Bounded, explicit-user-action-only file application of a resolved merge
 * (Slice 9). Mirrors Slice 8's write discipline:
 * - the target path must live strictly inside a trusted root (workspace
 *   folders / explicit roots) — no traversal, no UNC, no control chars;
 * - content size is bounded before any write;
 * - a stale-content check compares the on-disk file against the exact base
 *   snapshot the merge was computed from (refuses to clobber concurrent
 *   edits);
 * - the write itself is an exclusive-create temp file (no clobber races on
 *   the temp path) followed by an atomic rename over the target.
 * - no shell is involved; everything goes through node:fs promises.
 */

import { readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export const MERGE_APPLY_MAX_CHARS = 1_048_576;

export type MergeApplyErrorCode =
  | "untrusted-path"
  | "outside-roots"
  | "too-large"
  | "stale-base"
  | "missing-file";

export class MergeApplyError extends Error {
  readonly code: MergeApplyErrorCode;

  constructor(code: MergeApplyErrorCode, message: string) {
    super(message);
    this.name = "MergeApplyError";
    this.code = code;
  }
}

export interface ApplyMergeOptions {
  readonly targetPath: string;
  readonly mergedText: string;
  /** The exact base snapshot the merge was computed against. */
  readonly expectedBaseText: string;
  readonly trustedRoots: readonly string[];
  readonly maxChars?: number;
}

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function normalizeCompare(value: string): string {
  const stripped = value.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isStrictlyInside(target: string, root: string): boolean {
  const normalizedTarget = normalizeCompare(target);
  const normalizedRoot = normalizeCompare(root);
  if (normalizedTarget === normalizedRoot) {
    return false;
  }
  const rel = path.relative(normalizedRoot, normalizedTarget);
  if (rel.length === 0 || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  return !rel.split(/[\\/]+/).includes("..");
}

export interface ApplyMergeResult {
  readonly targetPath: string;
  readonly bytesWritten: number;
}

/**
 * Applies a resolved merge text to a file. Throws MergeApplyError on any
 * invariant violation; never writes when the on-disk content diverged from
 * the expected base snapshot.
 */
export async function applyMergeToFile(options: ApplyMergeOptions): Promise<ApplyMergeResult> {
  const maxChars = options.maxChars ?? MERGE_APPLY_MAX_CHARS;
  const targetPath = options.targetPath;
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    throw new MergeApplyError("untrusted-path", "Merge target path is missing.");
  }
  if (targetPath.includes("\0") || hasControlChars(targetPath)) {
    throw new MergeApplyError("untrusted-path", "Merge target path contains control characters.");
  }
  if (path.isAbsolute(targetPath) === false && /^[A-Za-z]:/.test(targetPath) === false) {
    // Relative paths are resolved against each trusted root; without a root
    // the path is not verifiable.
    if (options.trustedRoots.length === 0) {
      throw new MergeApplyError("outside-roots", "Merge target has no trusted root to resolve against.");
    }
  }
  const inside = options.trustedRoots.some((root) => {
    if (!root) {
      return false;
    }
    const candidate = path.isAbsolute(targetPath) ? targetPath : path.resolve(root, targetPath);
    return isStrictlyInside(candidate, root);
  });
  if (!inside) {
    throw new MergeApplyError(
      "outside-roots",
      "Merge target must live strictly inside a trusted workspace root.",
    );
  }
  if (options.mergedText.length > maxChars) {
    throw new MergeApplyError("too-large", `Merged content exceeds ${maxChars} characters.`);
  }

  let currentBase: string;
  try {
    const info = await stat(targetPath);
    if (!info.isFile()) {
      throw new MergeApplyError("missing-file", "Merge target is not a regular file.");
    }
    currentBase = await readFile(targetPath, "utf8");
  } catch (err) {
    if (err instanceof MergeApplyError) {
      throw err;
    }
    throw new MergeApplyError("missing-file", `Merge target is unreadable: ${String(err)}`);
  }

  if (currentBase !== options.expectedBaseText) {
    throw new MergeApplyError(
      "stale-base",
      "File changed since the merge was computed; refusing to overwrite. Re-run the merge.",
    );
  }

  const tempPath = `${targetPath}.koality-merge-${Date.now()}.tmp`;
  // Exclusive-create temp write, then atomic rename over the target.
  await writeFile(tempPath, options.mergedText, { encoding: "utf8", flag: "wx" });
  try {
    await rename(tempPath, targetPath);
  } catch (err) {
    await writeFile(targetPath, options.mergedText, "utf8").catch(() => {
      throw err;
    });
  }
  return { targetPath, bytesWritten: Buffer.byteLength(options.mergedText, "utf8") };
}
