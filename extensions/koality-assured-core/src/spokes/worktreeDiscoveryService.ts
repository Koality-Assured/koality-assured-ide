import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { buildScrubbedEnv, isUncPath, resolveSafeBinaryPath } from "../acp/processTree.ts";
import { DEFAULT_SPOKE_CLI_TIMEOUT_MS } from "./spokeManagerService.ts";
import type {
  AreaClaim,
  ClaimInspectEntry,
  ClaimInspectReport,
  WorktreeDiscoveryResult,
  WorktreeEntry,
} from "./spokeTypes.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_STALE_THRESHOLD_HOURS = 24;
const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_CLAIM_FILE_BYTES = 256 * 1024;
const MAX_AREAS_PER_CLAIM = 64;
const MAX_AREA_LENGTH = 512;
const AREA_TRUNCATION_MARKER = "...[truncated]";

export interface WorktreeDiscoveryServiceOptions {
  readonly gitBinaryPath?: string;
  readonly harnessBinaryPath?: string;
  readonly harnessArgsPrefix?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvKeys?: readonly string[];
  readonly pathEnv?: string;
  readonly timeoutMs?: number;
  readonly staleThresholdHours?: number;
}

interface ParsedGitWorktree {
  readonly path: string;
  readonly branch: string;
  readonly head?: string;
  readonly detached: boolean;
  readonly bare: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stripBranchRefPrefix(branch: string): string {
  return branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch;
}

function truncateArea(area: string): string {
  if (area.length <= MAX_AREA_LENGTH) {
    return area;
  }
  return `${area.slice(0, MAX_AREA_LENGTH - AREA_TRUNCATION_MARKER.length)}${AREA_TRUNCATION_MARKER}`;
}

/**
 * Reads a claim source with the shared size cap. The stat-then-read
 * sequence has a benign race: a file that grows between stat and read is
 * still caught by the post-read size re-check below, so no unbounded
 * content is ever parsed.
 */
async function readBoundedClaimJson(
  filePath: string,
  label: string,
  warnings: string[],
): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (info.size > MAX_CLAIM_FILE_BYTES) {
      warnings.push(
        `Oversized ${label} (${info.size} bytes exceeds the ${MAX_CLAIM_FILE_BYTES} byte limit); skipped.`,
      );
      return undefined;
    }
    const text = await readFile(filePath, "utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_CLAIM_FILE_BYTES) {
      warnings.push(
        `Oversized ${label} (grew between stat and read beyond the ${MAX_CLAIM_FILE_BYTES} byte limit); skipped.`,
      );
      return undefined;
    }
    return text;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Corrupted ${label}: ${msg}`);
    return undefined;
  }
}

function parseAreasField(raw: Record<string, unknown>): readonly string[] {
  let areas: string[];
  if (Array.isArray(raw.areas)) {
    areas = raw.areas
      .filter((item): item is string => typeof item === "string")
      .map((item) => truncateArea(item.trim()))
      .filter((item) => item.length > 0);
  } else if (typeof raw.areas === "string" && raw.areas.trim().length > 0) {
    areas = raw.areas
      .split(",")
      .map((item) => truncateArea(item.trim()))
      .filter((item) => item.length > 0);
  } else if (typeof raw.area === "string" && raw.area.trim().length > 0) {
    areas = [truncateArea(raw.area.trim())];
  } else {
    return [];
  }
  // Cap the number of areas per claim; oversized claims ignore the rest.
  return areas.slice(0, MAX_AREAS_PER_CLAIM);
}

function canonicalizeForCompare(targetPath: string): string {
  const trimmed = targetPath.trim();
  if (trimmed.length === 0 || isUncPath(trimmed)) {
    return trimmed.toLowerCase();
  }
  let resolved = path.resolve(trimmed);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Keep path.resolve result if path does not exist on disk.
  }
  const stripped =
    resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function formatClaimDuration(seconds: number): string {
  if (seconds < 60) {
    return `${Math.floor(seconds)}s`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)}m`;
  }
  const hours = Math.floor(seconds / 3600);
  if (hours < 24) {
    const mins = Math.floor((seconds % 3600) / 60);
    return `${hours}h${mins}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days}d${remHours}h`;
}

