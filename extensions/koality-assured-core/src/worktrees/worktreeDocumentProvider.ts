import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { isUncPath } from "../acp/processTree.ts";
import {
  FileType,
  type Disposable,
  type Event,
  type EventEmitter,
  type FileChangeEvent,
  type FileStat,
  type FileSystemProvider,
  type UriLike,
  type VscodeApi,
} from "../vscodeApi.ts";

/**
 * Read-only virtual document provider for scheme `koality`, serving files
 * from isolated agent worktrees (`koality://worktree/{id}/{path}`) so the
 * IDE can hot-switch into agent output without ever changing the
 * developer's workspace folder or touching dirty buffers.
 *
 * Security invariants:
 * - Path containment on every access: `..` segments, drive-relative paths,
 *   UNC paths, and absolute escapes are rejected before any filesystem call.
 * - Symlink/junction awareness: every resolved path is validated against the
 *   physically resolved worktree root (realpath), mirroring ai-router's
 *   `_physical` / `_is_within` discipline.
 * - Bounded reads: files above `maxFileBytes` are truncated with a clear
 *   placeholder; `rejectFilesOverBytes` hard-rejects instead when set.
 * - No shell invocation: all reads go through node:fs promises.
 */

export const VIRTUAL_WORKTREE_SCHEME = "koality";
export const DEFAULT_WORKTREE_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_ROOT_LISTING_ENTRIES = 50;

export type WorktreeDocumentErrorCode =
  | "invalid-uri"
  | "traversal"
  | "symlink-escape"
  | "unknown-worktree"
  | "too-large"
  | "read-only"
  | "unsupported-entry";

export class WorktreeDocumentAccessError extends Error {
  readonly code: WorktreeDocumentErrorCode;

  constructor(code: WorktreeDocumentErrorCode, message: string) {
    super(message);
    this.name = "WorktreeDocumentAccessError";
    this.code = code;
  }
}

export interface WorktreeDocumentServiceOptions {
  /** Maps a worktree id (slug) to its on-disk root directory. */
  readonly resolveWorktreeRoot: (worktreeId: string) => string | undefined;
  /** Soft bound: larger files are truncated with a placeholder marker. */
  readonly maxFileBytes?: number;
  /** Hard bound: files above this size are rejected outright. */
  readonly rejectFilesOverBytes?: number;
}

