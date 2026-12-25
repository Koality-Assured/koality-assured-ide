import {
  StatusBarAlignment,
  type Disposable,
  type StatusBarItem,
  type VscodeApi,
} from "./vscodeApi.ts";
import type { MeteringSnapshot } from "./telemetry/modelCatalog.ts";
import {
  GENERIC_PROVIDER_FAILURE_NOTICE,
  type FrontierDeferralState,
  type ProviderFailureBadgeState,
} from "./telemetry/frontierDeferral.ts";

export type AgentStartupMode = "agent" | "editor";

export interface ContextUsageSummary {
  readonly usedTokens: number;
  readonly limitTokens: number;
  readonly percentage: number;
  readonly severity: "normal" | "warning" | "error";
  readonly text: string;
}

export function formatContextUsage(usedTokens: number, limitTokens: number): ContextUsageSummary {
  const safeUsed = Math.max(0, Math.round(usedTokens));
  const safeLimit = Math.max(0, Math.round(limitTokens));
  const rawPct = safeLimit > 0 ? Math.round((safeUsed / safeLimit) * 100) : 0;
  const percentage = Math.max(0, Math.min(100, rawPct));
  const severity: "normal" | "warning" | "error" =
    percentage >= 80 ? "error" : percentage >= 50 ? "warning" : "normal";

  return {
    usedTokens: safeUsed,
    limitTokens: safeLimit,
    percentage,
    severity,
    text: `${safeUsed} / ${safeLimit} tokens (${percentage}%)`,
  };
}

export class HarnessStatusBarController implements Disposable {
  readonly agentItem: StatusBarItem;
  readonly spokeItem: StatusBarItem;
  readonly worktreeItem: StatusBarItem;
  readonly contextItem: StatusBarItem;
  readonly cacheItem: StatusBarItem;
  readonly deferralItem: StatusBarItem;
  readonly failureItem: StatusBarItem;

  private readonly vscode: VscodeApi;
  private disposed = false;
  private worktreeBranch = "main";
  private worktreeSlug?: string;
  private contentionSummary?: string;

  constructor(vscode: VscodeApi) {
    this.vscode = vscode;
    const left = vscode.StatusBarAlignment?.Left ?? StatusBarAlignment.Left;
    const right = vscode.StatusBarAlignment?.Right ?? StatusBarAlignment.Right;

    this.agentItem = vscode.window.createStatusBarItem(left, 101);
    this.agentItem.name = "Koality Agent Mode";
    this.agentItem.command = "koality.openChat";
    this.updateAgentMode("agent");
    this.agentItem.show();

    this.spokeItem = vscode.window.createStatusBarItem(left, 100);
    this.spokeItem.name = "Koality Domain Spoke";
    this.spokeItem.command = "koality.switchSpoke";
    this.spokeItem.tooltip = "Active Koality domain spoke (click to switch)";
    this.updateSpoke("default");
    this.spokeItem.show();

    this.worktreeItem = vscode.window.createStatusBarItem(left, 99);
    this.worktreeItem.name = "Koality Active Worktree";
    this.worktreeItem.command = "koality.refreshWorktrees";
    this.renderWorktreeItem();
    this.worktreeItem.show();

    this.contextItem = vscode.window.createStatusBarItem(right, 100);
    this.contextItem.name = "Koality Context Window";
    this.contextItem.command = "koality.compactSession";
    this.contextItem.tooltip = "Context window usage (click to compact session)";
    this.updateContextUsage(0, 128000);
    this.contextItem.show();

    this.cacheItem = vscode.window.createStatusBarItem(right, 99);
    this.cacheItem.name = "Koality Prompt Cache";
    this.cacheItem.text = "$(flame) cache n/a";
    this.cacheItem.tooltip =
      "Prompt cache hit ratio and estimated dollar savings.\n" +
      "Cached token counts are not reported by the current harness CLI; the ratio appears when usage includes them.";
    this.cacheItem.show();

    this.deferralItem = vscode.window.createStatusBarItem(right, 98);
    this.deferralItem.name = "Koality Frontier Deferral";
    this.deferralItem.text = "$(zap) Frontier fallback";
    this.updateDeferral({ active: false });

    // Generic provider-failure badge (no deferral/fallback claim; the ACP
    // error carries no quota signal).
    this.failureItem = vscode.window.createStatusBarItem(right, 97);
    this.failureItem.name = "Koality Provider Failure";
    this.failureItem.text = "$(warning) Provider failure";
    this.updateProviderFailure({ active: false });
  }

  updateAgentMode(mode: AgentStartupMode): void {
    const agentMode = mode !== "editor";
    this.agentItem.text = agentMode ? "$(hubot) Agent" : "$(layout) Editor";
    this.agentItem.tooltip = agentMode
      ? "Koality agent mode active - Agent Chat is ready for prompts (click to focus)"
      : "Koality editor mode - Agent Chat auto-focus is disabled (click to open Agent Chat)";
  }