export function parseGitWorktreePorcelain(output: string): readonly ParsedGitWorktree[] {
  const normalized = output.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return [];
  }

  const stanzas = normalized.split(/\n{2,}/);
  const worktrees: ParsedGitWorktree[] = [];

  for (const stanza of stanzas) {
    const lines = stanza.split("\n");
    let wtPath = "";
    let branch = "";
    let head: string | undefined;
    let detached = false;
    let bare = false;

    for (const line of lines) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        branch = stripBranchRefPrefix(line.slice("branch ".length).trim());
      } else if (line === "detached") {
        detached = true;
      } else if (line === "bare") {
        bare = true;
      }
    }

    if (wtPath.length === 0) {
      continue;
    }

    const effectiveBranch =
      branch.length > 0
        ? branch
        : bare
          ? "(bare)"
          : detached
            ? "(detached)"
            : "HEAD";

    worktrees.push({
      path: path.normalize(wtPath),
      branch: effectiveBranch,
      ...(head ? { head } : {}),
      detached,
      bare,
    });
  }

  return worktrees;
}

function mapClaimEntry(
  raw: Record<string, unknown>,
  fallbackSlug: string,
  fallbackRoot: string,
  staleThresholdHours: number,
): ClaimInspectEntry {
  const slug = asString(raw.slug, fallbackSlug);
  const branch = stripBranchRefPrefix(asString(raw.branch));
  const areas = parseAreasField(raw);
  const agent = asString(raw.agent) || asString(raw.owner) || "unknown";
  const createdAt = asString(raw.created_at) || asString(raw.created);
  const harnessPath =
    asString(raw.harness_path) || asString(raw.path) || fallbackRoot;
  const harnessId = asString(raw.harness_id, "current");

  const explicitExists = asBoolean(raw.exists_on_disk);
  const trimmedHarnessPath = harnessPath.trim();
  const existsOnDisk =
    explicitExists !== undefined
      ? explicitExists
      : trimmedHarnessPath.length > 0 &&
        !isUncPath(trimmedHarnessPath) &&
        existsSync(trimmedHarnessPath);

  let ageHours = asNumber(raw.age_hours) ?? 0;
  let ageHuman = asString(raw.age_human, "-");
  if (createdAt.length > 0 && asNumber(raw.age_hours) === undefined) {
    const parsedMs = Date.parse(createdAt);
    if (!Number.isNaN(parsedMs)) {
      const deltaSec = Math.max(0, (Date.now() - parsedMs) / 1000);
      ageHours = deltaSec / 3600;
      ageHuman = formatClaimDuration(deltaSec);
    }
  }

  const explicitStale = asBoolean(raw.is_stale);
  const explicitReason = asString(raw.stale_reason);
  let isStale = explicitStale ?? false;
  let staleReason = explicitReason || undefined;

  if (explicitStale === undefined) {
    if (harnessPath.length > 0 && !existsOnDisk) {
      isStale = true;
      staleReason = "worktree directory does not exist on disk";
    } else if (staleThresholdHours > 0 && ageHours >= staleThresholdHours) {
      isStale = true;
      staleReason = "claim lock duration exceeds threshold";
    }
  }

  return {
    harnessId,
    harnessPath,
    slug,
    branch,
    areas,
    agent,
    createdAt,
    ageHuman,
    ageHours,
    existsOnDisk,
    isStale,
    ...(staleReason ? { staleReason } : {}),
  };
}

function claimIdentityKey(claim: ClaimInspectEntry): string {
  return [
    claim.slug,
    claim.branch,
    claim.harnessPath ? canonicalizeForCompare(claim.harnessPath) : "",
    claim.agent,
  ].join("|");
}

function findActiveWorktreeIndex(
  worktrees: readonly ParsedGitWorktree[],
  workspaceRoot: string,
): number {
  const canonicalRoot = canonicalizeForCompare(workspaceRoot);
  for (let i = 0; i < worktrees.length; i += 1) {
    if (canonicalizeForCompare(worktrees[i].path) === canonicalRoot) {
      return i;
    }
  }

  let bestIndex = -1;
  let bestLength = -1;
  for (let i = 0; i < worktrees.length; i += 1) {
    const candidate = canonicalizeForCompare(worktrees[i].path);
    const prefix = candidate.endsWith(path.sep) ? candidate : `${candidate}${path.sep}`;
    if (canonicalRoot.startsWith(prefix) && candidate.length > bestLength) {
      bestIndex = i;
      bestLength = candidate.length;
    }
  }
  return bestIndex;
}

