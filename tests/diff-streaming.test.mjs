import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createLineDiffTask,
  refineHunksHistogram,
  runLineDiff,
  splitLines,
} from "../extensions/koality-assured-core/src/diffs/diffEngine.ts";
import {
  IncrementalStructureParser,
  shouldSuppressDiagnostics,
} from "../extensions/koality-assured-core/src/diffs/incrementalParse.ts";
import { StreamingDiffService } from "../extensions/koality-assured-core/src/diffs/streamingDiffService.ts";
import { applyMergeToFile, MergeApplyError } from "../extensions/koality-assured-core/src/diffs/mergeApply.ts";
import {
  applyResolution,
  findNearestSymbolAnchor,
  mergeThreeWay,
  resolveConflicts,
} from "../extensions/koality-assured-core/src/diffs/threeWayMerge.ts";
import { SemanticMergePanel } from "../extensions/koality-assured-core/src/views/mergeViewProvider.ts";
import { activate, deactivate } from "../extensions/koality-assured-core/src/extension.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function applyHunks(oldText, hunks) {
  // Terminated-line representation: `oldText.split("\n")` keeps the trailing
  // "" terminator element, and join("\n") reconstructs the exact text.
  const lines = oldText.split("\n");
  const out = [];
  let i = 0;
  for (const hunk of hunks) {
    while (i < hunk.oldStart) {
      out.push(lines[i]);
      i += 1;
    }
    out.push(...hunk.newLines);
    i += hunk.oldLines.length;
  }
  while (i < lines.length) {
    out.push(lines[i]);
    i += 1;
  }
  return out.join("\n");
}

function assertHunksReconstruct(oldText, newText, variant) {
  const result = runLineDiff(oldText, newText, { variant });
  assert.equal(applyHunks(oldText, result.hunks), newText, `reconstruction failed (${variant})`);
  const insertions = result.hunks.reduce((sum, h) => sum + h.newLines.length, 0);
  const deletions = result.hunks.reduce((sum, h) => sum + h.oldLines.length, 0);
  assert.equal(result.insertions, insertions);
  assert.equal(result.deletions, deletions);
  return result;
}

// ---------------------------------------------------------------------------
// 1. Diff engine: Myers correctness on known fixtures
// ---------------------------------------------------------------------------

test("Myers diff: replacement + insertion fixture reconstructs and counts correctly", () => {
  const oldText = ["alpha", "beta", "gamma", "delta", "epsilon"].join("\n") + "\n";
  const newText = ["alpha", "beta", "GAMMA", "delta", "epsilon", "zeta"].join("\n") + "\n";
  for (const variant of ["myers", "histogram"]) {
    const result = assertHunksReconstruct(oldText, newText, variant);
    assert.equal(result.degraded, false);
    assert.equal(result.insertions, 2);
    assert.equal(result.deletions, 1);
    const types = result.hunks.map((h) => h.type);
    assert.deepEqual(types, ["changed", "added"]);
  }
});

test("Myers diff: pure deletion and pure insertion hunks", () => {
  const deletion = assertHunksReconstruct("a\nb\nc\nd\n", "a\nd\n", "myers");
  assert.deepEqual(deletion.hunks.map((h) => [h.type, h.oldLines]), [["removed", ["b", "c"]]]);

  const insertion = assertHunksReconstruct("a\nd\n", "a\nx\ny\nd\n", "myers");
  assert.deepEqual(insertion.hunks.map((h) => [h.type, h.newLines]), [["added", ["x", "y"]]]);
});

test("Myers diff: move produces minimal remove+add pair and identical files diff empty", () => {
  const moved = assertHunksReconstruct("m\na\nb\n", "a\nb\nm\n", "myers");
  assert.deepEqual(
    moved.hunks.map((h) => [h.type, h.oldLines, h.newLines]),
    [
      ["removed", ["m"], []],
      ["added", [], ["m"]],
    ]
  );
  const same = runLineDiff("same\ntext\n", "same\ntext\n", { variant: "myers" });
  assert.deepEqual(same.hunks, []);
  assert.equal(same.degraded, false);
  assert.deepEqual(splitLines("a\nb\n"), ["a", "b", ""]);
  assert.deepEqual(splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitLines(""), []);
});

test("EOF newline-only edits produce real hunks in both directions", () => {
  // Removing the trailing newline is a real edit, not a no-op.
  const removal = assertHunksReconstruct("x\n", "x", "myers");
  assert.deepEqual(removal.hunks.map((h) => [h.type, h.oldLines]), [["removed", [""]]]);
  const removalH = assertHunksReconstruct("x\n", "x", "histogram");
  assert.equal(removalH.hunks.length, 1);
  // Adding a trailing newline likewise.
  const addition = assertHunksReconstruct("x", "x\n", "myers");
  assert.deepEqual(addition.hunks.map((h) => [h.type, h.newLines]), [["added", [""]]]);
});

test("Diff task API: sliced stepping with tiny budgets converges to the one-shot diff", () => {
  const oldText = Array.from({ length: 60 }, (_, i) => `line-${i}`).join("\n") + "\n";
  const newText = Array.from({ length: 60 }, (_, i) =>
    i % 3 === 0 ? `line-${i}-edit` : `line-${i}`
  ).join("\n") + "\n";
  const oneShot = runLineDiff(oldText, newText, { variant: "myers" });
  const task = createLineDiffTask(oldText, newText, { variant: "myers", maxComparisonUnits: 1_000_000 });
  let slices = 0;
  while (task.step(50)) {
    slices += 1;
    assert.ok(slices < 10_000, "sliced task did not converge");
  }
  assert.ok(slices > 3, `expected multiple slices, got ${slices}`);
  const sliced = task.result();
  assert.deepEqual(sliced.hunks, oneShot.hunks);
  assert.equal(task.finished, true);
  assert.equal(task.exact, true);
});

