import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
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

const WINDOWS_SAFE_PATHEXT = [".exe", ".com"] as const;
const WINDOWS_SAFE_PATHEXT_SET = new Set<string>(WINDOWS_SAFE_PATHEXT);
const WINDOWS_BATCH_SHIM_EXTENSIONS = new Set([".bat", ".cmd"]);

function getPathModule(
  platform: NodeJS.Platform,
): typeof path.posix | typeof path.win32 {
  return platform === "win32" ? path.win32 : path.posix;
}

function isWindowsBatchShim(
  target: string,
  pathImpl: typeof path.posix | typeof path.win32,
  platform: NodeJS.Platform,
): boolean {
  const normalizedTarget =
    platform === "win32" ? target.replace(/\.+$/, "") : target;
  return WINDOWS_BATCH_SHIM_EXTENSIONS.has(
    pathImpl.extname(normalizedTarget).toLowerCase(),
  );
}

export function isUncPath(target: string): boolean {
  return /^[\\/]{2}/.test(target);
}

function hasRelativeSegment(target: string): boolean {
  const segments = target.split(/[\\/]+/);
  return segments.some((segment) => segment === "." || segment === "..");
}

function isDriveQualifiedWindowsAbsolute(target: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(target) && !target.slice(2).includes(":");
}

function isDriveRelativeWindowsPath(target: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(target);
}

function isDriveRootRelativeWindowsPath(target: string): boolean {
  return /^[\\/][^\\/]/.test(target) || target === "\\" || target === "/";
}

function isTrustedAbsoluteDir(
  dir: string,
  platform: NodeJS.Platform,
  pathImpl: typeof path.posix | typeof path.win32,
): boolean {
  if (dir.length === 0 || isUncPath(dir) || hasRelativeSegment(dir)) {
    return false;
  }
  if (platform === "win32") {
    return isDriveQualifiedWindowsAbsolute(dir);
  }
  return pathImpl.isAbsolute(dir);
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
    : [...WINDOWS_SAFE_PATHEXT, ".bat", ".cmd"];

  const safeExts: string[] = [];
  const batchExts: string[] = [];
  const seenSafe = new Set<string>();
  const seenBatch = new Set<string>();

  for (const ext of parsed) {
    if (WINDOWS_SAFE_PATHEXT_SET.has(ext) && !seenSafe.has(ext)) {
      seenSafe.add(ext);
      safeExts.push(ext);
    } else if (WINDOWS_BATCH_SHIM_EXTENSIONS.has(ext) && !seenBatch.has(ext)) {
      seenBatch.add(ext);
      batchExts.push(ext);
    }
  }

  return {
    safeExts: safeExts.length > 0 ? safeExts : WINDOWS_SAFE_PATHEXT,
    batchExts: batchExts.length > 0 ? batchExts : [".bat", ".cmd"],
  };
}

export interface ResolveSafeBinaryOptions {
  readonly platform?: NodeJS.Platform;
  readonly pathext?: string;
  readonly isExecutableFile?: (
    filePath: string,
    platform: NodeJS.Platform,
  ) => boolean;
}

