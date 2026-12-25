/**
 * Slice 11: destructive-command / staged-command-safety guard for the chat
 * composer's stage-and-run UX.
 *
 * IMPORTANT: this is a UX convenience guard, NOT a security boundary. The
 * bridge/feed never auto-executes anything; the guard only decides whether the
 * composer's "Enter to run" shortcut may run an agent-proposed command through
 * the native shell integration.
 *
 * Classification semantics (fail-closed by design):
 *  - "safe": the guard POSITIVELY identified every command segment as a
 *    known-safe program (read-only/known-safe allowlist). Only this class
 *    auto-runs.
 *  - "destructive": a denylisted destructive program was identified.
 *  - "unclassified": anything the guard cannot positively identify (unknown
 *    programs, shell operators with unmodeled targets, dot-sourced scripts,
 *    unmodeled wrappers). These NEVER auto-run — they degrade to the
 *    manual/clipboard path with the reason surfaced.
 *
 * Matching rules (kept deliberately simple and testable):
 *  - Split on shell operators (`;`, `|`, `&&`, `||`, standalone `&`) outside
 *    quotes; EVERY segment must be positively safe.
 *  - Leading call/dot operators (`&`, `.`) resolve to the following token.
 *  - Strip leading environment assignments and privilege/interp wrappers
 *    (sudo, cmd /c, powershell -Command, bash -c, ...); wrapper script bodies
 *    are evaluated recursively.
 *  - Denylist matching is by basename, so `/bin/rm`,
 *    `C:\Windows\System32\cmd.exe` style invocations also match. The list
 *    covers the module's documented categories (POSIX, Windows cmd, PowerShell
 *    cmdlets incl. their common built-in aliases ri/rd/del/erase/rm).
 *  - Wildcard awareness: destructive verbs with glob wildcards, filesystem
 *    root targets, or recursive/force flags are always destructive.
 *  - `find ... -delete` and `git clean -f...` are destructive; plain `find`
 *    is unclassified (it can `-exec` anything).
 */

export type CommandSafetyClassification = "safe" | "destructive" | "unclassified";

export interface CommandSafetyVerdict {
  readonly classification: CommandSafetyClassification;
  /** true when the staged path must NOT auto-run (destructive OR unclassified). */
  readonly destructive: boolean;
  /** Human-readable reason when not positively safe; undefined when safe. */
  readonly reason?: string;
}

const DESTRUCTIVE_NAMES: ReadonlySet<string> = new Set([
  // POSIX / cross-platform
  "rm",
  "rmdir",
  "shred",
  "mkfs",
  "mkfs.ext2",
  "mkfs.ext3",
  "mkfs.ext4",
  "mkfs.xfs",
  "mkfs.vfat",
  "dd",
  "wipefs",
  // Windows cmd
  "del",
  "erase",
  "rd",
  "deltree",
  "format",
  "diskpart",
  "cipher",
  // PowerShell cmdlets + their documented built-in aliases
  // (Remove-Item aliases: del, erase, rd, ri, rm; Clear-Content alias: clc)
  "remove-item",
  "ri",
  "clear-content",
  "clc",
  "format-volume",
  "clear-disk",
  "initialize-disk",
  "remove-itemproperty",
]);

const SAFE_PROGRAMS: ReadonlySet<string> = new Set([
  // Read-only / informational
  "echo",
  "printf",
  "pwd",
  "ls",
  "dir",
  "cat",
  "type",
  "head",
  "tail",
  "wc",
  "grep",
  "findstr",
  "sort",
  "uniq",
  "which",
  "where",
  "whoami",
  "hostname",
  "date",
  "man",
  "help",
  "tree",
  "du",
  "df",
  "stat",
  "sleep",
  // PowerShell read-only cmdlets + common aliases
  "get-childitem",
  "gci",
  "get-content",
  "gc",
  "get-item",
  "get-location",
  "get-process",
  "gps",
  "get-service",
  "gsv",
  "test-path",
  "select-string",
  "sls",
  "select-object",
  "where-object",
  "measure-object",
  "out-string",
  "write-output",
  "write-host",
  // Build/test conveniences (developer-owned projects; no security claim).
  // Interpreters (node/python/npx) are deliberately NOT here: they execute
  // arbitrary code and fall through the fail-closed unclassified path.
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "go",
  "tsc",
  "eslint",
  "jest",
  "vitest",
  "pytest",
  "make",
]);

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "remote",
  "fetch",
  "tag",
  "ls-files",
  "rev-parse",
]);