test("Per-step comparison-unit budget is strict, resuming mid-snake", () => {
  // A 160k-line equal middle between differing head/tail lines defeats
  // prefix/suffix trimming, so one Myers cell's snake extension spans the
  // entire middle and must be suspended/resumed across step boundaries.
  const equalMiddle = Array.from({ length: 160_000 }, (_, i) => `same-${i}`);
  const oldText = ["head-old", ...equalMiddle, "tail-old"].join("\n");
  const newText = ["head-new", ...equalMiddle, "tail-new"].join("\n");
  const task = createLineDiffTask(oldText, newText, {
    variant: "myers",
    maxComparisonUnits: 1_000_000,
    maxInputChars: 4_000_000,
  });
  const budget = 40_000;
  let steps = 0;
  let maxUnitsSeen = 0;
  for (;;) {
    const more = task.step(budget);
    maxUnitsSeen = Math.max(maxUnitsSeen, task.lastStepUnits);
    assert.ok(
      task.lastStepUnits <= budget,
      `step consumed ${task.lastStepUnits} units, exceeding the ${budget}-unit budget`
    );
    steps += 1;
    assert.ok(steps < 1000, "sliced task did not converge");
    if (!more) {
      break;
    }
  }
  assert.ok(steps >= 4, `expected the equal middle to span multiple slices, got ${steps}`);
  assert.ok(task.exact, "diff must complete exactly");
  const result = task.result();
  assert.equal(result.degraded, false);
  assert.equal(result.insertions, 2);
  assert.equal(result.deletions, 2);
});

// ---------------------------------------------------------------------------
// 2. Histogram semantics
// ---------------------------------------------------------------------------

test("Histogram refinement splits a merged changed hunk at its unique common line", () => {
  const hunk = {
    type: "changed",
    oldStart: 0,
    newStart: 0,
    oldLines: ["x", "m", "y"],
    newLines: ["y", "m", "x"],
  };
  const refined = refineHunksHistogram([hunk]);
  assert.deepEqual(
    refined.map((h) => [h.type, h.oldLines, h.newLines]),
    [
      ["changed", ["x"], ["y"]],
      ["changed", ["y"], ["x"]],
    ]
  );
});

test("Histogram refinement leaves hunks without unique common lines untouched", () => {
  const hunk = {
    type: "changed",
    oldStart: 2,
    newStart: 2,
    oldLines: ["b", "c"],
    newLines: ["b2", "c2"],
  };
  assert.deepEqual(refineHunksHistogram([hunk]), [hunk]);
  assert.deepEqual(refineHunksHistogram([]), []);
});

test("Histogram variant degrades to one-shot equality with myers on simple streams", () => {
  const oldText = "p\nq\nr\ns\n";
  const newText = "p\nr\ns\nq\n";
  const myers = assertHunksReconstruct(oldText, newText, "myers");
  const histogram = assertHunksReconstruct(oldText, newText, "histogram");
  assert.deepEqual(histogram.hunks, myers.hunks);
});

// ---------------------------------------------------------------------------
// 3. Size-cap degradation
// ---------------------------------------------------------------------------

test("Oversized inputs degrade to a coarse whole-file marker without tokenizing", () => {
  const bigOld = `${"a".repeat(600)}\n`;
  const bigNew = `${"b".repeat(600)}\n`;
  const result = runLineDiff(bigOld, bigNew, { maxInputChars: 512, maxComparisonUnits: 1_000_000 });
  assert.equal(result.degraded, true);
  assert.equal(result.hunks.length, 1);
  assert.equal(result.hunks[0].degraded, true);
  assert.equal(result.hunks[0].oldLines.length, 0, "oversized inputs must not be split into lines");
  assert.equal(result.hunks[0].type, "changed");
});

test("Exhausted comparison budget degrades gracefully on mid-size inputs", () => {
  const result = runLineDiff("a\nb\nc\nd\ne\nf\ng\n", "x\nb\nc\nd\ne\nf\ny\n", {
    maxComparisonUnits: 4,
  });
  assert.equal(result.degraded, true);
  assert.equal(result.hunks.length, 1);
  assert.equal(result.hunks[0].degraded, true);
});

// ---------------------------------------------------------------------------
// 4. Incremental parse + error-boundary suppression
// ---------------------------------------------------------------------------

test("IncrementalStructureParser tracks balance and stable boundaries incrementally", () => {
  const parser = new IncrementalStructureParser();
  parser.push("function f() {\n  if (a[0]) {\n");
  let snap = parser.snapshot("function f() {\n  if (a[0]) {\n");
  assert.equal(snap.balanced, false);
  assert.equal(snap.stable, false);
  assert.equal(snap.braceDepth, 2);
  assert.equal(snap.bracketDepth, 0);

  parser.push("    return 1;\n  }\n}\n");
  snap = parser.snapshot("function f() {\n  if (a[0]) {\n    return 1;\n  }\n}\n");
  assert.equal(snap.balanced, true);
  assert.equal(snap.stable, true);

  // Strings and comments are skipped for depth counting.
  const quoted = new IncrementalStructureParser();
  quoted.push('const s = "}{[( \\" "; // )]\n');
  const quotedSnap = quoted.snapshot('const s = "}{[( \\" "; // )]\n');
  assert.equal(quotedSnap.balanced, true);
  assert.equal(quotedSnap.stable, true);

  const blocked = new IncrementalStructureParser();
  blocked.push("/* { unterminated block comment");
  assert.equal(blocked.snapshot("/* { unterminated block comment").stable, false);

  // Prose apostrophes must not wedge the parser in string state.
  const prose = new IncrementalStructureParser();
  prose.push("don't worry, it's fine\n");
  assert.equal(prose.snapshot("don't worry, it's fine\n").stable, true);
});

