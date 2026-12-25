/**
 * Bounded, explicit-user-action-only file application of a resolved merge
 * (Slice 9). Mirrors Slice 8's write discipline:
 * - the target path must live strictly inside a trusted root — validated
 *   BOTH lexically and physically: the deepest-existing-ancestor chain is
 *   probed with lstat, any reparse point (symlink/junction) anywhere along
 *   the chain is refused outright, and the resolved target must be
 *   physically (realpath, case-folded on Windows) inside the trusted root.
 *   Reads, the exclusive-create temp write, the rename destination, and the
 *   direct-write fallback all operate on the physically resolved path only.
 * - content size is bounded before any write;
 * - a stale-content check compares the on-disk file against the exact base
 *   snapshot the merge was computed from (refuses to clobber concurrent
 *   edits); the read happens against the physically resolved path;
 * - the write itself is an exclusive-create temp file (no clobber races on
 *   the temp path) followed by an atomic rename over the target.
 * - no shell is involved; everything goes through node:fs promises/sync.
 */

import { lstatSync, realpathSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export const MERGE_APPLY_MAX_CHARS = 1_048_576;

export type MergeApplyErrorCode =
  | "untrusted-path"
  | "reparse-point"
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

interface ResolvedTarget {
  /** Physically resolved (realpath) path used for every fs operation. */
  readonly physical: string;
}

/**
 * Refuses any reparse point (symlink/junction) anywhere in the ancestor
 * chain from `candidate` up to (and including) the candidate itself, even
 * when the redirection would land back inside the trusted root.
 */
function assertNoReparseInChain(candidate: string, lexicalRoot: string): void {
  let current = candidate;
  const rootStop = normalizeCompare(lexicalRoot);
  for (;;) {
    let info;
    try {
      info = lstatSync(current);
    } catch {
      info = undefined;
    }
    if (info?.isSymbolicLink()) {
      throw new MergeApplyError(
        "reparse-point",
        `Merge target chain contains a reparse point (symlink/junction): ${current}; refusing to write through redirected paths.`
      );
    }
    if (normalizeCompare(current) === rootStop) {
      return;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

/**
 * Physical resolution of a candidate path (Slice 8 discipline): walks the
 * deepest-existing-ancestor chain with lstat, and realpaths the deepest
 * existing ancestor, rejoining not-yet-existing trailing segments. Fail
 * closed on resolution errors. Callers must run `assertNoReparseInChain`
 * first so redirected paths are refused outright.
 */
function resolvePhysicalTargetStrict(candidate: string): ResolvedTarget {
  const trailing: string[] = [];
  let current = candidate;
  for (;;) {
    let info;
    try {
      info = lstatSync(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== undefined && code !== "ENOENT" && code !== "ENOTDIR") {
        throw new MergeApplyError(
          "untrusted-path",
          `Merge target could not be inspected (${code}): ${current}.`
        );
      }
      info = undefined;
    }
    if (info) {
      if (info.isSymbolicLink()) {
        throw new MergeApplyError(
          "reparse-point",
          `Merge target chain contains a reparse point (symlink/junction): ${current}; refusing to write through redirected paths.`
        );
      }
      let physical = current;
      try {
        physical = realpathSync(current);
      } catch {
        // Keep the lexical path when resolution fails (e.g. a dangling
        // entry); the reparse check above still applied to this entry.
      }
      if (trailing.length > 0) {
        physical = path.join(physical, ...trailing.reverse());
      }
      return { physical };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new MergeApplyError(
        "outside-roots",
        `Merge target "${candidate}" could not be physically resolved; refusing to write.`
      );
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
}

export interface ApplyMergeResult {
  /** Physically resolved path the content was written to. */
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
  if (options.mergedText.length > maxChars) {
    throw new MergeApplyError("too-large", `Merged content exceeds ${maxChars} characters.`);
  }

  const isExplicitAbsolute =
    path.isAbsolute(targetPath) || /^[A-Za-z]:[\\/]/.test(targetPath);

  // Resolve the candidate against each trusted root (realpath'd), then
  // physically contain it. Every fs operation below uses the resolved path.
  let resolved: ResolvedTarget | undefined;
  const roots = options.trustedRoots.filter((root) => typeof root === "string" && root.length > 0);
  if (roots.length === 0) {
    throw new MergeApplyError(
      "outside-roots",
      "Merge target has no trusted root to resolve against."
    );
  }
  for (const root of roots) {
    let rootPhysical: string;
    try {
      rootPhysical = realpathSync(root);
    } catch {
      continue; // Root cannot be physically resolved; try the next one.
    }
    const candidate = isExplicitAbsolute ? path.resolve(targetPath) : path.resolve(root, targetPath);
    // Lexical containment first (cheap rejection of `..` escapes).
    if (!isStrictlyInside(candidate, rootPhysical)) {
      continue;
    }
    // Reparse-point scan across the full ancestor chain under this root.
    assertNoReparseInChain(candidate, root);
    let candidateResolved: ResolvedTarget;
    try {
      candidateResolved = resolvePhysicalTargetStrict(candidate);
    } catch (err) {
      if (err instanceof MergeApplyError && err.code === "reparse-point") {
        throw err; // Reparse points are always fatal, never a root mismatch.
      }
      continue;
    }
    if (isStrictlyInside(candidateResolved.physical, rootPhysical)) {
      resolved = candidateResolved;
      break;
    }
  }

  if (!resolved) {
    throw new MergeApplyError(
      "outside-roots",
      "Merge target must live strictly inside a trusted workspace root (physical containment failed)."
    );
  }

  const physicalTarget = resolved.physical;

  let currentBase: string;
  try {
    const info = await stat(physicalTarget);
    if (!info.isFile()) {
      throw new MergeApplyError("missing-file", "Merge target is not a regular file.");
    }
    currentBase = await readFile(physicalTarget, "utf8");
  } catch (err) {
    if (err instanceof MergeApplyError) {
      throw err;
    }
    throw new MergeApplyError("missing-file", `Merge target is unreadable: ${String(err)}`);
  }

  if (currentBase !== options.expectedBaseText) {
    throw new MergeApplyError(
      "stale-base",
      "File changed since the merge was computed; refusing to overwrite. Re-run the merge."
    );
  }

  const tempPath = `${physicalTarget}.koality-merge-${Date.now()}.tmp`;
  // Exclusive-create temp write (in the physically validated directory),
  // then atomic rename over the physically resolved target.
  await writeFile(tempPath, options.mergedText, { encoding: "utf8", flag: "wx" });
  try {
    await rename(tempPath, physicalTarget);
  } catch (err) {
    // Fallback direct write — same physically validated path, never the raw
    // unvalidated input.
    await writeFile(physicalTarget, options.mergedText, "utf8").catch(() => {
      throw err;
    });
  }
  return { targetPath: physicalTarget, bytesWritten: Buffer.byteLength(options.mergedText, "utf8") };
}
