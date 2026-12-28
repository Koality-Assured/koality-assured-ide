/**
 * Semantic merge canvas (Slice 9): a WebviewPanel rendering Base / Ours /
 * Theirs / Resolution for each conflicted region of a 3-way merge and
 * applying the chosen resolution.
 *
 * Security invariants (mirroring ChatViewProvider):
 * - Strict CSP with a per-render nonce; `default-src 'none'`.
 * - Every dynamic string (labels, file paths, diff/merge line content) is
 *   HTML-escaped before insertion; the inline script renders exclusively via
 *   textContent-style static markup, never innerHTML of untrusted data.
 * - Section payloads are clamped to bounded render sizes.
 * - Applying a resolution to a file happens only through the explicit
 *   "Apply" button -> bounded exclusive-write path (mergeApply.ts); the
 *   canvas itself is preview-only.
 */

import type { Disposable, VscodeApi, WebviewPanelLike } from "../vscodeApi.ts";
import { createCspNonce, escapeHtml } from "./chatViewProvider.ts";
import type {
  MergeResolutionChoice,
  ThreeWayMergeResult,
} from "../diffs/threeWayMerge.ts";

export const SEMANTIC_MERGE_VIEW_TYPE = "koality.semanticMerge";
export const DEFAULT_MERGE_MAX_RENDER_CHARS = 20_000;
const RENDER_TRUNCATION_NOTICE = "\n...[render truncated]";

export interface MergeViewState {
  readonly merge: ThreeWayMergeResult;
  readonly label: string;
  /** When set, "Apply resolution" writes via the bounded apply path. */
  readonly filePath?: string;
  /** Exact base snapshot the merge was computed against (stale check). */
  readonly baseText: string;
  readonly resolvedChoices: ReadonlyMap<number, MergeResolutionChoice>;
  readonly applyError?: string;
}

export interface SemanticMergePanelCallbacks {
  readonly onResolve?: (
    conflictIndex: number,
    choice: MergeResolutionChoice
  ) => void | Promise<void>;
  readonly onApply?: () => void | Promise<void>;
}

export class SemanticMergePanel implements Disposable {
  private readonly vscode: VscodeApi;
  private readonly callbacks: SemanticMergePanelCallbacks;
  private readonly maxRenderChars: number;
  private panel: WebviewPanelLike | undefined;
  private state: MergeViewState | undefined;
  private messageDisposable: { dispose(): void } | undefined;
  private disposed = false;

  constructor(
    vscode: VscodeApi,
    callbacks: SemanticMergePanelCallbacks = {},
    options: { readonly maxRenderChars?: number } = {},
  ) {
    this.vscode = vscode;
    this.callbacks = callbacks;
    this.maxRenderChars =
      typeof options.maxRenderChars === "number" &&
      Number.isFinite(options.maxRenderChars) &&
      options.maxRenderChars > 0
        ? options.maxRenderChars
        : DEFAULT_MERGE_MAX_RENDER_CHARS;
  }

  /**
   * Opens (or updates) the merge canvas. Returns false when the environment
   * cannot host a webview panel; callers degrade with a milestone message.
   */
  open(state: MergeViewState): boolean {
    if (this.disposed) {
      return false;
    }
    this.state = state;
    const createPanel = this.vscode.window.createWebviewPanel;
    if (!createPanel) {
      return false;
    }
    if (!this.panel) {
      const created = createPanel(SEMANTIC_MERGE_VIEW_TYPE, "Koality Semantic Merge", {
        preserveFocus: true,
      });
      if (!created) {
        return false;
      }
      this.panel = created;
      this.messageDisposable = this.panel.webview.onDidReceiveMessage((raw) => {
        // Return the handler promise so awaiters (tests) synchronize with the
        // handled message; VS Code ignores listener return values.
        return this.handleMessage(raw);
      });
      if (this.panel.onDidDispose) {
        this.panel.onDidDispose(() => {
          this.panel = undefined;
          this.messageDisposable = undefined;
        });
      }
    }
    this.panel.webview.html = this.renderHtml(state);
    return true;
  }

  update(state: MergeViewState): boolean {
    if (!this.panel) {
      return this.open(state);
    }
    this.state = state;
    this.panel.webview.html = this.renderHtml(state);
    return true;
  }

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  private clamp(value: string): string {
    if (value.length <= this.maxRenderChars) {
      return value;
    }
    return `${value.slice(0, Math.max(0, this.maxRenderChars - RENDER_TRUNCATION_NOTICE.length))}${RENDER_TRUNCATION_NOTICE}`;
  }

