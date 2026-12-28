import assert from "node:assert/strict";
import test from "node:test";

import {
  Osc133Parser,
} from "../extensions/koality-assured-core/src/terminal/osc133.ts";

const ESC = "\x1b";
const BEL = "\x07";
const ST = "\x1b\\";

const promptStart = (term = BEL) => `${ESC}]133;A${term}`;
const commandStart = (cmd, term = BEL) =>
  cmd === undefined
    ? `${ESC}]133;B${term}`
    : `${ESC}]133;B;cmd=${cmd}${term}`;
const outputStart = (term = BEL) => `${ESC}]133;C${term}`;
const commandEnd = (exitCode, term = BEL) =>
  exitCode === undefined
    ? `${ESC}]133;D${term}`
    : `${ESC}]133;D;${exitCode}${term}`;

const fullSession = (cmd, output, exit) =>
  `${promptStart()}${commandStart(cmd)}${outputStart()}${output}${commandEnd(exit)}${promptStart()}`;

test("OSC 133 parser emits the full structured event set for a session (BEL terminator)", () => {
  const parser = new Osc133Parser({ now: () => 0 });
  const events = parser.push(fullSession("ls -la", "file1\nfile2\n", 0));
  assert.deepEqual(events, [
    { type: "prompt-start" },
    { type: "command-start", command: "ls -la" },
    { type: "output-start" },
    { type: "output", text: "file1\nfile2\n" },
    { type: "command-end", exitCode: 0, durationMs: 0 },
    { type: "prompt-start" },
  ]);
  const stats = parser.getStats();
  assert.equal(stats.promptStartCount, 2);
  assert.equal(stats.commandStartCount, 1);
  assert.equal(stats.commandEndCount, 1);
  assert.equal(stats.malformedCount, 0);
});

test("OSC 133 parser accepts the ESC \\ (ST) terminator", () => {
  const parser = new Osc133Parser();
  const events = parser.push(
    `${promptStart(ST)}${commandStart("git status", ST)}${outputStart(ST)}ok${commandEnd(1, ST)}`
  );
  assert.deepEqual(
    events.map((e) => e.type),
    ["prompt-start", "command-start", "output-start", "output", "command-end"]
  );
  const end = events[4];
  assert.equal(end.exitCode, 1);
});

test("OSC 133 parser is chunk-boundary safe: splitting at every index yields identical events", () => {
  const reference = new Osc133Parser({ now: () => 0 });
  const expected = reference.push(fullSession("npm test", "failing 1 test\n", 1));

  const source = fullSession("npm test", "failing 1 test\n", 1);
  const coalesce = (events) => {
    const merged = [];
    for (const event of events) {
      const prev = merged[merged.length - 1];
      if (event.type === "output" && prev && prev.type === "output") {
        merged[merged.length - 1] = { type: "output", text: prev.text + event.text };
        continue;
      }
      merged.push(event);
    }
    return merged;
  };
  for (let size = 1; size <= 7; size += 1) {
    const parser = new Osc133Parser({ now: () => 0 });
    const events = [];
    for (let i = 0; i < source.length; i += size) {
      events.push(...parser.push(source.slice(i, i + size)));
    }
    assert.deepEqual(coalesce(events), expected, `chunk size ${size}`);
    // Nothing left half-parsed after the final chunk.
    assert.equal(parser.pendingChars, 0);
  }
});

test("plain 133;B (implicit form) yields command-start without command text; C implies a start", () => {
  const parser = new Osc133Parser();
  const events = parser.push(
    `${promptStart()}${commandStart()}${outputStart()}hi${commandEnd(2)}`
  );
  assert.deepEqual(events[1], { type: "command-start" });
  assert.deepEqual(events[4], { type: "command-end", exitCode: 2, durationMs: 0 });
  assert.equal(parser.getStats().commandStartCount, 1); // B sets the start; C does not double-count
});

test("interleaved noise is skipped gracefully: other OSCs, 133;P, SGR in output", () => {
  const parser = new Osc133Parser();
  const noise =
    `${ESC}]0;window title${BEL}` +
    `${ESC}]7;file:///tmp${ST}` +
    `${ESC}]133;P;prompt-line${BEL}`;
  const events = parser.push(
    `${noise}${promptStart()}${commandStart("echo hi")}${outputStart()}${ESC}[31mred${ESC}[0m text${commandEnd(0)}`
  );
  assert.deepEqual(
    events,
    [
      { type: "prompt-start" },
      { type: "command-start", command: "echo hi" },
      { type: "output-start" },
      { type: "output", text: "red text" },
      { type: "command-end", exitCode: 0, durationMs: 0 },
    ]
  );
  const stats = parser.getStats();
  assert.equal(stats.malformedCount, 1); // unsupported 133;P marker
});

