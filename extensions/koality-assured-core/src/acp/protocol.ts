import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isUncPath } from "./processTree.ts";

export const ACP_PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_NDJSON_FRAME_BYTES = 10 * 1024 * 1024; // 10 MiB

export type JsonRpcId = string | number;

export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcRequest<P = Record<string, unknown>> {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: P;
}

export interface JsonRpcResponse<R = unknown> {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId | null;
  readonly result?: R;
  readonly error?: JsonRpcError;
}

export interface JsonRpcNotification<P = Record<string, unknown>> {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: P;
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcResponse
  | JsonRpcNotification;

export interface AcpClientCapabilities {
  readonly fs?: {
    readonly readTextFile?: boolean;
    readonly writeTextFile?: boolean;
  };
  readonly terminal?: boolean;
}

export interface AcpClientInfo {
  readonly name: string;
  readonly version: string;
}

export interface AcpInitializeParams {
  readonly protocolVersion: number;
  readonly clientCapabilities?: AcpClientCapabilities;
  readonly clientInfo?: AcpClientInfo;
}

export interface AcpAgentCapabilities {
  readonly loadSession?: boolean;
  readonly promptCapabilities?: {
    readonly image?: boolean;
    readonly audio?: boolean;
    readonly embeddedContext?: boolean;
  };
  readonly mcpCapabilities?: {
    readonly http?: boolean;
    readonly sse?: boolean;
  };
  readonly sessionCapabilities?: {
    readonly close?: Record<string, unknown>;
  };
}

export interface AcpAgentInfo {
  readonly name?: string;
  readonly version?: string;
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities?: AcpAgentCapabilities;
  readonly agentInfo?: AcpAgentInfo;
}

export interface AcpMcpEnvVariable {
  readonly name: string;
  readonly value: string;
}

export interface AcpMcpStdioServerDescriptor {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: readonly AcpMcpEnvVariable[];
}

export interface AcpMcpRemoteServerDescriptor {
  readonly type: "http" | "sse";
  readonly name: string;
  readonly url: string;
  readonly headers?: readonly AcpMcpEnvVariable[];
}

export type AcpMcpServerDescriptor =
  | AcpMcpStdioServerDescriptor
  | AcpMcpRemoteServerDescriptor;

export interface AcpSessionNewParams {
  readonly cwd: string;
  readonly mcpServers: readonly AcpMcpServerDescriptor[];
  readonly model?: string;
  /**
   * Reasoning controls forwarded as session/new request metadata.
   *
   * HONEST GAP (Slice 10 verification): the harness CLI's ACP adapter reads
   * only `cwd` and `mcpServers` from session/new params
   * (internal/chat/acp.go:178-212) and accepts only --provider/--model launch
   * flags (internal/commands/chat.go:1720-1744). There is no native
   * thinking/effort knob over ACP v1. The IDE forwards the chosen values in
   * the JSON-RPC request envelope (the only vehicle that reaches the agent
   * process) so a CLI that adopts the field receives it, and documents the
   * gap in the UI rather than faking a payload knob.
   */
  readonly reasoning?: AcpReasoningControls;
}

export interface AcpReasoningControls {
  /** Thinking token budget; 0 means off. */
  readonly thinkingBudget: number;
  /** Resolved effort level: "" | "low" | "medium" | "high". */
  readonly effort: string;
}

export interface AcpSessionNewResult {
  readonly sessionId: string;
}

export interface AcpSessionLoadParams {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers: readonly AcpMcpServerDescriptor[];
}

export type AcpSessionLoadResult = Record<string, never>;

export interface AcpTextPromptBlock {
  readonly type: "text";
  readonly text: string;
}

export interface AcpResourceLinkPromptBlock {
  readonly type: "resource_link";
  readonly name: string;
  readonly uri: string;
  readonly mimeType?: string;
  readonly title?: string;
  readonly description?: string;
  readonly size?: number;
}

export interface AcpImagePromptBlock {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export type AcpPromptBlock =
  | AcpTextPromptBlock
  | AcpResourceLinkPromptBlock
  | AcpImagePromptBlock;

export interface AcpSessionPromptParams {
  readonly sessionId: string;
  readonly prompt: readonly AcpPromptBlock[];
}

export type AcpStopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled";

export interface AcpSessionPromptResult {
  readonly stopReason: AcpStopReason;
}

export interface AcpSessionCancelParams {
  readonly sessionId: string;
}

export interface AcpSessionCloseParams {
  readonly sessionId: string;
}

export type AcpSessionCloseResult = Record<string, never>;

export interface AcpContentTextBlock {
  readonly type: "text";
  readonly text: string;
}

export type AcpUpdateContent = AcpContentTextBlock | Record<string, unknown>;

export interface AcpMessageChunkUpdate {
  readonly sessionUpdate:
    | "agent_message_chunk"
    | "agent_thought_chunk"
    | "user_message_chunk";
  readonly messageId?: string;
  readonly content: AcpUpdateContent;
}

export type AcpToolCallStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed";

export interface AcpToolCallLocation {
  readonly path: string;
  readonly line?: number;
}

export interface AcpToolCallUpdate {
  readonly sessionUpdate: "tool_call";
  readonly toolCallId: string;
  readonly title?: string;
  readonly name?: string;
  readonly kind?: string;
  readonly status?: AcpToolCallStatus;
  readonly rawInput?: unknown;
  readonly locations?: readonly AcpToolCallLocation[];
  readonly content?: readonly unknown[];
}

export interface AcpToolCallStatusUpdate {
  readonly sessionUpdate: "tool_call_update";
  readonly toolCallId: string;
  readonly title?: string;
  readonly status?: AcpToolCallStatus;
  readonly rawOutput?: unknown;
  readonly content?: readonly unknown[];
}

export interface AcpPlanEntry {
  readonly content: string;
  readonly priority?: "high" | "medium" | "low";
  readonly status?: "pending" | "in_progress" | "completed";
}

export interface AcpPlanUpdate {
  readonly sessionUpdate: "plan_update";
  readonly entries?: readonly AcpPlanEntry[];
  readonly plan?: unknown;
}

export type AcpSessionUpdate =
  | AcpMessageChunkUpdate
  | AcpToolCallUpdate
  | AcpToolCallStatusUpdate
  | AcpPlanUpdate;

export interface AcpSessionUpdateNotificationParams {
  readonly sessionId: string;
  readonly update: AcpSessionUpdate;
}

export type AcpPermissionDecision = "allow_once" | "allow_session" | "deny";

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: string;
}

export interface AcpPermissionToolCallSummary {
  readonly toolCallId: string;
  readonly title?: string;
  readonly name?: string;
  readonly kind?: string;
  readonly rawInput?: unknown;
}

export interface AcpPermissionRequestParams {
  readonly sessionId: string;
  readonly toolCall?: AcpPermissionToolCallSummary;
  readonly toolCallId?: string;
  readonly name?: string;
  readonly title?: string;
  readonly rawInput?: unknown;
  readonly options?: readonly AcpPermissionOption[];
}

export interface AcpPermissionResponseResult {
  readonly decision: AcpPermissionDecision;
  readonly outcome:
    | { readonly outcome: "selected"; readonly optionId: string }
    | { readonly outcome: "cancelled" };
}

export type ClassifiedPermissionKind =
  | "edit"
  | "read"
  | "execute"
  | "network"
  | "unknown";

export interface ClassifiedPermissionToolCall {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly reportedKind: string;
  readonly verifiedKind: ClassifiedPermissionKind;
  readonly hostVerifiedEdit: boolean;
  readonly rawInputSummary: string;
}

export interface ClassifyPermissionToolCallOptions {
  readonly trustedRoots?: readonly string[];
  readonly acpCwd?: string;
}

const SAFE_WORKSPACE_EDIT_TOOLS = new Set([
  "edit",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
  "patch_file",
  "apply_patch",
  "str_replace_editor",
  "update_file",
  "write",
  "notebook_edit",
]);

const SAFE_READ_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "list_dir",
  "grep_search",
  "find_by_name",
  "glob",
  "search",
]);