  renderHtml(state: MergeViewState, nonceOverride?: string): string {
    const nonce = nonceOverride ?? createCspNonce();
    const merge = state.merge;
    const conflicts = merge.conflicts;
    const unresolved = conflicts.filter((c) => !state.resolvedChoices.has(c.index));
    const canApply =
      typeof state.filePath === "string" &&
      state.filePath.length > 0 &&
      unresolved.length === 0 &&
      !state.applyError;

    const conflictSections = conflicts
      .map((conflict) => {
        const choice = state.resolvedChoices.get(conflict.index);
        const resolutionLines = choice
          ? choice === "ours"
            ? conflict.oursLines
            : choice === "theirs"
              ? conflict.theirsLines
              : conflict.baseLines
          : [];
        const resolutionText =
          choice !== undefined && resolutionLines.length > 0
            ? this.clamp(resolutionLines.join("\n"))
            : "(unresolved)";
        return `
  <section class="conflict" aria-label="Conflict ${conflict.index + 1} of ${conflicts.length}">
    <header class="conflict-header">
      <h3>Conflict ${conflict.index + 1} / ${conflicts.length}</h3>
      <span class="semantic-key">symbol: ${escapeHtml(conflict.semanticKey)}</span>
    </header>
    <div class="columns">
      <div class="column">
        <h4>Base</h4>
        <pre>${escapeHtml(this.clamp(conflict.baseLines.join("\n")))}</pre>
      </div>
      <div class="column">
        <h4>Ours</h4>
        <pre>${escapeHtml(this.clamp(conflict.oursLines.join("\n")))}</pre>
      </div>
      <div class="column">
        <h4>Theirs</h4>
        <pre>${escapeHtml(this.clamp(conflict.theirsLines.join("\n")))}</pre>
      </div>
      <div class="column">
        <h4>Resolution</h4>
        <pre id="resolution-${conflict.index}">${escapeHtml(resolutionText)}</pre>
      </div>
    </div>
    <div class="resolution-actions">
      <button type="button" class="btn" data-index="${conflict.index}" data-choice="ours"${choice === "ours" ? " disabled" : ""}>Keep Ours</button>
      <button type="button" class="btn" data-index="${conflict.index}" data-choice="theirs"${choice === "theirs" ? " disabled" : ""}>Keep Theirs</button>
      <button type="button" class="btn" data-index="${conflict.index}" data-choice="base"${choice === "base" ? " disabled" : ""}>Keep Base</button>
    </div>
  </section>`;
      })
      .join("\n");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${escapeHtml(nonce)}';" />
  <title>Koality Semantic Merge</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 12px;
      font-family: var(--vscode-font-family, system-ui, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--vscode-foreground, #cccccc);
      background: var(--vscode-editor-background, #1e1e1e);
    }
    :focus-visible {
      outline: 2px solid var(--vscode-focusBorder, #007fd4);
      outline-offset: 2px;
    }
    h1 { font-size: 15px; margin: 0 0 8px; }
    h3 { margin: 0; font-size: 13px; }
    h4 { margin: 0 0 4px; font-size: 11px; text-transform: uppercase; opacity: 0.8; }
    .toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; }
    .status { font-size: 12px; opacity: 0.85; }
    .conflict { border: 1px solid var(--vscode-panel-border, #3c3c3c); border-radius: 4px; padding: 8px; margin-bottom: 10px; }
    .conflict-header { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .semantic-key { font-size: 11px; opacity: 0.75; word-break: break-all; }
    .columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
    pre {
      margin: 0; padding: 6px; white-space: pre-wrap; word-break: break-word;
      font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
      background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.1));
      border-left: 2px solid var(--vscode-panel-border, #3c3c3c);
      max-height: 260px; overflow: auto;
    }
    .resolution-actions { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
    .btn {
      cursor: pointer; border: 1px solid transparent; border-radius: 4px;
      padding: 4px 10px; font-size: 12px;
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ffffff);
    }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .apply-error { color: var(--vscode-errorForeground, #f48771); font-size: 12px; }
  </style>
</head>
<body>
  <h1>Semantic Merge: ${escapeHtml(this.clamp(state.label))}</h1>
  <div class="toolbar">
    <span class="status">
      ${conflicts.length} conflict(s), ${escapeHtml(String(merge.cleanRegionCount))} clean region(s)
      ${merge.degraded ? "- [degraded diff: manual resolution required, no auto-merge]" : ""}
      ${unresolved.length > 0 ? `- ${unresolved.length} unresolved` : "- all resolved"}
      ${state.filePath ? `- target: ${escapeHtml(this.clamp(state.filePath))}` : "(preview only)"}
    </span>
    <button type="button" id="apply-btn" class="btn"${canApply ? "" : " disabled"}>Apply Resolution to File</button>
  </div>
  ${state.applyError ? `<p class="apply-error">${escapeHtml(this.clamp(state.applyError))}</p>` : ""}
  ${conflicts.length === 0 ? '<p class="status">No conflicts: the merge resolved cleanly.</p>' : conflictSections}
  <script nonce="${escapeHtml(nonce)}">
    (function () {
      const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
      function post(message) {
        if (vscode) {
          vscode.postMessage(message);
        }
      }
      var buttons = document.querySelectorAll("button[data-choice]");
      for (var i = 0; i < buttons.length; i += 1) {
        buttons[i].addEventListener("click", function (event) {
          var target = event.currentTarget;
          post({
            type: "resolveConflict",
            index: Number(target.getAttribute("data-index")),
            choice: target.getAttribute("data-choice"),
          });
        });
      }
      var applyBtn = document.getElementById("apply-btn");
      if (applyBtn) {
        applyBtn.addEventListener("click", function () {
          if (applyBtn.disabled) { return; }
          post({ type: "applyResolution" });
        });
      }
    })();
  </script>
</body>
</html>`;
  }

  private async handleMessage(raw: unknown): Promise<void> {
    try {
      if (!raw || typeof raw !== "object" || !this.state) {
        return;
      }
      const msg = raw as { type?: unknown; index?: unknown; choice?: unknown };
      if (msg.type === "resolveConflict") {
        const index =
          typeof msg.index === "number" && Number.isInteger(msg.index) ? msg.index : -1;
        const choice =
          msg.choice === "ours" || msg.choice === "theirs" || msg.choice === "base"
            ? msg.choice
            : undefined;
        if (index < 0 || index >= this.state.merge.conflicts.length || !choice) {
          return;
        }
        await this.callbacks.onResolve?.(index, choice);
        return;
      }
      if (msg.type === "applyResolution") {
        await this.callbacks.onApply?.();
      }
    } catch {
      // Never reject: event listeners that return promises would surface
      // unhandled rejections on the extension host.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.messageDisposable?.dispose();
    this.messageDisposable = undefined;
    if (this.panel) {
      this.panel.dispose();
      this.panel = undefined;
    }
    this.state = undefined;
  }
}
