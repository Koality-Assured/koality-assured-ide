/**
 * Slice 11: OSC 133 (semantic shell) incremental parser.
 *
 * Implements the FinalTerm/OSC 133 prompt-marking convention used by modern
 * shell integrations:
 *   `ESC ] 133 ; A (BEL | ESC \)`  — prompt start
 *   `ESC ] 133 ; B[;cmd=<line>] (BEL | ESC \)` — command start (the optional
 *     `cmd=` parameter is the explicit command-text form; plain `133;B` is the
 *     implicit form with no command text available)
 *   `ESC ] 133 ; C (BEL | ESC \)`  — output start (implies a command started
 *     even when no `B` marker was seen)
 *   `ESC ] 133 ; D[;<exit code>] (BEL | ESC \)` — command end; the exit code
 *     is decimal, defaulting to 0 when omitted
 *
 * Design invariants (Slice 11 security/bounding requirements):
 *  - Chunk-boundary safe: sequences split across `push()` calls complete later.
 *  - Bounded state: the in-flight OSC buffer is capped (oversized sequences are
 *    dropped and their terminator consumed); command text is capped; per-push
 *    output accumulation is capped. Nothing else is retained.
 *  - Malformed / unknown sequences (other OSC numbers, `133;P`, garbage) are
 *    skipped gracefully and counted.
 *  - Pure TypeScript, no shell spawning, no vscode dependency: independently
 *    testable, and it is the primary core for the fallback (data-stream) path.
 */

export type Osc133Event =
  | { readonly type: "prompt-start" }
  | { readonly type: "command-start"; readonly command?: string }
  | { readonly type: "output-start" }
  | { readonly type: "output"; readonly text: string }
  | {
      readonly type: "command-end";
      readonly exitCode: number;
      readonly durationMs?: number;
    };

export interface Osc133Stats {
  readonly promptStartCount: number;
  readonly commandStartCount: number;
  readonly commandEndCount: number;
  readonly malformedCount: number;
  readonly droppedSequences: number;
  readonly droppedOutputChars: number;
}

export interface Osc133ParserOptions {
  /** Injected clock for duration computation (tests). Defaults to Date.now. */
  readonly now?: () => number;
  /** Max chars retained for an in-flight escape sequence. */
  readonly maxOscChars?: number;
  /** Max chars retained for an explicit `cmd=` command text. */
  readonly maxCommandChars?: number;
  /** Max chars accumulated per output region before dropping excess. */
  readonly maxOutputChars?: number;
}

const DEFAULT_MAX_OSC_CHARS = 4_096;
const DEFAULT_MAX_COMMAND_CHARS = 512;
const DEFAULT_MAX_OUTPUT_CHARS = 65_536;

const ESC = "\x1b";
const BEL = "\x07";
const OSC_PREFIX = "133;";

type Mode = "ground" | "esc" | "osc" | "oscEsc" | "csi" | "discardOsc";

export class Osc133Parser {
  private readonly now: () => number;
  private readonly maxOscChars: number;
  private readonly maxCommandChars: number;
  private readonly maxOutputChars: number;

  private mode: Mode = "ground";
  private oscBuffer = "";
  private csiLength = 0;
  /** True while inside the C..D output region. */
  private inOutput = false;
  private outputAccumulator = "";
  private commandStartAt: number | undefined;
  private pendingCommand: string | undefined;

  private promptStartCount = 0;
  private commandStartCount = 0;
  private commandEndCount = 0;
  private malformedCount = 0;
  private droppedSequences = 0;
  private droppedOutputChars = 0;

  constructor(options: Osc133ParserOptions = {}) {
    this.now =
      typeof options.now === "function" ? options.now : () => Date.now();
    this.maxOscChars =
      typeof options.maxOscChars === "number" &&
      Number.isFinite(options.maxOscChars) &&
      options.maxOscChars > 0
        ? Math.floor(options.maxOscChars)
        : DEFAULT_MAX_OSC_CHARS;
    this.maxCommandChars =
      typeof options.maxCommandChars === "number" &&
      Number.isFinite(options.maxCommandChars) &&
      options.maxCommandChars > 0
        ? Math.floor(options.maxCommandChars)
        : DEFAULT_MAX_COMMAND_CHARS;
    this.maxOutputChars =
      typeof options.maxOutputChars === "number" &&
      Number.isFinite(options.maxOutputChars) &&
      options.maxOutputChars > 0
        ? Math.floor(options.maxOutputChars)
        : DEFAULT_MAX_OUTPUT_CHARS;
  }

  /**
   * Chars currently buffered for an in-flight (possibly split) OSC sequence.
   * Exposed so tests can assert the bounded-memory invariant directly.
   */
  get pendingChars(): number {
    return this.oscBuffer.length;
  }

  getStats(): Osc133Stats {
    return {
      promptStartCount: this.promptStartCount,
      commandStartCount: this.commandStartCount,
      commandEndCount: this.commandEndCount,
      malformedCount: this.malformedCount,
      droppedSequences: this.droppedSequences,
      droppedOutputChars: this.droppedOutputChars,
    };
  }

  /** Drops all in-flight state (e.g. on terminal resize/clear). Counters stay. */
  reset(): void {
    this.mode = "ground";
    this.oscBuffer = "";
    this.csiLength = 0;
    this.inOutput = false;
    this.outputAccumulator = "";
    this.commandStartAt = undefined;
    this.pendingCommand = undefined;
  }