const EXECUTE_TOOLS = new Set([
  "bash",
  "sh",
  "zsh",
  "cmd",
  "powershell",
  "pwsh",
  "shell",
  "exec",
  "execute",
  "run_command",
  "run_shell",
  "terminal",
]);

const DANGEROUS_INPUT_KEY_PATTERN =
  /^(command|cmd|shell_?command|command_?line|script|shell|exec|execute|args|argv|arg|executable|program|binary|bin|code|env|environment|cwd|working_?dir|working_?directory|url|uri|href|endpoint|interpreter|runtime|spawn|process|eval|inline)$/i;

const PATH_LIKE_KEY_PATTERN =
  /^(path|file_?path|target_?path|target_?file|uri|file|file_?name|destination|dest|dst|src|source|source_?path|dest_?path|target|old_?path|new_?path|notebook_?path|paths|files|targets|sources|destinations|absolute_?path|relative_?path|output_?path|out_?path|output_?file|target_?dir|target_?directory|base_?dir|dir|directory|folder|location|locations|to|from|rename_?to|link_?target|symlink_?target)$/i;

const SUMMARY_PRIORITY_KEYS: readonly string[] = [
  "path",
  "filepath",
  "targetpath",
  "targetfile",
  "uri",
  "file",
  "filename",
  "destination",
  "dest",
  "dst",
  "src",
  "source",
  "sourcepath",
  "destpath",
  "target",
  "oldpath",
  "newpath",
  "notebookpath",
  "paths",
  "files",
  "targets",
  "sources",
  "destinations",
  "absolutepath",
  "relativepath",
  "outputpath",
  "outpath",
  "outputfile",
  "targetdir",
  "targetdirectory",
  "basedir",
  "dir",
  "directory",
  "folder",
  "location",
  "locations",
  "to",
  "from",
  "renameto",
  "linktarget",
  "symlinktarget",
  "command",
  "cmd",
  "shellcommand",
  "commandline",
  "script",
  "shell",
  "exec",
  "execute",
  "args",
  "argv",
  "arg",
  "executable",
  "program",
  "binary",
  "bin",
  "code",
  "env",
  "environment",
  "cwd",
  "workingdir",
  "workingdirectory",
  "url",
  "href",
  "endpoint",
  "interpreter",
  "runtime",
  "spawn",
  "process",
  "eval",
  "inline",
];

