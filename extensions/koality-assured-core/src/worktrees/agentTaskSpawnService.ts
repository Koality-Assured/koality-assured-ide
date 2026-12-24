import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { buildScrubbedEnv, isUncPath, resolveSafeBinaryPath } from "../acp/processTree.ts";

const execFileAsync = promisify(execFile);

const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;
const SLUG_PATTERN = /^[a-z0-9-]+$/;

export interface AgentTaskSpawnOptions {
  readonly workspaceRoot: string;
  readonly slug: string;
  readonly areas: readonly string[];
  readonly agent?: string;
  /** Delegates to `harness branch <slug> ... --json` when the CLI resolves. */
  readonly harnessBinaryPath?: string;
  readonly harnessArgsPrefix?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvKeys?: readonly string[];
  readonly pathEnv?: string;
  readonly timeoutMs?: number;
  /** Hardened local fallback binary when the harness CLI is absent. */
  readonly gitBinaryPath?: string;
  /**
   * The IDE verification path spawns agent worktrees even while the
   * developer has uncommitted changes: the worktree is created beside the
   * working tree and the developer's dirty buffers are never touched.
   */
  readonly allowDirty?: boolean;
}

export interface AgentTaskSpawnResult {
  readonly slug: string;
  readonly branch: string;
  readonly path: string;
  readonly areas: readonly string[];
  readonly agent: string;
  readonly createdAt: string;
  readonly mode: "harness-cli" | "local-fallback";
}

function nowIso(): string {
  return new Date().toISOString();
}

function defaultBranchName(slug: string): string {
  const today = new Date().toISOString().slice(0, 10);
  return `agent/${today}-${slug}`;
}