const SAFE_SCRIPT_RUNNER_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "test",
  "run",
  "start",
  "build",
  "lint",
  "typecheck",
  "ci",
]);

const INTERPRETER_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "cmd",
  "command",
  "exec",
  "nice",
  "nohup",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "bash",
  "sh",
  "zsh",
  "fish",
  "nu",
  "node",
  "npx",
  "python",
  "python3",
]);

const WRAPPER_FLAG_PREFIXES = new Set([
  "-c",
  "-command",
  "/c",
  "/k",
  "-e",
  "--exec",
  "-n",
]);

/** Wrapper flags whose next token is a script body to inspect recursively. */
const WRAPPER_SCRIPT_FLAGS = new Set(["-c", "-command", "/c", "/k", "-e", "--exec"]);

/** Simple whitespace tokenizer that treats quoted strings as single tokens. */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Splits a command line on shell operator boundaries outside quotes:
 * `;`, `|`, `&&`, `||`, and a standalone `&` (call operator / background).
 * Empty/whitespace-only segments are dropped. Every surviving segment must be
 * positively safe for the whole command to auto-run.
 */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|") {
      const doubled = command[i + 1] === ch;
      segments.push(current);
      current = "";
      if (doubled) {
        i += 1;
      }
      continue;
    }
    if (ch === "&") {
      const doubled = command[i + 1] === "&";
      segments.push(current);
      current = "";
      if (doubled) {
        i += 1;
      }
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

function basenameOf(token: string): string {
  const trimmed = token.replace(/["']$/, "");
  const winIndex = trimmed.lastIndexOf("\\");
  const posixIndex = trimmed.lastIndexOf("/");
  const base =
    winIndex >= posixIndex && winIndex >= 0
      ? trimmed.slice(winIndex + 1)
      : trimmed.slice(posixIndex + 1);
  // Windows executable suffixes are part of the same command name.
  return base.toLowerCase().replace(/\.(exe|com|bat|cmd)$/, "");
}

function isRootishTarget(token: string): boolean {
  const bare = token.replace(/["']/g, "");
  return (
    bare === "/" ||
    bare === "/*" ||
    bare === "~" ||
    bare === "~/*" ||
    bare === "./" ||
    bare === "../" ||
    /^[a-z]:[\\/]?\*?$/i.test(bare) ||
    /^[a-z]:[\\/](\*)?$/i.test(bare)
  );
}

function unclassified(reason: string): CommandSafetyVerdict {
  return { classification: "unclassified", destructive: true, reason };
}

function destructive(reason: string): CommandSafetyVerdict {
  return { classification: "destructive", destructive: true, reason };
}

function safe(): CommandSafetyVerdict {
  return { classification: "safe", destructive: false };
}

function evaluateSegment(tokens: string[]): CommandSafetyVerdict {
  if (tokens.length === 0) {
    return unclassified("empty command segment");
  }

  // Strip env assignments and wrappers to find the effective command.
  let index = 0;
  let wrappedScript: string | undefined;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    const base = basenameOf(token);
    if (INTERPRETER_WRAPPERS.has(base)) {
      index += 1;
      // Consume the wrapper's flags. A script-taking flag (-c, /c, -Command)
      // means the next token is a script body to inspect recursively; plain
      // privilege wrappers (sudo, exec, nice) fall through so the real
      // command is evaluated normally.
      while (index < tokens.length) {
        const next = tokens[index];
        if (WRAPPER_SCRIPT_FLAGS.has(next.toLowerCase())) {
          index += 1;
          if (index < tokens.length) {
            wrappedScript = tokens[index];
            index += 1;
          }
          break;
        }
        if (next.startsWith("-") || WRAPPER_FLAG_PREFIXES.has(next.toLowerCase())) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  // `sh -c 'rm -rf /'` style: inspect the wrapper's script body recursively.
  if (wrappedScript) {
    const inner = evaluateStagedCommand(wrappedScript);
    if (inner.classification === "destructive") {
      return destructive(`wrapped script: ${inner.reason}`);
    }
    if (inner.classification === "unclassified") {
      return unclassified(`wrapped script unclassifiable: ${inner.reason}`);
    }
    // Script body positively safe; if the wrapper carried no further command
    // (the common `-Command <cmdlet>` form), the segment is positively safe.
    if (index >= tokens.length) {
      return safe();
    }
  }

  const effective = tokens[index];
  if (!effective) {
    return unclassified("could not positively identify the effective program");
  }
  const effectiveBase = basenameOf(effective);
  const args = tokens.slice(index + 1);

  // find ... -delete is destructive; plain find can -exec anything.
  if (effectiveBase === "find") {
    if (args.some((token) => token === "-delete")) {
      return destructive("find -delete");
    }
    return unclassified("find with unmodeled actions (e.g. -exec)");
  }

  // git: only positively-known read-only subcommands are safe.
  if (effectiveBase === "git") {
    const subRaw = args[0];
    if (!subRaw || subRaw.startsWith("-")) {
      return unclassified(`git invocation not modeled: ${effectiveBase} ${subRaw ?? ""}`.trim());
    }
    const sub = basenameOf(subRaw);
    const subArgs = args.slice(1);
    if (sub === "clean") {
      const forced =
        subArgs.some((token) => /^-[a-zA-Z]*f/i.test(token)) ||
        subArgs.some((token) => token === "--force");
      if (forced) {
        return destructive("git clean -f");
      }
      return unclassified("git clean without an explicitly safe mode");
    }
    if (SAFE_GIT_SUBCOMMANDS.has(sub)) {
      return safe();
    }
    return unclassified(`git subcommand "${sub}" not on the safe allowlist`);
  }

  // npm/pnpm/yarn: only conventional non-mutating lifecycle subcommands.
  if (effectiveBase === "npm" || effectiveBase === "pnpm" || effectiveBase === "yarn") {
    const subRaw = args[0];
    if (!subRaw || subRaw.startsWith("-")) {
      return unclassified(`${effectiveBase} invocation not modeled`);
    }
    if (SAFE_SCRIPT_RUNNER_SUBCOMMANDS.has(subRaw.toLowerCase())) {
      return safe();
    }
    return unclassified(`${effectiveBase} subcommand "${subRaw}" not on the safe allowlist`);
  }

  // Destructive verbs invoked only with informational flags are harmless
  // (`rm --version`, `format /?`).
  const helpFlag = /^(--help|-h|-\?|\/\?|--version|-V|--usage)$/;
  if (args.length > 0 && args.every((token) => helpFlag.test(token))) {
    return safe();
  }

  if (DESTRUCTIVE_NAMES.has(effectiveBase)) {
    const hasRootTarget = args.some(isRootishTarget);
    const hasWildcard = args.some((token) => /[*?]/.test(token));
    const hasForceFlags = args.some((token) =>
      /^(-[a-zA-Z]*[rRf][a-zA-Z]*|--recursive|--force|\/s|\/q)$/i.test(token)
    );
    if (hasRootTarget || hasWildcard || hasForceFlags) {
      const what = hasRootTarget
        ? "filesystem-root/wildcard target"
        : hasWildcard
          ? "wildcard target"
          : "recursive/force flags";
      return destructive(`${effectiveBase} with ${what}`);
    }
    return destructive(`denylisted command "${effectiveBase}"`);
  }

  if (SAFE_PROGRAMS.has(effectiveBase)) {
    return safe();
  }

  // Fail CLOSED: unknown programs, unmodeled wrappers, operators with targets
  // the guard cannot positively identify never auto-run.
  return unclassified(`unmodeled program "${effectiveBase}"`);
}

/**
 * Classifies a full (possibly operator-chained) command line for the staged
 * run path. The invariant: auto-run ONLY when every segment is positively
 * "safe"; destructive and unclassified verdicts both block auto-run.
 */
export function evaluateStagedCommand(command: string): CommandSafetyVerdict {
  const segments = splitCommandSegments(command);
  if (segments.length === 0) {
    return unclassified("empty command");
  }
  let firstUnclassified: CommandSafetyVerdict | undefined;
  for (const segment of segments) {
    const verdict = evaluateSegment(tokenizeCommand(segment));
    if (verdict.classification === "destructive") {
      return verdict;
    }
    if (verdict.classification === "unclassified" && !firstUnclassified) {
      firstUnclassified = verdict;
    }
  }
  if (firstUnclassified) {
    return firstUnclassified;
  }
  return safe();
}

export function isDestructiveCommand(command: string): boolean {
  return evaluateStagedCommand(command).destructive;
}

/** Reason string for user-facing messages; undefined when positively safe. */
export function describeStagedCommandReason(command: string): string | undefined {
  return evaluateStagedCommand(command).reason;
}