const SUMMARY_PRIORITY_INDEX = new Map<string, number>(
  SUMMARY_PRIORITY_KEYS.map((key, index) => [key, index]),
);

const MAX_RAW_INPUT_DEPTH = 4;
const MAX_RAW_INPUT_NODES = 256;
const MAX_JSON_STRING_BYTES = 64 * 1024;
const SENSITIVE_WORKSPACE_SEGMENTS = new Set([".git", ".vscode", ".harness"]);
const WINDOWS_RESERVED_DEVICE_NAME_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function normalizeSummaryKey(key: string): string {
  return key.toLowerCase().replace(/_/g, "");
}

function isWindowsReservedDeviceName(segment: string): boolean {
  const normalized = segment.replace(/[. ]+$/, "");
  const dotIndex = normalized.indexOf(".");
  const baseName = dotIndex === -1 ? normalized : normalized.slice(0, dotIndex);
  return WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(baseName);
}

function isUnsafeWorkspaceSegment(
  segment: string,
  allowSingleDot = false,
): boolean {
  if (segment.length === 0) {
    return false;
  }
  if (segment === "..") {
    return true;
  }
  if (allowSingleDot && segment === ".") {
    return false;
  }
  if (/[. ]+$/.test(segment)) {
    return true;
  }
  const normalized = segment.toLowerCase().replace(/[. ]+$/, "");
  if (SENSITIVE_WORKSPACE_SEGMENTS.has(normalized)) {
    return true;
  }
  return isWindowsReservedDeviceName(segment);
}