test("malformed sequences are skipped: ESC inside OSC, truncated CSI, dangling ESC", () => {
  const parser = new Osc133Parser();
  // ESC not followed by \ inside an OSC -> malformed, sequence dropped.
  let events = parser.push(`${ESC}]133;B${ESC}X${commandStart("ls")}`);
  assert.deepEqual(events, [{ type: "command-start", command: "ls" }]);
  assert.equal(parser.getStats().malformedCount, 1);

  // Unclosed OSC at end of stream: pending stays bounded, nothing emitted.
  const pending = new Osc133Parser();
  events = pending.push(`${promptStart()}${ESC}]133;D;1`);
  assert.deepEqual(events, [{ type: "prompt-start" }]);
  assert.equal(pending.pendingChars, 7); // "133;D;1"
  // ...and the sequence completes when the terminator arrives later.
  events = pending.push(BEL);
  assert.deepEqual(events, [{ type: "command-end", exitCode: 1 }]);

  // Truncated CSI: capped, counted, parser continues.
  const csiParser = new Osc133Parser({ maxOscChars: 20 });
  events = csiParser.push(`${ESC}[1;2;3;4;5;6;7;8;9;0;1;2;3${commandStart("ls")}`);
  assert.deepEqual(events, [{ type: "command-start", command: "ls" }]);
  assert.equal(csiParser.getStats().malformedCount, 1);
});

test("oversized OSC sequences are dropped with bounded memory and the parser keeps working", () => {
  const parser = new Osc133Parser({ maxOscChars: 16 });
  const garbage = `${ESC}]133;B;cmd=${"x".repeat(64)}`;
  let events = parser.push(garbage);
  assert.deepEqual(events, []);
  assert.equal(parser.getStats().droppedSequences, 1);
  assert.equal(parser.pendingChars <= 16 + 1, true);
  // The garbage terminator is consumed; the next sequence still parses.
  events = parser.push(`${BEL}${promptStart()}${commandStart("ok")}`);
  assert.deepEqual(events, [
    { type: "prompt-start" },
    { type: "command-start", command: "ok" },
  ]);
});

test("exit code parsing: numeric, omitted (0), garbage (0), negative", () => {
  const cases = [
    ["1", 1],
    ["", 0],
    ["abc", 0],
    ["-1", -1],
    ["2", 2],
    // MINOR fix: parseInt-style numeric-prefix acceptance is gone.
    ["1junk", 0],
    ["1 junk", 0],
    ["++1", 0],
  ];
  for (const [raw, expected] of cases) {
    const parser = new Osc133Parser();
    const events = parser.push(`${commandStart()}${commandEnd(raw)}`);
    assert.equal(events[1].exitCode, expected, `raw "${raw}"`);
  }
  // Clean decimal fields are untouched by the strict parse.
  const clean = new Osc133Parser();
  const events = clean.push(`${commandStart()}${commandEnd(7)}`);
  assert.equal(events[1].exitCode, 7);
});

test("duration uses the injected clock from command start to end", () => {
  let now = 1_000;
  const parser = new Osc133Parser({ now: () => now });
  parser.push(`${commandStart("slow")}`);
  now = 1_750;
  const events = parser.push(`${outputStart()}done${commandEnd(1)}`);
  const end = events[2];
  assert.equal(end.durationMs, 750);
  assert.equal(end.exitCode, 1);
});

test("pathological stream: many commands with large outputs keep bounded memory and full delivery", () => {
  let now = 0;
  const parser = new Osc133Parser({ now: () => now });
  const COMMANDS = 500;
  const OUTPUT = "x".repeat(2_000);
  const session =
    fullSession("cmd", OUTPUT, 1) + fullSession("ok", "fine\n", 0);
  let maxPending = 0;
  let commandEnds = 0;
  let outputChars = 0;
  // Feed one character at a time for maximum chunk-boundary stress.
  for (const ch of session.repeat(COMMANDS)) {
    now += 0; // clock only moves between pushes in the duration test
    const events = parser.push(ch);
    for (const event of events) {
      if (event.type === "command-end") {
        commandEnds += 1;
      }
      if (event.type === "output") {
        outputChars += event.text.length;
      }
    }
    maxPending = Math.max(maxPending, parser.pendingChars);
  }
  assert.equal(commandEnds, COMMANDS * 2);
  assert.equal(outputChars, COMMANDS * (OUTPUT.length + 5));
  assert.equal(maxPending <= 4_096, true, `maxPending ${maxPending}`);
  const stats = parser.getStats();
  assert.equal(stats.commandStartCount, COMMANDS * 2);
  assert.equal(stats.malformedCount, 0);
  assert.equal(stats.droppedSequences, 0);
});

test("output accumulation is capped per region; excess is dropped and counted", () => {
  const parser = new Osc133Parser({ maxOutputChars: 100 });
  const events = parser.push(
    `${promptStart()}${commandStart("big")}${outputStart()}${"y".repeat(1_000)}${commandEnd(0)}`
  );
  const outputEvent = events.find((e) => e.type === "output");
  assert.ok(outputEvent);
  assert.equal(outputEvent.text.length, 100);
  assert.equal(parser.getStats().droppedOutputChars, 900);
});