test("Suppression gate: suppressed mid-stream, allowed at stable boundaries and after idle", () => {
  const parser = new IncrementalStructureParser();
  parser.push("const partial = {\n");
  const streaming = parser.snapshot("const partial = {\n");
  assert.equal(shouldSuppressDiagnostics(true, streaming), true);
  assert.equal(shouldSuppressDiagnostics(false, streaming), false);

  parser.push("  done: true,\n};\n");
  const stable = parser.snapshot("const partial = {\n  done: true,\n};\n");
  assert.equal(shouldSuppressDiagnostics(true, stable), false, "stable boundary must not be suppressed");
});

test("An in-progress line comment is not a stable boundary", () => {
  const parser = new IncrementalStructureParser();
  parser.push("const a = 1;\n// pending comment;");
  const midComment = parser.snapshot("const a = 1;\n// pending comment;");
  assert.equal(midComment.inLineComment, true);
  assert.equal(midComment.stable, false);
  assert.equal(
    shouldSuppressDiagnostics(true, midComment),
    true,
    "line comment in progress must keep suppression open"
  );
  parser.push("\nconst b = 2;\n");
  const afterNewline = parser.snapshot("const a = 1;\n// pending comment;\nconst b = 2;\n");
  assert.equal(afterNewline.inLineComment, false);
  assert.equal(afterNewline.stable, true);
  assert.equal(shouldSuppressDiagnostics(true, afterNewline), false);
});

// ---------------------------------------------------------------------------
// 5. Streaming overlay service: throttle + coalescing
// ---------------------------------------------------------------------------