export function sanitizePermissionText(
  value: unknown,
  maxChars = 120,
): string {
  if (typeof value !== "string") {
    return "";
  }
  const cleaned = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  if (maxChars <= 3) {
    return cleaned.slice(0, Math.max(0, maxChars));
  }
  return `${cleaned.slice(0, maxChars - 3)}...`;
}

function summarizeRawInput(rawInput: unknown, maxChars = 160): string {
  if (rawInput === undefined || rawInput === null) {
    return "";
  }
  if (typeof rawInput === "string") {
    return sanitizePermissionText(rawInput, maxChars);
  }
  if (isPlainObject(rawInput)) {
    const entries = Object.entries(rawInput);
    entries.sort(([keyA], [keyB]) => {
      const idxA = SUMMARY_PRIORITY_INDEX.get(normalizeSummaryKey(keyA));
      const idxB = SUMMARY_PRIORITY_INDEX.get(normalizeSummaryKey(keyB));
      if (idxA !== undefined && idxB !== undefined) {
        return idxA - idxB;
      }
      if (idxA !== undefined) {
        return -1;
      }
      if (idxB !== undefined) {
        return 1;
      }
      return 0;
    });
    const serializedPairs: string[] = [];
    for (const [k, v] of entries) {
      let serializedValue: string | undefined;
      try {
        serializedValue = JSON.stringify(v);
      } catch {
        serializedValue = JSON.stringify(String(v));
      }
      if (serializedValue !== undefined) {
        serializedPairs.push(`${JSON.stringify(k)}:${serializedValue}`);
      }
    }
    return sanitizePermissionText(`{${serializedPairs.join(",")}}`, maxChars);
  }
  try {
    return sanitizePermissionText(JSON.stringify(rawInput), maxChars);
  } catch {
    return sanitizePermissionText(String(rawInput), maxChars);
  }
}

function looksLikeJsonOrNested(trimmed: string): boolean {
  return (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  );
}

interface RawInputInspectionState {
  nodes: number;
}

function hasDangerousRawInputFields(
  rawInput: unknown,
  depth = 0,
  state: RawInputInspectionState = { nodes: 0 },
): boolean {
  if (depth > MAX_RAW_INPUT_DEPTH) {
    return true;
  }
  state.nodes += 1;
  if (state.nodes > MAX_RAW_INPUT_NODES) {
    return true;
  }

  if (rawInput === undefined || rawInput === null) {
    return false;
  }

  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.length === 0) {
      return false;
    }
    if (depth === 0 || looksLikeJsonOrNested(trimmed)) {
      if (trimmed.length > MAX_JSON_STRING_BYTES) {
        return true;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return depth === 0 || looksLikeJsonOrNested(trimmed);
      }
      if (depth === 0 && !isPlainObject(parsed)) {
        return true;
      }
      return hasDangerousRawInputFields(parsed, depth + 1, state);
    }
    return false;
  }

  if (typeof rawInput !== "object") {
    return depth === 0;
  }

  if (Array.isArray(rawInput)) {
    if (depth === 0) {
      return true;
    }
    return rawInput.some((item) =>
      hasDangerousRawInputFields(item, depth + 1, state),
    );
  }

  if (!isPlainObject(rawInput)) {
    return true;
  }

  for (const [key, value] of Object.entries(rawInput)) {
    if (DANGEROUS_INPUT_KEY_PATTERN.test(key)) {
      return true;
    }
    if (hasDangerousRawInputFields(value, depth + 1, state)) {
      return true;
    }
  }
  return false;
}