function claimMatchesWorktree(
  claim: ClaimInspectEntry,
  wt: ParsedGitWorktree,
  wtSlug: string,
): boolean {
  if (claim.harnessPath.length > 0) {
    if (canonicalizeForCompare(claim.harnessPath) === canonicalizeForCompare(wt.path)) {
      return true;
    }
  }
  if (claim.branch.length > 0 && wt.branch.length > 0 && claim.branch === wt.branch) {
    return true;
  }
  if (claim.slug.length > 0 && claim.slug === wtSlug) {
    return true;
  }
  return false;
}

export class WorktreeDiscoveryService {
  private readonly gitBinaryPath: string;
  private readonly harnessBinaryPath: string;
  private readonly harnessArgsPrefix: readonly string[];
  private readonly env?: Readonly<Record<string, string | undefined>>;
  private readonly allowedEnvKeys: readonly string[];
  private readonly pathEnv?: string;
  private readonly timeoutMs: number;
  private readonly staleThresholdHours: number;

  constructor(options: WorktreeDiscoveryServiceOptions = {}) {
    this.gitBinaryPath = options.gitBinaryPath ?? "git";
    this.harnessBinaryPath = options.harnessBinaryPath ?? "harness";
    this.harnessArgsPrefix = [...(options.harnessArgsPrefix ?? [])];
    this.env = options.env;
    this.allowedEnvKeys = [...(options.allowedEnvKeys ?? [])];
    this.pathEnv = options.pathEnv;
    this.timeoutMs =
      typeof options.timeoutMs === "number" &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_SPOKE_CLI_TIMEOUT_MS;
    this.staleThresholdHours =
      typeof options.staleThresholdHours === "number" &&
      Number.isFinite(options.staleThresholdHours) &&
      options.staleThresholdHours >= 0
        ? options.staleThresholdHours
        : DEFAULT_STALE_THRESHOLD_HOURS;
  }

  async discover(workspaceRoot: string): Promise<WorktreeDiscoveryResult> {
    if (typeof workspaceRoot !== "string" || workspaceRoot.trim().length === 0) {
      throw new Error("Workspace root must be a non-empty path");
    }
    const trimmedRoot = workspaceRoot.trim();
    if (isUncPath(trimmedRoot)) {
      throw new Error(`Remote UNC workspace paths are not allowed: ${workspaceRoot}`);
    }
    const resolvedRoot = path.resolve(trimmedRoot);
    const warnings: string[] = [];

    const gitInspection = await this.discoverGitWorktrees(resolvedRoot);
    const localClaimsResult = await this.loadLocalClaimFiles(
      resolvedRoot,
      gitInspection.gitCommonDir,
      gitInspection.worktrees[0]?.path,
    );
    warnings.push(...localClaimsResult.warnings);

    const cliReport = await this.tryInspectCliClaims(resolvedRoot);
    if (cliReport.warning) {
      warnings.push(cliReport.warning);
    }

    const mergedClaims: ClaimInspectEntry[] = [];
    const seenKeys = new Set<string>();
    const combinedWarnings = [...warnings];

    if (cliReport.report) {
      combinedWarnings.push(...cliReport.report.warnings);
      for (const claim of cliReport.report.claims) {
        const key = claimIdentityKey(claim);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          mergedClaims.push(claim);
        }
      }
    }

