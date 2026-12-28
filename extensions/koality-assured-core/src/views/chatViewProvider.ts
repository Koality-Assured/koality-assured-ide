import { randomBytes } from "node:crypto";
import type {
  Disposable,
  VscodeApi,
  WebviewView,
  WebviewViewProvider,
} from "../vscodeApi.ts";
import {
  THINKING_MAX_TOKENS,
  THINKING_MIN_TOKENS,
  describeReasoningControls,
  type ReasoningControls,
  type ReasoningEffort,
} from "../telemetry/modelCatalog.ts";

export interface ChatMessage {
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
}

export interface ChatRenderOptions {
  readonly nonce?: string;
  readonly messages?: readonly ChatMessage[];
  readonly milestone?: string;
  readonly streamText?: string;
  readonly turnActive?: boolean;
  readonly reasoning?: ReasoningControls;
}

export type ReasoningControlSource = "budget" | "effort";

export interface ChatViewCallbacks {
  /**
   * Invoked when a non-empty prompt is submitted. When provided, the callback
   * owns appending the user message to the transcript upon dispatch.
   */
  readonly onPromptSubmitted?: (prompt: string) => void | Promise<void>;
  readonly onCompactRequested?: () => void | Promise<void>;
  readonly onCancelRequested?: () => void | Promise<void>;
  readonly onNewSessionRequested?: () => void | Promise<void>;
  /** Slider, snap preset, or effort selector change from the control row. */
  readonly onReasoningControlsChanged?: (
    source: ReasoningControlSource,
    value: number | string
  ) => void | Promise<void>;
  /** `/thinking` or `/effort` typed into the composer. */
  readonly onReasoningCommand?: (text: string) => void | Promise<void>;
  /** Local LLM HUD manual refresh (composer `/local` or header button). */
  readonly onLocalHudRequested?: () => void | Promise<void>;
  /** Staged command explicitly run by the user (Enter on a staged chip). */
  readonly onRunStagedCommand?: (command: string) => void | Promise<void>;
}

export interface ChatViewLimits {
  readonly maxMessages?: number;
  readonly maxMessageChars?: number;
  readonly maxTranscriptChars?: number;
  readonly maxStreamChars?: number;
  readonly maxMilestoneChars?: number;
  readonly maxLocalHudChars?: number;
}

export interface DiffSummaryHunk {
  readonly type: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly preview: string;
}

/** Structured, already-bounded diff summary surfaced from the overlay worker. */
export interface DiffSummaryPayload {
  readonly fileKey: string;
  readonly runIndex: number;
  readonly final: boolean;
  readonly degraded: boolean;
  readonly insertions: number;
  readonly deletions: number;
  readonly hunkCount: number;
  readonly hunks: readonly DiffSummaryHunk[];
  readonly diagnosticsSuppressed: boolean;
  readonly diagnosticsStable: boolean;
}

export const DIFF_SUMMARY_MAX_HUNKS = 8;
export const DIFF_SUMMARY_MAX_PREVIEW_CHARS = 160;
export const DIFF_SUMMARY_MAX_FILE_KEY_CHARS = 120;

export const DEFAULT_CHAT_MAX_MESSAGES = 200;
export const DEFAULT_CHAT_MAX_MESSAGE_CHARS = 32_768;
export const DEFAULT_CHAT_MAX_TRANSCRIPT_CHARS = 512_000;
export const DEFAULT_CHAT_MAX_STREAM_CHARS = 256_000;
export const DEFAULT_CHAT_MAX_MILESTONE_CHARS = 4_096;
export const DEFAULT_MAX_LOCAL_HUD_CHARS = 4_096;
const MESSAGE_TRUNCATION_NOTICE = "\n...[truncated]";
const STREAM_TRUNCATION_NOTICE = "\n...[stream output truncated]";
const LOCAL_HUD_TRUNCATION_NOTICE = "\n...[hud truncated]";

const HTML_ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * Escapes untrusted text before inserting into HTML markup or attributes.
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
}

export function createCspNonce(): string {
  return randomBytes(16).toString("base64");
}

export class ChatViewProvider implements WebviewViewProvider, Disposable {
  static readonly viewType = "koality.chatView";

  private readonly vscode: VscodeApi;
  private readonly callbacks: ChatViewCallbacks;
  private readonly maxMessages: number;
  private readonly maxMessageChars: number;
  private readonly maxTranscriptChars: number;
  private readonly maxStreamChars: number;
  private readonly maxMilestoneChars: number;
  private readonly messages: ChatMessage[] = [];
  private readonly disposables: Disposable[] = [];
  private readonly viewDisposables: Disposable[] = [];
  private view: WebviewView | undefined;
  private latestMilestone = "Ready. Type a prompt or use /compact to summarize context.";
  private streamBuffer = "";
  private streamTruncated = false;
  private turnActive = false;
  private reasoningState: ReasoningControls = { thinkingBudget: 0, effort: "" };
  private maxLocalHudChars: number;