function stripTrailingPathSeps(target: string): string {
  if (process.platform === "win32") {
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

function normalizeComparePath(target: string): string {
  const stripped = stripTrailingPathSeps(target);
  return process.platform === "win32" ? stripped.toLowerCase() : stripped;
}

function canonicalizePathWithAncestor(candidatePath: string): string | null {
  if (isUncPath(candidatePath)) {
    return null;
  }
  let current = path.resolve(candidatePath);
  const trailing: string[] = [];
  while (true) {
    let existsAsEntry = false;
    try {
      lstatSync(current);
      existsAsEntry = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return null;
      }
    }
    if (existsAsEntry) {
      try {
        const realBase = realpathSync(current);
        if (isUncPath(realBase)) {
          return null;
        }
        return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
      } catch {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    trailing.unshift(path.basename(current));
    current = parent;
  }
}

function canonicalizeTrustedRoots(
  options?: ClassifyPermissionToolCallOptions,
): {
  readonly roots: readonly string[];
  readonly relativeBaseRoot: string | undefined;
} {
  const rawRoots: string[] = [];
  if (typeof options?.acpCwd === "string" && options.acpCwd.trim().length > 0) {
    rawRoots.push(options.acpCwd.trim());
  }
  if (Array.isArray(options?.trustedRoots)) {
    for (const root of options.trustedRoots) {
      if (typeof root === "string" && root.trim().length > 0) {
        rawRoots.push(root.trim());
      }
    }
  }

  const roots: string[] = [];
  const seen = new Set<string>();
  let relativeBaseRoot: string | undefined;

  for (const rawRoot of rawRoots) {
    if (rawRoot.includes("\0") || isUncPath(rawRoot)) {
      continue;
    }
    const canonical = canonicalizePathWithAncestor(rawRoot);
    if (!canonical) {
      continue;
    }
    const key = normalizeComparePath(canonical);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(canonical);
    }
    if (
      relativeBaseRoot === undefined &&
      typeof options?.acpCwd === "string" &&
      rawRoot === options.acpCwd.trim()
    ) {
      relativeBaseRoot = canonical;
    }
  }

  if (relativeBaseRoot === undefined && roots.length > 0) {
    relativeBaseRoot = roots[0];
  }

  return { roots, relativeBaseRoot };
}

function extractTargetPathsFromRawInput(
  rawInput: unknown,
  depth = 0,
  state: RawInputInspectionState = { nodes: 0 },
  collected: string[] = [],
): readonly string[] | null {
  if (depth > MAX_RAW_INPUT_DEPTH) {
    return null;
  }
  state.nodes += 1;
  if (state.nodes > MAX_RAW_INPUT_NODES) {
    return null;
  }
  if (rawInput === undefined || rawInput === null) {
    return collected;
  }
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!looksLikeJsonOrNested(trimmed)) {
      return collected;
    }
    if (trimmed.length > MAX_JSON_STRING_BYTES) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!isPlainObject(parsed)) {
      return null;
    }
    return extractTargetPathsFromRawInput(parsed, depth + 1, state, collected);
  }
  if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      if (
        isPlainObject(item) ||
        Array.isArray(item) ||
        (typeof item === "string" && looksLikeJsonOrNested(item.trim()))
      ) {
        if (
          extractTargetPathsFromRawInput(item, depth + 1, state, collected) ===
          null
        ) {
          return null;
        }
      }
    }
    return collected;
  }
  if (!isPlainObject(rawInput)) {
    return collected;
  }

  for (const [key, value] of Object.entries(rawInput)) {
    if (PATH_LIKE_KEY_PATTERN.test(key)) {
      if (value === undefined || value === null) {
        continue;
      }
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length === 0) {
          return null;
        }
        if (looksLikeJsonOrNested(trimmed)) {
          if (
            extractTargetPathsFromRawInput(value, depth + 1, state, collected) ===
            null
          ) {
            return null;
          }
          continue;
        }
        collected.push(value);
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === "string") {
            const trimmedItem = item.trim();
            if (trimmedItem.length === 0) {
              return null;
            }
            if (looksLikeJsonOrNested(trimmedItem)) {
              if (
                extractTargetPathsFromRawInput(
                  item,
                  depth + 1,
                  state,
                  collected,
                ) === null
              ) {
                return null;
              }
            } else {
              collected.push(item);
            }
          } else if (isPlainObject(item) || Array.isArray(item)) {
            if (
              extractTargetPathsFromRawInput(
                item,
                depth + 1,
                state,
                collected,
              ) === null
            ) {
              return null;
            }
          } else {
            return null;
          }
        }
        continue;
      }
      if (isPlainObject(value)) {
        if (
          extractTargetPathsFromRawInput(value, depth + 1, state, collected) ===
          null
        ) {
          return null;
        }
        continue;
      }
      return null;
    }

    if (
      isPlainObject(value) ||
      Array.isArray(value) ||
      (typeof value === "string" && looksLikeJsonOrNested(value.trim()))
    ) {
      if (
        extractTargetPathsFromRawInput(value, depth + 1, state, collected) ===
        null
      ) {
        return null;
      }
    }
  }

  return collected;
}

