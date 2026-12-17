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
}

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
  private readonly messages: ChatMessage[] = [];
  private readonly disposables: Disposable[] = [];
  private readonly viewDisposables: Disposable[] = [];
  private view: WebviewView | undefined;
  private latestMilestone = "Ready. Type a prompt or use /compact to summarize context.";
  private streamBuffer = "";
  private turnActive = false;

  constructor(vscode: VscodeApi, callbacks: ChatViewCallbacks = {}) {
    this.vscode = vscode;
    this.callbacks = callbacks;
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
    this.messages.push({ role, content });
    if (this.view) {
      void this.view.webview.postMessage({
        type: "message",
        role,
        content,
      });
    }
  }

  replaceMessages(messages: readonly ChatMessage[]): void {
    this.messages.length = 0;
    for (const msg of messages) {
      this.messages.push({ role: msg.role, content: msg.content });
    }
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
    this.latestMilestone = text;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "milestone",
        text,
      });
    }
  }

  appendStreamChunk(chunk: string): void {
    this.streamBuffer += chunk;
    if (this.view) {
      void this.view.webview.postMessage({
        type: "streamChunk",
        chunk,
      });
    }
  }

  clearStream(): void {
    this.streamBuffer = "";
    if (this.view) {
      void this.view.webview.postMessage({
        type: "streamClear",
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
    const messages = options.messages ?? this.messages;
    const milestone = options.milestone ?? this.latestMilestone;
    const streamText = options.streamText ?? this.streamBuffer;
    const turnActive = options.turnActive ?? this.turnActive;

    const renderedMessages = messages
      .map(
        (msg) =>
          `<article class="message message-${escapeHtml(msg.role)}" aria-label="${escapeHtml(msg.role)} message">` +
          `<header class="message-role">${escapeHtml(msg.role)}</header>` +
          `<div class="message-body">${escapeHtml(msg.content)}</div>` +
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
    <button type="button" id="compact-btn" class="btn-secondary" title="Compact session context">/compact</button>
  </header>

  <div id="status-milestones" class="sr-only" aria-live="polite" aria-atomic="true">${escapeHtml(milestone)}</div>

  <main id="transcript" class="transcript" role="log" aria-label="Conversation transcript">
    ${renderedMessages}
  </main>

  <section aria-label="Live streaming response">
    <div id="stream-output" class="stream-output" aria-hidden="true">${escapeHtml(streamText)}</div>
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
      const compactBtn = document.getElementById("compact-btn");
      const cancelBtn = document.getElementById("cancel-btn");
      const transcript = document.getElementById("transcript");
      const streamOutput = document.getElementById("stream-output");
      const milestoneRegion = document.getElementById("status-milestones");
      const milestoneHint = document.querySelector(".milestone-hint");

      function appendMessageNode(role, content) {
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
          for (const item of msg.messages) {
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
          streamOutput.textContent += msg.chunk;
        } else if (msg.type === "streamClear" && streamOutput) {
          streamOutput.textContent = "";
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
