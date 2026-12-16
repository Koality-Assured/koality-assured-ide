import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_KILL_GRACE_TIMEOUT_MS = 2000;

export const ESSENTIAL_OS_ENV_KEYS: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "COMSPEC",
  "WINDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "SHELL",
  "USER",
  "USERNAME",
  "LOGNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HARNESS_STATE_DB",
];

export const AMBIENT_SECRET_ENV_KEYS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "HF_TOKEN",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
];

const WINDOWS_DEFAULT_PATHEXT = [".exe", ".com", ".bat", ".cmd"] as const;

function hasRelativeSegment(target: string): boolean {
  const segments = target.split(/[\\/]+/);
  return segments.some((segment) => segment === "." || segment === "..");
}

function isRegularExecutableFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getWindowsPathExtensions(): readonly string[] {
  const raw = process.env.PATHEXT;
  if (!raw) {
    return WINDOWS_DEFAULT_PATHEXT;
  }
  const exts = raw
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.length > 0 && ext.startsWith("."));
  return exts.length > 0 ? exts : WINDOWS_DEFAULT_PATHEXT;
}

export function resolveSafeBinaryPath(
  binaryNameOrPath: string,
  pathEnv?: string,
): string {
  if (typeof binaryNameOrPath !== "string") {
    throw new Error("Binary name or path must be a string");
  }
  if (binaryNameOrPath.length === 0 || binaryNameOrPath.trim() !== binaryNameOrPath) {
    throw new Error("Binary name or path must be non-empty without surrounding whitespace");
  }
  if (binaryNameOrPath.includes("\0")) {
    throw new Error("Binary name or path contains a null byte");
  }
  if (hasRelativeSegment(binaryNameOrPath)) {
    throw new Error(
      `Relative path segments are not allowed in binary path: ${binaryNameOrPath}`,
    );
  }

  const containsSeparator =
    binaryNameOrPath.includes("/") || binaryNameOrPath.includes("\\");

  if (path.isAbsolute(binaryNameOrPath)) {
    const normalized = path.normalize(binaryNameOrPath);
    if (!isRegularExecutableFile(normalized)) {
      throw new Error(
        `Resolved binary path does not exist or is not an executable file: ${normalized}`,
      );
    }
    return normalized;
  }

  if (containsSeparator) {
    throw new Error(
      `Relative binary path is not allowed (CWE-426): ${binaryNameOrPath}`,
    );
  }

  const effectivePath =
    pathEnv ?? process.env.PATH ?? process.env.Path ?? "";
  const pathDirs = effectivePath.split(path.delimiter);
  const candidates =
    process.platform === "win32" && path.extname(binaryNameOrPath) === ""
      ? [
          binaryNameOrPath,
          ...getWindowsPathExtensions().map((ext) => `${binaryNameOrPath}${ext}`),
        ]
      : [binaryNameOrPath];

  for (const rawDir of pathDirs) {
    const dir = rawDir.trim();
    if (dir.length === 0 || !path.isAbsolute(dir) || hasRelativeSegment(dir)) {
      continue;
    }
    for (const candidateName of candidates) {
      const candidatePath = path.join(dir, candidateName);
      if (isRegularExecutableFile(candidatePath)) {
        return path.normalize(candidatePath);
      }
    }
  }

  throw new Error(
    `Executable not found in trusted PATH directories: ${binaryNameOrPath}`,
  );
}

function readProcessEnvCaseAware(
  sourceEnv: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  const direct = sourceEnv[key];
  if (typeof direct === "string") {
    return direct;
  }
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(sourceEnv)) {
      if (k.toLowerCase() === lower && typeof v === "string") {
        return v;
      }
    }
  }
  return undefined;
}

function setEnvCaseAware(
  target: Record<string, string>,
  key: string,
  value: string,
): void {
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(target)) {
      if (existing.toLowerCase() === lower && existing !== key) {
        delete target[existing];
      }
    }
  }
  target[key] = value;
}

function deleteEnvCaseAware(
  target: Record<string, string>,
  key: string,
): void {
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(target)) {
      if (existing.toLowerCase() === lower) {
        delete target[existing];
      }
    }
    return;
  }
  delete target[key];
}

export function buildScrubbedEnv(
  extraEnv?: Readonly<Record<string, string | undefined>>,
  allowedEnvKeys: readonly string[] = [],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const allowSet = new Set(
    process.platform === "win32"
      ? allowedEnvKeys.map((k) => k.toLowerCase())
      : allowedEnvKeys,
  );
  const secretSet = new Set(
    process.platform === "win32"
      ? AMBIENT_SECRET_ENV_KEYS.map((k) => k.toLowerCase())
      : AMBIENT_SECRET_ENV_KEYS,
  );

  const result: Record<string, string> = {};

  for (const key of ESSENTIAL_OS_ENV_KEYS) {
    const normalized = process.platform === "win32" ? key.toLowerCase() : key;
    if (secretSet.has(normalized) && !allowSet.has(normalized)) {
      continue;
    }
    const value = readProcessEnvCaseAware(sourceEnv, key);
    if (typeof value === "string") {
      setEnvCaseAware(result, key, value);
    }
  }

  for (const key of allowedEnvKeys) {
    const value = readProcessEnvCaseAware(sourceEnv, key);
    if (typeof value === "string") {
      setEnvCaseAware(result, key, value);
    }
  }

  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === undefined) {
        deleteEnvCaseAware(result, key);
      } else {
        setEnvCaseAware(result, key, value);
      }
    }
  }

  if (process.platform === "win32") {
    setEnvCaseAware(result, "NoDefaultCurrentDirectoryInExePath", "1");
  }

  return result;
}

export type KillableChildProcess = Pick<
  ChildProcess,
  "pid" | "exitCode" | "signalCode" | "kill" | "once" | "off"
>;

function isProcessExited(child: KillableChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function sendPosixSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ESRCH") {
      try {
        process.kill(pid, signal);
      } catch (innerErr) {
        if (!isErrnoException(innerErr) || innerErr.code !== "ESRCH") {
          throw innerErr;
        }
      }
      return;
    }
    throw err;
  }
}

export async function killProcessTree(
  child: KillableChildProcess,
  graceTimeoutMs = DEFAULT_KILL_GRACE_TIMEOUT_MS,
): Promise<void> {
  const { pid } = child;
  if (pid === undefined) {
    return;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid child process PID: ${String(pid)}`);
  }
  if (isProcessExited(child)) {
    return;
  }

  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        shell: false,
        windowsHide: true,
      });
    } catch {
      if (!isProcessExited(child)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have exited concurrently.
        }
      }
    }
    return;
  }

  sendPosixSignal(pid, "SIGTERM");
  if (isProcessExited(child)) {
    return;
  }

  const effectiveGraceMs = Math.max(0, graceTimeoutMs);
  await new Promise<void>((resolve) => {
    let settled = false;

    const cleanup = (timerHandle?: ReturnType<typeof setTimeout>): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timerHandle !== undefined) {
        clearTimeout(timerHandle);
      }
      child.off("exit", onExit);
      resolve();
    };

    const onExit = (): void => {
      cleanup(timer);
    };

    child.once("exit", onExit);
    if (isProcessExited(child)) {
      cleanup();
      return;
    }

    const timer = setTimeout(() => {
      if (!isProcessExited(child)) {
        try {
          sendPosixSignal(pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may have exited concurrently.
          }
        }
      }
      cleanup(timer);
    }, effectiveGraceMs);
    timer.unref?.();
  });
}
