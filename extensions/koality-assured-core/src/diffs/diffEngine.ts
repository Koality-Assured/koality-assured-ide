/**
 * Pure-TypeScript line diff engine.
 *
 * Implements Myers' O(ND) difference algorithm over line tokens with:
 * - shared prefix/suffix trimming before the core search,
 * - a bounded, sliceable task API so callers can process the diff in CPU
 *   chunks and yield between slices (see streamingDiffService),
 * - a histogram-style refinement pass (git xdiff histogram semantics: split
 *   changed regions at lines that are *unique* within the changed region and
 *   common to both sides) to minimize hunk size and merge-conflict surface,
 * - deterministic, dependency-free, allocation-bounded behavior with graceful
 *   degradation to a coarse whole-file diff marker once the comparison budget
 *   is exhausted.
 *
 * Fidelity gap (binding documentation): this engine is NOT tree-sitter /
 * xdiff / ast-grep. It diffs raw line tokens; it has no syntax awareness, so
 * it can produce hunks that split syntactic units (e.g. a hunk boundary inside
 * a multi-line expression). The histogram refinement pass mitigates the worst
 * cases without a parse tree. A native incremental parse tree would give
 * perfectly semantic hunk boundaries and true incremental re-diffing; both are
 * out of scope because native builds (tree-sitter/ast-grep) are explicitly
 * off the table for this slice. See the Slice 9 report for the full statement.
 *
 * Concurrency model: the engine is fully synchronous per `step()` call. A step
 * processes at most `maxUnits` comparison units and returns, letting the
 * scheduler yield to the event loop between steps (see createLineDiffTask).
 */

export type DiffVariant = "myers" | "histogram";

export type DiffHunkType = "added" | "removed" | "changed";

export interface DiffHunk {
  readonly type: DiffHunkType;
  /** 0-based start line in the old text. */
  readonly oldStart: number;
  /** 0-based start line in the new text. */
  readonly newStart: number;
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  /** True only on the coarse whole-file degradation marker hunk. */
  readonly degraded?: boolean;
}

export interface LineDiffOptions {
  readonly variant?: DiffVariant;
  /**
   * Total diagonal-search budget in comparison units. Exhausting the budget
   * degrades to a coarse whole-file diff marker instead of unbounded work.
   */
  readonly maxComparisonUnits?: number;
  /** Either input longer than this many chars degrades before tokenizing. */
  readonly maxInputChars?: number;
}

export interface LineDiffResult {
  readonly variant: DiffVariant;
  readonly degraded: boolean;
  readonly hunks: readonly DiffHunk[];
  readonly insertions: number;
  readonly deletions: number;
  readonly comparisonUnits: number;
  readonly oldLineCount: number;
  readonly newLineCount: number;
}

export interface LineDiffTask {
  /**
   * Runs at most `maxUnits` comparison units of the diff. Returns true while
   * more work remains; false once finished. Never blocks beyond one slice.
   */
  step(maxUnits: number): boolean;
  readonly finished: boolean;
  /** True when the exact Myers diff completed within the budget. */
  readonly exact: boolean;
  /** Comparison units consumed by the most recent `step()` call. */
  readonly lastStepUnits: number;
  /** Valid only once `finished`; throws otherwise. */
  result(): LineDiffResult;
}

export const DEFAULT_DIFF_MAX_COMPARISON_UNITS = 1_000_000;
export const DEFAULT_DIFF_MAX_INPUT_CHARS = 512_000;
/** Default units processed per slice before the streaming worker yields. */
export const DEFAULT_DIFF_SLICE_UNITS = 40_000;
/** Histogram refinement recursion depth cap. */
const HISTOGRAM_MAX_REFINE_DEPTH = 8;

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Splits text into *terminated* lines: each element is a line's content, and
 * a trailing "" element represents the final newline terminator, so
 * `lines.join("\n")` always reconstructs the exact input. This preserves the
 * EOF-newline distinction: `splitLines("x\n")` → `["x", ""]` vs
 * `splitLines("x")` → `["x"]`, so a newline-only edit produces a real hunk
 * instead of disappearing. Empty text yields [] (no lines, no terminator).
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return text.split("\n");
}