export function resolveSafeBinaryPath(
  binaryNameOrPath: string,
  pathEnv?: string,
  options?: ResolveSafeBinaryOptions,
): string {
  const platform = options?.platform ?? process.platform;
  const pathImpl = getPathModule(platform);
  const checkExecutable = options?.isExecutableFile ?? isRegularExecutableFile;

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
  if (platform === "win32") {
    if (isDriveRootRelativeWindowsPath(binaryNameOrPath)) {
      throw new Error(
        `Relative or drive-root-relative binary path is not allowed (CWE-426): ${binaryNameOrPath}`,
      );
    }
    if (isDriveRelativeWindowsPath(binaryNameOrPath)) {
      throw new Error(
        `Relative (drive-relative) binary path is not allowed (CWE-426): ${binaryNameOrPath}`,
      );
    }
  }
  if (isWindowsBatchShim(binaryNameOrPath, pathImpl, platform)) {
    throw new Error(
      `Windows batch shims (.cmd/.bat) cannot be executed safely without a shell: ${binaryNameOrPath}. Configure the underlying .exe executable instead.`,
    );
  }
  if (
    platform === "win32" &&
    binaryNameOrPath.includes(":") &&
    !isDriveQualifiedWindowsAbsolute(binaryNameOrPath)
  ) {
    throw new Error(
      `Relative or malformed drive binary path is not allowed (CWE-426): ${binaryNameOrPath}`,
    );
  }

  const containsSeparator =
    binaryNameOrPath.includes("/") || binaryNameOrPath.includes("\\");
  const isExplicitAbsolute =
    platform === "win32"
      ? isDriveQualifiedWindowsAbsolute(binaryNameOrPath)
      : pathImpl.isAbsolute(binaryNameOrPath);

  if (isExplicitAbsolute) {
    const normalized = pathImpl.normalize(binaryNameOrPath);
    if (!checkExecutable(normalized, platform)) {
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
    pathEnv ??
    (platform === "win32"
      ? readProcessEnvCaseAware(process.env, "PATH")
      : process.env.PATH) ??
    "";
  const pathDirs = effectivePath.split(pathImpl.delimiter);
  const { safeExts, batchExts } = getWindowsPathExtensions(options?.pathext);
  const isWinExtensionless =
    platform === "win32" && pathImpl.extname(binaryNameOrPath) === "";
  const candidates = isWinExtensionless
    ? safeExts.map((ext) => `${binaryNameOrPath}${ext}`)
    : [binaryNameOrPath];

  let rejectedBatchShim: string | undefined;

  for (const rawDir of pathDirs) {
    const dir = rawDir.trim();
    if (!isTrustedAbsoluteDir(dir, platform, pathImpl)) {
      continue;
    }
    for (const candidateName of candidates) {
      const candidatePath = pathImpl.join(dir, candidateName);
      if (checkExecutable(candidatePath, platform)) {
        return pathImpl.normalize(candidatePath);
      }
    }
    if (isWinExtensionless && rejectedBatchShim === undefined) {
      for (const batchExt of batchExts) {
        const batchCandidate = pathImpl.join(dir, `${binaryNameOrPath}${batchExt}`);
        if (checkExecutable(batchCandidate, platform)) {
          rejectedBatchShim = pathImpl.normalize(batchCandidate);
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

/**
 * Merges vault-resolved secret entries into an already scrubbed environment.
 *
 * Injection is strictly additive: entries are applied on top of the allowlisted
 * base environment after ambient secret scrubbing, so vault-held tokens reach
 * child processes even though the same variable names are stripped from the
 * ambient process environment. Values must never be sourced from disk state.
 */
export function applyInjectedSecretEnv(
  base: Record<string, string>,
  injected: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result = { ...base };
  for (const [key, value] of Object.entries(injected)) {
    if (typeof value === "string" && value.length > 0) {
      setEnvCaseAware(result, key, value);
    } else {
      deleteEnvCaseAware(result, key);
    }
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

export interface TaskkillFsOps {
  readonly lstatSync: (targetPath: string) => {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
  };
  readonly realpathSync: (targetPath: string) => string;
}

const DEFAULT_TASKKILL_FS_OPS: TaskkillFsOps = {
  lstatSync,
  realpathSync,
};

function stripTrailingSeparators(
  target: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    if (/^[A-Za-z]:[\\/]$/.test(target)) {
      return target;
    }
    return target.replace(/[\\/]+$/, "");
  }
  if (target === "/") {
    return target;
  }
  return target.replace(/\/+$/, "");
}

function isDirectChildPath(
  parentReal: string,
  childReal: string,
  expectedName: string,
  platform: NodeJS.Platform,
  pathImpl: typeof path.posix | typeof path.win32,
): boolean {
  const expected = pathImpl.join(parentReal, expectedName);
  if (platform === "win32") {
    return childReal.toLowerCase() === expected.toLowerCase();
  }
  return childReal === expected;
}

export function resolveTrustedWindowsTaskkillPath(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fsOps: TaskkillFsOps = DEFAULT_TASKKILL_FS_OPS,
): string {
  const pathImpl = getPathModule(platform);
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
  if (platform === "win32" || /^[A-Za-z]:/.test(systemRoot)) {
    if (!isDriveQualifiedWindowsAbsolute(systemRoot)) {
      throw new Error(`SystemRoot must be a local drive absolute path: ${systemRoot}`);
    }
  } else if (!pathImpl.isAbsolute(systemRoot)) {
    throw new Error(`SystemRoot must be an absolute local directory: ${systemRoot}`);
  }

  const normalizedRoot = stripTrailingSeparators(
    pathImpl.normalize(systemRoot),
    platform,
  );
  let rootStat;
  try {
    rootStat = fsOps.lstatSync(normalizedRoot);
  } catch {
    throw new Error(`SystemRoot directory does not exist: ${normalizedRoot}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`SystemRoot must not be a symbolic link: ${normalizedRoot}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`SystemRoot is not a directory: ${normalizedRoot}`);
  }

  let realRoot: string;
  try {
    realRoot = stripTrailingSeparators(
      fsOps.realpathSync(normalizedRoot),
      platform,
    );
  } catch {
    throw new Error(`Failed to canonicalize SystemRoot: ${normalizedRoot}`);
  }
  if (isUncPath(realRoot)) {
    throw new Error(`SystemRoot resolved to a UNC path: ${realRoot}`);
  }

  const system32Path = pathImpl.join(normalizedRoot, "System32");
  let sys32Stat;
  try {
    sys32Stat = fsOps.lstatSync(system32Path);
  } catch {
    throw new Error(`Trusted System32 directory not found at ${system32Path}`);
  }
  if (sys32Stat.isSymbolicLink()) {
    throw new Error(
      `Trusted System32 directory must not be a symbolic link: ${system32Path}`,
    );
  }
  if (!sys32Stat.isDirectory()) {
    throw new Error(`Trusted System32 path is not a directory: ${system32Path}`);
  }

  let realSystem32: string;
  try {
    realSystem32 = stripTrailingSeparators(
      fsOps.realpathSync(system32Path),
      platform,
    );
  } catch {
    throw new Error(`Failed to canonicalize System32 directory: ${system32Path}`);
  }
  if (
    isUncPath(realSystem32) ||
    !isDirectChildPath(realRoot, realSystem32, "System32", platform, pathImpl)
  ) {
    throw new Error(
      `Trusted System32 directory escaped SystemRoot containment: ${realSystem32}`,
    );
  }

  const taskkillPath = pathImpl.join(system32Path, "taskkill.exe");
  let binStat;
  try {
    binStat = fsOps.lstatSync(taskkillPath);
  } catch {
    throw new Error(`Trusted taskkill.exe not found at ${taskkillPath}`);
  }
  if (binStat.isSymbolicLink()) {
    throw new Error(
      `Trusted taskkill.exe must not be a symbolic link: ${taskkillPath}`,
    );
  }
  if (!binStat.isFile()) {
    throw new Error(`Trusted taskkill.exe is not a regular file: ${taskkillPath}`);
  }

  let realTaskkill: string;
  try {
    realTaskkill = fsOps.realpathSync(taskkillPath);
  } catch {
    throw new Error(`Failed to canonicalize trusted taskkill.exe: ${taskkillPath}`);
  }
  if (
    isUncPath(realTaskkill) ||
    !isDirectChildPath(
      realSystem32,
      realTaskkill,
      "taskkill.exe",
      platform,
      pathImpl,
    )
  ) {
    throw new Error(
      `Trusted taskkill.exe escaped System32 containment: ${realTaskkill}`,
    );
  }

  return realTaskkill;
}

export interface KillProcessTreeOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly resolveTaskkillPathImpl?: (
    sourceEnv: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ) => string;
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
    const resolveTaskkill =
      options?.resolveTaskkillPathImpl ?? resolveTrustedWindowsTaskkillPath;
    const taskkillPath = resolveTaskkill(
      options?.env ?? process.env,
      platform,
    );
    const effectiveTimeoutMs =
      Number.isFinite(graceTimeoutMs) && graceTimeoutMs >= 0
        ? Math.max(1, Math.floor(graceTimeoutMs))
        : DEFAULT_KILL_GRACE_TIMEOUT_MS;
    const runExecFile =
      options?.execFileImpl ??
      ((file, args, execOpts) => execFileAsync(file, [...args], execOpts));
    try {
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