  updateSpoke(spokeName: string): void {
    const normalized = spokeName.trim() || "default";
    this.spokeItem.text = `$(layers) Spoke: ${normalized}`;
  }

  updateWorktree(branch: string, worktreeSlug?: string): void {
    this.worktreeBranch = branch.trim() || "main";
    this.worktreeSlug = worktreeSlug;
    this.renderWorktreeItem();
  }

  /**
   * Area contention hint: surfaces claim-vs-editor overlap next to the
   * active worktree indicator. Pass undefined to clear the state.
   */
  updateContention(summary?: string): void {
    this.contentionSummary = summary && summary.trim().length > 0 ? summary.trim() : undefined;
    this.renderWorktreeItem();
  }

  private renderWorktreeItem(): void {
    const base = this.worktreeSlug
      ? `$(git-branch) ${this.worktreeSlug} (${this.worktreeBranch})`
      : `$(git-branch) ${this.worktreeBranch}`;
    this.worktreeItem.text = this.contentionSummary
      ? `${base} ⚠ ${this.contentionSummary}`
      : base;
    this.worktreeItem.tooltip = this.contentionSummary
      ? `Agent claim contention: ${this.contentionSummary} (click to refresh worktrees)`
      : "Active Koality worktree and branch (click to refresh)";
  }

  updateContextUsage(usedTokens: number, limitTokens: number, metering?: MeteringSnapshot): ContextUsageSummary {
    const summary = formatContextUsage(usedTokens, limitTokens);
    let text = `$(dashboard) ${summary.text}`;
    let tooltip = `Context window: ${summary.text} (click to compact session)`;
    if (metering) {
      const ceiling = `ceiling ${metering.ceilingTokens}${metering.ceilingKnown ? "" : " (default)"}`;
      text = `${text} · ${ceiling} · ${metering.costText}`;
      tooltip = `Context window: ${summary.text}\n${metering.tooltip}\n(click to compact session)`;
      this.renderCacheItem(metering);
    }
    this.contextItem.text = text;
    this.contextItem.tooltip = tooltip;

    if (summary.severity === "error") {
      this.contextItem.color = new this.vscode.ThemeColor("statusBarItem.errorForeground");
      this.contextItem.backgroundColor = new this.vscode.ThemeColor("statusBarItem.errorBackground");
    } else if (summary.severity === "warning") {
      this.contextItem.color = new this.vscode.ThemeColor("statusBarItem.warningForeground");
      this.contextItem.backgroundColor = new this.vscode.ThemeColor("statusBarItem.warningBackground");
    } else {
      this.contextItem.color = undefined;
      this.contextItem.backgroundColor = undefined;
    }

    return summary;
  }

  private renderCacheItem(metering: MeteringSnapshot): void {
    const hit =
      metering.cacheHitText === "n/a" || metering.savingsText === "n/a"
        ? "cache n/a"
        : `cache ${metering.cacheHitText} · saved ${metering.savingsText}`;
    this.cacheItem.text = `$(flame) ${hit}`;
    this.cacheItem.tooltip = metering.tooltip;
  }

  /**
   * Frontier deferral badge: a display of the harness CLI's circuit breaker,
   * activated ONLY from a quota-specific source of truth (the CLI's
   * scratch/quota_state.json lockout). Active shows the fallback badge with
   * the transparent notice; recovery clears it.
   */
  updateDeferral(state: FrontierDeferralState): void {
    if (state.active) {
      this.deferralItem.tooltip = state.notice ?? "Frontier provider failure; harness deferral fallback active.";
      this.deferralItem.show();
    } else {
      this.deferralItem.tooltip = undefined;
      this.deferralItem.hide();
    }
  }

  /**
   * Generic provider-failure badge for ACP -32000 errors, which carry no
   * quota signal: no fallback or breaker claim is made.
   */
  updateProviderFailure(state: ProviderFailureBadgeState): void {
    if (state.active) {
      this.failureItem.tooltip = state.notice ?? GENERIC_PROVIDER_FAILURE_NOTICE;
      this.failureItem.show();
    } else {
      this.failureItem.tooltip = undefined;
      this.failureItem.hide();
    }
  }

  markCompacted(compactedUpToOrder: number, digestPrefix: string): void {
    this.contextItem.tooltip = `Context compacted up to order ${compactedUpToOrder} (digest ${digestPrefix}; click to compact session)`;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.agentItem.dispose();
    this.spokeItem.dispose();
    this.worktreeItem.dispose();
    this.contextItem.dispose();
    this.cacheItem.dispose();
    this.deferralItem.dispose();
    this.failureItem.dispose();
  }
}