function countOccurrences(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function makeHunk(
  type: DiffHunkType | undefined,
  oldStart: number,
  newStart: number,
  oldLines: string[],
  newLines: string[],
): DiffHunk {
  const resolvedType: DiffHunkType =
    type ??
    (oldLines.length === 0 ? "added" : newLines.length === 0 ? "removed" : "changed");
  return {
    type: resolvedType,
    oldStart,
    newStart,
    oldLines,
    newLines,
  };
}

/**
 * Histogram-style refinement: split each "changed" hunk at a line that occurs
 * exactly once in the old slice and exactly once in the new slice (a unique
 * common line), then recurse on both halves. Mirrors the intent of git's
 * xdiff histogram heuristic without a full histogram LCS. Exported for
 * deterministic unit testing of the histogram semantics.
 */
export function refineHunksHistogram(hunks: readonly DiffHunk[]): DiffHunk[] {
  const refined: DiffHunk[] = [];
  for (const hunk of hunks) {
    refineHunk(hunk, HISTOGRAM_MAX_REFINE_DEPTH, refined);
  }
  return refined;
}
function refineHunk(hunk: DiffHunk, depth: number, out: DiffHunk[]): void {
  if (
    hunk.type !== "changed" ||
    depth <= 0 ||
    hunk.oldLines.length < 2 ||
    hunk.newLines.length < 2
  ) {
    out.push(hunk);
    return;
  }
  const oldCounts = countOccurrences(hunk.oldLines);
  const newCounts = countOccurrences(hunk.newLines);
  let splitOld = -1;
  let splitNew = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  const newPositions = new Map<string, number>();
  hunk.newLines.forEach((line, index) => {
    if (!newPositions.has(line)) {
      newPositions.set(line, index);
    }
  });
  for (let i = 0; i < hunk.oldLines.length; i += 1) {
    const line = hunk.oldLines[i];
    if ((oldCounts.get(line) ?? 0) === 1 && (newCounts.get(line) ?? 0) === 1) {
      const counterpart = newPositions.get(line);
      if (counterpart === undefined) {
        continue;
      }
      // Prefer the best-aligned unique common line (deterministic histogram
      // split selection); ties keep the earliest old-side position.
      const distance = Math.abs(counterpart - i);
      if (distance < bestDistance) {
        bestDistance = distance;
        splitOld = i;
        splitNew = counterpart;
      }
    }
  }
  if (splitOld < 0 || splitNew < 0) {
    out.push(hunk);
    return;
  }
  const beforeOld = hunk.oldLines.slice(0, splitOld);
  const beforeNew = hunk.newLines.slice(0, splitNew);
  const afterOld = hunk.oldLines.slice(splitOld + 1);
  const afterNew = hunk.newLines.slice(splitNew + 1);
  if (beforeOld.length > 0 || beforeNew.length > 0) {
    refineHunk(
      makeHunk(undefined, hunk.oldStart, hunk.newStart, beforeOld, beforeNew),
      depth - 1,
      out,
    );
  }
  if (afterOld.length > 0 || afterNew.length > 0) {
    refineHunk(
      makeHunk(
        undefined,
        hunk.oldStart + splitOld + 1,
        hunk.newStart + splitNew + 1,
        afterOld,
        afterNew,
      ),
      depth - 1,
      out,
    );
  }
}

function applyRefinement(hunks: readonly DiffHunk[], variant: DiffVariant): DiffHunk[] {
  if (variant !== "histogram") {
    return [...hunks];
  }
  return refineHunksHistogram(hunks);
}

function degradedResult(
  oldText: string,
  newText: string,
  variant: DiffVariant,
  units: number,
  splitLinesAllowed: boolean,
): LineDiffResult {
  const oldLines = splitLinesAllowed ? splitLines(oldText) : [];
  const newLines = splitLinesAllowed ? splitLines(newText) : [];
  const changed =
    oldText.length > 0 || newText.length > 0 || oldLines.length !== newLines.length;
  const hunks: DiffHunk[] = changed
    ? [
        {
          type: "changed",
          oldStart: 0,
          newStart: 0,
          oldLines,
          newLines,
          degraded: true,
        },
      ]
    : [];
  return {
    variant,
    degraded: changed,
    hunks,
    insertions: newLines.length,
    deletions: oldLines.length,
    comparisonUnits: units,
    oldLineCount: oldLines.length,
    newLineCount: newLines.length,
  };
}

type DiffOp =
  | { readonly type: "equal"; readonly line: string }
  | { readonly type: "insert"; readonly line: string }
  | { readonly type: "delete"; readonly line: string };

function buildHunksFromPath(
  middleOld: readonly string[],
  middleNew: readonly string[],
  foundD: number,
  snapshots: readonly Int32Array[],
  maxD: number,
  prefixCount: number,
): DiffHunk[] {
  // Walk the recorded V-array snapshots backwards to recover the edit script.
  const ops: DiffOp[] = [];
  let x = middleOld.length;
  let y = middleNew.length;
  for (let d = foundD; d >= 1; d -= 1) {
    const snap = snapshots[d - 1];
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && snap[k - 1 + maxD] < snap[k + 1 + maxD])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = snap[prevK + maxD];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: "equal", line: middleOld[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      ops.push({ type: "insert", line: middleNew[prevY] });
    } else {
      ops.push({ type: "delete", line: middleOld[prevX] });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ type: "equal", line: middleOld[x - 1] });
    x -= 1;
    y -= 1;
  }
  ops.reverse();

  const hunks: DiffHunk[] = [];
  let oldIdx = prefixCount;
  let newIdx = prefixCount;
  let curOld: string[] = [];
  let curNew: string[] = [];
  let curOldStart = -1;
  let curNewStart = -1;
  const flush = (): void => {
    if (curOld.length > 0 || curNew.length > 0) {
      hunks.push(makeHunk(undefined, curOldStart, curNewStart, curOld, curNew));
    }
    curOld = [];
    curNew = [];
    curOldStart = -1;
    curNewStart = -1;
  };
  for (const op of ops) {
    if (op.type === "equal") {
      flush();
      oldIdx += 1;
      newIdx += 1;
    } else if (op.type === "delete") {
      if (curOldStart < 0) {
        curOldStart = oldIdx;
        curNewStart = newIdx;
      }
      curOld.push(op.line);
      oldIdx += 1;
    } else {
      if (curOldStart < 0) {
        curOldStart = oldIdx;
        curNewStart = newIdx;
      }
      curNew.push(op.line);
      newIdx += 1;
    }
  }
  flush();
  return hunks;
}

