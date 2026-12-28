import path from "node:path";
import process from "node:process";
import { isUncPath } from "../acp/processTree.ts";
import type { WorktreeEntry } from "../spokes/spokeTypes.ts";
import type { TextEditorLike, VscodeApi } from "../vscodeApi.ts";

/**
 * Area contention computes, without touching the filesystem, whether an
 * agent claim's file scope (its claimed area paths) intersects the files
 * the developer currently has open in active or visible editors.
 */

export interface ContentionMatch {
  readonly worktreeSlug: string;
  readonly areas: readonly string[];
  readonly matchedFiles: readonly string[];
}

export interface ComputeClaimContentionOptions {
  readonly workspaceRoot?: string;
}

function canonicalKey(targetPath: string): string {
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const normalized = path.normalize(trimmed).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithinLexically(child: string, parent: string): boolean {
  const childKey = canonicalKey(child);
  const parentKey = canonicalKey(parent);
  if (childKey.length === 0 || parentKey.length === 0) {
    return false;
  }
  if (childKey === parentKey) {
    return true;
  }
  return childKey.startsWith(`${parentKey}${path.sep}`);
}

/**
 * True for drive-qualified Windows absolute paths ("C:/x", "D:\\y"). Claim
 * manifests are authored on whichever platform the agent ran on, so these
 * must be recognized as absolute even when the IDE host is POSIX (where
 * node:path reports them as relative and would wrongly resolve them under
 * the workspace root).
 */
function isWindowsDriveAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * Resolves a claim area string to a concrete candidate filesystem path.
 * Returns undefined when the area is not a usable path (empty, UNC, wildcard).
 */
export function normalizeClaimAreaPath(area: string, workspaceRoot?: string): string | undefined {
  const trimmed = area.trim();
  if (trimmed.length === 0 || isUncPath(trimmed)) {
    return undefined;
  }
  if (trimmed.includes("*") || trimmed.includes("?")) {
    return undefined;
  }
  if (path.isAbsolute(trimmed) || isWindowsDriveAbsolutePath(trimmed)) {
    return path.normalize(trimmed);
  }
  const root = workspaceRoot?.trim();
  if (!root || isUncPath(root)) {
    return undefined;
  }
  return path.resolve(root, trimmed);
}

export function extractActiveEditorPaths(vscode: VscodeApi): readonly string[] {
  const editors: TextEditorLike[] = [];
  const active = vscode.window?.activeTextEditor;
  if (active) {
    editors.push(active);
  }
  for (const editor of vscode.window?.visibleTextEditors ?? []) {
    if (editor) {
      editors.push(editor);
    }
  }
  const paths: string[] = [];
  for (const editor of editors) {
    const document = editor.document;
    const fsPath = document?.uri?.fsPath ?? document?.fileName;
    const trimmed = typeof fsPath === "string" ? fsPath.trim() : "";
    if (trimmed.length === 0 || isUncPath(trimmed)) {
      continue;
    }
    if (!paths.includes(trimmed)) {
      paths.push(trimmed);
    }
  }
  return paths;
}

export function computeClaimContention(
  worktrees: readonly WorktreeEntry[],
  editorPaths: readonly string[],
  options: ComputeClaimContentionOptions = {},
): readonly ContentionMatch[] {
  if (editorPaths.length === 0) {
    return [];
  }
  const matches: ContentionMatch[] = [];
  for (const worktree of worktrees) {
    if (worktree.claims.length === 0) {
      continue;
    }
    const matchedFiles = new Set<string>();
    const matchedAreas = new Set<string>();
    for (const claim of worktree.claims) {
      const areaPath = normalizeClaimAreaPath(claim.area, options.workspaceRoot);
      if (!areaPath) {
        continue;
      }
      for (const editorPath of editorPaths) {
        if (isWithinLexically(editorPath, areaPath)) {
          matchedAreas.add(claim.area);
          matchedFiles.add(editorPath);
        }
      }
    }
    if (matchedAreas.size > 0) {
      matches.push({
        worktreeSlug: worktree.slug,
        areas: [...matchedAreas].sort(),
        matchedFiles: [...matchedFiles].sort(),
      });
    }
  }
  return matches;
}

export function findContentionMatch(
  matches: readonly ContentionMatch[],
  slug: string,
): ContentionMatch | undefined {
  return matches.find((match) => match.worktreeSlug === slug);
}
