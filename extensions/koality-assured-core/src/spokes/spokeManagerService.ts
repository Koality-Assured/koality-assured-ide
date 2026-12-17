import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { buildScrubbedEnv, isUncPath, resolveSafeBinaryPath } from "../acp/processTree.ts";
import type {
  BaselineSyncStatus,
  HarnessListResponse,
  HarnessSwitchRecord,
  RegisteredHarnessEntry,
  SpokeAgentDispatchRow,
  SpokeAreaEntry,
  SpokeCatalogSnapshot,
  SpokeSkillDispatchRow,
  SpokeSwitchResult,
  SpokeSyncResult,
} from "./spokeTypes.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_SPOKE_CLI_TIMEOUT_MS = 15_000;
const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;

export class SpokeCliError extends Error {
  readonly command: readonly string[];
  readonly exitCode: number | string | null;
  readonly stderr: string;

  constructor(
    message: string,
    command: readonly string[],
    exitCode: number | string | null = null,
    stderr = "",
  ) {
    super(message);
    this.name = "SpokeCliError";
    this.command = command;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface SpokeManagerServiceOptions {
  readonly binaryPath?: string;
  readonly argsPrefix?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvKeys?: readonly string[];
  readonly pathEnv?: string;
  readonly timeoutMs?: number;
}

interface ExecErrorLike {
  readonly code?: number | string;
  readonly stdout?: string | Buffer;
  readonly stderr?: string | Buffer;
  readonly message?: string;
  readonly killed?: boolean;
  readonly signal?: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function assertValidArgToken(value: string, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be non-empty`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} must not contain null bytes`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with '-'`);
  }
  return trimmed;
}

function stripYamlCommentsAndQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.endsWith(quote) && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(trimmed[i - 1]))) {
      return trimmed.slice(0, i).trim();
    }
  }
  return trimmed;
}

function mutableAreaToEntry(draft: Partial<SpokeAreaEntry>): SpokeAreaEntry | undefined {
  if (!draft.id) {
    return undefined;
  }
  return {
    id: draft.id,
    ...(draft.purpose !== undefined ? { purpose: draft.purpose } : {}),
    ...(draft.defaultAgent !== undefined ? { defaultAgent: draft.defaultAgent } : {}),
    ...(draft.load !== undefined ? { load: draft.load } : {}),
    ...(draft.writeBack !== undefined ? { writeBack: draft.writeBack } : {}),
  };
}

export function parseAreasYaml(content: string): readonly SpokeAreaEntry[] {
  const clean = content.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/);
  const entries: SpokeAreaEntry[] = [];
  let inAreas = false;
  let current: {
    id?: string;
    purpose?: string;
    defaultAgent?: string;
    load?: string;
    writeBack?: string;
  } | null = null;

  const flushCurrent = (): void => {
    if (!current) {
      return;
    }
    const built = mutableAreaToEntry(current);
    if (built) {
      entries.push(built);
    }
    current = null;
  };

  for (const rawLine of lines) {
    const stripped = rawLine.trim();
    if (stripped.length === 0 || stripped.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0 && !stripped.startsWith("-")) {
      if (inAreas) {
        flushCurrent();
      }
      if (/^areas\s*:/i.test(stripped)) {
        const afterColon = stripYamlCommentsAndQuotes(stripped.slice(stripped.indexOf(":") + 1));
        if (afterColon.startsWith("[") && afterColon.endsWith("]")) {
          const inner = afterColon.slice(1, -1);
          for (const part of inner.split(",")) {
            const id = stripYamlCommentsAndQuotes(part);
            if (id.length > 0) {
              entries.push({ id });
            }
          }
          inAreas = false;
        } else {
          inAreas = true;
        }
      } else {
        inAreas = false;
      }
      continue;
    }

    if (!inAreas) {
      continue;
    }

    if (stripped.startsWith("-")) {
      flushCurrent();
      current = {};
      const rest = stripped.slice(1).trim();
      if (rest.length === 0) {
        continue;
      }
      const colonIdx = rest.indexOf(":");
      if (colonIdx === -1) {
        current.id = stripYamlCommentsAndQuotes(rest);
      } else {
        const key = rest.slice(0, colonIdx).trim();
        const val = stripYamlCommentsAndQuotes(rest.slice(colonIdx + 1));
        if (key === "id") {
          current.id = val;
        } else if (key === "purpose") {
          current.purpose = val;
        } else if (key === "default_agent") {
          current.defaultAgent = val;
        } else if (key === "load") {
          current.load = val;
        } else if (key === "write_back") {
          current.writeBack = val;
        }
      }
      continue;
    }

    if (current) {
      const colonIdx = stripped.indexOf(":");
      if (colonIdx > 0) {
        const key = stripped.slice(0, colonIdx).trim();
        const val = stripYamlCommentsAndQuotes(stripped.slice(colonIdx + 1));
        if (key === "id") {
          current.id = val;
        } else if (key === "purpose") {
          current.purpose = val;
        } else if (key === "default_agent") {
          current.defaultAgent = val;
        } else if (key === "load") {
          current.load = val;
        } else if (key === "write_back") {
          current.writeBack = val;
        }
      }
    }
  }

  flushCurrent();
  return entries;
}

function stripFrontmatter(markdown: string): string {
  const clean = markdown.replace(/^\uFEFF/, "");
  return clean.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim();
  const withoutEdges = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let buf = "";
  for (let i = 0; i < withoutEdges.length; i += 1) {
    const ch = withoutEdges[i];
    if (ch === "\\" && withoutEdges[i + 1] === "|") {
      buf += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function isMarkdownSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) {
    return false;
  }
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function parseMarkdownTables(
  markdown: string,
): Array<{ headers: string[]; rows: string[][] }> {
  const lines = stripFrontmatter(markdown).split(/\r?\n/);
  const tables: Array<{ headers: string[]; rows: string[][] }> = [];

  let i = 0;
  while (i < lines.length - 1) {
    const headerLine = lines[i].trim();
    const sepLine = lines[i + 1].trim();
    if (headerLine.startsWith("|") && isMarkdownSeparatorRow(sepLine)) {
      const headers = splitMarkdownTableRow(headerLine);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine.startsWith("|")) {
          break;
        }
        rows.push(splitMarkdownTableRow(rowLine));
        i += 1;
      }
      tables.push({ headers, rows });
      continue;
    }
    i += 1;
  }

  return tables;
}

function stripBackticks(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractMarkdownLink(cell: string): { label: string; href?: string } {
  const trimmed = cell.trim();
  const match = trimmed.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
  if (match) {
    return {
      label: stripBackticks(match[1]),
      href: match[2].trim(),
    };
  }
  return { label: stripBackticks(trimmed) };
}

export function parseSkillDispatchMarkdown(
  content: string,
): readonly SpokeSkillDispatchRow[] {
  const tables = parseMarkdownTables(content);
  const targetTable =
    tables.find((table) => table.headers[0]?.toLowerCase() === "skill") ?? tables[0];
  if (!targetTable) {
    return [];
  }

  const rows: SpokeSkillDispatchRow[] = [];
  for (const cells of targetTable.rows) {
    if (cells.length < 2) {
      continue;
    }
    const skillCell = extractMarkdownLink(cells[0] ?? "");
    const agentCell = extractMarkdownLink(cells[1] ?? "");
    if (!skillCell.label) {
      continue;
    }
    rows.push({
      skill: skillCell.label,
      ...(skillCell.href ? { skillPath: skillCell.href } : {}),
      agent: agentCell.label,
      ...(agentCell.href ? { agentPath: agentCell.href } : {}),
      isolation: stripBackticks(cells[2] ?? ""),
      description: cells[3] ?? "",
    });
  }
  return rows;
}

export function parseAgentDispatchMarkdown(
  content: string,
): readonly SpokeAgentDispatchRow[] {
  const tables = parseMarkdownTables(content);
  const targetTable =
    tables.find((table) => table.headers[0]?.toLowerCase() === "agent id") ??
    tables.find((table) => table.headers[0]?.toLowerCase() === "agent") ??
    tables[0];
  if (!targetTable) {
    return [];
  }

  const rows: SpokeAgentDispatchRow[] = [];
  for (const cells of targetTable.rows) {
    if (cells.length < 2) {
      continue;
    }
    const agentCell = extractMarkdownLink(cells[0] ?? "");
    if (!agentCell.label) {
      continue;
    }
    const isolationRaw = cells[3] ?? "";
    const isolationModes = isolationRaw
      .split(",")
      .map((mode) => stripBackticks(mode))
      .filter((mode) => mode.length > 0);
    rows.push({
      agentId: agentCell.label,
      ...(agentCell.href ? { agentPath: agentCell.href } : {}),
      name: cells[1] ?? agentCell.label,
      modelTier: stripBackticks(cells[2] ?? ""),
      isolationModes,
      description: cells[4] ?? "",
    });
  }
  return rows;
}

async function readOptionalUtf8File(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw err;
  }
}

export async function loadSpokeCatalogSnapshot(
  spokePath: string,
): Promise<SpokeCatalogSnapshot> {
  if (typeof spokePath !== "string" || spokePath.trim().length === 0) {
    throw new Error("Spoke path must be a non-empty string");
  }
  const trimmedPath = spokePath.trim();
  if (isUncPath(trimmedPath)) {
    throw new Error(`Remote UNC spoke paths are not allowed: ${spokePath}`);
  }
  const routingDir = path.join(trimmedPath, "routing");
  const [areasText, skillText, agentText] = await Promise.all([
    readOptionalUtf8File(path.join(routingDir, "areas.yaml")),
    readOptionalUtf8File(path.join(routingDir, "skill-dispatch.md")),
    readOptionalUtf8File(path.join(routingDir, "agent-dispatch.md")),
  ]);

  const areas = areasText !== undefined ? parseAreasYaml(areasText) : [];
  const skillDispatchRows =
    skillText !== undefined ? parseSkillDispatchMarkdown(skillText) : [];
  const agentDispatchRows =
    agentText !== undefined ? parseAgentDispatchMarkdown(agentText) : [];

  return {
    spokePath,
    hasAreasYaml: areasText !== undefined,
    hasSkillDispatch: skillText !== undefined,
    hasAgentDispatch: agentText !== undefined,
    areaIds: areas.map((area) => area.id),
    areas,
    skillDispatchRows,
    agentDispatchRows,
    loadedAt: new Date().toISOString(),
  };
}

export function computeSyncStatus(result: SpokeSyncResult): BaselineSyncStatus {
  if (!result.ok || (typeof result.error === "string" && result.error.trim().length > 0)) {
    return "diverged";
  }
  if (result.updates.length > 0) {
    return "updates_available";
  }
  return "in_sync";
}

function mapRegisteredHarnessEntry(raw: unknown): RegisteredHarnessEntry {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid harness entry in CLI response");
  }
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    path: asString(raw.path),
    domain: asString(raw.domain),
    registeredAt: asString(raw.registered_at),
    lastSwitchedAt: asNullableString(raw.last_switched_at),
    isActive: asBoolean(raw.is_active),
    live: asBoolean(raw.live),
  };
}

function mapSwitchRecord(raw: unknown): HarnessSwitchRecord {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid switch record in CLI response");
  }
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    path: asString(raw.path),
    domain: asString(raw.domain),
    registeredAt: asString(raw.registered_at),
    lastSwitchedAt: asNullableString(raw.last_switched_at),
  };
}

function mapSyncResult(raw: unknown): SpokeSyncResult {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid spoke sync entry in CLI response");
  }
  const branch = asOptionalString(raw.branch);
  const baseBranch = asOptionalString(raw.base_branch);
  const error = asOptionalString(raw.error);
  return {
    ok: asBoolean(raw.ok),
    spoke: asString(raw.spoke),
    spokeId: asString(raw.spoke_id),
    ref: asString(raw.ref),
    dryRun: asBoolean(raw.dry_run),
    ...(branch !== undefined ? { branch } : {}),
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    updates: asStringArray(raw.updates),
    skippedDomain: asStringArray(raw.skipped_domain),
    regeneratedIndexes: asStringArray(raw.regenerated_indexes),
    warnings: asStringArray(raw.warnings),
    ...(error !== undefined ? { error } : {}),
  };
}

export class SpokeManagerService {
  private readonly binaryPath: string;
  private readonly argsPrefix: readonly string[];
  private readonly cwd?: string;
  private readonly env?: Readonly<Record<string, string | undefined>>;
  private readonly allowedEnvKeys: readonly string[];
  private readonly pathEnv?: string;
  private readonly timeoutMs: number;
  private lastCatalogSnapshot: SpokeCatalogSnapshot | undefined;

  constructor(options: SpokeManagerServiceOptions = {}) {
    this.binaryPath = options.binaryPath ?? "harness";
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
        : DEFAULT_SPOKE_CLI_TIMEOUT_MS;
  }

  getLastCatalogSnapshot(): SpokeCatalogSnapshot | undefined {
    return this.lastCatalogSnapshot;
  }

  computeSyncStatus(result: SpokeSyncResult): BaselineSyncStatus {
    return computeSyncStatus(result);
  }

  async loadCatalogSnapshot(spokePath: string): Promise<SpokeCatalogSnapshot> {
    const snapshot = await loadSpokeCatalogSnapshot(spokePath);
    this.lastCatalogSnapshot = snapshot;
    return snapshot;
  }

  async listHarnesses(): Promise<HarnessListResponse> {
    const payload = await this.execJson(["list", "--json"]);
    if (!isPlainObject(payload) || !Array.isArray(payload.harnesses)) {
      throw new SpokeCliError(
        "Unexpected JSON shape from 'harness list --json'",
        ["list", "--json"],
      );
    }
    const harnesses = payload.harnesses.map((entry) => mapRegisteredHarnessEntry(entry));
    const count =
      typeof payload.count === "number" && Number.isFinite(payload.count)
        ? payload.count
        : harnesses.length;
    return { count, harnesses };
  }

  async switchSpoke(idOrPath: string): Promise<SpokeSwitchResult> {
    const target = assertValidArgToken(idOrPath, "spoke idOrPath");
    const args = ["switch", target, "--json"];
    const payload = await this.execJson(args);
    if (!isPlainObject(payload) || !isPlainObject(payload.record)) {
      throw new SpokeCliError(
        "Unexpected JSON shape from 'harness switch --json'",
        args,
      );
    }
    const record = mapSwitchRecord(payload.record);
    const activeHarness = asString(payload.active_harness, record.id);
    const catalog = record.path
      ? await this.loadCatalogSnapshot(record.path)
      : {
          spokePath: "",
          hasAreasYaml: false,
          hasSkillDispatch: false,
          hasAgentDispatch: false,
          areaIds: [],
          areas: [],
          skillDispatchRows: [],
          agentDispatchRows: [],
          loadedAt: new Date().toISOString(),
        };
    this.lastCatalogSnapshot = catalog;
    return {
      activeHarness,
      record,
      catalog,
    };
  }

  async inspectDrift(spokeId: string, ref?: string): Promise<SpokeSyncResult> {
    const target = assertValidArgToken(spokeId, "spokeId");
    const args = ["spoke", "sync", target];
    if (ref !== undefined) {
      args.push("--ref", assertValidArgToken(ref, "ref"));
    }
    args.push("--dry-run", "--json");
    return this.execSyncCommand(args, target);
  }

  async syncBaseline(spokeId: string, ref?: string): Promise<SpokeSyncResult> {
    const target = assertValidArgToken(spokeId, "spokeId");
    const args = ["spoke", "sync", target];
    if (ref !== undefined) {
      args.push("--ref", assertValidArgToken(ref, "ref"));
    }
    args.push("--json");
    return this.execSyncCommand(args, target);
  }

  private async execSyncCommand(
    args: readonly string[],
    targetSpokeId: string,
  ): Promise<SpokeSyncResult> {
    const payload = await this.execJson(args, { allowNonZeroJson: true });
    const rawList = Array.isArray(payload) ? payload : [payload];
    if (rawList.length === 0) {
      throw new SpokeCliError(
        "Empty response array from 'harness spoke sync --json'",
        args,
      );
    }
    const mapped = rawList.map((item) => mapSyncResult(item));
    const matched =
      mapped.find((entry) => entry.spokeId === targetSpokeId) ?? mapped[0];
    return matched;
  }

  private async execJson(
    args: readonly string[],
    options?: { readonly allowNonZeroJson?: boolean },
  ): Promise<unknown> {
    if (typeof this.cwd === "string" && isUncPath(this.cwd.trim())) {
      throw new Error(`Remote UNC cwd paths are not allowed: ${this.cwd}`);
    }
    const resolvedBin = resolveSafeBinaryPath(this.binaryPath, this.pathEnv);
    const scrubbedEnv = buildScrubbedEnv(this.env, this.allowedEnvKeys);
    const fullArgs = [...this.argsPrefix, ...args];

    let stdoutText = "";
    try {
      const { stdout } = await execFileAsync(resolvedBin, fullArgs, {
        cwd: this.cwd,
        env: scrubbedEnv,
        shell: false,
        windowsHide: true,
        timeout: this.timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        encoding: "utf8",
      });
      stdoutText = typeof stdout === "string" ? stdout : String(stdout);
    } catch (err) {
      const execErr = err as ExecErrorLike;
      const errStdout =
        typeof execErr.stdout === "string"
          ? execErr.stdout
          : Buffer.isBuffer(execErr.stdout)
            ? execErr.stdout.toString("utf8")
            : "";
      const errStderr =
        typeof execErr.stderr === "string"
          ? execErr.stderr
          : Buffer.isBuffer(execErr.stderr)
            ? execErr.stderr.toString("utf8")
            : "";

      if (options?.allowNonZeroJson && errStdout.trim().length > 0) {
        try {
          return JSON.parse(errStdout) as unknown;
        } catch {
          // Fall through to throw SpokeCliError with process context.
        }
      }

      const detail = errStderr.trim() || execErr.message || "CLI execution failed";
      throw new SpokeCliError(
        `Harness CLI failed (${args.join(" ")}): ${detail}`,
        args,
        execErr.code ?? null,
        errStderr,
      );
    }

    const trimmed = stdoutText.trim();
    if (trimmed.length === 0) {
      throw new SpokeCliError(
        `Harness CLI returned empty output for '${args.join(" ")}'`,
        args,
      );
    }

    try {
      return JSON.parse(trimmed) as unknown;
    } catch (parseErr) {
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      throw new SpokeCliError(
        `Invalid JSON from Harness CLI (${args.join(" ")}): ${msg}`,
        args,
      );
    }
  }
}