    for (const claim of localClaimsResult.claims) {
      const key = claimIdentityKey(claim);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        mergedClaims.push(claim);
      }
    }

    const staleClaimsCount = mergedClaims.filter((c) => c.isStale).length;
    const claimReport: ClaimInspectReport = {
      totalClaims: mergedClaims.length,
      staleClaims: staleClaimsCount,
      staleThresholdHours:
        cliReport.report?.staleThresholdHours ?? this.staleThresholdHours,
      claims: mergedClaims,
      warnings: combinedWarnings,
    };

    if (!gitInspection.isGitRepo) {
      return {
        workspaceRoot: resolvedRoot,
        isGitRepo: false,
        worktrees: [],
        claimReport,
        warnings: combinedWarnings,
      };
    }

    const activeIdx = findActiveWorktreeIndex(
      gitInspection.worktrees,
      resolvedRoot,
    );
    const worktrees: WorktreeEntry[] = gitInspection.worktrees.map((wt, idx) => {
      const baseSlug = path.basename(wt.path) || wt.path;
      const matched = mergedClaims.filter((claim) =>
        claimMatchesWorktree(claim, wt, baseSlug),
      );
      const areaClaims: AreaClaim[] = [];
      const seenClaimKeys = new Set<string>();

      for (const claim of matched) {
        const areaList = claim.areas.length > 0 ? claim.areas : ["(unscoped)"];
        for (const area of areaList) {
          const dedupKey = `${area}|${claim.agent}`;
          if (seenClaimKeys.has(dedupKey)) {
            continue;
          }
          seenClaimKeys.add(dedupKey);
          areaClaims.push({
            area,
            owner: claim.agent,
            status: claim.isStale ? "stale" : "active",
            ...(claim.isStale ? { isStale: true } : {}),
            ...(claim.staleReason ? { staleReason: claim.staleReason } : {}),
            ...(claim.ageHuman ? { ageHuman: claim.ageHuman } : {}),
          });
        }
      }

      return {
        slug: baseSlug,
        branch: wt.branch,
        path: wt.path,
        active: idx === activeIdx,
        claims: areaClaims,
      };
    });

    return {
      workspaceRoot: resolvedRoot,
      isGitRepo: true,
      worktrees,
      claimReport,
      warnings: combinedWarnings,
    };
  }

  private async discoverGitWorktrees(workspaceRoot: string): Promise<{
    readonly isGitRepo: boolean;
    readonly worktrees: readonly ParsedGitWorktree[];
    readonly gitCommonDir?: string;
  }> {
    if (isUncPath(workspaceRoot) || !existsSync(workspaceRoot)) {
      return { isGitRepo: false, worktrees: [] };
    }

    let gitBin: string;
    try {
      gitBin = resolveSafeBinaryPath(this.gitBinaryPath, this.pathEnv);
    } catch {
      return { isGitRepo: false, worktrees: [] };
    }

    const env = buildScrubbedEnv(this.env, this.allowedEnvKeys);
    try {
      const { stdout } = await execFileAsync(
        gitBin,
        ["worktree", "list", "--porcelain"],
        {
          cwd: workspaceRoot,
          env,
          shell: false,
          windowsHide: true,
          timeout: this.timeoutMs,
          maxBuffer: MAX_CLI_BUFFER_BYTES,
          encoding: "utf8",
        },
      );
      const worktrees = parseGitWorktreePorcelain(stdout);
      const gitCommonDir = await this.resolveGitCommonDir(gitBin, workspaceRoot, env);
      return {
        isGitRepo: true,
        worktrees,
        ...(gitCommonDir ? { gitCommonDir } : {}),
      };
    } catch {
      return { isGitRepo: false, worktrees: [] };
    }
  }

  private async resolveGitCommonDir(
    gitBin: string,
    workspaceRoot: string,
    env: Record<string, string>,
  ): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync(
        gitBin,
        ["rev-parse", "--git-common-dir"],
        {
          cwd: workspaceRoot,
          env,
          shell: false,
          windowsHide: true,
          timeout: this.timeoutMs,
          maxBuffer: 1024 * 1024,
          encoding: "utf8",
        },
      );
      const raw = stdout.trim();
      if (raw.length === 0 || isUncPath(raw)) {
        return undefined;
      }
      const resolved = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(workspaceRoot, raw);
      return isUncPath(resolved) ? undefined : resolved;
    } catch {
      return undefined;
    }
  }

  private async tryInspectCliClaims(workspaceRoot: string): Promise<{
    readonly report?: ClaimInspectReport;
    readonly warning?: string;
  }> {
    let harnessBin: string;
    try {
      harnessBin = resolveSafeBinaryPath(this.harnessBinaryPath, this.pathEnv);
    } catch {
      return {};
    }

    const env = buildScrubbedEnv(this.env, this.allowedEnvKeys);
    const args = [...this.harnessArgsPrefix, "claim", "inspect", "--json"];
    try {
      const { stdout } = await execFileAsync(harnessBin, args, {
        cwd: workspaceRoot,
        env,
        shell: false,
        windowsHide: true,
        timeout: this.timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        encoding: "utf8",
      });
      const trimmed = stdout.trim();
      if (trimmed.length === 0) {
        return {};
      }
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isPlainObject(parsed) || !Array.isArray(parsed.claims)) {
        return { warning: "Unexpected JSON shape from 'harness claim inspect --json'" };
      }
      const staleThresholdHours =
        asNumber(parsed.stale_threshold_hours) ?? this.staleThresholdHours;
      const claims = parsed.claims
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) =>
          mapClaimEntry(item, "", workspaceRoot, staleThresholdHours),
        );
      const cliWarnings = Array.isArray(parsed.warnings)
        ? parsed.warnings.filter((w): w is string => typeof w === "string")
        : [];
      return {
        report: {
          totalClaims: asNumber(parsed.total_claims) ?? claims.length,
          staleClaims:
            asNumber(parsed.stale_claims) ?? claims.filter((c) => c.isStale).length,
          staleThresholdHours,
          claims,
          warnings: cliWarnings,
        },
      };
    } catch (err) {
      if (this.harnessArgsPrefix.length > 0) {
        const msg = err instanceof Error ? err.message : String(err);
        return { warning: `harness claim inspect failed: ${msg}` };
      }
      return {};
    }
  }

  private async loadLocalClaimFiles(
    workspaceRoot: string,
    gitCommonDir?: string,
    primaryWorktreePath?: string,
  ): Promise<{
    readonly claims: readonly ClaimInspectEntry[];
    readonly warnings: readonly string[];
  }> {
    const claims: ClaimInspectEntry[] = [];
    const warnings: string[] = [];

    const claimDirs: string[] = [];
    const seenDirs = new Set<string>();
    const addClaimDir = (dirPath: string): void => {
      if (isUncPath(dirPath)) {
        return;
      }
      const key = canonicalizeForCompare(dirPath);
      if (!seenDirs.has(key)) {
        seenDirs.add(key);
        claimDirs.push(dirPath);
      }
    };

    if (gitCommonDir && !isUncPath(gitCommonDir)) {
      addClaimDir(path.join(gitCommonDir, "worktree-claims"));
    }
    addClaimDir(path.join(workspaceRoot, ".git", "worktree-claims"));
    // Mirrors harness-cli git.LoadClaims: claim manifests also live next to
    // the isolated worktrees under scratch/worktrees/<slug>.claim.json.
    addClaimDir(path.join(workspaceRoot, "scratch", "worktrees"));

    for (const dir of claimDirs) {
      if (isUncPath(dir) || !existsSync(dir)) {
        continue;
      }
      let entries: string[];
      try {
        const dirents = await readdir(dir, { withFileTypes: true });
        entries = dirents
          .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
          .map((entry) => entry.name)
          .sort();
      } catch {
        continue;
      }

      for (const fileName of entries) {
        const filePath = path.join(dir, fileName);
        const slugCandidate = fileName.endsWith(".claim.json")
          ? fileName.slice(0, -".claim.json".length)
          : fileName.slice(0, -".json".length);
        const text = await readBoundedClaimJson(filePath, `claim file '${fileName}'`, warnings);
        if (text === undefined) {
          continue;
        }
        try {
          const parsed = JSON.parse(text) as unknown;
          if (!isPlainObject(parsed)) {
            warnings.push(`Invalid claim file structure in ${fileName}`);
            continue;
          }
          claims.push(
            mapClaimEntry(
              parsed,
              slugCandidate,
              primaryWorktreePath ?? workspaceRoot,
              this.staleThresholdHours,
            ),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push(`Corrupted claim file '${fileName}': ${msg}`);
        }
      }
    }

    const claimManifestPaths: string[] = [];
    const seenManifests = new Set<string>();
    const addManifest = (filePath: string): void => {
      if (isUncPath(filePath)) {
        return;
      }
      const key = canonicalizeForCompare(filePath);
      if (!seenManifests.has(key)) {
        seenManifests.add(key);
        claimManifestPaths.push(filePath);
      }
    };

    addManifest(path.join(workspaceRoot, ".harness-claims.json"));
    if (primaryWorktreePath && !isUncPath(primaryWorktreePath)) {
      addManifest(path.join(primaryWorktreePath, ".harness-claims.json"));
    }

    for (const manifestPath of claimManifestPaths) {
      if (isUncPath(manifestPath) || !existsSync(manifestPath)) {
        continue;
      }
      const text = await readBoundedClaimJson(
        manifestPath,
        `claims file '${path.basename(manifestPath)}'`,
        warnings,
      );
      if (text === undefined) {
        continue;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        const items: unknown[] = Array.isArray(parsed)
          ? parsed
          : isPlainObject(parsed) && Array.isArray(parsed.claims)
            ? parsed.claims
            : isPlainObject(parsed)
              ? [parsed]
              : [];
        for (const item of items) {
          if (isPlainObject(item)) {
            claims.push(
              mapClaimEntry(
                item,
                "",
                primaryWorktreePath ?? workspaceRoot,
                this.staleThresholdHours,
              ),
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Corrupted claims file '${path.basename(manifestPath)}': ${msg}`);
      }
    }

    return { claims, warnings };
  }
}
