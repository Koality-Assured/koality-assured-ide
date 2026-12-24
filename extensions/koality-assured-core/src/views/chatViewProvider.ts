import { randomBytes } from "node:crypto";
import type {
  Disposable,
  VscodeApi,
  WebviewView,
  WebviewViewProvider,
} from "../vscodeApi.ts";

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
}

export interface ChatViewCallbacks {
  /**
   * Invoked when a non-empty prompt is submitted. When provided, the callback
   * owns appending the user message to the transcript upon dispatch.
   */
  readonly onPromptSubmitted?: (prompt: string) => void | Promise<void>;
  readonly onCompactRequested?: () => void | Promise<void>;
  readonly onCancelRequested?: () => void | Promise<void>;
  readonly onNewSessionRequested?: () => void | Promise<void>;
}

export interface ChatViewLimits {
  readonly maxMessages?: number;
  readonly maxMessageChars?: number;
  readonly maxTranscriptChars?: number;
  readonly maxStreamChars?: number;
  readonly maxMilestoneChars?: number;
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
const MESSAGE_TRUNCATION_NOTICE = "\n...[truncated]";
const STREAM_TRUNCATION_NOTICE = "\n...[stream output truncated]";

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
  </style>
</head>
<body>
  <header class="header-bar">
    <h1 class="header-title">Koality Agent Chat &amp; REPL</h1>
    <div class="header-actions">
      <button type="button" id="new-session-btn" class="btn-secondary" title="Start a new chat session">New</button>
      <button type="button" id="compact-btn" class="btn-secondary" title="Compact session context">/compact</button>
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

  <form id="composer-form" class="composer">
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
      const cancelBtn = document.getElementById("cancel-btn");
      const transcript = document.getElementById("transcript");
      const streamOutput = document.getElementById("stream-output");
      const diffSummary = document.getElementById("diff-summary");
      const milestoneRegion = document.getElementById("status-milestones");
      const milestoneHint = document.querySelector(".milestone-hint");
      const MAX_TRANSCRIPT_NODES = ${this.maxMessages};
      const MAX_STREAM_CHARS = ${this.maxStreamChars};
      const STREAM_TRUNCATION_NOTICE = ${JSON.stringify(STREAM_TRUNCATION_NOTICE)};
      let streamTruncated = ${JSON.stringify(this.streamTruncated)};

      function pruneTranscriptNodes() {
        if (!transcript) {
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
        } else if (msg.type === "milestone" && typeof msg.text === "string") {
          if (milestoneRegion) {
            milestoneRegion.textContent = msg.text;
          }
          if (milestoneHint) {
            milestoneHint.textContent = msg.text;
          }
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
    const msg = raw as { type?: unknown; text?: unknown };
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
