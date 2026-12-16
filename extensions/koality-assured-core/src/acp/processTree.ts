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

const WINDOWS_DEFAULT_PATHEXT = [".exe", ".com"] as const;
const WINDOWS_BATCH_SHIM_EXTENSIONS = new Set([".bat", ".cmd"]);

function isWindowsBatchShim(target: string): boolean {
  return WINDOWS_BATCH_SHIM_EXTENSIONS.has(path.extname(target).toLowerCase());
}

export function isUncPath(target: string): boolean {
  return /^[\\/]{2}/.test(target);
}

function hasRelativeSegment(target: string): boolean {
  const segments = target.split(/[\\/]+/);
  return segments.some((segment) => segment === "." || segment === "..");
}

function isRegularExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getWindowsPathExtensions(
  pathextEnv: string | undefined = process.env.PATHEXT,
): { safeExts: readonly string[]; batchExts: readonly string[] } {
  const raw = pathextEnv;
  const parsed = raw
    ? raw
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter((ext) => ext.length > 0 && ext.startsWith("."))
    : [...WINDOWS_DEFAULT_PATHEXT, ".bat", ".cmd"];

  const safeExts = parsed.filter((ext) => !WINDOWS_BATCH_SHIM_EXTENSIONS.has(ext));
  const batchExts = parsed.filter((ext) => WINDOWS_BATCH_SHIM_EXTENSIONS.has(ext));
  return {
    safeExts: safeExts.length > 0 ? safeExts : WINDOWS_DEFAULT_PATHEXT,
    batchExts: batchExts.length > 0 ? batchExts : [".bat", ".cmd"],
  };
}

export interface ResolveSafeBinaryOptions {
  readonly platform?: NodeJS.Platform;
  readonly pathext?: string;
}