function isPathStrictlyInsideRoot(
  canonicalTarget: string,
  canonicalRoot: string,
): boolean {
  const normTarget = normalizeComparePath(canonicalTarget);
  const normRoot = normalizeComparePath(canonicalRoot);
  if (normTarget === normRoot) {
    return false;
  }
  const rel = path.relative(normRoot, normTarget);
  if (
    rel.length === 0 ||
    rel === "." ||
    /^\.\.(?:[\\/]|$)/.test(rel) ||
    path.isAbsolute(rel) ||
    rel.includes(":")
  ) {
    return false;
  }
  const segments = rel
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0)
    .map((seg) => seg.toLowerCase());
  if (segments.some((seg) => isUnsafeWorkspaceSegment(seg, false))) {
    return false;
  }
  return true;
}

function isSafeTargetPathWithinRoots(
  rawPath: string,
  canonicalRoots: readonly string[],
  relativeBaseRoot: string | undefined,
): boolean {
  if (typeof rawPath !== "string") {
    return false;
  }
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0 ||
    rawPath.includes("\0") ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f]/.test(rawPath)
  ) {
    return false;
  }
  if (isUncPath(trimmed)) {
    return false;
  }
  const withoutDrivePrefix = /^[A-Za-z]:[\\/]/.test(trimmed)
    ? trimmed.slice(2)
    : trimmed;
  if (withoutDrivePrefix.includes(":")) {
    return false;
  }
  if (process.platform === "win32" && /^[\\/]/.test(trimmed)) {
    return false;
  }

  const rawSegments = rawPath.split(/[\\/]+/);
  if (rawSegments.some((seg) => isUnsafeWorkspaceSegment(seg, true))) {
    return false;
  }

  const isExplicitAbsolute =
    process.platform === "win32"
      ? /^[A-Za-z]:[\\/]/.test(trimmed)
      : path.isAbsolute(trimmed);

  if (isExplicitAbsolute) {
    const canonicalTarget = canonicalizePathWithAncestor(trimmed);
    if (!canonicalTarget) {
      return false;
    }
    return canonicalRoots.some((root) =>
      isPathStrictlyInsideRoot(canonicalTarget, root),
    );
  }

  if (!relativeBaseRoot) {
    return false;
  }
  const candidate = path.resolve(relativeBaseRoot, trimmed);
  const canonicalTarget = canonicalizePathWithAncestor(candidate);
  if (!canonicalTarget) {
    return false;
  }
  return isPathStrictlyInsideRoot(canonicalTarget, relativeBaseRoot);
}

function hasHostVerifiedWorkspaceEditTargets(
  rawInput: unknown,
  options?: ClassifyPermissionToolCallOptions,
): boolean {
  if (!isPlainObject(rawInput)) {
    return false;
  }
  const { roots, relativeBaseRoot } = canonicalizeTrustedRoots(options);
  if (roots.length === 0) {
    return false;
  }
  const targetPaths = extractTargetPathsFromRawInput(rawInput);
  if (!targetPaths || targetPaths.length === 0) {
    return false;
  }
  return targetPaths.every((targetPath) =>
    isSafeTargetPathWithinRoots(targetPath, roots, relativeBaseRoot),
  );
}

