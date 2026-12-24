/**
 * Lightweight incremental structure parser for streaming overlays.
 *
 * Purpose (Slice 9): suppress "flashing" diagnostics while an agent streams
 * incomplete code. A full tree-sitter incremental parse is off the table in
 * this slice (no native builds), so this module implements a small pure-TS
 * state machine that tracks bracket/paren/brace balance, string/comment
 * states, and line-boundary structure across incrementally appended chunks.
 *
 * Fidelity gap (binding documentation): this is NOT tree-sitter.
 * - No token-level or AST-level error recovery: the parser knows about
 *   round/square/curly brace pairs, line comments, block comments, and the
 *   three JS quote styles only. Language-specific
 *   constructs (JSX tags, XML, Python indentation blocks, regex literals,
 *   template-literal dollar-brace nesting) are approximated or ignored.
 * - "Stable boundary" is a line/statement-suffix heuristic: the stream ends
 *   at a line end, `}`, or `;` and all tracked depths are zero.
 * - Because the parse is line-oriented with per-language-independent rules,
 *   it may suppress diagnostics slightly longer than tree-sitter would
 *   (conservative direction: fewer false "error" flashes, occasionally later
 *   re-enablement). This is the accepted trade-off for a zero-dependency,
 *   zero-freeze implementation.
 *
 * The parser is incremental in the streaming sense: `push()` only scans the
 * newly appended characters, carrying the state machine across chunks, so the
 * total parse cost over a stream is O(total chars), never O(n^2) re-scans.
 */

export type StructureParserState =
  | "normal"
  | "line-comment"
  | "block-comment"
  | "single-quote"
  | "double-quote"
  | "template";

export interface StructureSnapshot {
  readonly totalChars: number;
  readonly braceDepth: number;
  readonly bracketDepth: number;
  readonly parenDepth: number;
  readonly inString: boolean;
  readonly inBlockComment: boolean;
  readonly inLineComment: boolean;
  readonly endsAtLineBoundary: boolean;
  /** All tracked depths are zero and no string/comment is open. */
  readonly balanced: boolean;
  /** balanced && the buffer ends at a stable statement/line boundary. */
  readonly stable: boolean;
}

const LINE_BOUNDARY_CHARS = new Set(["\n", "}", ";", ">"]);
/** Bound for the backwards scan used by endsAtLineBoundary. */
const TRAILING_SCAN_LIMIT = 64;

export class IncrementalStructureParser {
  private state: StructureParserState = "normal";
  private braceDepth = 0;
  private bracketDepth = 0;
  private parenDepth = 0;
  private totalChars = 0;

  /** Appends streamed text and advances the state machine over the new chars. */
  push(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    this.totalChars += chunk.length;
    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i];
      const next = i + 1 < chunk.length ? chunk[i + 1] : "";
      switch (this.state) {
        case "line-comment": {
          if (ch === "\n") {
            this.state = "normal";
          }
          break;
        }
        case "block-comment": {
          if (ch === "*" && next === "/") {
            this.state = "normal";
            i += 1;
          }
          break;
        }
        case "single-quote":
        case "double-quote": {
          if (ch === "\\") {
            i += 1;
            break;
          }
          if (ch === (this.state === "single-quote" ? "'" : '"')) {
            this.state = "normal";
            break;
          }
          if (ch === "\n") {
            // Prose heuristic: ordinary quotes do not span lines; an
            // unterminated quote at end-of-line is treated as normal text
            // (prevents streamed prose with apostrophes from wedging the
            // parser in "inString" forever).
            this.state = "normal";
          }
          break;
        }
        case "template": {
          if (ch === "\\") {
            i += 1;
            break;
          }
          if (ch === "`") {
            this.state = "normal";
          }
          break;
        }
        case "normal": {
          if (ch === "/" && next === "/") {
            this.state = "line-comment";
            i += 1;
            break;
          }
          if (ch === "/" && next === "*") {
            this.state = "block-comment";
            i += 1;
            break;
          }
          if (ch === "'") {
            this.state = "single-quote";
            break;
          }
          if (ch === '"') {
            this.state = "double-quote";
            break;
          }
          if (ch === "`") {
            this.state = "template";
            break;
          }
          if (ch === "{") {
            this.braceDepth += 1;
          } else if (ch === "}") {
            this.braceDepth = Math.max(0, this.braceDepth - 1);
          } else if (ch === "[") {
            this.bracketDepth += 1;
          } else if (ch === "]") {
            this.bracketDepth = Math.max(0, this.bracketDepth - 1);
          } else if (ch === "(") {
            this.parenDepth += 1;
          } else if (ch === ")") {
            this.parenDepth = Math.max(0, this.parenDepth - 1);
          }
          break;
        }
      }
    }
  }

  reset(): void {
    this.state = "normal";
    this.braceDepth = 0;
    this.bracketDepth = 0;
    this.parenDepth = 0;
    this.totalChars = 0;
  }

  snapshot(bufferTail: string): StructureSnapshot {
    const inString =
      this.state === "single-quote" || this.state === "double-quote" || this.state === "template";
    const inBlockComment = this.state === "block-comment";
    const inLineComment = this.state === "line-comment";
    const balanced =
      this.braceDepth === 0 &&
      this.bracketDepth === 0 &&
      this.parenDepth === 0 &&
      !inString &&
      !inBlockComment &&
      // A line comment only ends at a newline; while one is open the tail is
      // not a stable boundary even if the trailing characters look like one.
      !inLineComment;
    // Find the last non-whitespace char in the tail (bounded scan).
    let endsAtLineBoundary = false;
    const limit = Math.min(bufferTail.length, TRAILING_SCAN_LIMIT);
    for (let i = bufferTail.length - 1; i >= bufferTail.length - limit; i -= 1) {
      const ch = bufferTail[i];
      if (ch === " " || ch === "\t" || ch === "\r") {
        continue;
      }
      endsAtLineBoundary = LINE_BOUNDARY_CHARS.has(ch);
      break;
    }
    return {
      totalChars: this.totalChars,
      braceDepth: this.braceDepth,
      bracketDepth: this.bracketDepth,
      parenDepth: this.parenDepth,
      inString,
      inBlockComment,
      inLineComment,
      endsAtLineBoundary,
      balanced,
      stable: balanced && endsAtLineBoundary,
    };
  }
}

/**
 * Error-boundary suppression gate: while a turn is streaming, error
 * diagnostics derived from the overlay are suppressed except at stable
 * boundaries (statement/line ends with balanced structure). Once streaming
 * has ended, diagnostics flow normally.
 */
export function shouldSuppressDiagnostics(
  streaming: boolean,
  snapshot: StructureSnapshot,
): boolean {
  return streaming && !snapshot.stable;
}
