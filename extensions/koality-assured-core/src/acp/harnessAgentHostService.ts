import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import process from "node:process";
import {
  buildScrubbedEnv,
  DEFAULT_KILL_GRACE_TIMEOUT_MS,
  killProcessTree,
  resolveSafeBinaryPath,
} from "./processTree.ts";
import {
  ACP_PROTOCOL_VERSION,
  createNdjsonLineParser,
  DEFAULT_MAX_NDJSON_FRAME_BYTES,
  encodeJsonRpcMessage,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  isPlainObject,
} from "./protocol.ts";
import type {
  AcpInitializeParams,
  AcpInitializeResult,
  AcpMcpServerDescriptor,
  AcpPermissionDecision,
  AcpPermissionOption,
  AcpPermissionRequestParams,
  AcpPermissionToolCallSummary,
  AcpPermissionResponseResult,
  AcpPromptBlock,
  AcpReasoningControls,
  AcpSessionCloseResult,
  AcpSessionLoadResult,
  AcpSessionNewParams,
  AcpSessionNewResult,
  AcpSessionPromptResult,
  AcpSessionUpdate,
  AcpSessionUpdateNotificationParams,
  JsonRpcError,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  NdjsonLineParser,
} from "./protocol.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CONCURRENT_PERMISSION_REQUESTS = 4;
const GRACEFUL_STOP_WAIT_MS = 250;

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`ACP RPC error ${code}: ${message}`);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export class AcpRequestTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP request "${method}" timed out after ${timeoutMs}ms`);
    this.name = "AcpRequestTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export interface AcpProcessExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface AcpPermissionRequestEvent {
  readonly params: AcpPermissionRequestParams;
  readonly handled: boolean;
  readonly respond: (decision: AcpPermissionDecision) => void;
}

export type AcpPermissionRequestHandler = (
  params: AcpPermissionRequestParams,
) => AcpPermissionDecision | Promise<AcpPermissionDecision>;

export interface HarnessAgentHostEventMap {
  sessionUpdate: [params: AcpSessionUpdateNotificationParams];
  permissionRequest: [event: AcpPermissionRequestEvent];
  stderr: [chunk: string];
  error: [error: Error];
  exit: [info: AcpProcessExitInfo];
}

export interface HarnessAgentHostOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowedEnvKeys?: readonly string[];
  readonly pathEnv?: string;
  readonly requestTimeoutMs?: number;
  readonly killGraceTimeoutMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxConcurrentPermissionRequests?: number;
  readonly onPermissionRequest?: AcpPermissionRequestHandler;
  readonly spawnProcess?: typeof spawn;
}

export interface AcpRequestOptions {
  readonly timeoutMs?: number;
}

export interface AcpNewSessionOptions extends AcpRequestOptions {
  readonly model?: string;
  readonly reasoning?: AcpReasoningControls;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

function normalizePermissionOptions(
  rawOptions: unknown,
): readonly AcpPermissionOption[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const normalized: AcpPermissionOption[] = [];
  for (const entry of rawOptions) {
    if (!isPlainObject(entry)) {
      continue;
    }
    if (typeof entry.optionId !== "string" || entry.optionId.trim().length === 0) {
      continue;
    }
    const kind = typeof entry.kind === "string" ? entry.kind : undefined;
    const name = typeof entry.name === "string" ? entry.name : undefined;
    normalized.push({
      optionId: entry.optionId,
      ...(kind !== undefined ? { kind } : {}),
      ...(name !== undefined ? { name } : {}),
    });
  }
  return normalized;
}

function buildPermissionResponseResult(
  params: AcpPermissionRequestParams,
  decision: AcpPermissionDecision,
): AcpPermissionResponseResult {
  const options = normalizePermissionOptions(params.options);
  if (decision === "deny") {
    const rejectOption = options.find(
      (opt) => opt.kind === "reject_once" || opt.optionId === "deny",
    );
    return rejectOption
      ? {
          decision,
          outcome: { outcome: "selected", optionId: rejectOption.optionId },
        }
      : { decision, outcome: { outcome: "cancelled" } };
  }

  const matched = options.find(
    (opt) => opt.kind === decision || opt.optionId === decision,
  );
  return {
    decision,
    outcome: {
      outcome: "selected",
      optionId: matched?.optionId ?? decision,
    },
  };
}

function isValidPermissionDecision(
  value: unknown,
): value is AcpPermissionDecision {
  return value === "allow_once" || value === "allow_session" || value === "deny";
}

function normalizePromptBlocks(
  blocksOrText: string | readonly AcpPromptBlock[],
): readonly AcpPromptBlock[] {
  if (typeof blocksOrText === "string") {
    return [{ type: "text", text: blocksOrText }];
  }
  if (!Array.isArray(blocksOrText) || blocksOrText.length === 0) {
    throw new Error("Prompt must be a non-empty string or block array");
  }
  return blocksOrText;
}

export class HarnessAgentHostService {
  private readonly command: string;
  private readonly args: readonly string[];
  private readonly cwd?: string;
  private readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  private readonly allowedEnvKeys: readonly string[];
  private readonly pathEnv?: string;
  private readonly requestTimeoutMs: number;
  private readonly killGraceTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxConcurrentPermissionRequests: number;
  private readonly spawnProcess: typeof spawn;
  private readonly emitter = new EventEmitter();
  private readonly pendingRequests = new Map<JsonRpcId, PendingRequest>();
  private readonly activeSessionIds = new Set<string>();

  private permissionHandler?: AcpPermissionRequestHandler;
  private child: ChildProcess | undefined;
  private parser: NdjsonLineParser | undefined;
  private nextRequestId = 1;
  private pendingPermissionCount = 0;
  private state: "idle" | "starting" | "running" | "stopping" = "idle";
  private stopPromise: Promise<void> | undefined;
  private lastSessionNewPayload: AcpSessionNewParams | undefined;

  constructor(options: HarnessAgentHostOptions) {
    this.command = options.command;
    this.args = options.args ?? [];
    this.cwd = options.cwd;
    this.extraEnv = options.env;
    this.allowedEnvKeys = options.allowedEnvKeys ?? [];
    this.pathEnv = options.pathEnv;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.killGraceTimeoutMs =
      options.killGraceTimeoutMs ?? DEFAULT_KILL_GRACE_TIMEOUT_MS;
    this.maxFrameBytes =
      options.maxFrameBytes ?? DEFAULT_MAX_NDJSON_FRAME_BYTES;
    this.maxConcurrentPermissionRequests =
      typeof options.maxConcurrentPermissionRequests === "number" &&
      Number.isFinite(options.maxConcurrentPermissionRequests) &&
      options.maxConcurrentPermissionRequests > 0
        ? Math.floor(options.maxConcurrentPermissionRequests)
        : DEFAULT_MAX_CONCURRENT_PERMISSION_REQUESTS;
    this.permissionHandler = options.onPermissionRequest;
    this.spawnProcess = options.spawnProcess ?? spawn;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /**
   * The exact session/new params payload written to the agent's stdin last
   * time a session was created (payload verification surface for the
   * reasoning-forwarding contract).
   */
  get lastSessionNewParams(): AcpSessionNewParams | undefined {
    return this.lastSessionNewPayload;
  }

  get isRunning(): boolean {
    return (
      this.state === "running" &&
      this.child !== undefined &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  setPermissionHandler(
    handler: AcpPermissionRequestHandler | undefined,
  ): void {
    this.permissionHandler = handler;
  }

  on<K extends keyof HarnessAgentHostEventMap>(
    event: K,
    listener: (...args: HarnessAgentHostEventMap[K]) => void,
  ): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  once<K extends keyof HarnessAgentHostEventMap>(
    event: K,
    listener: (...args: HarnessAgentHostEventMap[K]) => void,
  ): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  off<K extends keyof HarnessAgentHostEventMap>(
    event: K,
    listener: (...args: HarnessAgentHostEventMap[K]) => void,
  ): this {
    this.emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  async start(): Promise<void> {
    if (this.state !== "idle") {
      throw new Error(
        `Cannot start HarnessAgentHostService in state "${this.state}"`,
      );
    }
    this.state = "starting";

    let spawned: ChildProcess;
    try {
      const resolvedBinary = resolveSafeBinaryPath(this.command, this.pathEnv);
      const scrubbedEnv = buildScrubbedEnv(this.extraEnv, this.allowedEnvKeys);
      spawned = this.spawnProcess(resolvedBinary, [...this.args], {
        cwd: this.cwd,
        env: scrubbedEnv,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      this.child = spawned;
      this.parser = createNdjsonLineParser({
        maxFrameBytes: this.maxFrameBytes,
        onMessage: (message) => this.handleIncomingMessage(message),
        onError: (err) => this.emitError(err),
      });
    } catch (err) {
      this.cleanupAfterExit();
      throw err;
    }

    spawned.stdin?.on("error", (err) => {
      if (this.state !== "stopping") {
        this.emitError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    spawned.stdout?.on("data", (chunk: Buffer | string) => {
      this.parser?.push(chunk);
    });

    spawned.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.emitter.emit("stderr", text);
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const onSpawn = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        spawned.off("error", onEarlyError);
        spawned.off("exit", onEarlyExit);
        if (this.state !== "starting" || this.child !== spawned) {
          reject(new Error("Agent host startup aborted before spawn completed"));
          return;
        }
        this.state = "running";
        this.attachProcessLifecycleListeners(spawned);
        resolve();
      };

      const onEarlyError = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        spawned.off("spawn", onSpawn);
        spawned.off("exit", onEarlyExit);
        if (this.state !== "stopping") {
          this.cleanupAfterExit(spawned);
        }
        reject(err);
      };

      const onEarlyExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        spawned.off("spawn", onSpawn);
        spawned.off("error", onEarlyError);
        if (this.state !== "stopping") {
          this.cleanupAfterExit(spawned);
        }
        reject(
          new Error(
            `Agent process exited before startup completed (code=${String(code)}, signal=${String(signal)})`,
          ),
        );
      };

      spawned.once("spawn", onSpawn);
      spawned.once("error", onEarlyError);
      spawned.once("exit", onEarlyExit);
    });
  }

  async initialize(
    params?: Partial<Omit<AcpInitializeParams, "protocolVersion">>,
    options?: AcpRequestOptions,
  ): Promise<AcpInitializeResult> {
    const payload: AcpInitializeParams = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: params?.clientCapabilities ?? {},
      clientInfo: params?.clientInfo ?? {
        name: "koality-assured-ide",
        version: "0.1.0",
      },
    };
    return this.sendRequest<AcpInitializeResult>(
      "initialize",
      payload,
      options,
    );
  }

  async newSession(
    cwd: string,
    mcpServers: readonly AcpMcpServerDescriptor[] = [],
    options?: AcpNewSessionOptions,
  ): Promise<AcpSessionNewResult> {
    if (!cwd || typeof cwd !== "string") {
      throw new Error("newSession requires a non-empty cwd string");
    }
    const model =
      typeof options?.model === "string" && options.model.trim().length > 0
        ? options.model.trim()
        : undefined;
    const reasoning =
      options?.reasoning && Number.isFinite(options.reasoning.thinkingBudget)
        ? {
            thinkingBudget: Math.max(0, Math.round(options.reasoning.thinkingBudget)),
            effort: typeof options.reasoning.effort === "string" ? options.reasoning.effort : "",
          }
        : undefined;
    const payload: AcpSessionNewParams =
      model !== undefined && reasoning !== undefined
        ? { cwd, mcpServers, model, reasoning }
        : model !== undefined
          ? { cwd, mcpServers, model }
          : reasoning !== undefined
            ? { cwd, mcpServers, reasoning }
            : { cwd, mcpServers };
    this.lastSessionNewPayload = payload;
    const result = await this.sendRequest<AcpSessionNewResult>(
      "session/new",
      payload,
      options,
    );
    if (
      result &&
      typeof result.sessionId === "string" &&
      result.sessionId.length > 0
    ) {
      this.activeSessionIds.add(result.sessionId);
    }
    return result;
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly AcpMcpServerDescriptor[] = [],
    options?: AcpRequestOptions,
  ): Promise<AcpSessionLoadResult> {
    if (!sessionId || !cwd) {
      throw new Error("loadSession requires non-empty sessionId and cwd");
    }
    const result = await this.sendRequest<AcpSessionLoadResult>(
      "session/load",
      { sessionId, cwd, mcpServers },
      options,
    );
    this.activeSessionIds.add(sessionId);
    return result;
  }

  async prompt(
    sessionId: string,
    blocksOrText: string | readonly AcpPromptBlock[],
    options?: AcpRequestOptions,
  ): Promise<AcpSessionPromptResult> {
    if (!sessionId) {
      throw new Error("prompt requires a non-empty sessionId");
    }
    const promptBlocks = normalizePromptBlocks(blocksOrText);
    return this.sendRequest<AcpSessionPromptResult>(
      "session/prompt",
      { sessionId, prompt: promptBlocks },
      options,
    );
  }

  async cancel(sessionId: string): Promise<void> {
    if (!sessionId) {
      throw new Error("cancel requires a non-empty sessionId");
    }
    const notification: JsonRpcNotification = {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    };
    await this.writeMessage(notification);
  }

  async closeSession(
    sessionId: string,
    options?: AcpRequestOptions,
  ): Promise<AcpSessionCloseResult> {
    if (!sessionId) {
      throw new Error("closeSession requires a non-empty sessionId");
    }
    try {
      return await this.sendRequest<AcpSessionCloseResult>(
        "session/close",
        { sessionId },
        options,
      );
    } finally {
      this.activeSessionIds.delete(sessionId);
    }
  }

  async stop(): Promise<void> {
    if (this.state === "stopping" && this.stopPromise !== undefined) {
      return this.stopPromise;
    }
    if (this.state === "idle" || this.child === undefined) {
      this.rejectAllPending(new Error("HarnessAgentHostService stopped"));
      this.state = "idle";
      this.stopPromise = undefined;
      return;
    }

    this.state = "stopping";
    this.rejectAllPending(new Error("HarnessAgentHostService stopped"));

    const targetChild = this.child;
    let currentStopPromise: Promise<void> | undefined = undefined;
    currentStopPromise = (async () => {
      try {
        if (targetChild.stdin && !targetChild.stdin.destroyed) {
          targetChild.stdin.end();
        }

        const exitedGracefully = await this.waitForExit(
          targetChild,
          GRACEFUL_STOP_WAIT_MS,
        );
        if (!exitedGracefully) {
          await killProcessTree(targetChild, this.killGraceTimeoutMs);
          await this.waitForExit(targetChild, this.killGraceTimeoutMs);
        }
      } finally {
        this.cleanupAfterExit(targetChild);
        if (this.stopPromise === currentStopPromise) {
          this.stopPromise = undefined;
        }
      }
    })();

    this.stopPromise = currentStopPromise;
    return currentStopPromise;
  }

  private attachProcessLifecycleListeners(spawned: ChildProcess): void {
    spawned.on("error", (err) => {
      if (this.child === spawned) {
        this.emitError(err);
      }
    });

    spawned.on("exit", (code, signal) => {
      if (this.child === spawned) {
        this.parser?.flush();
        const reason = new Error(
          `Agent process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        );
        this.rejectAllPending(reason);
        this.cleanupAfterExit(spawned);
      }
      this.emitter.emit("exit", { code, signal });
    });
  }

  private cleanupAfterExit(targetChild?: ChildProcess): void {
    if (targetChild && this.child !== targetChild) {
      return;
    }
    this.child = undefined;
    this.parser = undefined;
    this.activeSessionIds.clear();
    this.pendingPermissionCount = 0;
    this.state = "idle";
    this.stopPromise = undefined;
  }

  private waitForExit(
    targetChild: ChildProcess,
    timeoutMs: number,
  ): Promise<boolean> {
    if (targetChild.exitCode !== null || targetChild.signalCode !== null) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const finish = (
        exited: boolean,
        timerHandle?: ReturnType<typeof setTimeout>,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timerHandle !== undefined) {
          clearTimeout(timerHandle);
        }
        targetChild.off("exit", onExit);
        resolve(exited);
      };

      const onExit = (): void => finish(true, timer);

      targetChild.once("exit", onExit);
      if (targetChild.exitCode !== null || targetChild.signalCode !== null) {
        finish(true);
        return;
      }

      const timer = setTimeout(
        () => finish(false, timer),
        Math.max(0, timeoutMs),
      );
      timer.unref?.();
    });
  }

  private emitError(error: Error): void {
    if (this.emitter.listenerCount("error") > 0) {
      this.emitter.emit("error", error);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id);
      if (pending.timer !== undefined) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
  }

  private sendRequest<R>(
    method: string,
    params: unknown,
    options?: AcpRequestOptions,
  ): Promise<R> {
    if (!this.isRunning || !this.child?.stdin || this.child.stdin.destroyed) {
      return Promise.reject(
        new Error(`Cannot send "${method}": agent process is not running`),
      );
    }

    const id = this.nextRequestId++;
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;
    const request: JsonRpcRequest<unknown> = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    return new Promise<R>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pendingRequests.get(id);
          if (!entry) {
            return;
          }
          this.pendingRequests.delete(id);
          entry.reject(new AcpRequestTimeoutError(method, timeoutMs));
        }, timeoutMs);
        timer.unref?.();
      }

      this.pendingRequests.set(id, {
        method,
        resolve: resolve as (result: unknown) => void,
        reject,
        timer,
      });

      this.writeMessage(request as JsonRpcMessage).catch((err) => {
        const entry = this.pendingRequests.get(id);
        if (!entry) {
          return;
        }
        this.pendingRequests.delete(id);
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
        }
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private writeMessage(message: JsonRpcMessage): Promise<void> {
    const stdin = this.child?.stdin;
    if (!this.isRunning || !stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(
        new Error("Cannot write JSON-RPC message: agent stdin is not writable"),
      );
    }
    let frame: string;
    try {
      frame = encodeJsonRpcMessage(message);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return new Promise<void>((resolve, reject) => {
      stdin.write(frame, "utf8", (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  private sendResponse(
    id: JsonRpcId,
    result?: unknown,
    error?: JsonRpcError,
  ): void {
    const response: JsonRpcResponse = error
      ? { jsonrpc: "2.0", id, error }
      : { jsonrpc: "2.0", id, result: result ?? {} };

    this.writeMessage(response).catch((err) => {
      if (this.isRunning) {
        this.emitError(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleIncomingMessage(message: JsonRpcMessage): void {
    if (isJsonRpcResponse(message)) {
      this.handleResponse(message);
      return;
    }

    if (isJsonRpcNotification(message)) {
      this.handleNotification(message);
      return;
    }

    if (isJsonRpcRequest(message)) {
      this.handleIncomingRequest(message);
    }
  }

  private handleResponse(response: JsonRpcResponse): void {
    if (response.id === null) {
      if (response.error) {
        this.emitError(
          new AcpRpcError(
            response.error.code,
            response.error.message,
            response.error.data,
          ),
        );
      }
      return;
    }

    const pending = this.pendingRequests.get(response.id);
    if (!pending) {
      return;
    }
    this.pendingRequests.delete(response.id);
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }

    if (response.error) {
      pending.reject(
        new AcpRpcError(
          response.error.code,
          response.error.message,
          response.error.data,
        ),
      );
      return;
    }

    pending.resolve(response.result);
  }

  private handleNotification(notification: JsonRpcNotification): void {
    if (notification.method !== "session/update") {
      return;
    }
    const rawParams: unknown = notification.params;
    if (
      !isPlainObject(rawParams) ||
      typeof rawParams.sessionId !== "string" ||
      !isPlainObject(rawParams.update) ||
      typeof rawParams.update.sessionUpdate !== "string"
    ) {
      this.emitError(new Error("Received malformed session/update notification"));
      return;
    }

    const eventParams: AcpSessionUpdateNotificationParams = {
      sessionId: rawParams.sessionId,
      update: rawParams.update as unknown as AcpSessionUpdate,
    };
    this.emitter.emit("sessionUpdate", eventParams);
  }

  private handleIncomingRequest(request: JsonRpcRequest): void {
    if (request.method !== "session/request_permission") {
      this.sendResponse(request.id, undefined, {
        code: -32601,
        message: `Method not found: ${request.method}`,
      });
      return;
    }

    const rawParams: unknown = request.params;
    if (
      !isPlainObject(rawParams) ||
      typeof rawParams.sessionId !== "string" ||
      rawParams.sessionId.trim().length === 0
    ) {
      this.sendResponse(request.id, undefined, {
        code: -32602,
        message: "Invalid session/request_permission params",
      });
      return;
    }

    if (!this.activeSessionIds.has(rawParams.sessionId)) {
      this.sendResponse(request.id, undefined, {
        code: -32602,
        message: `Unknown or inactive sessionId: ${rawParams.sessionId}`,
      });
      return;
    }

    const normalizedToolCall: AcpPermissionToolCallSummary | undefined = isPlainObject(
      rawParams.toolCall,
    )
      ? {
          toolCallId:
            typeof rawParams.toolCall.toolCallId === "string"
              ? rawParams.toolCall.toolCallId
              : "",
          ...(typeof rawParams.toolCall.title === "string"
            ? { title: rawParams.toolCall.title }
            : {}),
          ...(typeof rawParams.toolCall.name === "string"
            ? { name: rawParams.toolCall.name }
            : {}),
          ...(typeof rawParams.toolCall.kind === "string"
            ? { kind: rawParams.toolCall.kind }
            : {}),
          ...(rawParams.toolCall.rawInput !== undefined
            ? { rawInput: rawParams.toolCall.rawInput }
            : {}),
        }
      : undefined;

    const params: AcpPermissionRequestParams = {
      sessionId: rawParams.sessionId,
      ...(normalizedToolCall !== undefined ? { toolCall: normalizedToolCall } : {}),
      ...(typeof rawParams.toolCallId === "string"
        ? { toolCallId: rawParams.toolCallId }
        : {}),
      ...(typeof rawParams.name === "string" ? { name: rawParams.name } : {}),
      ...(typeof rawParams.title === "string" ? { title: rawParams.title } : {}),
      ...(rawParams.rawInput !== undefined ? { rawInput: rawParams.rawInput } : {}),
      options: normalizePermissionOptions(rawParams.options),
    };

    if (this.pendingPermissionCount >= this.maxConcurrentPermissionRequests) {
      this.sendResponse(
        request.id,
        buildPermissionResponseResult(params, "deny"),
      );
      return;
    }

    const targetChild = this.child;
    this.pendingPermissionCount += 1;
    let responded = false;
    const respondOnce = (decision: AcpPermissionDecision): void => {
      if (responded) {
        return;
      }
      responded = true;
      if (!this.isRunning || this.child !== targetChild) {
        return;
      }
      this.pendingPermissionCount = Math.max(0, this.pendingPermissionCount - 1);
      const safeDecision: AcpPermissionDecision =
        this.activeSessionIds.has(params.sessionId) &&
        isValidPermissionDecision(decision)
          ? decision
          : "deny";
      this.sendResponse(
        request.id,
        buildPermissionResponseResult(params, safeDecision),
      );
    };

    if (this.permissionHandler) {
      const handler = this.permissionHandler;
      if (this.emitter.listenerCount("permissionRequest") > 0) {
        this.emitter.emit("permissionRequest", {
          params,
          handled: true,
          respond: () => {
            // Handled by registered permission handler.
          },
        } satisfies AcpPermissionRequestEvent);
      }

      Promise.resolve()
        .then(() => handler(params))
        .then(
          (decision) => {
            respondOnce(decision);
          },
          (err) => {
            this.emitError(err instanceof Error ? err : new Error(String(err)));
            respondOnce("deny");
          },
        );
      return;
    }

    if (this.emitter.listenerCount("permissionRequest") > 0) {
      this.emitter.emit("permissionRequest", {
        params,
        handled: false,
        respond: respondOnce,
      } satisfies AcpPermissionRequestEvent);
      return;
    }

    // Fail closed when no permission handler or listener is registered.
    respondOnce("deny");
  }
}