export function classifyPermissionToolCall(
  params: AcpPermissionRequestParams,
  options?: ClassifyPermissionToolCallOptions,
): ClassifiedPermissionToolCall {
  const sessionId = sanitizePermissionText(params.sessionId, 128);
  const toolCallId = sanitizePermissionText(
    params.toolCall?.toolCallId ?? params.toolCallId ?? "",
    128,
  );
  const explicitName = sanitizePermissionText(
    params.toolCall?.name ?? params.name ?? "",
    120,
  );
  const titleLabel = sanitizePermissionText(
    params.toolCall?.title ?? params.title ?? "",
    120,
  );
  const toolName = explicitName || titleLabel || "tool";
  const normalizedName = explicitName.toLowerCase();
  const reportedKind = sanitizePermissionText(
    params.toolCall?.kind ?? "",
    40,
  ).toLowerCase();
  const rawInput =
    params.toolCall?.rawInput !== undefined
      ? params.toolCall.rawInput
      : params.rawInput;
  const rawInputSummary = summarizeRawInput(rawInput, 160);
  const dangerousInput = hasDangerousRawInputFields(rawInput);

  let verifiedKind: ClassifiedPermissionKind = "unknown";
  let hostVerifiedEdit = false;

  if (
    dangerousInput ||
    EXECUTE_TOOLS.has(normalizedName) ||
    reportedKind === "execute" ||
    reportedKind === "shell" ||
    reportedKind === "bash" ||
    reportedKind === "terminal" ||
    reportedKind === "command"
  ) {
    verifiedKind = "execute";
  } else if (
    SAFE_WORKSPACE_EDIT_TOOLS.has(normalizedName) &&
    (reportedKind === "" || reportedKind === "edit")
  ) {
    verifiedKind = "edit";
    hostVerifiedEdit = hasHostVerifiedWorkspaceEditTargets(rawInput, options);
  } else if (
    SAFE_READ_TOOLS.has(normalizedName) &&
    (reportedKind === "" || reportedKind === "read")
  ) {
    verifiedKind = "read";
  } else if (
    reportedKind === "network" ||
    reportedKind === "fetch" ||
    reportedKind === "http"
  ) {
    verifiedKind = "network";
  }

  return {
    sessionId,
    toolCallId,
    toolName,
    reportedKind: reportedKind || "unknown",
    verifiedKind,
    hostVerifiedEdit,
    rawInputSummary,
  };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export function isJsonRpcResponse(value: unknown): value is JsonRpcResponse {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") {
    return false;
  }
  const hasValidId = value.id === null || isJsonRpcId(value.id);
  const hasMethod = typeof value.method === "string";
  return hasValidId && !hasMethod && ("result" in value || "error" in value);
}

export function isJsonRpcRequest(value: unknown): value is JsonRpcRequest {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") {
    return false;
  }
  return isJsonRpcId(value.id) && typeof value.method === "string";
}

export function isJsonRpcNotification(
  value: unknown,
): value is JsonRpcNotification {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") {
    return false;
  }
  return !("id" in value) && typeof value.method === "string";
}

export function encodeJsonRpcMessage(message: JsonRpcMessage): string {
  const serialized = JSON.stringify(message);
  if (typeof serialized !== "string") {
    throw new Error("Failed to serialize JSON-RPC message");
  }
  if (serialized.includes("\n") || serialized.includes("\r")) {
    throw new Error("Serialized JSON-RPC message contains unescaped line breaks");
  }
  return `${serialized}\n`;
}

export type NdjsonParserErrorCode =
  | "FRAME_TOO_LARGE"
  | "MALFORMED_JSON"
  | "INVALID_JSON_RPC";

export class NdjsonFrameError extends Error {
  readonly code: NdjsonParserErrorCode;
  readonly rawLine?: string;