function canonicalKey(targetPath: string): string {
  const stripped = targetPath.length > 1 ? targetPath.replace(/[\\/]+$/, "") : targetPath;
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function isPhysicallyWithin(child: string, parent: string): boolean {
  const childKey = canonicalKey(child);
  const parentKey = canonicalKey(parent);
  if (childKey.length === 0 || parentKey.length === 0) {
    return false;
  }
  if (childKey === parentKey) {
    return true;
  }
  return childKey.startsWith(`${parentKey}${path.sep}`);
}

/**
 * Resolves the deepest existing ancestor of `target` to its physical
 * (realpath) location so junctions, symlinks, and `..` hops are detected
 * even when the final path does not exist yet.
 */
function deepestExistingPhysical(target: string): string {
  let current = target;
  for (;;) {
    if (existsSync(current)) {
      try {
        return realpathSync(current);
      } catch {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

interface CliClaimJson {
  readonly slug?: unknown;
  readonly branch?: unknown;
  readonly areas?: unknown;
  readonly agent?: unknown;
  readonly created_at?: unknown;
  readonly path?: unknown;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * Creates an isolated agent worktree under `scratch/worktrees/<slug>` with
 * an atomic claim manifest, following harness-cli `git.AddWorktree`
 * semantics. Prefers full delegation to `harness branch` when the CLI is
 * resolvable; otherwise falls back to a hardened, shell-less `git worktree
 * add` plus the same claim JSON shape.
 */
export async function spawnAgentTask(options: AgentTaskSpawnOptions): Promise<AgentTaskSpawnResult> {
  const workspaceRoot = options.workspaceRoot.trim();
  if (workspaceRoot.length === 0) {
    throw new Error("Workspace root must be a non-empty path");
  }
  if (isUncPath(workspaceRoot)) {
    throw new Error(`Remote UNC workspace paths are not allowed: ${workspaceRoot}`);
  }
  const slug = options.slug.trim();
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(`slug must be kebab-case [a-z0-9-], got '${slug}'`);
  }
  const areas = options.areas.map((area) => area.trim()).filter((area) => area.length > 0);
  if (areas.length === 0) {
    throw new Error("provide --areas (comma-separated top-level folders)");
  }
  const agent = options.agent?.trim() || "koality-ide";
  const allowDirty = options.allowDirty ?? true;
  const resolvedRoot = path.resolve(workspaceRoot);

  let harnessBin: string | undefined;
  try {
    harnessBin = resolveSafeBinaryPath(options.harnessBinaryPath ?? "harness", options.pathEnv);
  } catch {
    harnessBin = undefined;
  }

  if (harnessBin) {
    const args = [
      ...(options.harnessArgsPrefix ?? []),
      "branch",
      slug,
      "--areas",
      areas.join(","),
      "--agent",
      agent,
      "--json",
    ];
    if (allowDirty) {
      args.push("--allow-dirty");
    }
    try {
      const { stdout } = await execFileAsync(harnessBin, args, {
        cwd: resolvedRoot,
        env: buildScrubbedEnv(options.env, options.allowedEnvKeys),
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : 15_000,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout.trim()) as CliClaimJson;
      const claimPath = asString(parsed.path) || path.join(resolvedRoot, "scratch", "worktrees", slug);
      return {
        slug: asString(parsed.slug, slug),
        branch: asString(parsed.branch),
        path: claimPath,
        areas,
        agent: asString(parsed.agent, agent),
        createdAt: asString(parsed.created_at, nowIso()),
        mode: "harness-cli",
      };
    } catch (err) {
      // The CLI was present but refused (dirty tree without --allow-dirty,
      // overlapping claims, invalid areas): surface the refusal instead of
      // silently switching strategies.
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  // Hardened local fallback mirroring harness-cli AddWorktree.
  const gitBin = resolveSafeBinaryPath(options.gitBinaryPath ?? "git", options.pathEnv);
  const worktreesDir = path.join(resolvedRoot, "scratch", "worktrees");
  const targetPath = path.join(worktreesDir, slug);
  const claimFilePath = path.join(worktreesDir, `${slug}.claim.json`);

  // Physical containment hardening (fail closed, no partial writes): a
  // junction, symlink, or `..` hop under scratch/worktrees must never let
  // the fallback create worktrees or write claim manifests outside the
  // workspace root. Mirrors the virtual document provider's discipline
  // (lexical check + physical realpath of the deepest existing ancestor,
  // case-folded on Windows).
  let rootPhysical: string;
  try {
    rootPhysical = realpathSync(resolvedRoot);
  } catch {
    throw new Error(
      `Isolated worktree spawn aborted: workspace root "${resolvedRoot}" could not be physically resolved; refusing to create worktrees or write claim manifests.`,
    );
  }
  const ensureInsideWorkspaceRoot = (candidate: string, label: string): void => {
    const physical = deepestExistingPhysical(candidate);
    if (!isPhysicallyWithin(physical, rootPhysical)) {
      throw new Error(
        `Isolated worktree spawn aborted: ${label} resolves to "${physical}", outside the workspace root; refusing to create worktrees or write claim manifests.`,
      );
    }
  };
  ensureInsideWorkspaceRoot(worktreesDir, "the scratch/worktrees root");
  ensureInsideWorkspaceRoot(targetPath, `the worktree directory for slug '${slug}'`);
  ensureInsideWorkspaceRoot(claimFilePath, `the claim manifest for slug '${slug}'`);
  if (!isPhysicallyWithin(targetPath, worktreesDir)) {
    throw new Error(
      `Isolated worktree spawn aborted: the worktree directory for slug '${slug}' escapes scratch/worktrees; refusing to create worktrees or write claim manifests.`,
    );
  }

  if (existsSync(targetPath)) {
    throw new Error(`worktree directory already exists: ${targetPath}`);
  }

  const env = buildScrubbedEnv(options.env, options.allowedEnvKeys);
  const createdAt = nowIso();
  const branchName = defaultBranchName(slug);

  try {
    await mkdir(worktreesDir, { recursive: true });
    const relTarget = path.relative(resolvedRoot, targetPath);
    await execFileAsync(
      gitBin,
      ["worktree", "add", "-b", branchName, relTarget],
      {
        cwd: resolvedRoot,
        env,
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs && options.timeoutMs > 0 ? Math.floor(options.timeoutMs) : 15_000,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        encoding: "utf8",
      },
    );
    await writeFile(
      claimFilePath,
      `${JSON.stringify(
        {
          slug,
          branch: branchName,
          areas,
          agent,
          created_at: createdAt,
          path: targetPath,
          exists_on_disk: true,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    return {
      slug,
      branch: branchName,
      path: targetPath,
      areas,
      agent,
      createdAt,
      mode: "local-fallback",
    };
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export function isValidAgentTaskSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug.trim());
}

export function deriveAgentTaskSlugFromArea(area: string): string {
  const kebab = area
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return kebab.length > 0 && SLUG_PATTERN.test(kebab) ? kebab : "";
}

export function localTimestampSlug(): string {
  const iso = nowIso().replace(/[-:]/g, "").replace(/\..+$/, "").replace(/^\d{4}/, "");
  return `task-${iso}`;
}
