/**
 * Pure-TypeScript 3-way semantic merge (Slice 9).
 *
 * Base/Ours/Theirs inputs -> merge hunks with conflict classification:
 * - Clean auto-merge regions: changes made on only one side (or the identical
 *   change on both sides) apply without conflict.
 * - Conflicts: overlapping or *touching* (adjacent, zero unchanged-line gap)
 *   changes from both sides. Conservative, matching git's merge discipline of
 *   requiring at least one unchanged separating line.
 *
 * "Semantic resolution" heuristic (binding documentation): each conflict is
 * keyed by its nearest enclosing symbol/section header — found by scanning the
 * BASE lines backwards from the conflict for a symbol-boundary line
 * (function/class/def/type/impl/struct/enum/interface/namespace declarations
 * and markdown headings). Pure TypeScript; NOT ast-grep.
 *
 * Fidelity gap: ast-grep would resolve conflicts against a real syntax tree
 * (e.g. choosing the edit whose AST node survives re-parsing). The heuristic
 * here only groups conflicts under the nearest textual symbol anchor, which
 * can be wrong for files without recognizable declarations (conflicts then
 * fall back to an offset-based key) and cannot verify syntactic validity of a
 * resolution. Native ast-grep/tree-sitter builds are explicitly off the table
 * for this slice.
 */

import { runLineDiff, splitLines, type DiffHunk, type DiffVariant } from "./diffEngine.ts";

export type MergeResolutionChoice = "ours" | "theirs" | "base";

export interface MergeSideSegment {
  readonly side: "ours" | "theirs";
  readonly hunk: DiffHunk;
}

export interface MergeConflict {
  /** Stable index of the conflict within the merge result (0-based). */
  readonly index: number;
  /** Nearest enclosing symbol/section anchor line (undefined when none). */
  readonly semanticAnchorLine: string | undefined;
  /** Bounded key derived from the anchor (or offset fallback). */
  readonly semanticKey: string;
  /** Base line index where the conflict region starts (0-based). */
  readonly baseStart: number;
  /** Base line index one past the conflict region end. */
  readonly baseEnd: number;
  readonly baseLines: readonly string[];
  readonly oursLines: readonly string[];
  readonly theirsLines: readonly string[];
  /** Start line of this conflict's marker block inside `mergedLines`. */
  readonly mergedStart: number;
  /** End line (exclusive) of this conflict's marker block in `mergedLines`. */
  readonly mergedEnd: number;
}

export interface ThreeWayMergeResult {
  /**
   * Merged text with diff3-style conflict marker blocks for unresolved
   * conflicts. Apply resolutions via `resolveConflicts`.
   */
  readonly mergedLines: readonly string[];
  readonly mergedText: string;
  readonly conflicts: readonly MergeConflict[];
  readonly cleanRegionCount: number;
  readonly conflicted: boolean;
  readonly variant: DiffVariant;
  /**
   * True when the merge text ends with a newline terminator (derived from
   * the terminated-line representation of the merged output).
   */
  readonly trailingNewline: boolean;
  /**
   * True when either side's diff degraded (comparison budget exhausted /
   * oversized input). Degraded merges are never auto-merged: the whole file
   * is surfaced as one manual conflict region so no edit can be silently
   * dropped.
   */
  readonly degraded: boolean;
}

export interface MergeThreeWayOptions {
  readonly variant?: DiffVariant;
  /** Max backward lines scanned when locating the enclosing symbol anchor. */
  readonly maxSymbolScanLines?: number;
  /** Passed through to the diff engine (bounds the comparison budget). */
  readonly maxComparisonUnits?: number;
}

const DEFAULT_SYMBOL_SCAN_LINES = 2_000;
const ANCHOR_KEY_MAX_CHARS = 96;

const SYMBOL_DECLARATION_PREFIXES: readonly string[] = [
  "function",
  "class",
  "def",
  "fn",
  "func",
  "interface",
  "struct",
  "enum",
  "impl",
  "type",
  "module",
  "namespace",
  "package",
];