export interface WorktreeFileAccess {
  readonly worktreeId: string;
  readonly root: string;
  readonly fsPath: string;
  readonly relativePath: string;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const DRIVE_QUALIFIED = /^[A-Za-z]:/;

function hasControlCharacters(segment: string): boolean {
  for (const ch of segment) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function buildWorktreeVirtualUriString(slug: string, relativePath: string): string {
  const encodedSlug = encodeURIComponent(slug.trim());
  const segments = relativePath
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    .map((segment) => encodeURIComponent(segment));
  return `${VIRTUAL_WORKTREE_SCHEME}://worktree/${encodedSlug}/${segments.join("/")}`;
}

export function parseWorktreeVirtualUri(uri: {
  readonly scheme?: string;
  readonly authority?: string;
  readonly path?: string;
}): { worktreeId: string; relativePath: string } {
  if (uri.scheme !== undefined && uri.scheme !== VIRTUAL_WORKTREE_SCHEME) {
    throw new WorktreeDocumentAccessError(
      "invalid-uri",
      `Unsupported scheme "${uri.scheme}" for worktree virtual documents.`,
    );
  }
  if (uri.authority !== undefined && uri.authority !== "worktree") {
    throw new WorktreeDocumentAccessError(
      "invalid-uri",
      `Unsupported authority "${uri.authority}" for worktree virtual documents.`,
    );
  }
  const rawPath = typeof uri.path === "string" ? uri.path : "";
  const trimmed = rawPath.replace(/^\/+/, "");
  const separatorIndex = trimmed.indexOf("/");
  const worktreeId = separatorIndex === -1 ? trimmed : trimmed.slice(0, separatorIndex);
  const relativePath = separatorIndex === -1 ? "" : trimmed.slice(separatorIndex + 1);
  if (worktreeId.trim().length === 0) {
    throw new WorktreeDocumentAccessError(
      "invalid-uri",
      "Worktree virtual document URIs must carry a worktree id: koality://worktree/{id}/{path}.",
    );
  }
  return { worktreeId, relativePath };
}

function requireSafeSegments(relativePath: string): string[] {
  const stripped = relativePath.replace(/^[/\\]+/, "");
  if (isUncPath(stripped) || DRIVE_QUALIFIED.test(stripped)) {
    throw new WorktreeDocumentAccessError(
      "traversal",
      `Path escapes the worktree boundary: "${relativePath}" (drive-relative and UNC paths are rejected).`,
    );
  }
  const segments: string[] = [];
  for (const rawSegment of stripped.split(/[\\/]+/)) {
    const segment = decodeSegment(rawSegment);
    if (segment === "." || segment.length === 0) {
      continue;
    }
    if (segment === "..") {
      throw new WorktreeDocumentAccessError(
        "traversal",
        `Path traversal is rejected in worktree virtual documents: "${relativePath}".`,
      );
    }
    if (segment.includes(":") || hasControlCharacters(segment)) {
      throw new WorktreeDocumentAccessError(
        "traversal",
        `Illegal path segment in worktree virtual document: "${segment}".`,
      );
    }
    segments.push(segment);
  }
  return segments;
}

function canonicalizeForContainment(targetPath: string): string {
  const stripped = targetPath.length > 1 ? targetPath.replace(/[\\/]+$/, "") : targetPath;
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isPhysicallyWithin(child: string, parent: string): boolean {
  const childKey = canonicalizeForContainment(child);
  const parentKey = canonicalizeForContainment(parent);
  if (childKey.length === 0 || parentKey.length === 0) {
    return false;
  }
  if (childKey === parentKey) {
    return true;
  }
  return childKey.startsWith(`${parentKey}${path.sep}`);
}

/**
 * Resolves a worktree-relative path to a concrete fs path under strict
 * containment: lexical escape checks first, then physical (realpath)
 * validation of the deepest existing ancestor so symlinked or junctioned
 * directories cannot leak content from outside the worktree.
 */
export function resolveWorktreeFilePath(root: string, relativePath: string): string {
  const trimmedRoot = root.trim();
  if (trimmedRoot.length === 0) {
    throw new WorktreeDocumentAccessError("unknown-worktree", "Worktree root is empty.");
  }
  if (isUncPath(trimmedRoot)) {
    throw new WorktreeDocumentAccessError(
      "traversal",
      "UNC worktree roots are not allowed for virtual documents.",
    );
  }

  const segments = requireSafeSegments(relativePath);
  const rootResolved = path.resolve(trimmedRoot);
  const candidate = segments.length > 0 ? path.resolve(rootResolved, ...segments) : rootResolved;

  const rootKey = canonicalizeForContainment(rootResolved);
  const candidateKey = canonicalizeForContainment(candidate);
  if (
    candidateKey !== rootKey &&
    !candidateKey.startsWith(`${rootKey}${path.sep}`)
  ) {
    throw new WorktreeDocumentAccessError(
      "traversal",
      `Resolved path "${candidate}" escapes the worktree root "${rootResolved}".`,
    );
  }

  let rootPhysical: string;
  try {
    rootPhysical = realpathSync(rootResolved);
  } catch {
    throw new WorktreeDocumentAccessError(
      "unknown-worktree",
      `Worktree root does not exist on disk: ${rootResolved}`,
    );
  }

  // Walk up to the deepest existing ancestor so partially created paths
  // still get validated against the physical root.
  let existing = candidate;
  for (;;) {
    if (existsSync(existing)) {
      break;
    }
    const parent = path.dirname(existing);
    if (parent === existing || canonicalizeForContainment(parent) === rootKey) {
      existing = rootResolved;
      break;
    }
    existing = parent;
  }

  let physical = candidate;
  try {
    physical = realpathSync(existing);
  } catch {
    // Fall through to the lexical containment guarantee above.
  }
  if (!isPhysicallyWithin(physical, rootPhysical)) {
    throw new WorktreeDocumentAccessError(
      "symlink-escape",
      `Symlink target "${physical}" escapes the worktree root "${rootPhysical}".`,
    );
  }
  if (existsSync(candidate)) {
    try {
      const candidatePhysical = realpathSync(candidate);
      if (!isPhysicallyWithin(candidatePhysical, rootPhysical)) {
        throw new WorktreeDocumentAccessError(
          "symlink-escape",
          `Symlink target "${candidatePhysical}" escapes the worktree root "${rootPhysical}".`,
        );
      }
    } catch (err) {
      if (err instanceof WorktreeDocumentAccessError) {
        throw err;
      }
      // Non-fatal: fall back to the ancestor validation above.
    }
  }
  return candidate;
}

export class WorktreeDocumentService implements FileSystemProvider {
  readonly onDidChangeFile: Event<FileChangeEvent[]>;

  private readonly vscode: VscodeApi;
  private readonly options: WorktreeDocumentServiceOptions;
  private readonly emitter: EventEmitter<FileChangeEvent[]>;
  private readonly maxFileBytes: number;

  constructor(vscode: VscodeApi, options: WorktreeDocumentServiceOptions) {
    this.vscode = vscode;
    this.options = options;
    this.emitter = new vscode.EventEmitter<FileChangeEvent[]>();
    this.onDidChangeFile = this.emitter.event;
    this.maxFileBytes =
      typeof options.maxFileBytes === "number" &&
      Number.isFinite(options.maxFileBytes) &&
      options.maxFileBytes > 0
        ? Math.floor(options.maxFileBytes)
        : DEFAULT_WORKTREE_MAX_FILE_BYTES;
  }

  /**
   * Registers the provider with the workbench when the workspace API is
   * available and trusted; returns undefined otherwise (graceful
   * degradation instead of a crash in untrusted workspaces).
   */
  register(): Disposable | undefined {
    const workspace = this.vscode.workspace;
    if (
      !workspace ||
      workspace.isTrusted !== true ||
      typeof workspace.registerFileSystemProvider !== "function"
    ) {
      return undefined;
    }
    return workspace.registerFileSystemProvider(VIRTUAL_WORKTREE_SCHEME, this, {
      isCaseSensitive: process.platform !== "win32",
      label: "Koality Worktree (read-only)",
    });
  }

  resolveAccess(worktreeId: string, relativePath: string): WorktreeFileAccess {
    const root = this.options.resolveWorktreeRoot(worktreeId.trim());
    if (typeof root !== "string" || root.trim().length === 0) {
      throw new WorktreeDocumentAccessError(
        "unknown-worktree",
        `Unknown worktree id "${worktreeId}". Refresh the Workspaces & Agent Claims drawer first.`,
      );
    }
    const fsPath = resolveWorktreeFilePath(root, relativePath);
    return { worktreeId, root, fsPath, relativePath };
  }

  async readFile(uri: UriLike): Promise<Uint8Array> {
    const parsed = parseWorktreeVirtualUri(uri);
    const access = this.resolveAccess(parsed.worktreeId, parsed.relativePath);

    if (
      typeof this.options.rejectFilesOverBytes === "number" &&
      this.options.rejectFilesOverBytes >= 0
    ) {
      const info = await stat(access.fsPath);
      if (info.size > this.options.rejectFilesOverBytes) {
        throw new WorktreeDocumentAccessError(
          "too-large",
          `File exceeds the virtual worktree read limit: ${access.fsPath} is ${info.size} bytes, limit is ${this.options.rejectFilesOverBytes} bytes.`,
        );
      }
    }

    const handle = await open(access.fsPath, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new WorktreeDocumentAccessError(
          "unsupported-entry",
          `Not a regular file: ${access.fsPath}`,
        );
      }
      const readBytes = Math.min(info.size, this.maxFileBytes);
      const buffer = Buffer.alloc(readBytes);
      if (readBytes > 0) {
        await handle.read(buffer, 0, readBytes, 0);
      }
      if (info.size > this.maxFileBytes) {
        const placeholder = Buffer.from(
          `\n...[virtual worktree document truncated at ${this.maxFileBytes} of ${info.size} bytes]`,
          "utf8",
        );
        return new Uint8Array(Buffer.concat([buffer, placeholder]));
      }
      return new Uint8Array(buffer);
    } finally {
      await handle.close();
    }
  }

  async stat(uri: UriLike): Promise<FileStat> {
    const parsed = parseWorktreeVirtualUri(uri);
    const access = this.resolveAccess(parsed.worktreeId, parsed.relativePath);
    const info = statSync(access.fsPath);
    return {
      type: info.isDirectory() ? FileType.Directory : FileType.File,
      ctime: info.ctimeMs,
      mtime: info.mtimeMs,
      size: info.size,
    };
  }

  async readDirectory(uri: UriLike): Promise<Array<[string, number]>> {
    const parsed = parseWorktreeVirtualUri(uri);
    const access = this.resolveAccess(parsed.worktreeId, parsed.relativePath);
    const entries = await readdir(access.fsPath, { withFileTypes: true });
    return entries.map((entry) => [
      entry.name,
      entry.isDirectory()
        ? FileType.Directory
        : entry.isSymbolicLink()
          ? FileType.SymbolicLink
          : FileType.File,
    ]);
  }

  watch(): Disposable {
    // Read-only snapshots: no filesystem events are emitted for virtual docs.
    return { dispose: () => undefined };
  }

  createDirectory(): void {
    throw new WorktreeDocumentAccessError(
      "read-only",
      "Worktree virtual documents are read-only.",
    );
  }

  writeFile(): void {
    throw new WorktreeDocumentAccessError(
      "read-only",
      "Worktree virtual documents are read-only; edit files inside the worktree itself.",
    );
  }

  delete(): void {
    throw new WorktreeDocumentAccessError(
      "read-only",
      "Worktree virtual documents are read-only.",
    );
  }

  rename(): void {
    throw new WorktreeDocumentAccessError(
      "read-only",
      "Worktree virtual documents are read-only.",
    );
  }

  copy(): void {
    throw new WorktreeDocumentAccessError(
      "read-only",
      "Worktree virtual documents are read-only.",
    );
  }

  /**
   * Lists readable top-level files of a worktree root (bounded, no shell)
   * for the open-file quick pick. Returns [] when the root is unusable.
   */
  listRootFiles(rootPath: string): readonly string[] {
    const trimmed = typeof rootPath === "string" ? rootPath.trim() : "";
    if (trimmed.length === 0 || isUncPath(trimmed)) {
      return [];
    }
    try {
      const resolved = resolveWorktreeFilePath(trimmed, "");
      return readdirSync(resolved, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort()
        .slice(0, MAX_ROOT_LISTING_ENTRIES);
    } catch {
      return [];
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