  constructor(code: NdjsonParserErrorCode, message: string, rawLine?: string) {
    super(message);
    this.name = "NdjsonFrameError";
    this.code = code;
    this.rawLine = rawLine;
  }
}

export interface NdjsonLineParserOptions {
  readonly maxFrameBytes?: number;
  readonly onMessage: (message: JsonRpcMessage) => void;
  readonly onError: (error: NdjsonFrameError) => void;
}

export interface NdjsonLineParser {
  push(chunk: Buffer | string): void;
  flush(): void;
}

export function createNdjsonLineParser(
  options: NdjsonLineParserOptions,
): NdjsonLineParser {
  const maxFrameBytes =
    options.maxFrameBytes ?? DEFAULT_MAX_NDJSON_FRAME_BYTES;
  if (!Number.isFinite(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new Error(`Invalid maxFrameBytes: ${String(maxFrameBytes)}`);
  }

  let bufferedChunks: Buffer[] = [];
  let bufferedByteLength = 0;
  let discardingOversizedFrame = false;

  const emitLine = (lineBuffer: Buffer): void => {
    const trimmed = lineBuffer.toString("utf8").trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      options.onError(
        new NdjsonFrameError(
          "MALFORMED_JSON",
          `Malformed JSON-RPC line: ${reason}`,
          trimmed.slice(0, 512),
        ),
      );
      return;
    }

    if (
      !isJsonRpcResponse(parsed) &&
      !isJsonRpcRequest(parsed) &&
      !isJsonRpcNotification(parsed)
    ) {
      options.onError(
        new NdjsonFrameError(
          "INVALID_JSON_RPC",
          "Received JSON object is not a valid JSON-RPC 2.0 message",
          trimmed.slice(0, 512),
        ),
      );
      return;
    }

    options.onMessage(parsed);
  };

  const resetFrameBuffer = (): void => {
    bufferedChunks = [];
    bufferedByteLength = 0;
  };

  const appendSlice = (slice: Buffer): void => {
    if (discardingOversizedFrame || slice.length === 0) {
      return;
    }
    if (bufferedByteLength + slice.length > maxFrameBytes) {
      resetFrameBuffer();
      discardingOversizedFrame = true;
      options.onError(
        new NdjsonFrameError(
          "FRAME_TOO_LARGE",
          `NDJSON frame exceeds maximum size of ${maxFrameBytes} bytes`,
        ),
      );
      return;
    }
    bufferedChunks.push(slice);
    bufferedByteLength += slice.length;
  };

  const push = (chunk: Buffer | string): void => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let start = 0;

    while (start < buf.length) {
      const newlineIndex = buf.indexOf(0x0a, start);
      if (newlineIndex === -1) {
        appendSlice(buf.subarray(start));
        break;
      }

      const segment = buf.subarray(start, newlineIndex);
      if (discardingOversizedFrame) {
        discardingOversizedFrame = false;
        resetFrameBuffer();
      } else if (bufferedByteLength + segment.length > maxFrameBytes) {
        resetFrameBuffer();
        options.onError(
          new NdjsonFrameError(
            "FRAME_TOO_LARGE",
            `NDJSON frame exceeds maximum size of ${maxFrameBytes} bytes`,
          ),
        );
      } else {
        appendSlice(segment);
        const lineBuffer =
          bufferedChunks.length === 1
            ? bufferedChunks[0]
            : Buffer.concat(bufferedChunks, bufferedByteLength);
        resetFrameBuffer();
        emitLine(lineBuffer);
      }
      start = newlineIndex + 1;
    }
  };

  const flush = (): void => {
    if (discardingOversizedFrame) {
      discardingOversizedFrame = false;
      resetFrameBuffer();
      return;
    }
    if (bufferedByteLength === 0) {
      return;
    }
    const lineBuffer =
      bufferedChunks.length === 1
        ? bufferedChunks[0]
        : Buffer.concat(bufferedChunks, bufferedByteLength);
    resetFrameBuffer();
    emitLine(lineBuffer);
  };

  return { push, flush };
}