  constructor(
    vscode: VscodeApi,
    callbacks: ChatViewCallbacks = {},
    limits: ChatViewLimits = {},
  ) {
    this.vscode = vscode;
    this.callbacks = callbacks;
    this.maxMessages =
      typeof limits.maxMessages === "number" &&
      Number.isFinite(limits.maxMessages) &&
      limits.maxMessages > 0
        ? Math.floor(limits.maxMessages)
        : DEFAULT_CHAT_MAX_MESSAGES;
    this.maxMessageChars =
      typeof limits.maxMessageChars === "number" &&
      Number.isFinite(limits.maxMessageChars) &&
      limits.maxMessageChars > 0
        ? Math.floor(limits.maxMessageChars)
        : DEFAULT_CHAT_MAX_MESSAGE_CHARS;
    this.maxTranscriptChars =
      typeof limits.maxTranscriptChars === "number" &&
      Number.isFinite(limits.maxTranscriptChars) &&
      limits.maxTranscriptChars > 0
        ? Math.floor(limits.maxTranscriptChars)
        : DEFAULT_CHAT_MAX_TRANSCRIPT_CHARS;
    this.maxStreamChars =
      typeof limits.maxStreamChars === "number" &&
      Number.isFinite(limits.maxStreamChars) &&
      limits.maxStreamChars > 0
        ? Math.floor(limits.maxStreamChars)
        : DEFAULT_CHAT_MAX_STREAM_CHARS;
    this.maxMilestoneChars =
      typeof limits.maxMilestoneChars === "number" &&
      Number.isFinite(limits.maxMilestoneChars) &&
      limits.maxMilestoneChars > 0
        ? Math.floor(limits.maxMilestoneChars)
        : DEFAULT_CHAT_MAX_MILESTONE_CHARS;
    this.maxLocalHudChars =
      typeof limits.maxLocalHudChars === "number" &&
      Number.isFinite(limits.maxLocalHudChars) &&
      limits.maxLocalHudChars > 0
        ? Math.floor(limits.maxLocalHudChars)
        : DEFAULT_MAX_LOCAL_HUD_CHARS;
  }

  private clampText(content: string, maxChars: number): string {
    if (content.length <= maxChars) {
      return content;
    }
    if (maxChars <= MESSAGE_TRUNCATION_NOTICE.length) {
      return content.slice(0, maxChars);
    }
    return `${content.slice(0, maxChars - MESSAGE_TRUNCATION_NOTICE.length)}${MESSAGE_TRUNCATION_NOTICE}`;
  }

  private clampMessageContent(content: string): string {
    return this.clampText(content, this.maxMessageChars);
  }

  private clampMilestoneText(text: string): string {
    return this.clampText(text, this.maxMilestoneChars);
  }

  private enforceTranscriptBounds(): void {
    while (this.messages.length > this.maxMessages) {
      this.messages.shift();
    }
    let totalChars = 0;
    for (const msg of this.messages) {
      totalChars += msg.content.length;
    }
    while (this.messages.length > 1 && totalChars > this.maxTranscriptChars) {
      const removed = this.messages.shift();
      if (removed) {
        totalChars -= removed.content.length;
      }
    }
  }

  private disposeViewSubscriptions(): void {
    while (this.viewDisposables.length > 0) {
      this.viewDisposables.pop()?.dispose();
    }
  }

  resolveWebviewView(webviewView: WebviewView): void {
    this.disposeViewSubscriptions();
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [],
    };

    this.refreshHtml();

    const messageSub = webviewView.webview.onDidReceiveMessage((raw) => {
      void this.handleWebviewMessage(raw);
    });
    this.viewDisposables.push(messageSub);

