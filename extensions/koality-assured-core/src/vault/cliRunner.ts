import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  buildScrubbedEnv,
  isUncPath,
  resolveSafeBinaryPath,
} from "../acp/processTree.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_VAULT_CLI_TIMEOUT_MS = 15_000;
const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_DETAIL_CHARS = 400;

export type HarnessCliExitCode = number | string | null;

export type HarnessCliExecFileImpl = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env: Record<string, string>;
    shell: false;
    windowsHide: true;
    timeout: number;
    maxBuffer: number;
    encoding: "utf8";
    input?: string;
  },
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

/** Thrown when the harness CLI binary cannot be resolved to a trusted path. */
export class HarnessCliUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HarnessCliUnavailableError";
  }
}

/** Thrown when the harness CLI ran but failed or produced unusable output. */
export class HarnessCliError extends Error {
  readonly command: readonly string[];
  readonly exitCode: HarnessCliExitCode;
  readonly stderr: string;

  constructor(
    message: string,
    command: readonly string[],
    exitCode: HarnessCliExitCode = null,
    stderr = "",
  ) {
    super(message);
    this.name = "HarnessCliError";
    this.command = command;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * Renders CLI arguments for diagnostics without echoing secret-bearing values
 * (for example the value that follows `--api-key`).
 */
export function describeCliArgs(args: readonly string[]): string {
  const parts: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      parts.push("[redacted]");
      redactNext = false;
      continue;
    }
    if (arg === "--api-key") {
      parts.push(arg);
      redactNext = true;
      continue;
    }
    parts.push(arg);
  }
  return parts.join(" ");
}

function asBoundedText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  return "";
}

function boundedDetail(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > MAX_DETAIL_CHARS
    ? `${trimmed.slice(0, MAX_DETAIL_CHARS)}...[truncated]`
    : trimmed;
}

export interface HarnessCliRunnerOptions {
  readonly binaryPath: string;
  readonly argsPrefix?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvKeys?: readonly string[];
  readonly pathEnv?: string;
  readonly timeoutMs?: number;
  readonly execFileImpl?: HarnessCliExecFileImpl;
}

export interface HarnessCliRunOptions {
  /** Passed to the child process stdin (never argv) for stdin-based CLI contracts. */
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

export interface HarnessCliRunResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface HarnessCliRunnerLike {
  resolveBinaryPath(): string;
  run(args: readonly string[], options?: HarnessCliRunOptions): Promise<HarnessCliRunResult>;
  runJson(args: readonly string[], options?: HarnessCliRunOptions): Promise<unknown>;
}

/**
 * Hardened child-process runner for vault CLI interactions. Reuses the
 * CWE-426 binary resolution and scrubbed environment builder so every vault
 * CLI invocation matches the ACP host spawn guarantees: absolute binary
 * resolution, `shell: false`, allowlisted environment, bounded buffers.
 */
export class HarnessCliRunner implements HarnessCliRunnerLike {
  private readonly binaryPath: string;
  private readonly argsPrefix: readonly string[];
  private readonly cwd?: string;
  private readonly env?: Readonly<Record<string, string | undefined>>;
  private readonly allowedEnvKeys: readonly string[];
  private readonly pathEnv?: string;
  private readonly timeoutMs: number;
  private readonly execFileImpl?: HarnessCliExecFileImpl;

  constructor(options: HarnessCliRunnerOptions) {
    this.binaryPath = options.binaryPath;
    this.argsPrefix = [...(options.argsPrefix ?? [])];
    this.cwd = options.cwd;
    this.env = options.env;
    this.allowedEnvKeys = [...(options.allowedEnvKeys ?? [])];
    this.pathEnv = options.pathEnv;
    this.timeoutMs =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_VAULT_CLI_TIMEOUT_MS;
    this.execFileImpl = options.execFileImpl;
  }

  resolveBinaryPath(): string {
    try {
      return resolveSafeBinaryPath(this.binaryPath, this.pathEnv);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new HarnessCliUnavailableError(
        `Harness CLI binary is unavailable: ${detail}`,
      );
    }
  }

  async run(
    args: readonly string[],
    options?: HarnessCliRunOptions,
  ): Promise<HarnessCliRunResult> {
    if (typeof this.cwd === "string" && isUncPath(this.cwd.trim())) {
      throw new HarnessCliError(
        `Remote UNC cwd paths are not allowed: ${this.cwd}`,
        args,
      );
    }
    const resolvedBinary =
      this.execFileImpl ? this.binaryPath : this.resolveBinaryPath();
    const scrubbedEnv = buildScrubbedEnv(this.env, this.allowedEnvKeys);
    const fullArgs = [...this.argsPrefix, ...args];
    const timeoutMs =
      typeof options?.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : this.timeoutMs;

    let stdoutText = "";
    let stderrText = "";
    try {
      const result = await (this.execFileImpl ?? ((file, fileArgs, execOpts) =>
        execFileAsync(file, [...fileArgs], execOpts) as unknown as Promise<{
          stdout: string | Buffer;
          stderr: string | Buffer;
        }>))(resolvedBinary, fullArgs, {
        cwd: this.cwd,
        env: scrubbedEnv,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        encoding: "utf8",
        ...(typeof options?.stdin === "string" ? { input: options.stdin } : {}),
      });
      stdoutText = asBoundedText(result.stdout);
      stderrText = asBoundedText(result.stderr);
    } catch (err) {
      const execErr = err as {
        code?: number | string;
        stderr?: string | Buffer;
        message?: string;
      };
      const errStderr = asBoundedText(execErr.stderr);
      throw new HarnessCliError(
        `Harness CLI failed (${describeCliArgs(fullArgs)}): ${boundedDetail(
          errStderr || execErr.message || "CLI execution failed",
        )}`,
        fullArgs,
        execErr.code ?? null,
        errStderr,
      );
    }

    return { stdout: stdoutText, stderr: stderrText };
  }

  async runJson(
    args: readonly string[],
    options?: HarnessCliRunOptions,
  ): Promise<unknown> {
    const { stdout } = await this.run(args, options);
    const trimmed = stdout.trim();
    if (trimmed.length === 0) {
      throw new HarnessCliError(
        `Harness CLI returned empty output for (${describeCliArgs(args)})`,
        args,
      );
    }
    try {
      return JSON.parse(trimmed) as unknown;
    } catch (parseErr) {
      const detail = parseErr instanceof Error ? parseErr.message : String(parseErr);
      throw new HarnessCliError(
        `Invalid JSON from Harness CLI (${describeCliArgs(args)}): ${detail}`,
        args,
      );
    }
  }
}