test("StreamingDiffService coalesces burst appends into a single throttled run", async () => {
  const service = new StreamingDiffService({ throttleMs: 25 });
  try {
    service.beginEdit("f1", "one\ntwo\n");
    for (let i = 0; i < 10; i += 1) {
      service.appendEdit("f1", `chunk-${i}\n`);
    }
    const statsMid = service.getRunStats();
    assert.equal(statsMid.runsScheduled, 1, "burst appends must not schedule extra runs");
    await new Promise((resolve) => setTimeout(resolve, 60));
    const stats = service.getRunStats();
    assert.equal(stats.runsScheduled, 1);
    assert.equal(stats.runsExecuted, 1);
    const snapshot = service.getSnapshot("f1");
    assert.ok(snapshot);
    // Overlay holds only the streamed chunks; the base stays separate.
    assert.equal(snapshot.overlayChars, 10 * "chunk-i\n".length);
    assert.ok(snapshot.lastResult);
    assert.equal(snapshot.lastResult.insertions, 10);

    // Second burst schedules exactly one more run.
    for (let i = 0; i < 5; i += 1) {
      service.appendEdit("f1", `more-${i}\n`);
    }
    assert.equal(service.getRunStats().runsScheduled, 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(service.getRunStats().runsExecuted, 2);
  } finally {
    service.dispose();
  }
});

test("StreamingDiffService endEdit emits a final result and releases suppression", async () => {
  const results = [];
  const service = new StreamingDiffService({ throttleMs: 20, onResult: (r) => results.push(r) });
  try {
    service.beginEdit("f2", "");
    service.appendEdit("f2", "const a = {\n");
    const midSnap = service.getSnapshot("f2");
    assert.equal(midSnap.diagnostics.suppressed, true);

    service.appendEdit("f2", "  b: 1,\n};\n");
    service.endEdit("f2");
    const deadline = Date.now() + 2000;
    while (!results.some((r) => r.final) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const finalResult = results.find((r) => r.final);
    assert.ok(finalResult, "expected a final result");
    assert.equal(finalResult.diagnostics.suppressed, false);
    // Terminated-line representation: 3 content lines + the newline
    // terminator element count as 4 insertions.
    assert.equal(finalResult.insertions, 4);
    const endSnap = service.getSnapshot("f2");
    assert.equal(endSnap.diagnostics.suppressed, false);
    assert.equal(endSnap.diagnostics.reason, "idle");
  } finally {
    service.dispose();
  }
});

test("StreamingDiffService drops intermediate buffers and always diffs the latest", async () => {
  const service = new StreamingDiffService({ throttleMs: 20 });
  try {
    service.beginEdit("f3", "v1\n");
    for (let i = 0; i < 20; i += 1) {
      service.appendEdit("f3", `update-${i}\n`);
    }
    service.endEdit("f3");
    const deadline = Date.now() + 2000;
    while (
      !service.getSnapshot("f3")?.lastResult?.final &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const snapshot = service.getSnapshot("f3");
    assert.equal(snapshot.lastResult.final, true);
    // Exactly the latest buffer state, not an intermediate one. The overlay
    // holds only the streamed chunks; the base stays separate.
    const expected = runLineDiff(
      "v1\n",
      `${Array.from({ length: 20 }, (_, i) => `update-${i}`).join("\n")}\n`,
      { variant: "histogram" }
    );
    assert.deepEqual(snapshot.lastResult.hunks, expected.hunks);
  } finally {
    service.dispose();
  }
});

test("StreamingDiffService bounds the overlay buffer and flags truncation", async () => {
  const service = new StreamingDiffService({ throttleMs: 5, maxOverlayChars: 40 });
  try {
    service.beginEdit("f4", "");
    for (let i = 0; i < 5; i += 1) {
      service.appendEdit("f4", "x".repeat(20));
    }
    service.endEdit("f4");
    await new Promise((resolve) => setTimeout(resolve, 40));
    const snapshot = service.getSnapshot("f4");
    assert.equal(snapshot.overlayChars, 40);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.lastResult.degraded, true);
  } finally {
    service.dispose();
  }
});

test("StreamingDiffService cancelEdit drops the buffer without a final result", async () => {
  const results = [];
  const service = new StreamingDiffService({ throttleMs: 5, onResult: (r) => results.push(r) });
  try {
    service.beginEdit("f5", "");
    service.appendEdit("f5", "partial {\n");
    service.cancelEdit("f5");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(service.getActiveKeys().length, 0);
    assert.equal(results.length, 0);
  } finally {
    service.dispose();
  }
});

test("A run cancelled mid-slice never publishes a result", async () => {
  const results = [];
  const pendingYields = [];
  const service = new StreamingDiffService({
    throttleMs: 5,
    onResult: (r) => results.push(r),
    // Gated yield executor: park the run at the first slice boundary.
    yieldExecutor: (callback) => {
      pendingYields.push(callback);
    },
  });
  try {
    // A diff large enough that its worker run requires multiple slices.
    const baseText = Array.from({ length: 500 }, (_, i) => `old-${i}`).join("\n") + "\n";
    const newText = Array.from({ length: 500 }, (_, i) => `new-${i}`).join("\n") + "\n";
    service.beginEdit("cancelled-key", baseText);
    service.appendEdit("cancelled-key", newText);
    service.endEdit("cancelled-key");

    const deadline = Date.now() + 2000;
    while (pendingYields.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(pendingYields.length >= 1, "run must park at a yield for the test to be meaningful");
    assert.equal(results.length, 0, "no result may be published before the run completes");
    assert.equal(service.getActiveKeys().includes("cancelled-key"), true);

    // Cancel while the run is paused, then release the yield: the run must
    // abort without emitting anything.
    service.cancelEdit("cancelled-key");
    for (const release of pendingYields.splice(0)) {
      release();
    }
    await new Promise((resolve) => {
      // setImmediate drains the macrotask queue the worker yields through.
      const immediate = globalThis.setImmediate ?? ((fn) => setTimeout(fn, 0));
      immediate(resolve);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(results.length, 0, "cancelled run must not publish a stale result");
    assert.equal(service.getActiveKeys().includes("cancelled-key"), false);
  } finally {
    service.dispose();
  }
});

test("Completed keys are pruned to a bounded retention window", async () => {
  const service = new StreamingDiffService({ throttleMs: 1 });
  try {
    for (let i = 0; i < 12; i += 1) {
      const key = `turn-${i}`;
      service.beginEdit(key, "");
      service.appendEdit(key, `text ${i}\n`);
      service.endEdit(key);
      const deadline = Date.now() + 2000;
      while (!service.getSnapshot(key)?.lastResult?.final && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(service.getSnapshot(key)?.lastResult?.final, true);
    }
    // Active (0) + bounded completed retention: never more than 9 entries.
    assert.ok(
      service.getActiveKeys().length <= 9,
      `completed keys must be pruned, got ${service.getActiveKeys().length}`
    );
    // The most recent completed key stays inspectable.
    assert.ok(service.getSnapshot("turn-11")?.lastResult?.final === true);
  } finally {
    service.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. 3-way semantic merge
// ---------------------------------------------------------------------------

test("3-way merge auto-merges disjoint clean edits on both sides", () => {
  const base = "function alpha() {\n  a1\n  a2\n}\n\nfunction beta() {\n  b1\n  b2\n}\n";
  const ours = "function alpha() {\n  a1-edit\n  a2\n}\n\nfunction beta() {\n  b1\n  b2\n}\n";
  const theirs = "function alpha() {\n  a1\n  a2\n}\n\nfunction beta() {\n  b1\n  b2-new\n}\n";
  const merged = mergeThreeWay(base, ours, theirs);
  assert.equal(merged.conflicted, false);
  assert.equal(merged.conflicts.length, 0);
  assert.ok(merged.cleanRegionCount >= 2);
  assert.equal(
    merged.mergedText,
    "function alpha() {\n  a1-edit\n  a2\n}\n\nfunction beta() {\n  b1\n  b2-new\n}\n"
  );
});

test("3-way merge treats identical changes on both sides as a clean region", () => {
  const base = "one\ntwo\nthree\n";
  const both = "one\ntwo!\nthree\n";
  const merged = mergeThreeWay(base, both, both);
  assert.equal(merged.conflicted, false);
  assert.equal(merged.mergedText, both);
});

test("3-way merge classifies overlapping edits as conflicts keyed by the enclosing symbol", () => {
  const base = "function alpha() {\n  a1\n  a2\n}\n";
  const ours = "function alpha() {\n  a1-ours\n  a2\n}\n";
  const theirs = "function alpha() {\n  a1\n  a2-theirs\n}\n";
  const merged = mergeThreeWay(base, ours, theirs);
  assert.equal(merged.conflicted, true);
  assert.equal(merged.conflicts.length, 1);
  const conflict = merged.conflicts[0];
  assert.equal(conflict.semanticAnchorLine, "function alpha() {");
  assert.equal(conflict.semanticKey, "function alpha() {");
  assert.deepEqual(conflict.baseLines, ["  a1", "  a2"]);
  assert.deepEqual(conflict.oursLines, ["  a1-ours", "  a2"]);
  assert.deepEqual(conflict.theirsLines, ["  a1", "  a2-theirs"]);
  // Unresolved merge keeps diff3-style markers.
  assert.ok(merged.mergedText.includes("<<<<<<< ours (function alpha() {)"));
  assert.ok(merged.mergedText.includes(">>>>>>> theirs (function alpha() {)"));
});

test("3-way merge resolution application: ours / theirs / base / unresolved", () => {
  const base = "function alpha() {\n  a1\n  a2\n}\n";
  const ours = "function alpha() {\n  a1-ours\n  a2\n}\n";
  const theirs = "function alpha() {\n  a1\n  a2-theirs\n}\n";
  const merged = mergeThreeWay(base, ours, theirs);
  assert.equal(applyResolution(merged, 0, "ours"), ours);
  assert.equal(applyResolution(merged, 0, "theirs"), theirs);
  assert.equal(applyResolution(merged, 0, "base"), base);
  assert.equal(resolveConflicts(merged, new Map()), merged.mergedText);
});

test("3-way merge semantic anchor: markdown headings and offset fallback", () => {
  assert.equal(findNearestSymbolAnchor(["# Title", "text", "more"], 2), "# Title");
  assert.equal(findNearestSymbolAnchor(["class Widget:", "  pass"], 1), "class Widget:");
  assert.equal(findNearestSymbolAnchor(["plain", "lines"], 1), undefined);
  const merged = mergeThreeWay("plain\nlines\n", "plain\nOURS\n", "plain\nTHEIRS\n");
  assert.equal(merged.conflicts.length, 1);
  assert.match(merged.conflicts[0].semanticKey, /^@base-offset-/);
});

test("Degraded side diffs force a whole-file manual conflict (never a silent no-op)", () => {
  const base = Array.from({ length: 60 }, (_, i) => `line-${i}`).join("\n") + "\n";
  const ours = base;
  // Every line edited: the tiny comparison budget (maxD=2) cannot find this
  // diff exactly, so the theirs diff must degrade.
  const theirs =
    Array.from({ length: 60 }, (_, i) => `line-${i}-edit`).join("\n") + "\n";
  const merged = mergeThreeWay(base, ours, theirs, { maxComparisonUnits: 8 });
  assert.equal(merged.degraded, true);
  assert.equal(merged.conflicted, true, "degraded merges must not auto-merge");
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.cleanRegionCount, 0);
  const conflict = merged.conflicts[0];
  assert.deepEqual(conflict.oursLines, splitLines(ours));
  assert.ok(conflict.theirsLines.join("\n").includes("line-0-edit"));
  assert.ok(merged.mergedText.includes("<<<<<<< ours"));
  assert.ok(merged.mergedText.includes(">>>>>>> theirs"));
  // Explicit per-region resolution still applies through the degraded state.
  assert.equal(applyResolution(merged, 0, "theirs"), theirs);
  assert.equal(applyResolution(merged, 0, "ours"), ours);
});

test("Degraded merge triggers on realistic large degenerate probes with default budget", () => {
  const lines = Array.from({ length: 1_100 }, (_, i) => `line-${i}`);
  const base = lines.join("\n") + "\n";
  const ours = lines.map((l) => `x${l}`).join("\n") + "\n";
  const theirs = lines.map((l) => `${l}y`).join("\n") + "\n";
  const merged = mergeThreeWay(base, ours, theirs);
  assert.equal(merged.degraded, true);
  assert.equal(merged.conflicted, true);
  assert.equal(merged.conflicts.length, 1);
  assert.ok(merged.mergedText.includes("line-0"));
  assert.ok(merged.mergedText.includes("xline-0"));
});

// ---------------------------------------------------------------------------
// 7. Bounded exclusive-write apply path
// ---------------------------------------------------------------------------

test("applyMergeToFile writes via exclusive-create temp + rename inside trusted roots", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-merge-apply-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const target = path.join(tmpDir, "file.txt");
  const baseText = "alpha\nbeta\n";
  writeFileSync(target, baseText, "utf8");

  const result = await applyMergeToFile({
    targetPath: target,
    mergedText: "alpha\nbeta!\n",
    expectedBaseText: baseText,
    trustedRoots: [tmpDir],
  });
  assert.equal(result.bytesWritten, Buffer.byteLength("alpha\nbeta!\n", "utf8"));
  assert.equal(readFileSync(target, "utf8"), "alpha\nbeta!\n");
  const leftovers = tmpDir.endsWith(".tmp");
  assert.equal(leftovers, false);
});

test("applyMergeToFile fails closed on stale base, outside roots, and oversize", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-merge-apply2-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const target = path.join(tmpDir, "file.txt");
  writeFileSync(target, "current\n", "utf8");

  await assert.rejects(
    () =>
      applyMergeToFile({
        targetPath: target,
        mergedText: "merged\n",
        expectedBaseText: "stale\n",
        trustedRoots: [tmpDir],
      }),
    (err) => err instanceof MergeApplyError && err.code === "stale-base"
  );

  const outside = path.join(os.tmpdir(), "elsewhere.txt");
  await assert.rejects(
    () =>
      applyMergeToFile({
        targetPath: outside,
        mergedText: "merged\n",
        expectedBaseText: "current\n",
        trustedRoots: [tmpDir],
      }),
    (err) => err instanceof MergeApplyError && err.code === "outside-roots"
  );

  await assert.rejects(
    () =>
      applyMergeToFile({
        targetPath: target,
        mergedText: "y".repeat(32),
        expectedBaseText: "current\n",
        trustedRoots: [tmpDir],
        maxChars: 8,
      }),
    (err) => err instanceof MergeApplyError && err.code === "too-large"
  );
});

test("applyMergeToFile refuses junction-redirected targets (physical containment)", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-merge-junction-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const trustedRoot = path.join(tmpDir, "trusted-root");
  const outsideDir = path.join(tmpDir, "outside");
  mkdirSync(path.join(trustedRoot, "sub"), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  // 1. Junction inside the trusted root redirecting OUTSIDE the root.
  const outsideFile = path.join(outsideDir, "victim.txt");
  const outsideOriginal = "outside-original\n";
  writeFileSync(outsideFile, outsideOriginal, "utf8");
  const linkOutside = path.join(trustedRoot, "linked-out");
  symlinkSync(outsideDir, linkOutside, "junction");
  await assert.rejects(
    () =>
      applyMergeToFile({
        targetPath: path.join(linkOutside, "victim.txt"),
        mergedText: "hacked\n",
        expectedBaseText: outsideOriginal,
        trustedRoots: [trustedRoot],
      }),
    (err) =>
      err instanceof MergeApplyError &&
      (err.code === "reparse-point" || err.code === "outside-roots")
  );
  assert.equal(
    readFileSync(outsideFile, "utf8"),
    outsideOriginal,
    "outside file must remain byte-identical"
  );

  // 2. Junction inside the trusted root redirecting to ANOTHER in-workspace
  // dir: still refused (reparse points are fatal anywhere in the chain).
  const insideDir = path.join(trustedRoot, "inside");
  mkdirSync(insideDir, { recursive: true });
  const insideFile = path.join(insideDir, "in.txt");
  writeFileSync(insideFile, "inside-original\n", "utf8");
  const linkInside = path.join(trustedRoot, "linked-in");
  symlinkSync(insideDir, linkInside, "junction");
  await assert.rejects(
    () =>
      applyMergeToFile({
        targetPath: path.join(linkInside, "in.txt"),
        mergedText: "redirected\n",
        expectedBaseText: "inside-original\n",
        trustedRoots: [trustedRoot],
      }),
    (err) => err instanceof MergeApplyError && err.code === "reparse-point"
  );
  assert.equal(readFileSync(insideFile, "utf8"), "inside-original\n");

  // 3. Normal (physically contained) path still applies.
  const normalFile = path.join(trustedRoot, "sub", "ok.txt");
  writeFileSync(normalFile, "base\n", "utf8");
  const applied = await applyMergeToFile({
    targetPath: normalFile,
    mergedText: "merged\n",
    expectedBaseText: "base\n",
    trustedRoots: [trustedRoot],
  });
  assert.equal(readFileSync(normalFile, "utf8"), "merged\n");
  assert.equal(applied.targetPath, normalFile);
});

// ---------------------------------------------------------------------------
// 8. Semantic merge canvas webview (CSP/XSS discipline)
// ---------------------------------------------------------------------------

test("SemanticMergePanel renders strict CSP, escapes conflict content, and gates Apply", () => {
  let created = 0;
  const fakeVscode = {
    window: {
      createWebviewPanel() {
        created += 1;
        return {
          webview: {
            html: "",
            cspSource: "vscode-webview://test",
            postMessage() {
              return true;
            },
            onDidReceiveMessage() {
              return { dispose() {} };
            },
          },
          title: undefined,
          dispose() {},
        };
      },
    },
  };
  const base = "function f() {\n  <script>alert(1)</script>\n}\n";
  const ours = "function f() {\n  <img src=x onerror=alert(2)>\n}\n";
  const theirs = "function f() {\n  &quot;quoted&quot;\n}\n";
  const merged = mergeThreeWay(base, ours, theirs);
  const panel = new SemanticMergePanel(fakeVscode, {}, { maxRenderChars: 4000 });
  const state = {
    merge: merged,
    label: "evil-<title>-label",
    filePath: "C:\\tmp\\x.js",
    baseText: base,
    resolvedChoices: new Map(),
  };
  const opened = panel.open(state);
  assert.equal(opened, true);
  assert.equal(created, 1);
  const html = fakeVscode.window.createWebviewPanel ? undefined : undefined;
  void html;
  // Re-render through renderHtml to inspect output directly.
  const rendered = panel.renderHtml(state, "nonce-123");
  assert.match(rendered, /script-src 'nonce-nonce-123';/);
  assert.match(rendered, /default-src 'none'/);
  assert.ok(!rendered.includes("<script>alert(1)</script>"), "raw script tag must be escaped");
  assert.ok(rendered.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!rendered.includes("<img src=x onerror=alert(2)>"));
  assert.ok(rendered.includes("&amp;quot;quoted&amp;quot;"));
  assert.ok(!rendered.includes("evil-<title>-label"));
  assert.ok(rendered.includes("evil-&lt;title&gt;-label"));
  // Apply button disabled while conflicts are unresolved.
  assert.match(rendered, /id="apply-btn" class="btn" disabled/);
  const resolvedState = { ...state, resolvedChoices: new Map([[0, "ours"]]) };
  const resolvedHtml = panel.renderHtml(resolvedState, "nonce-123");
  assert.doesNotMatch(resolvedHtml, /id="apply-btn" class="btn" disabled/);
  panel.dispose();
});

// ---------------------------------------------------------------------------
// 9. Extension wiring + ~150 tok/s streaming verification
// ---------------------------------------------------------------------------

function createMockVscode() {
  const registeredCommands = new Map();
  const posted = [];
  const postedWaiters = new Set();
  let messageListener;
  const api = {
    window: {
      registerWebviewViewProvider() {
        return { dispose() {} };
      },
      registerTreeDataProvider() {
        return { dispose() {} };
      },
      createStatusBarItem() {
        return {
          text: "",
          tooltip: undefined,
          command: undefined,
          color: undefined,
          backgroundColor: undefined,
          show() {},
          hide() {},
          dispose() {},
        };
      },
      async showInformationMessage() {
        return undefined;
      },
      async showWarningMessage() {
        return undefined;
      },
      async showQuickPick(items) {
        return items[0];
      },
    },
    commands: {
      registerCommand(command, callback) {
        registeredCommands.set(command, callback);
        return { dispose() {} };
      },
      async executeCommand(command, ...args) {
        const handler = registeredCommands.get(command);
        return handler ? handler(...args) : undefined;
      },
    },
    workspace: {
      isTrusted: true,
      getConfiguration() {
        return {
          get(_section, defaultValue) {
            return defaultValue;
          },
          inspect() {
            return undefined;
          },
        };
      },
    },
    EventEmitter: class {
      constructor() {
        this.listeners = new Set();
      }
      event = (listener) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
      };
      fire(data) {
        for (const listener of this.listeners) {
          listener(data);
        }
      }
      dispose() {
        this.listeners.clear();
      }
    },
    ThemeColor: class {
      constructor(id) {
        this.id = id;
      }
    },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    TreeItem: class {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    StatusBarAlignment: { Left: 1, Right: 2 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  };

  const webview = {
    postedMessages: posted,
    attach(provider) {
      provider.resolveWebviewView(
        {
          webview: {
            options: {},
            html: "",
            cspSource: "vscode-webview://test",
            postMessage(msg) {
              posted.push(msg);
              for (const waiter of postedWaiters) {
                waiter(msg);
              }
              return true;
            },
            onDidReceiveMessage(listener) {
              messageListener = listener;
              return { dispose() {} };
            },
          },
        },
        {},
        { isCancellationRequested: false }
      );
    },
    sendFromWebview(payload) {
      assert.equal(typeof messageListener, "function");
      messageListener(payload);
    },
    async waitForMessage(predicate, timeoutMs = 8000) {
      for (const msg of posted) {
        if (predicate(msg)) {
          return msg;
        }
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          postedWaiters.delete(onMessage);
          reject(new Error(`Timed out waiting for webview message after ${timeoutMs}ms`));
        }, timeoutMs);
        function onMessage(msg) {
          if (!predicate(msg)) {
            return;
          }
          clearTimeout(timer);
          postedWaiters.delete(onMessage);
          resolve(msg);
        }
        postedWaiters.add(onMessage);
      });
    },
  };

  return { api, registeredCommands, webview };
}

function writeStreamingAgentFixture(dir, baseText, editText) {
  // Streams a realistic edit at ~150 tokens/sec (~4 chars per token, one
  // chunk per 1000/150 ms) using agent_message_chunk frames.
  const agentPath = path.join(dir, "streaming-agent.mjs");
  writeFileSync(
    agentPath,
    `
import { createInterface } from "node:readline";

const BASE_TEXT = ${JSON.stringify(baseText)};
const EDIT_TEXT = ${JSON.stringify(editText)};

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function sendUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function streamText(id, sessionId, text) {
  const tokens = [];
  for (let i = 0; i < text.length; i += 4) {
    tokens.push(text.slice(i, i + 4));
  }
  let chain = Promise.resolve();
  for (const token of tokens) {
    chain = chain.then(() =>
      new Promise((resolve) => {
        setTimeout(() => {
          sendUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: token },
          });
          resolve();
        }, 1000 / 150);
      })
    );
  }
  return chain.then(() => {
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: false } },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-stream-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");
    const body = text.includes("[seed-base]") ? BASE_TEXT : EDIT_TEXT;
    void streamText(msg.id, msg.params.sessionId, body);
  }
});
`,
    "utf8"
  );
  return agentPath;
}

const STREAM_BASE_TEXT = [
  "function processOrder(order) {",
  "  const total = order.items.reduce((sum, item) => sum + item.price, 0);",
  "  if (order.discount) {",
  "    return total - order.discount;",
  "  }",
  "  return total;",
  "}",
  "",
  "module.exports = { processOrder };",
  "",
].join("\n");

const STREAM_EDIT_TEXT = [
  "function processOrder(order) {",
  "  const total = order.items.reduce((sum, item) => sum + item.price * item.qty, 0);",
  "  if (order.discount && order.discount > 0) {",
  "    return total - order.discount;",
  "  }",
  "  if (total > 1000) {",
  "    return total * 0.9;",
  "  }",
  "  return total;",
  "}",
  "",
  "module.exports = { processOrder };",
  "",
].join("\n");

async function waitForFinalDiffResult(service, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const keys = service.getActiveKeys();
    // Select the newest turn (largest numeric suffix); earlier turns stay in
    // the map after their final result, so they must not be picked up here.
    const newestKey = keys.reduce((best, key) => {
      const num = Number(key.split(":").pop());
      const bestNum = best === undefined ? -1 : Number(best.split(":").pop());
      return Number.isFinite(num) && num > bestNum ? key : best;
    }, undefined);
    if (newestKey !== undefined) {
      const snapshot = service.getSnapshot(newestKey);
      if (snapshot?.lastResult?.final) {
        return { key: newestKey, snapshot };
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for final diff result (keys: ${keys.join(", ")})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test(
  "Zero-freeze verification: ~150 tok/s streaming edit keeps throttled coalesced runs, bounded CPU, suppression windows, and converges to the one-shot diff",
  async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-diff-stream-"));
  const agentPath = writeStreamingAgentFixture(tmpDir, STREAM_BASE_TEXT, STREAM_EDIT_TEXT);
  t.after(async () => {
    await deactivate();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const { api, webview } = createMockVscode();
  const ext = await activate({ subscriptions: [] }, api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    acpBinaryPath: process.execPath,
    acpBinaryArgs: [agentPath],
    acpCwd: repoRoot,
  });

  webview.attach(ext.chatViewProvider);

  // Turn 1: seed the base text so the streamed edit has a real base to diff against.
  await ext.chatViewProvider.submitPrompt("[seed-base]");
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );
  assert.equal(
    ext.chatViewProvider.getMessages().at(-1)?.content,
    STREAM_BASE_TEXT,
    "turn 1 must end with the seeded base text"
  );

  const service = ext.streamingDiff;
  service.resetRunStats();

  // Turn 2: the agent streams the realistic edit at ~150 tokens/sec
  // (~4 chars/token => ceil(len/4) chunks, one per 1000/150 ms).
  const streamStartedAt = Date.now();
  await ext.chatViewProvider.submitPrompt("[stream-edit]");
  await webview.waitForMessage(
    (msg) => msg.type === "milestone" && msg.text === "Turn complete."
  );
  const streamWallMs = Date.now() - streamStartedAt;
  const { snapshot } = await waitForFinalDiffResult(service);
  const finalResult = snapshot.lastResult;
  const stats = service.getRunStats();
  const streamedChunks = Math.ceil(STREAM_EDIT_TEXT.length / 4);

  // (a) Worker runs stay throttled and coalesced. The gate measures the real
  // invariant, not a heuristic factor: run starts are throttle-separated, so
  // executed runs are bounded by the measured streaming span divided by the
  // 30ms throttle (+ the throttle-bypassing final run and scheduler slop).
  // (OS timer granularity stretches the nominal 6.7ms chunk cadence to
  // ~15.6ms on Windows, so a fixed "runs < chunks/2" factor was flaky here.)
  assert.ok(streamedChunks >= 50, "fixture must stream a realistic number of tokens");
  assert.ok(
    stats.runsScheduled >= 3,
    `expected several scheduled runs, got ${stats.runsScheduled}`
  );
  const derivedCeiling = Math.floor(streamWallMs / 30) + 2;
  assert.ok(
    stats.runsExecuted <= derivedCeiling,
    `runs (${stats.runsExecuted}) exceeded the throttle-derived ceiling (${derivedCeiling}, span ${streamWallMs.toFixed(0)}ms): worker is over-running`
  );
  assert.ok(
    stats.runsExecuted < streamedChunks,
    `runs (${stats.runsExecuted}) must stay below the streamed chunk count (${streamedChunks})`
  );
  assert.equal(stats.runsExecuted, stats.runsScheduled - stats.runsCoalesced);
  const gaps = [];
  for (let i = 1; i < stats.runStarts.length; i += 1) {
    gaps.push(stats.runStarts[i] - stats.runStarts[i - 1]);
  }
  const throttledGaps = gaps.slice(0, -1);
  if (throttledGaps.length > 0) {
    const minGap = Math.min(...throttledGaps);
    assert.ok(
      minGap >= 15,
      `throttled run cadence violated: minimum gap between run starts was ${minGap.toFixed(1)}ms`
    );
  }

  // (b) No individual worker run exceeds a bounded CPU budget. The service
  // instruments each run with performance.now; cross-check with an in-test
  // hrtime measurement of a direct one-shot diff of the same inputs.
  assert.ok(
    stats.maxRunDurationMs < 25,
    `worker run exceeded CPU budget: ${stats.maxRunDurationMs.toFixed(2)}ms`
  );
  const oneShotStart = process.hrtime.bigint();
  const oneShot = runLineDiff(STREAM_BASE_TEXT, STREAM_EDIT_TEXT, { variant: "histogram" });
  const oneShotMs = Number(process.hrtime.bigint() - oneShotStart) / 1e6;
  assert.ok(oneShotMs < 25, `one-shot diff exceeded CPU budget: ${oneShotMs.toFixed(2)}ms`);

  // (c) Diagnostics suppressed mid-stream, restored after the final run.
  const summaries = webview.postedMessages.filter((msg) => msg.type === "diffSummary");
  assert.ok(summaries.length > 0, "expected diff summaries on the chat view");
  assert.ok(
    summaries.some((msg) => msg.diagnosticsSuppressed === true),
    "expected suppression while streaming incomplete code"
  );
  assert.equal(finalResult.final, true);
  assert.equal(
    finalResult.diagnostics.suppressed,
    false,
    "suppression must be released at the final stable boundary"
  );
  const lastSummary = summaries[summaries.length - 1];
  assert.equal(lastSummary.diagnosticsSuppressed, false);
  assert.equal(lastSummary.final, true);

  // (d) The final streamed diff equals a direct one-shot diff of the final text.
  assert.equal(finalResult.degraded, false);
  assert.deepEqual(finalResult.hunks, oneShot.hunks);
  assert.equal(finalResult.insertions, oneShot.insertions);
  assert.equal(finalResult.deletions, oneShot.deletions);
  },
);

test("Semantic merge flow: command opens canvas, resolution choices apply through the bounded write path", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "koality-merge-flow-"));
  const target = path.join(tmpDir, "edit.js");
  const baseText = "function f() {\n  keep\n}\n";
  writeFileSync(target, baseText, "utf8");
  t.after(async () => {
    await deactivate();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const { api, webview } = createMockVscode();
  // Fake webview panel host capturing the message listener.
  let panelMessageListener;
  api.window.createWebviewPanel = () => ({
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-webview://test",
      postMessage() {
        return true;
      },
      onDidReceiveMessage(listener) {
        panelMessageListener = listener;
        return { dispose() {} };
      },
    },
    title: undefined,
    dispose() {},
  });

  const ext = await activate({ subscriptions: [] }, api, {
    enableSessionSync: false,
    enableSpokeDiscovery: false,
    workspaceRoot: tmpDir,
    acpCwd: tmpDir,
  });
  webview.attach(ext.chatViewProvider);

  const oursText = "function f() {\n  ours\n}\n";
  const theirsText = "function f() {\n  theirs\n}\n";
  const merge = await api.commands.executeCommand("koality.openSemanticMerge", {
    baseText,
    oursText,
    theirsText,
    filePath: target,
    label: "edit.js",
  });
  assert.ok(merge);
  assert.equal(merge.conflicted, true);
  assert.equal(merge.conflicts.length, 1);
  assert.equal(merge.conflicts[0].semanticKey, "function f() {");
  assert.equal(typeof panelMessageListener, "function");

  // Resolve the conflict via the canvas, then apply to the file.
  await panelMessageListener({ type: "resolveConflict", index: 0, choice: "ours" });
  assert.match(ext.chatViewProvider.getLatestMilestone(), /all conflicts resolved/);
  await panelMessageListener({ type: "applyResolution" });
  assert.match(
    ext.chatViewProvider.getLatestMilestone(),
    /Merge resolution applied to .*edit\.js/
  );
  assert.equal(readFileSync(target, "utf8"), oursText);

  // Invalid conflict indices are rejected by the canvas message gate.
  await panelMessageListener({ type: "resolveConflict", index: 99, choice: "theirs" });
  assert.equal(merge.conflicts.length, 1);
});
