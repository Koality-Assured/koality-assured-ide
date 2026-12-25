/**
 * Slice 11: destructive-command denylist guard for the staged-command UX.
 *
 * IMPORTANT: this is a UX convenience guard for the chat composer's
 * stage-and-run flow, NOT a security boundary. The bridge/feed never
 * auto-executes anything; the guard only stops the composer's "Enter to run"
 * shortcut from silently running agent-proposed commands that look
 * destructive. Users can always run any command manually in a terminal.
 *
 * Matching rules (kept deliberately simple and testable):
 *  - Strip leading environment assignments (FOO=bar) and privilege/interp
 *    wrappers (sudo, doas, cmd /c, powershell -Command, bash -c, ...).
 *  - Match the effective command name against the denylist by basename, so
 *    `/bin/rm`, `C:\Windows\System32\cmd.exe` style invocations also match.
 *  - Wildcard awareness: a destructive-capable command whose arguments carry
 *    glob wildcards (`*`, `?`) targeting filesystem roots, or flags like
 *    `-rf`/`/s /q`, is always treated as destructive.
 *  - `find ... -delete` and `git clean -f...` count as destructive.
 */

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
  // PowerShell
  "remove-item",
  "ri",
  "clear-content",
  "clc",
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

export interface DestructiveCommandVerdict {
  readonly destructive: boolean;
  /** Human-readable reason when destructive; undefined otherwise. */
  readonly reason?: string;
}

export function evaluateDestructiveCommand(command: string): DestructiveCommandVerdict {
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) {
    return { destructive: false };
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
    const inner = evaluateDestructiveCommand(wrappedScript);
    if (inner.destructive) {
      return { destructive: true, reason: `wrapped script: ${inner.reason}` };
    }
  }

  const effective = tokens[index];
  if (!effective) {
    return { destructive: false };
  }
  const effectiveBase = basenameOf(effective);
  const args = tokens.slice(index + 1);

  // find ... -delete
  if (effectiveBase === "find") {
    if (args.some((token) => token === "-delete")) {
      return { destructive: true, reason: "find -delete" };
    }
  }

  // git clean -f...
  if (effectiveBase === "git") {
    const cleanIndex = tokens.findIndex((token) => token === "clean");
    if (cleanIndex >= 0) {
      const rest = tokens.slice(cleanIndex + 1);
      if (
        rest.some((token) => /^-[a-zA-Z]*f/i.test(token)) ||
        rest.some((token) => token === "--force")
      ) {
        return { destructive: true, reason: "git clean -f" };
      }
    }
  }

  // Destructive verbs invoked only with informational flags are harmless
  // (`rm --version`, `format /?`).
  const helpFlag = /^(--help|-h|-\?|\/\?|--version|-V|--usage)$/;
  if (args.length > 0 && args.every((token) => helpFlag.test(token))) {
    return { destructive: false };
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
      return { destructive: true, reason: `${effectiveBase} with ${what}` };
    }
    return { destructive: true, reason: `denylisted command "${effectiveBase}"` };
  }

  return { destructive: false };
}

export function isDestructiveCommand(command: string): boolean {
  return evaluateDestructiveCommand(command).destructive;
}

/** Reason string for user-facing messages; undefined when not destructive. */
export function describeDestructiveReason(command: string): string | undefined {
  return evaluateDestructiveCommand(command).reason;
}