const SECTION_DECORATION_PREFIXES: readonly string[] = [
  "// ===",
  "// ---",
  "# ===",
  "# ---",
  "/* ===",
  "/* ---",
];

/**
 * Finds the nearest enclosing symbol/section header scanning BASE lines
 * backwards from `fromIndex` (exclusive). Heuristic per the module docs.
 */
export function findNearestSymbolAnchor(
  baseLines: readonly string[],
  fromIndex: number,
  maxScanLines = DEFAULT_SYMBOL_SCAN_LINES,
): string | undefined {
  const lowerBound = Math.max(0, fromIndex - maxScanLines);
  for (let i = fromIndex - 1; i >= lowerBound; i -= 1) {
    const line = baseLines[i].trim();
    if (line.length === 0) {
      continue;
    }
    if (/^#{1,6}\s+\S/.test(line)) {
      return clampAnchor(line);
    }
    if (SECTION_DECORATION_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      return clampAnchor(line);
    }
    const withoutModifiers = line
      .replace(/^export\s+/, "")
      .replace(/^default\s+/, "")
      .replace(/^async\s+/, "")
      .replace(/^public\s+|^private\s+|^protected\s+|^static\s+|^final\s+|^abstract\s+/, "")
      .trim();
    const firstWord = withoutModifiers.split(/[\s(<:]+/, 1)[0] ?? "";
    if (SYMBOL_DECLARATION_PREFIXES.includes(firstWord)) {
      return clampAnchor(line);
    }
  }
  return undefined;
}

function clampAnchor(line: string): string {
  return line.length > ANCHOR_KEY_MAX_CHARS
    ? `${line.slice(0, ANCHOR_KEY_MAX_CHARS)}...`
    : line;
}

interface SideChangeList {
  readonly segments: MergeSideSegment[];
  readonly degraded: boolean;
}

function collectChangeList(
  baseText: string,
  sideText: string,
  side: "ours" | "theirs",
  variant: DiffVariant,
  maxComparisonUnits?: number,
): SideChangeList {
  const diff = runLineDiff(baseText, sideText, {
    variant,
    ...(maxComparisonUnits !== undefined ? { maxComparisonUnits } : {}),
  });
  return { segments: diff.hunks.map((hunk) => ({ hunk, side })), degraded: diff.degraded };
}

function groupOverlappingSegments(
  segments: readonly MergeSideSegment[],
): MergeSideSegment[][] {
  const sorted = [...segments].sort((a, b) => {
    const startA = a.hunk.oldStart;
    const startB = b.hunk.oldStart;
    if (startA !== startB) {
      return startA - startB;
    }
    const endA = a.hunk.oldStart + a.hunk.oldLines.length;
    const endB = b.hunk.oldStart + b.hunk.oldLines.length;
    if (endA !== endB) {
      return endA - endB;
    }
    return a.side === b.side ? 0 : a.side === "ours" ? -1 : 1;
  });
  const groups: MergeSideSegment[][] = [];
  let current: MergeSideSegment[] = [];
  let currentEnd = -1;
  for (const segment of sorted) {
    const start = segment.hunk.oldStart;
    const end = start + segment.hunk.oldLines.length;
    if (current.length === 0) {
      current = [segment];
      currentEnd = end;
      continue;
    }
    // Touching (start === currentEnd) or overlapping changes group together:
    // conservative conflict classification (git requires a separating line).
    if (start <= currentEnd) {
      current.push(segment);
      currentEnd = Math.max(currentEnd, end);
    } else {
      groups.push(current);
      current = [segment];
      currentEnd = end;
    }
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
}

/**
 * Reconstructs one side's text for the base region [baseStart, baseEnd) by
 * applying that side's hunks and keeping base lines for uncovered gaps.
 */
function reconstructSideRegion(
  segments: readonly MergeSideSegment[],
  baseLines: readonly string[],
  baseStart: number,
  baseEnd: number,
): string[] {
  const lines: string[] = [];
  let i = baseStart;
  for (const segment of segments) {
    const hunk = segment.hunk;
    while (i < hunk.oldStart && i < baseEnd) {
      lines.push(baseLines[i]);
      i += 1;
    }
    // Insertions anchored exactly at the region's end boundary still belong to
    // the region (they were grouped as touching changes).
    if (hunk.oldStart >= baseEnd && hunk.oldLines.length > 0) {
      continue;
    }
    lines.push(...hunk.newLines);
    i = Math.max(i, hunk.oldStart + hunk.oldLines.length);
  }
  while (i < baseEnd) {
    lines.push(baseLines[i]);
    i += 1;
  }
  return lines;
}

function segmentsEqual(a: MergeSideSegment, b: MergeSideSegment): boolean {
  return (
    a.hunk.oldStart === b.hunk.oldStart &&
    a.hunk.oldLines.length === b.hunk.oldLines.length &&
    a.hunk.newLines.length === b.hunk.newLines.length &&
    a.hunk.oldLines.every((line, i) => line === b.hunk.oldLines[i]) &&
    a.hunk.newLines.every((line, i) => line === b.hunk.newLines[i])
  );
}

export function mergeThreeWay(
  baseText: string,
  oursText: string,
  theirsText: string,
  options: MergeThreeWayOptions = {},
): ThreeWayMergeResult {
  const variant = options.variant ?? "myers";
  const maxScan = options.maxSymbolScanLines ?? DEFAULT_SYMBOL_SCAN_LINES;
  // Terminated-line representation (see diffEngine.splitLines): the trailing
  // "" element encodes the final newline so EOF-newline-only edits produce
  // real regions, and `lines.join("\n")` reconstructs text exactly.
  const baseLines = splitLines(baseText);

  const ours = collectChangeList(baseText, oursText, "ours", variant, options.maxComparisonUnits);
  const theirs = collectChangeList(baseText, theirsText, "theirs", variant, options.maxComparisonUnits);

  // Degraded diff (budget exhausted / oversized input): never auto-merge.
  // Classify the entire file as one manual conflict region carrying both
  // sides' full texts so no edit can be silently dropped.
  if (ours.degraded || theirs.degraded) {
    const anchor =
      findNearestSymbolAnchor(baseLines, baseLines.length, maxScan) ?? "@degraded-diff";
    const mergedStart = 0;
    const mergedLines = [
      `<<<<<<< ours (${anchor})`,
      ...splitLines(oursText),
      "||||||| base",
      ...baseLines,
      "=======",
      ...splitLines(theirsText),
      `>>>>>>> theirs (${anchor})`,
    ];
    const conflicts: MergeConflict[] = [
      {
        index: 0,
        semanticAnchorLine: anchor.startsWith("@") ? undefined : anchor,
        semanticKey: anchor,
        baseStart: 0,
        baseEnd: baseLines.length,
        baseLines: [...baseLines],
        oursLines: splitLines(oursText),
        theirsLines: splitLines(theirsText),
        mergedStart,
        mergedEnd: mergedLines.length,
      },
    ];
    const mergedText = mergedLines.join("\n");
    return {
      mergedLines,
      mergedText,
      conflicts,
      cleanRegionCount: 0,
      conflicted: true,
      variant,
      trailingNewline: mergedLines.length > 0 && mergedLines[mergedLines.length - 1] === "",
      degraded: true,
    };
  }

  const groups = groupOverlappingSegments([...ours.segments, ...theirs.segments]);

  const mergedLines: string[] = [];
  const conflicts: MergeConflict[] = [];
  let cleanRegionCount = 0;
  let basePos = 0;

  const pushBaseRange = (end: number): void => {
    while (basePos < end) {
      mergedLines.push(baseLines[basePos]);
      basePos += 1;
    }
  };

  for (const group of groups) {
    const groupStart = Math.min(...group.map((s) => s.hunk.oldStart));
    const groupEnd = Math.max(
      ...group.map((s) => s.hunk.oldStart + s.hunk.oldLines.length),
    );
    pushBaseRange(groupStart);

    const oursSegments = group.filter((s) => s.side === "ours");
    const theirsSegments = group.filter((s) => s.side === "theirs");

    const identical =
      oursSegments.length === theirsSegments.length &&
      oursSegments.length > 0 &&
      oursSegments.every((oursSeg) =>
        theirsSegments.some((theirsSeg) => segmentsEqual(oursSeg, theirsSeg)),
      );

    if (theirsSegments.length === 0 || identical) {
      mergedLines.push(
        ...reconstructSideRegion(oursSegments, baseLines, groupStart, groupEnd),
      );
      cleanRegionCount += 1;
      basePos = groupEnd;
      continue;
    }
    if (oursSegments.length === 0) {
      mergedLines.push(
        ...reconstructSideRegion(theirsSegments, baseLines, groupStart, groupEnd),
      );
      cleanRegionCount += 1;
      basePos = groupEnd;
      continue;
    }

    // True conflict (both sides changed an overlapping/touching region).
    const anchor =
      findNearestSymbolAnchor(baseLines, groupStart, maxScan) ??
      `@base-offset-${groupStart}`;
    const semanticKey = anchor;
    const baseLinesSlice = baseLines.slice(groupStart, groupEnd);
    const oursLines = reconstructSideRegion(oursSegments, baseLines, groupStart, groupEnd);
    const theirsLines = reconstructSideRegion(theirsSegments, baseLines, groupStart, groupEnd);
    const mergedStart = mergedLines.length;
    mergedLines.push(`<<<<<<< ours (${semanticKey})`);
    mergedLines.push(...oursLines);
    mergedLines.push("||||||| base");
    mergedLines.push(...baseLinesSlice);
    mergedLines.push("=======");
    mergedLines.push(...theirsLines);
    mergedLines.push(`>>>>>>> theirs (${semanticKey})`);
    conflicts.push({
      index: conflicts.length,
      semanticAnchorLine: anchor.startsWith("@base-offset-") ? undefined : anchor,
      semanticKey,
      baseStart: groupStart,
      baseEnd: groupEnd,
      baseLines: baseLinesSlice,
      oursLines,
      theirsLines,
      mergedStart,
      mergedEnd: mergedLines.length,
    });
    basePos = groupEnd;
  }
  pushBaseRange(baseLines.length);

  const mergedText = mergedLines.join("\n");
  return {
    mergedLines,
    mergedText,
    conflicts,
    cleanRegionCount,
    conflicted: conflicts.length > 0,
    variant,
    trailingNewline: mergedLines.length > 0 && mergedLines[mergedLines.length - 1] === "",
    degraded: false,
  };
}

/**
 * Applies resolution choices to a merge result and returns the resolved text.
 * Unresolved conflicts remain as diff3-style marker blocks.
 */
export function resolveConflicts(
  result: ThreeWayMergeResult,
  choices: ReadonlyMap<number, MergeResolutionChoice>,
): string {
  const lines = [...result.mergedLines];
  // Apply descending so earlier spans stay valid while splicing.
  const ordered = [...result.conflicts].sort((a, b) => b.index - a.index);
  for (const conflict of ordered) {
    const choice = choices.get(conflict.index);
    if (!choice) {
      continue;
    }
    const replacement =
      choice === "ours"
        ? conflict.oursLines
        : choice === "theirs"
          ? conflict.theirsLines
          : conflict.baseLines;
    lines.splice(
      conflict.mergedStart,
      conflict.mergedEnd - conflict.mergedStart,
      ...replacement,
    );
  }
  return lines.join("\n");
}

/** Resolves a single conflict (convenience wrapper over resolveConflicts). */
export function applyResolution(
  result: ThreeWayMergeResult,
  conflictIndex: number,
  choice: MergeResolutionChoice,
): string {
  return resolveConflicts(result, new Map([[conflictIndex, choice]]));
}