/**
 * Creates a bounded, sliceable line diff task between two texts. Callers
 * (e.g. the streaming diff worker) drive `step()` in a loop, yielding to the
 * event loop between slices, then read `result()` once `finished`.
 */
export function createLineDiffTask(
  oldText: string,
  newText: string,
  options: LineDiffOptions = {},
): LineDiffTask {
  const variant: DiffVariant = options.variant ?? "histogram";
  const maxUnits = positiveInt(options.maxComparisonUnits, DEFAULT_DIFF_MAX_COMPARISON_UNITS);
  const maxInputChars = positiveInt(options.maxInputChars, DEFAULT_DIFF_MAX_INPUT_CHARS);

  if (oldText === newText) {
    const lines = splitLines(oldText);
    const result: LineDiffResult = {
      variant,
      degraded: false,
      hunks: [],
      insertions: 0,
      deletions: 0,
      comparisonUnits: 0,
      oldLineCount: lines.length,
      newLineCount: lines.length,
    };
    return {
      step: () => false,
      finished: true,
      exact: true,
      lastStepUnits: 0,
      result: () => result,
    };
  }

  if (oldText.length > maxInputChars || newText.length > maxInputChars) {
    const result = degradedResult(oldText, newText, variant, 0, false);
    return {
      step: () => false,
      finished: true,
      exact: false,
      lastStepUnits: 0,
      result: () => result,
    };
  }

  const oldLinesFull = splitLines(oldText);
  const newLinesFull = splitLines(newText);

  // Shared prefix/suffix trimming shrinks the search space before Myers.
  let prefixCount = 0;
  while (
    prefixCount < oldLinesFull.length &&
    prefixCount < newLinesFull.length &&
    oldLinesFull[prefixCount] === newLinesFull[prefixCount]
  ) {
    prefixCount += 1;
  }
  let suffixCount = 0;
  while (
    suffixCount < oldLinesFull.length - prefixCount &&
    suffixCount < newLinesFull.length - prefixCount &&
    oldLinesFull[oldLinesFull.length - 1 - suffixCount] ===
      newLinesFull[newLinesFull.length - 1 - suffixCount]
  ) {
    suffixCount += 1;
  }

  const middleOld = oldLinesFull.slice(prefixCount, oldLinesFull.length - suffixCount);
  const middleNew = newLinesFull.slice(prefixCount, newLinesFull.length - suffixCount);

  const finishSimple = (hunks: DiffHunk[], units: number): LineDiffTask => {
    const refined = applyRefinement(hunks, variant);
    const insertions = refined.reduce((sum, h) => sum + h.newLines.length, 0);
    const deletions = refined.reduce((sum, h) => sum + h.oldLines.length, 0);
    const result: LineDiffResult = {
      variant,
      degraded: false,
      hunks: refined,
      insertions,
      deletions,
      comparisonUnits: units,
      oldLineCount: oldLinesFull.length,
      newLineCount: newLinesFull.length,
    };
    return {
      step: () => false,
      finished: true,
      exact: true,
      lastStepUnits: 0,
      result: () => result,
    };
  };

  if (middleOld.length === 0 && middleNew.length === 0) {
    return finishSimple([], 0);
  }
  if (middleOld.length === 0) {
    return finishSimple(
      [
        makeHunk("added", prefixCount, prefixCount, [], [...middleNew]),
      ],
      middleNew.length,
    );
  }
  if (middleNew.length === 0) {
    return finishSimple(
      [
        makeHunk("removed", prefixCount, prefixCount, [...middleOld], []),
      ],
      middleOld.length,
    );
  }

  const n = middleOld.length;
  const m = middleNew.length;
  const maxD = Math.min(
    positiveInt(Math.floor(Math.sqrt(maxUnits)), 1),
    n + m,
  );
  const v = new Int32Array(2 * maxD + 3);
  const snapshots: Int32Array[] = [];
  let d = 0;
  let kNext = 0;
  let foundD = -1;
  let finished = false;
  let unitsUsed = 0;
  let lastStepUnits = 0;
  const sliceUsedRef = { value: 0 };
  // Strict per-step budgeting: a cell whose snake extension crosses the step
  // budget is suspended mid-snake and resumed by the next step() call.
  let resume: { k: number; x: number; y: number } | undefined;

  /** Extends the snake for cell `k` respecting the strict slice budget. */
  const extendSnakeWithBudget = (
    k: number,
    startX: number,
    startY: number,
    maxSliceUnits: number,
  ): { x: number; y: number; suspended: boolean } => {
    let x = startX;
    let y = startY;
    while (x < n && y < m && middleOld[x] === middleNew[y]) {
      if (sliceUsedRef.value >= maxSliceUnits) {
        return { x, y, suspended: true };
      }
      x += 1;
      y += 1;
      sliceUsedRef.value += 1;
      unitsUsed += 1;
    }
    return { x, y, suspended: false };
  };

  const task: LineDiffTask = {
    step(maxSliceUnitsRaw: number): boolean {
      if (finished) {
        return false;
      }
      const maxSliceUnits = Math.max(1, Math.floor(maxSliceUnitsRaw));
      sliceUsedRef.value = 0;
      while (!finished) {
        if (resume) {
          const { k, x: resumeX, y: resumeY } = resume;
          resume = undefined;
          const snake = extendSnakeWithBudget(k, resumeX, resumeY, maxSliceUnits);
          if (snake.suspended) {
            resume = { k, x: snake.x, y: snake.y };
            break;
          }
          v[k + maxD] = snake.x;
          sliceUsedRef.value += 1;
          unitsUsed += 1;
          if (snake.x >= n && snake.y >= m) {
            foundD = d;
            finished = true;
            break;
          }
          kNext += 2;
          continue;
        }
        if (kNext > d) {
          d += 1;
          if (d > maxD) {
            finished = true;
            break;
          }
          snapshots.push(v.slice());
          kNext = -d;
        }
        while (kNext <= d && sliceUsedRef.value < maxSliceUnits) {
          const k = kNext;
          let x: number;
          if (k === -d || (k !== d && v[k - 1 + maxD] < v[k + 1 + maxD])) {
            x = v[k + 1 + maxD];
          } else {
            x = v[k - 1 + maxD] + 1;
          }
          const y = x - k;
          const snake = extendSnakeWithBudget(k, x, y, maxSliceUnits);
          if (snake.suspended) {
            resume = { k, x: snake.x, y: snake.y };
            break;
          }
          v[k + maxD] = snake.x;
          sliceUsedRef.value += 1;
          unitsUsed += 1;
          if (snake.x >= n && snake.y >= m) {
            foundD = d;
            finished = true;
            break;
          }
          kNext += 2;
        }
        if (sliceUsedRef.value >= maxSliceUnits && !finished) {
          break;
        }
      }
      lastStepUnits = sliceUsedRef.value;
      return !finished;
    },
    get finished(): boolean {
      return finished;
    },
    get exact(): boolean {
      return foundD >= 0;
    },
    get lastStepUnits(): number {
      return lastStepUnits;
    },
    result(): LineDiffResult {
      if (!finished) {
        throw new Error("Line diff task is not finished; drive step() to completion first.");
      }
      if (foundD < 0) {
        // Budget exhausted: graceful degradation to a coarse whole-file marker.
        return {
          variant,
          degraded: true,
          hunks: [
            {
              type: "changed",
              oldStart: 0,
              newStart: 0,
              oldLines: [],
              newLines: [],
              degraded: true,
            },
          ],
          insertions: middleNew.length,
          deletions: middleOld.length,
          comparisonUnits: unitsUsed,
          oldLineCount: oldLinesFull.length,
          newLineCount: newLinesFull.length,
        };
      }
      const raw = buildHunksFromPath(middleOld, middleNew, foundD, snapshots, maxD, prefixCount);
      const refined = applyRefinement(raw, variant);
      const insertions = refined.reduce((sum, h) => sum + h.newLines.length, 0);
      const deletions = refined.reduce((sum, h) => sum + h.oldLines.length, 0);
      return {
        variant,
        degraded: false,
        hunks: refined,
        insertions,
        deletions,
        comparisonUnits: unitsUsed,
        oldLineCount: oldLinesFull.length,
        newLineCount: newLinesFull.length,
      };
    },
  };

  return task;
}

/** Convenience one-shot diff. Always consumes the whole task synchronously. */
export function runLineDiff(
  oldText: string,
  newText: string,
  options: LineDiffOptions = {},
): LineDiffResult {
  const task = createLineDiffTask(oldText, newText, options);
  while (task.step(DEFAULT_DIFF_SLICE_UNITS)) {
    // Synchronous completion: no yields inside the one-shot helper.
  }
  return task.result();
}