    if (webviewView.onDidDispose) {
      const disposeSub = webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.disposeViewSubscriptions();
        }
      });
      this.viewDisposables.push(disposeSub);
    }
  }

  focus(): void {
    if (this.view?.show) {
      this.view.show(false);
    }
  }

  appendMessage(role: ChatMessage["role"], content: string): void {
    const boundedContent = this.clampMessageContent(content);
    this.messages.push({ role, content: boundedContent });
    this.enforceTranscriptBounds();
    if (this.view) {
      void this.view.webview.postMessage({
        type: "message",
        role,
        content: boundedContent,
      });
    }
  }

  replaceMessages(messages: readonly ChatMessage[]): void {
    this.messages.length = 0;
    const tail =
      messages.length > this.maxMessages
        ? messages.slice(messages.length - this.maxMessages)
        : messages;
    for (const msg of tail) {
      this.messages.push({
        role: msg.role,
        content: this.clampMessageContent(msg.content),
      });
    }
    this.enforceTranscriptBounds();
    if (this.view) {
      void this.view.webview.postMessage({
        type: "replaceMessages",
        messages: this.messages.map((msg) => ({ role: msg.role, content: msg.content })),
      });
    }
  }

  getMessages(): readonly ChatMessage[] {
    return this.messages.map((msg) => ({ role: msg.role, content: msg.content }));
  }

  getLatestMilestone(): string {
    return this.latestMilestone;
  }

  getStreamBuffer(): string {
    return this.streamBuffer;
  }

  isTurnActive(): boolean {
    return this.turnActive;
  }

  setTurnActive(active: boolean): void {
    this.turnActive = active;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "turnState",
        active,
      });
    }
  }

  async cancelTurn(): Promise<void> {
    if (this.callbacks.onCancelRequested) {
      await this.callbacks.onCancelRequested();
    } else {
      await this.vscode.commands.executeCommand("koality.cancelTurn");
    }
  }

  async submitPrompt(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    if (this.callbacks.onPromptSubmitted) {
      await this.callbacks.onPromptSubmitted(trimmed);
    } else {
      this.appendMessage("user", trimmed);
      this.postMilestone("Prompt queued for Koality Harness.");
    }
  }

  postMilestone(text: string): void {
    const safeText = typeof text === "string" ? text : String(text ?? "");
    const bounded = this.clampMilestoneText(safeText);
    this.latestMilestone = bounded;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "milestone",
        text: bounded,
      });
    }
  }

  /** Current reasoning controls shown in the composer control row. */
  getReasoningState(): ReasoningControls {
    return { ...this.reasoningState };
  }

  /**
   * Stores and renders the reasoning controls. Safe before the webview
   * resolves: renderHtml() seeds the control row from this state.
   */
  setReasoningState(state: ReasoningControls): void {
    const normalized: ReasoningControls = {
      thinkingBudget: Math.min(
        THINKING_MAX_TOKENS,
        Math.max(0, Math.round(state.thinkingBudget) || 0)
      ),
      effort: (["", "low", "medium", "high"] as const).includes(
        state.effort as ReasoningEffort
      )
        ? (state.effort as ReasoningEffort)
        : "",
    };
    this.reasoningState = normalized;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "reasoningState",
        thinkingBudget: normalized.thinkingBudget,
        effort: normalized.effort,
        description: describeReasoningControls(normalized),
      });
    }
  }

  /** Renders a bounded Local LLM HUD block produced on explicit refresh. */
  postLocalHud(text: string): void {
    const safeText = typeof text === "string" ? text : String(text ?? "");
    let bounded = safeText;
    if (bounded.length > this.maxLocalHudChars) {
      bounded =
        this.maxLocalHudChars <= LOCAL_HUD_TRUNCATION_NOTICE.length
          ? bounded.slice(0, this.maxLocalHudChars)
          : `${bounded.slice(0, this.maxLocalHudChars - LOCAL_HUD_TRUNCATION_NOTICE.length)}${LOCAL_HUD_TRUNCATION_NOTICE}`;
    }
    if (this.view) {
      void this.view.webview.postMessage({
        type: "localHud",
        text: bounded,
      });
    }
  }

  appendStreamChunk(chunk: string): void {
    if (!chunk || this.streamTruncated) {
      return;
    }
    let delta = chunk;
    if (this.maxStreamChars <= STREAM_TRUNCATION_NOTICE.length) {
      const remaining = Math.max(0, this.maxStreamChars - this.streamBuffer.length);
      if (chunk.length > remaining) {
        delta = chunk.slice(0, remaining);
        this.streamTruncated = true;
      }
    } else {
      const maxPayloadChars = this.maxStreamChars - STREAM_TRUNCATION_NOTICE.length;
      if (this.streamBuffer.length + chunk.length > maxPayloadChars) {
        const room = Math.max(0, maxPayloadChars - this.streamBuffer.length);
        delta = `${chunk.slice(0, room)}${STREAM_TRUNCATION_NOTICE}`;
        this.streamTruncated = true;
      }
    }
    if (!delta) {
      return;
    }
    this.streamBuffer += delta;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "streamChunk",
        chunk: delta,
      });
    }
  }

  clearStream(): void {
    this.streamBuffer = "";
    this.streamTruncated = false;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "streamClear",
      });
    }
  }

  /**
   * Posts a bounded live diff summary (counts + hunk previews) from the
   * streaming overlay worker. High-frequency: rendered into an aria-hidden
   * region per the screen-reader audio-flooding mitigation.
   */
  postDiffSummary(payload: DiffSummaryPayload): void {
    const fileKey = this.clampText(
      typeof payload.fileKey === "string" ? payload.fileKey : "",
      DIFF_SUMMARY_MAX_FILE_KEY_CHARS,
    );
    const hunks = (Array.isArray(payload.hunks) ? payload.hunks : [])
      .slice(0, DIFF_SUMMARY_MAX_HUNKS)
      .map((hunk) => ({
        type: String(hunk?.type ?? "changed"),
        oldStart: Number(hunk?.oldStart) || 0,
        newStart: Number(hunk?.newStart) || 0,
        preview: this.clampText(String(hunk?.preview ?? ""), DIFF_SUMMARY_MAX_PREVIEW_CHARS),
      }));
    if (this.view) {
      void this.view.webview.postMessage({
        type: "diffSummary",
        fileKey,
        runIndex: Number(payload.runIndex) || 0,
        final: payload.final === true,
        degraded: payload.degraded === true,
        insertions: Math.max(0, Number(payload.insertions) || 0),
        deletions: Math.max(0, Number(payload.deletions) || 0),
        hunkCount: Math.max(0, Number(payload.hunkCount) || 0),
        hunks,
        diagnosticsSuppressed: payload.diagnosticsSuppressed === true,
        diagnosticsStable: payload.diagnosticsStable === true,
      });
    }
  }

  refreshHtml(): void {
    if (!this.view) {
      return;
    }
    this.view.webview.html = this.renderHtml({
      messages: this.messages,
      milestone: this.latestMilestone,
      streamText: this.streamBuffer,
      turnActive: this.turnActive,
      reasoning: this.reasoningState,
    });
  }

  renderHtml(options: ChatRenderOptions = {}): string {
    const nonce = options.nonce ?? createCspNonce();
    const rawMessages = options.messages ?? this.messages;
    const messages =
      rawMessages.length > this.maxMessages
        ? rawMessages.slice(rawMessages.length - this.maxMessages)
        : rawMessages;
    const milestone = this.clampMilestoneText(
      typeof options.milestone === "string" ? options.milestone : this.latestMilestone
    );
    const rawStreamText = options.streamText ?? this.streamBuffer;
    const streamText =
      rawStreamText.length > this.maxStreamChars
        ? `${rawStreamText.slice(0, Math.max(0, this.maxStreamChars - STREAM_TRUNCATION_NOTICE.length))}${STREAM_TRUNCATION_NOTICE}`
        : rawStreamText;
    const turnActive = options.turnActive ?? this.turnActive;
    const reasoning: ReasoningControls = options.reasoning ?? this.reasoningState;
    const reasoningDescription = describeReasoningControls(reasoning);
    const reasoningOff = reasoning.thinkingBudget === 0;

    const renderedMessages = messages
      .map(
        (msg) =>
          `<article class="message message-${escapeHtml(msg.role)}" aria-label="${escapeHtml(msg.role)} message">` +
          `<header class="message-role">${escapeHtml(msg.role)}</header>` +
          `<div class="message-body">${escapeHtml(this.clampMessageContent(msg.content))}</div>` +
          `</article>`
      )
      .join("\n");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${escapeHtml(nonce)}';" />
  <title>Koality Agent Chat &amp; REPL</title>
  <style>
    :root {
      color-scheme: light dark;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 12px;
      font-family: var(--vscode-font-family, system-ui, -apple-system, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground, #cccccc);
      background: var(--vscode-sideBar-background, #1e1e1e);
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-height: 100vh;
    }
    :focus-visible {
      outline: 2px solid var(--vscode-focusBorder, #007fd4);
      outline-offset: 2px;
    }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    .header-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border-bottom: 1px solid var(--vscode-panel-border, #3c3c3c);
      padding-bottom: 8px;
    }
    .header-title {
      margin: 0;
      font-size: 13px;
      font-weight: 600;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .transcript {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 8px;
      overflow-y: auto;
    }
    .message {
      border: 1px solid var(--vscode-panel-border, #3c3c3c);
      border-radius: 4px;
      padding: 8px;
      background: var(--vscode-editor-background, #252526);
    }
    .message-role {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      opacity: 0.8;
      margin-bottom: 4px;
    }
    .message-body {
      white-space: pre-wrap;
      word-break: break-word;
    }
    .stream-output {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      white-space: pre-wrap;
      padding: 6px 8px;
      border-left: 2px solid var(--vscode-textLink-foreground, #3794ff);
      background: var(--vscode-textBlockQuote-background, rgba(127, 127, 127, 0.1));
      min-height: 24px;
    }
    .diff-summary {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
      padding: 4px 8px;
      color: var(--vscode-descriptionForeground, #9d9d9d);
      min-height: 0;
    }
    .composer {
      display: flex;
      flex-direction: column;
      gap: 8px;
      border-top: 1px solid var(--vscode-panel-border, #3c3c3c);
      padding-top: 8px;
    }
    .reasoning-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      font-size: 12px;
    }
    .reasoning-label {
      font-weight: 500;
    }
    .reasoning-presets {
      display: flex;
      gap: 4px;
    }
    .reasoning-preset {
      padding: 2px 8px;
      font-size: 11px;
    }
    #thinking-slider {
      flex: 1 1 120px;
      min-width: 100px;
    }
    #thinking-value {
      font-variant-numeric: tabular-nums;
      opacity: 0.9;
    }
    select {
      border-radius: 4px;
      border: 1px solid var(--vscode-input-border, #3c3c3c);
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #cccccc);
      padding: 3px 6px;
      font-size: 12px;
    }
    .composer-label {
      font-size: 12px;
      font-weight: 500;
    }
    textarea {
      width: 100%;
      min-height: 68px;
      resize: vertical;
      padding: 8px;
      border-radius: 4px;
      border: 1px solid var(--vscode-input-border, #3c3c3c);
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #cccccc);
      font-family: inherit;
      font-size: inherit;
    }
    .composer-actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .composer-buttons {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    button {
      cursor: pointer;
      border-radius: 4px;
      border: 1px solid transparent;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 500;
    }
    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #ffffff);
    }
    .btn-secondary {
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ffffff);
    }
    .staged-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      min-height: 0;
    }
    .staged-row:empty + .staged-hint:empty {
      display: none;
    }
    .staged-cmd {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 3px 8px;
    }
    .staged-dismiss {
      padding: 3px 6px;
      font-size: 11px;
    }
    .staged-hint {
      font-size: 11px;
      opacity: 0.8;
    }
  </style>
</head>
<body>
  <header class="header-bar">
    <h1 class="header-title">Koality Agent Chat &amp; REPL</h1>
    <div class="header-actions">
      <button type="button" id="new-session-btn" class="btn-secondary" title="Start a new chat session">New</button>
      <button type="button" id="compact-btn" class="btn-secondary" title="Compact session context">/compact</button>
      <button type="button" id="local-hud-btn" class="btn-secondary" title="Refresh the Local LLM HUD (manual loopback probe)">Local</button>
    </div>
  </header>

  <div id="status-milestones" class="sr-only" aria-live="polite" aria-atomic="true">${escapeHtml(milestone)}</div>

  <main id="transcript" class="transcript" role="log" aria-label="Conversation transcript">
    ${renderedMessages}
  </main>

  <section aria-label="Live streaming response">
    <div id="stream-output" class="stream-output" aria-hidden="true">${escapeHtml(streamText)}</div>
  </section>

  <section aria-label="Streaming diff overlay summary">
    <div id="diff-summary" class="diff-summary" aria-hidden="true"></div>
  </section>

  <section aria-label="Local LLM HUD">
    <div id="local-hud" class="diff-summary" aria-live="off"></div>
  </section>

  <section aria-label="Staged terminal commands">
    <div id="staged-row" class="staged-row" role="list" aria-label="Staged terminal commands (Tab to stage, Enter to run, Esc to dismiss)"></div>
    <div id="staged-hint" class="staged-hint" aria-hidden="true"></div>
  </section>

  <form id="composer-form" class="composer">
    <div class="reasoning-row" role="group" aria-label="Reasoning controls">
      <span class="reasoning-label">Thinking</span>
      <input type="range" id="thinking-slider" name="thinking" min="${THINKING_MIN_TOKENS}" max="${THINKING_MAX_TOKENS}" step="1024" value="${reasoning.thinkingBudget > 0 ? reasoning.thinkingBudget : 8192}" aria-label="Thinking token budget slider"${reasoningOff ? " disabled" : ""} />
      <span id="thinking-value">${escapeHtml(reasoningDescription)}</span>
      <div class="reasoning-presets" aria-label="Thinking snap presets">
        <button type="button" class="reasoning-preset" data-budget="2048" title="Low preset (2,048 tokens)">2k</button>
        <button type="button" class="reasoning-preset" data-budget="8192" title="Medium preset (8,192 tokens)">8k</button>
        <button type="button" class="reasoning-preset" data-budget="16384" title="High preset (16,384 tokens)">16k</button>
        <button type="button" class="reasoning-preset" id="thinking-off-btn" title="Turn thinking off">Off</button>
      </div>
      <label for="effort-select" class="reasoning-label">Effort</label>
      <select id="effort-select" aria-label="Reasoning effort selector">
        <option value="off"${reasoning.thinkingBudget === 0 ? " selected" : ""}>off</option>
        <option value="low"${reasoning.effort === "low" ? " selected" : ""}>low</option>
        <option value="medium"${reasoning.effort === "medium" ? " selected" : ""}>medium</option>
        <option value="high"${reasoning.effort === "high" ? " selected" : ""}>high</option>
      </select>
    </div>
    <label for="prompt-input" class="composer-label">Prompt</label>
    <textarea id="prompt-input" name="prompt" placeholder="Ask Koality Harness or enter a slash command..."></textarea>
    <div class="composer-actions">
      <span class="milestone-hint" aria-hidden="true">${escapeHtml(milestone)}</span>
      <div class="composer-buttons">
        <button type="button" id="cancel-btn" class="btn-secondary"${turnActive ? "" : " disabled"}>Stop</button>
        <button type="submit" id="send-btn" class="btn-primary">Send</button>
      </div>
    </div>
  </form>

  <script nonce="${escapeHtml(nonce)}">
    (function () {
      const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
      const form = document.getElementById("composer-form");
      const input = document.getElementById("prompt-input");
      const newSessionBtn = document.getElementById("new-session-btn");
      const compactBtn = document.getElementById("compact-btn");
      const localHudBtn = document.getElementById("local-hud-btn");
      const cancelBtn = document.getElementById("cancel-btn");
      const transcript = document.getElementById("transcript");
      const streamOutput = document.getElementById("stream-output");
      const diffSummary = document.getElementById("diff-summary");
      const localHud = document.getElementById("local-hud");
      const thinkingSlider = document.getElementById("thinking-slider");
      const thinkingValue = document.getElementById("thinking-value");
      const effortSelect = document.getElementById("effort-select");
      const milestoneRegion = document.getElementById("status-milestones");
      const milestoneHint = document.querySelector(".milestone-hint");
      const stagedRow = document.getElementById("staged-row");
      const stagedHint = document.getElementById("staged-hint");
      const MAX_TRANSCRIPT_NODES = ${this.maxMessages};
      const MAX_STAGED_COMMANDS = 3;
      const MAX_STAGED_COMMAND_CHARS = 512;
      const MAX_PROPOSED_COMMANDS = 8;
      // Shell-ish fenced code blocks proposed by the agent (bounded scan).
      const SHELL_LANGS = new Set(["", "bash", "sh", "shell", "zsh", "powershell", "pwsh", "ps1", "cmd", "bat"]);
      const FENCE = new RegExp(String.fromCharCode(96, 96, 96) + "([A-Za-z0-9_-]*)\\r?\\n([\\\\s\\\\S]*?)" + String.fromCharCode(96, 96, 96), "g");
      let proposedCommands = [];
      let stagedCommands = [];
      const MAX_STREAM_CHARS = ${this.maxStreamChars};
      const STREAM_TRUNCATION_NOTICE = ${JSON.stringify(STREAM_TRUNCATION_NOTICE)};
      let streamTruncated = ${JSON.stringify(this.streamTruncated)};
      let applyingReasoningState = ${JSON.stringify({
        thinkingBudget: reasoning.thinkingBudget,
        effort: reasoning.effort,
      })};

      function applyReasoningStateToControls(state) {
        if (thinkingSlider) {
          if (state.thinkingBudget > 0) {
            thinkingSlider.value = String(state.thinkingBudget);
            thinkingSlider.disabled = false;
          } else {
            thinkingSlider.disabled = true;
          }
        }
        if (effortSelect) {
          effortSelect.value = state.thinkingBudget === 0 ? "off" : state.effort;
        }
        if (thinkingValue) {
          thinkingValue.textContent = String(state.description || "off");
        }
      }

      function postReasoningChange(source, value) {
        if (!vscode) {
          return;
        }
        vscode.postMessage({ type: "reasoningChange", source: source, value: value });
      }

      if (thinkingSlider) {
        thinkingSlider.addEventListener("input", function () {
          if (thinkingSlider.disabled) {
            return;
          }
          postReasoningChange("budget", Number(thinkingSlider.value));
        });
      }

      if (effortSelect) {
        effortSelect.addEventListener("change", function () {
          postReasoningChange("effort", effortSelect.value);
        });
      }

      const presetButtons =
        typeof document.querySelectorAll === "function" ? document.querySelectorAll(".reasoning-preset") : [];
      for (const presetButton of presetButtons) {
        presetButton.addEventListener("click", function () {
          if (presetButton.id === "thinking-off-btn") {
            postReasoningChange("effort", "off");
            return;
          }
          const budget = Number(presetButton.getAttribute("data-budget"));
          if (budget > 0) {
            postReasoningChange("budget", budget);
          }
        });
      }

      function extractProposedCommands(content) {
        const found = [];
        if (typeof content !== "string") {
          return found;
        }
        FENCE.lastIndex = 0;
        let match;
        while ((match = FENCE.exec(content)) !== null && found.length < MAX_PROPOSED_COMMANDS) {
          const lang = String(match[1] || "").toLowerCase();
          if (!SHELL_LANGS.has(lang)) {
            continue;
          }
          const body = String(match[2] || "").trim();
          if (!body || body.length > MAX_STAGED_COMMAND_CHARS || body.indexOf("\\n") >= 0) {
            continue;
          }
          if (found.indexOf(body) === -1) {
            found.push(body);
          }
        }
        return found;
      }

      function refreshProposedCommands(content, role) {
        if (role !== "assistant") {
          return;
        }
        proposedCommands = extractProposedCommands(content);
        stagedCommands = stagedCommands.filter(function (cmd) {
          return proposedCommands.indexOf(cmd) !== -1;
        });
        renderStagedRow();
      }

      function renderStagedRow() {
        if (!stagedRow) {
          return;
        }
        while (stagedRow.firstChild) {
          stagedRow.removeChild(stagedRow.firstChild);
        }
        for (const command of stagedCommands) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "staged-cmd";
          chip.setAttribute("role", "listitem");
          chip.title = "Enter: run this command (blocked for destructive commands). Esc: dismiss.";
          chip.textContent = "$ " + command;
          chip.addEventListener("click", function () {
            runStagedCommand(command);
          });
          const dismiss = document.createElement("button");
          dismiss.type = "button";
          dismiss.className = "staged-dismiss";
          dismiss.title = "Dismiss staged command";
          dismiss.textContent = "\\u00d7";
          dismiss.setAttribute("aria-label", "Dismiss staged command");
          dismiss.addEventListener("click", function () {
            stagedCommands = stagedCommands.filter(function (c) { return c !== command; });
            renderStagedRow();
          });
          stagedRow.appendChild(chip);
          stagedRow.appendChild(dismiss);
        }
        if (stagedHint) {
          stagedHint.textContent = stagedCommands.length > 0
            ? "Staged: Enter in the empty composer runs the first staged command; Esc dismisses. Auto-run is disabled for destructive commands."
            : "";
        }
      }

      function runStagedCommand(command) {
        stagedCommands = stagedCommands.filter(function (c) { return c !== command; });
        renderStagedRow();
        if (vscode) {
          vscode.postMessage({ type: "runStagedCommand", command: command });
        }
      }

      function pruneTranscriptNodes() {        if (!transcript) {
          return;
        }
        if (typeof transcript.removeChild === "function") {
          while (transcript.children && transcript.children.length > MAX_TRANSCRIPT_NODES) {
            const oldest = transcript.firstChild || transcript.children[0];
            if (!oldest) {
              break;
            }
            transcript.removeChild(oldest);
          }
        } else if (Array.isArray(transcript.children) && transcript.children.length > MAX_TRANSCRIPT_NODES) {
          transcript.children.splice(0, transcript.children.length - MAX_TRANSCRIPT_NODES);
        }
      }

      function appendMessageNode(role, content) {
        if (!transcript) {
          return;
        }
        const article = document.createElement("article");
        article.className = "message message-" + role;
        const header = document.createElement("header");
        header.className = "message-role";
        header.textContent = role;
        const body = document.createElement("div");
        body.className = "message-body";
        body.textContent = content;
        article.appendChild(header);
        article.appendChild(body);
        transcript.appendChild(article);
        pruneTranscriptNodes();
      }

      if (form && input) {
        input.addEventListener("keydown", function (event) {
          const hasStaged = stagedCommands.length > 0;
          if (event.key === "Tab" && hasStaged === false) {
            const next = proposedCommands.find(function (cmd) {
              return stagedCommands.indexOf(cmd) === -1;
            });
            if (next) {
              event.preventDefault();
              stagedCommands.push(next);
              if (stagedCommands.length > MAX_STAGED_COMMANDS) {
                stagedCommands = stagedCommands.slice(stagedCommands.length - MAX_STAGED_COMMANDS);
              }
              renderStagedRow();
            }
            return;
          }
          if (event.key === "Enter" && hasStaged && input.value.trim() === "" && !event.shiftKey) {
            // Staged-command run: Enter on the empty composer runs the first
            // staged command instead of submitting an empty prompt.
            event.preventDefault();
            runStagedCommand(stagedCommands[0]);
            return;
          }
          if (event.key === "Escape" && hasStaged) {
            event.preventDefault();
            stagedCommands = [];
            renderStagedRow();
          }
        });
        form.addEventListener("submit", function (event) {
          event.preventDefault();
          const text = input.value.trim();
          if (!text) {
            return;
          }
          if (text === "/compact") {
            if (vscode) {
              vscode.postMessage({ type: "compact" });
            }
          } else if (text === "/new") {
            if (vscode) {
              vscode.postMessage({ type: "newSession" });
            }
          } else if (text === "/local") {
            if (vscode) {
              vscode.postMessage({ type: "localHudRequest" });
            }
          } else if (text === "/thinking" || text.startsWith("/thinking ")) {
            if (vscode) {
              vscode.postMessage({ type: "reasoningCommand", text: text });
            }
          } else if (text === "/effort" || text.startsWith("/effort ")) {
            if (vscode) {
              vscode.postMessage({ type: "reasoningCommand", text: text });
            }
          } else {
            if (vscode) {
              vscode.postMessage({ type: "prompt", text: text });
            } else {
              appendMessageNode("user", text);
            }
          }
          input.value = "";
        });
      }

      if (newSessionBtn) {
        newSessionBtn.addEventListener("click", function () {
          if (vscode) {
            vscode.postMessage({ type: "newSession" });
          }
        });
      }

      if (compactBtn) {
        compactBtn.addEventListener("click", function () {
          if (vscode) {
            vscode.postMessage({ type: "compact" });
          }
        });
      }

      if (localHudBtn) {
        localHudBtn.addEventListener("click", function () {
          if (vscode) {
            vscode.postMessage({ type: "localHudRequest" });
          }
        });
      }

      if (cancelBtn) {
        cancelBtn.addEventListener("click", function () {
          if (cancelBtn.disabled) {
            return;
          }
          if (vscode) {
            vscode.postMessage({ type: "cancel" });
          }
        });
      }

      window.addEventListener("message", function (event) {
        const msg = event.data;
        if (!msg || typeof msg !== "object") {
          return;
        }
        if (msg.type === "message" && typeof msg.content === "string") {
          appendMessageNode(String(msg.role || "assistant"), msg.content);
          refreshProposedCommands(msg.content, String(msg.role || "assistant"));
        } else if (msg.type === "replaceMessages" && Array.isArray(msg.messages) && transcript) {
          transcript.textContent = "";
          if (typeof transcript.removeChild === "function") {
            while (transcript.children && transcript.children.length > 0) {
              const child = transcript.firstChild || transcript.children[0];
              if (!child) {
                break;
              }
              transcript.removeChild(child);
            }
          } else if (Array.isArray(transcript.children)) {
            transcript.children.length = 0;
          }
          const boundedItems =
            msg.messages.length > MAX_TRANSCRIPT_NODES
              ? msg.messages.slice(msg.messages.length - MAX_TRANSCRIPT_NODES)
              : msg.messages;
          for (const item of boundedItems) {
            if (item && typeof item.content === "string") {
              appendMessageNode(String(item.role || "assistant"), item.content);
            }
          }
          const lastAssistant = boundedItems.filter(function (item) {
            return item && String(item.role) === "assistant" && typeof item.content === "string";
          }).pop();
          if (lastAssistant) {
            refreshProposedCommands(lastAssistant.content, "assistant");
          }
        } else if (msg.type === "milestone" && typeof msg.text === "string") {
          if (milestoneRegion) {
            milestoneRegion.textContent = msg.text;
          }
          if (milestoneHint) {
            milestoneHint.textContent = msg.text;
          }
        } else if (msg.type === "reasoningState" && typeof msg.thinkingBudget === "number") {
          applyingReasoningState = {
            thinkingBudget: msg.thinkingBudget,
            effort: typeof msg.effort === "string" ? msg.effort : "",
            description: typeof msg.description === "string" ? msg.description : "off",
          };
          applyReasoningStateToControls(applyingReasoningState);
        } else if (msg.type === "localHud" && typeof msg.text === "string" && localHud) {
          localHud.textContent = msg.text;
        } else if (msg.type === "turnState" && typeof msg.active === "boolean" && cancelBtn) {
          cancelBtn.disabled = !msg.active;
        } else if (msg.type === "streamChunk" && typeof msg.chunk === "string" && streamOutput) {
          if (!streamTruncated && msg.chunk.length > 0) {
            const current = streamOutput.textContent || "";
            if (MAX_STREAM_CHARS <= STREAM_TRUNCATION_NOTICE.length) {
              const remaining = Math.max(0, MAX_STREAM_CHARS - current.length);
              streamOutput.textContent = current + msg.chunk.slice(0, remaining);
              if (msg.chunk.length > remaining) {
                streamTruncated = true;
              }
            } else {
              const maxPayload = MAX_STREAM_CHARS - STREAM_TRUNCATION_NOTICE.length;
              if (current.length + msg.chunk.length > maxPayload) {
                const room = Math.max(0, maxPayload - current.length);
                streamOutput.textContent = current + msg.chunk.slice(0, room) + STREAM_TRUNCATION_NOTICE;
                streamTruncated = true;
              } else {
                streamOutput.textContent = current + msg.chunk;
              }
            }
          }
        } else if (msg.type === "streamClear" && streamOutput) {
          streamOutput.textContent = "";
          streamTruncated = false;
          if (diffSummary) {
            diffSummary.textContent = "";
          }
        } else if (msg.type === "diffSummary" && diffSummary && typeof msg.fileKey === "string") {
          const lines = [
            "[diff] " + msg.fileKey +
              " +" + (typeof msg.insertions === "number" ? msg.insertions : 0) +
              " -" + (typeof msg.deletions === "number" ? msg.deletions : 0) +
              " (" + (typeof msg.hunkCount === "number" ? msg.hunkCount : 0) + " hunk(s))" +
              (msg.degraded ? " [degraded]" : "") +
              (msg.final ? " [final]" : "") +
              " diagnostics: " + (msg.diagnosticsSuppressed ? "suppressed (streaming)" : "flowing"),
          ];
          const boundedHunks = Array.isArray(msg.hunks) ? msg.hunks.slice(0, 8) : [];
          for (const hunk of boundedHunks) {
            if (hunk && typeof hunk.preview === "string") {
              lines.push(
                "  #" + hunk.type + " @" + hunk.oldStart + "->" + hunk.newStart + " " + hunk.preview
              );
            }
          }
          diffSummary.textContent = lines.join("\\n");
        }
      });
    })();
  </script>
</body>
</html>`;
  }

  private async handleWebviewMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") {
      return;
    }
    const msg = raw as { type?: unknown; text?: unknown; source?: unknown; value?: unknown; command?: unknown };
    if (msg.type === "newSession") {
      if (this.callbacks.onNewSessionRequested) {
        await this.callbacks.onNewSessionRequested();
      } else {
        await this.vscode.commands.executeCommand("koality.newSession");
      }
      return;
    }
    if (msg.type === "compact") {
      if (this.callbacks.onCompactRequested) {
        await this.callbacks.onCompactRequested();
      } else {
        await this.vscode.commands.executeCommand("koality.compactSession");
      }
      return;
    }
    if (msg.type === "cancel") {
      await this.cancelTurn();
      return;
    }
    if (msg.type === "prompt" && typeof msg.text === "string") {
      await this.submitPrompt(msg.text);
      return;
    }
    if (msg.type === "reasoningChange" && this.callbacks.onReasoningControlsChanged) {
      const source = msg.source === "effort" ? "effort" : msg.source === "budget" ? "budget" : undefined;
      const value = typeof msg.value === "number" || typeof msg.value === "string" ? msg.value : undefined;
      if (source && value !== undefined) {
        await this.callbacks.onReasoningControlsChanged(source, value);
      }
      return;
    }
    if (msg.type === "reasoningCommand" && typeof msg.text === "string") {
      if (this.callbacks.onReasoningCommand) {
        await this.callbacks.onReasoningCommand(msg.text);
      }
      return;
    }
    if (msg.type === "localHudRequest") {
      if (this.callbacks.onLocalHudRequested) {
        await this.callbacks.onLocalHudRequested();
      }
      return;
    }
    if (msg.type === "runStagedCommand" && typeof msg.command === "string") {
      const command = msg.command.trim().slice(0, 512);
      if (command.length > 0 && this.callbacks.onRunStagedCommand) {
        await this.callbacks.onRunStagedCommand(command);
      }
    }
  }

  dispose(): void {
    this.disposeViewSubscriptions();
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
    this.view = undefined;
  }
}
