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