export function resolveSafeBinaryPath(
  binaryNameOrPath: string,
  pathEnv?: string,
  options?: ResolveSafeBinaryOptions,
): string {
  const platform = options?.platform ?? process.platform;

  if (typeof binaryNameOrPath !== "string") {
    throw new Error("Binary name or path must be a string");
  }
  if (binaryNameOrPath.length === 0 || binaryNameOrPath.trim() !== binaryNameOrPath) {
    throw new Error("Binary name or path must be non-empty without surrounding whitespace");
  }
  if (binaryNameOrPath.includes("\0")) {
    throw new Error("Binary name or path contains a null byte");
  }
  if (isUncPath(binaryNameOrPath)) {
    throw new Error(`Remote UNC binary paths are not allowed: ${binaryNameOrPath}`);
  }
  if (hasRelativeSegment(binaryNameOrPath)) {
    throw new Error(
      `Relative path segments are not allowed in binary path: ${binaryNameOrPath}`,
    );
  }
  if (isWindowsBatchShim(binaryNameOrPath)) {
    throw new Error(
      `Windows batch shims (.cmd/.bat) cannot be executed safely without a shell: ${binaryNameOrPath}. Configure the underlying .exe executable instead.`,
    );
  }

  const containsSeparator =
    binaryNameOrPath.includes("/") || binaryNameOrPath.includes("\\");

  if (path.isAbsolute(binaryNameOrPath)) {
    const normalized = path.normalize(binaryNameOrPath);
    if (!isRegularExecutableFile(normalized, platform)) {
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
  const { safeExts, batchExts } = getWindowsPathExtensions(options?.pathext);
  const isWinExtensionless =
    platform === "win32" && path.extname(binaryNameOrPath) === "";
  const candidates = isWinExtensionless
    ? [
        binaryNameOrPath,
        ...safeExts.map((ext) => `${binaryNameOrPath}${ext}`),
      ]
    : [binaryNameOrPath];

  let rejectedBatchShim: string | undefined;

  for (const rawDir of pathDirs) {
    const dir = rawDir.trim();
    if (
      dir.length === 0 ||
      isUncPath(dir) ||
      !path.isAbsolute(dir) ||
      hasRelativeSegment(dir)
    ) {
      continue;
    }
    for (const candidateName of candidates) {
      const candidatePath = path.join(dir, candidateName);
      if (isRegularExecutableFile(candidatePath, platform)) {
        return path.normalize(candidatePath);
      }
    }
    if (isWinExtensionless && rejectedBatchShim === undefined) {
      for (const batchExt of batchExts) {
        const batchCandidate = path.join(dir, `${binaryNameOrPath}${batchExt}`);
        if (isRegularExecutableFile(batchCandidate, platform)) {
          rejectedBatchShim = path.normalize(batchCandidate);
          break;
        }
      }
    }
  }

  if (rejectedBatchShim !== undefined) {
    throw new Error(
      `Windows batch shims (.cmd/.bat) cannot be executed safely without a shell: ${rejectedBatchShim}. Configure the underlying .exe executable instead.`,
    );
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

export function resolveTrustedWindowsTaskkillPath(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const systemRoot = readProcessEnvCaseAware(sourceEnv, "SystemRoot");
  if (
    typeof systemRoot !== "string" ||
    systemRoot.length === 0 ||
    systemRoot.trim() !== systemRoot ||
    systemRoot.includes("\0")
  ) {
    throw new Error("SystemRoot environment variable is missing or invalid");
  }
  if (isUncPath(systemRoot)) {
    throw new Error(`SystemRoot must not be a UNC path: ${systemRoot}`);
  }
  if (hasRelativeSegment(systemRoot)) {
    throw new Error(`SystemRoot must not contain relative segments: ${systemRoot}`);
  }
  if (!path.isAbsolute(systemRoot)) {
    throw new Error(`SystemRoot must be an absolute local directory: ${systemRoot}`);
  }
  if (
    (platform === "win32" || /^[A-Za-z]:/.test(systemRoot)) &&
    !/^[A-Za-z]:[\\/]/.test(systemRoot)
  ) {
    throw new Error(`SystemRoot must be a local drive absolute path: ${systemRoot}`);
  }

  const normalizedRoot = path.normalize(systemRoot);
  let rootStat;
  try {
    rootStat = statSync(normalizedRoot);
  } catch {
    throw new Error(`SystemRoot directory does not exist: ${normalizedRoot}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`SystemRoot is not a directory: ${normalizedRoot}`);
  }

  const taskkillPath = path.join(normalizedRoot, "System32", "taskkill.exe");
  let binStat;
  try {
    binStat = statSync(taskkillPath);
  } catch {
    throw new Error(`Trusted taskkill.exe not found at ${taskkillPath}`);
  }
  if (!binStat.isFile()) {
    throw new Error(`Trusted taskkill.exe is not a regular file: ${taskkillPath}`);
  }

  return taskkillPath;
}

export interface KillProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly execFileImpl?: (
    file: string,
    args: readonly string[],
    options: { shell: boolean; windowsHide: boolean; timeout: number },
  ) => Promise<unknown>;
}

export async function killProcessTree(
  child: KillableChildProcess,
  graceTimeoutMs = DEFAULT_KILL_GRACE_TIMEOUT_MS,
  options?: KillProcessTreeOptions,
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

  const platform = options?.platform ?? process.platform;

  if (platform === "win32") {
    const effectiveTimeoutMs =
      Number.isFinite(graceTimeoutMs) && graceTimeoutMs >= 0
        ? Math.max(1, Math.floor(graceTimeoutMs))
        : DEFAULT_KILL_GRACE_TIMEOUT_MS;
    const runExecFile =
      options?.execFileImpl ??
      ((file, args, execOpts) => execFileAsync(file, [...args], execOpts));
    try {
      const taskkillPath = resolveTrustedWindowsTaskkillPath(
        options?.env ?? process.env,
        platform,
      );
      await runExecFile(taskkillPath, ["/F", "/T", "/PID", String(pid)], {
        shell: false,
        windowsHide: true,
        timeout: effectiveTimeoutMs,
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