  push(chunk: string): Osc133Event[] {
    const events: Osc133Event[] = [];
    for (const ch of chunk) {
      this.step(ch, events);
    }
    this.flushOutput(events);
    return events;
  }

  private step(ch: string, events: Osc133Event[]): void {
    switch (this.mode) {
      case "ground": {
        if (ch === ESC) {
          this.mode = "esc";
          return;
        }
        if (this.inOutput) {
          this.accumulateOutput(ch);
        }
        return;
      }
      case "esc": {
        if (ch === ESC) {
          return; // ESC ESC — stay armed.
        }
        if (ch === "]") {
          this.mode = "osc";
          this.oscBuffer = "";
          return;
        }
        if (ch === "[") {
          this.mode = "csi";
          this.csiLength = 0;
          return;
        }
        // Two-character escape (e.g. ESC ( B charset): consume and continue.
        this.mode = "ground";
        return;
      }
      case "csi": {
        // CSI terminates on a final byte in @..~; other bytes are params.
        const code = ch.charCodeAt(0);
        if (code >= 0x40 && code <= 0x7e) {
          this.mode = "ground";
          return;
        }
        this.csiLength += 1;
        if (this.csiLength > this.maxOscChars) {
          this.malformedCount += 1;
          this.mode = "ground";
        }
        return;
      }
      case "osc": {
        if (ch === BEL) {
          this.finalizeOsc(events);
          return;
        }
        if (ch === ESC) {
          this.mode = "oscEsc";
          return;
        }
        if (this.oscBuffer.length >= this.maxOscChars) {
          this.droppedSequences += 1;
          this.mode = "discardOsc";
          return;
        }
        this.oscBuffer += ch;
        return;
      }
      case "oscEsc": {
        if (ch === "\\") {
          // ESC \ is the string terminator (ST).
          this.finalizeOsc(events);
          return;
        }
        if (ch === ESC) {
          return; // Stay armed waiting for the ST.
        }
        // ESC not followed by \ inside an OSC: malformed sequence.
        this.malformedCount += 1;
        this.oscBuffer = "";
        this.mode = "ground";
        return;
      }
      case "discardOsc": {
        // Oversized/garbage sequence: consume until a terminator, bounded memory.
        if (ch === BEL) {
          this.mode = "ground";
          return;
        }
        if (ch === ESC) {
          this.mode = "oscEsc";
          return;
        }
        return;
      }
    }
  }

  private finalizeOsc(events: Osc133Event[]): void {
    this.mode = "ground";
    const payload = this.oscBuffer;
    this.oscBuffer = "";
    if (!payload.startsWith(OSC_PREFIX)) {
      // Unknown OSC (window title, cwd marker 7, etc.): skip gracefully.
      return;
    }
    const rest = payload.slice(OSC_PREFIX.length);
    const segments = rest.split(";");
    const marker = segments[0] ?? "";
    switch (marker) {
      case "A": {
        this.flushOutput(events);
        this.inOutput = false;
        this.commandStartAt = undefined;
        this.pendingCommand = undefined;
        this.promptStartCount += 1;
        events.push({ type: "prompt-start" });
        return;
      }
      case "B": {
        this.flushOutput(events);
        this.inOutput = false;
        this.commandStartAt = this.now();
        this.commandStartCount += 1;
        let command: string | undefined;
        for (const segment of segments.slice(1)) {
          if (segment.startsWith("cmd=")) {
            const value = segment.slice("cmd=".length);
            command =
              value.length > this.maxCommandChars
                ? value.slice(0, this.maxCommandChars)
                : value;
            break;
          }
        }
        this.pendingCommand = command;
        events.push({ type: "command-start", ...(command ? { command } : {}) });
        return;
      }
      case "C": {
        // Output start also implies a command started (implicit marker rule).
        if (this.commandStartAt === undefined) {
          this.commandStartAt = this.now();
          this.commandStartCount += 1;
          this.pendingCommand = undefined;
        }
        this.flushOutput(events);
        this.inOutput = true;
        this.outputAccumulator = "";
        events.push({ type: "output-start" });
        return;
      }
      case "D": {
        // Strict decimal field: only a fully-decimal (optionally signed)
        // exit code is accepted; garbage like "1junk" is treated as absent
        // and falls back to the documented default (0).
        const rawExit = (segments[1] ?? "").trim();
        const parsed = /^-?\d+$/.test(rawExit) ? Number.parseInt(rawExit, 10) : Number.NaN;
        const exitCode = Number.isSafeInteger(parsed) ? parsed : 0;
        const durationMs =
          this.commandStartAt !== undefined
            ? Math.max(0, this.now() - this.commandStartAt)
            : undefined;
        this.flushOutput(events);
        this.inOutput = false;
        this.commandStartAt = undefined;
        this.pendingCommand = undefined;
        this.commandEndCount += 1;
        events.push({
          type: "command-end",
          exitCode,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        return;
      }
      default: {
        // `133;P` (prompt continuation) and friends: recognized prefix,
        // unsupported marker — skip without corrupting the region state.
        this.malformedCount += 1;
        return;
      }
    }
  }

  private accumulateOutput(ch: string): void {
    if (this.outputAccumulator.length >= this.maxOutputChars) {
      this.droppedOutputChars += 1;
      return;
    }
    this.outputAccumulator += ch;
  }

  private flushOutput(events: Osc133Event[]): void {
    if (!this.inOutput) {
      this.outputAccumulator = "";
      return;
    }
    if (this.outputAccumulator.length > 0) {
      events.push({ type: "output", text: this.outputAccumulator });
    }
    this.outputAccumulator = "";
  }
}
