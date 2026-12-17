import type { AreaClaim, WorktreeEntry } from "../spokes/spokeTypes.ts";
import {
  TreeItemCollapsibleState,
  type Disposable,
  type Event,
  type EventEmitter,
  type TreeDataProvider,
  type TreeItem,
  type VscodeApi,
} from "../vscodeApi.ts";

export type { AreaClaim, WorktreeEntry };

export type WorktreeTreeNode =
  | {
      readonly kind: "worktree";
      readonly worktree: WorktreeEntry;
    }
  | {
      readonly kind: "claim";
      readonly worktreeSlug: string;
      readonly claim: AreaClaim;
    };

export class WorktreeViewProvider implements TreeDataProvider<WorktreeTreeNode>, Disposable {
  static readonly viewType = "koality.worktreeView";

  readonly onDidChangeTreeData: Event<WorktreeTreeNode | undefined | null | void>;

  private readonly vscode: VscodeApi;
  private readonly emitter: EventEmitter<WorktreeTreeNode | undefined | null | void>;
  private worktrees: WorktreeEntry[];

  constructor(vscode: VscodeApi, initialWorktrees: readonly WorktreeEntry[] = []) {
    this.vscode = vscode;
    this.emitter = new vscode.EventEmitter<WorktreeTreeNode | undefined | null | void>();
    this.onDidChangeTreeData = this.emitter.event;
    this.worktrees = [...initialWorktrees];
  }

  getWorktrees(): readonly WorktreeEntry[] {
    return this.worktrees;
  }

  setWorktrees(worktrees: readonly WorktreeEntry[]): void {
    this.worktrees = [...worktrees];
    this.refresh();
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: WorktreeTreeNode): TreeItem {
    const collapsibleNone =
      this.vscode.TreeItemCollapsibleState?.None ?? TreeItemCollapsibleState.None;
    const collapsibleExpanded =
      this.vscode.TreeItemCollapsibleState?.Expanded ?? TreeItemCollapsibleState.Expanded;

    if (element.kind === "worktree") {
      const wt = element.worktree;
      const staleCount = wt.claims.filter((claim) => claim.isStale).length;
      const state = wt.claims.length > 0 ? collapsibleExpanded : collapsibleNone;
      const item = new this.vscode.TreeItem(wt.slug, state);
      item.id = `worktree:${wt.slug}`;
      item.description = wt.active ? `${wt.branch} · active` : wt.branch;
      item.tooltip = [
        `Worktree: ${wt.slug}`,
        `Branch: ${wt.branch}`,
        `Path: ${wt.path}`,
        `Claims: ${wt.claims.length}`,
        staleCount > 0 ? `Stale claims: ${staleCount}` : undefined,
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");
      item.contextValue = wt.active ? "worktree.active" : "worktree";
      item.iconPath = new this.vscode.ThemeIcon(wt.active ? "git-branch" : "folder-library");
      return item;
    }

    const claim = element.claim;
    const item = new this.vscode.TreeItem(claim.area, collapsibleNone);
    item.id = `claim:${element.worktreeSlug}:${claim.area}`;
    if (claim.isStale) {
      item.description =
        claim.status && claim.status !== "stale"
          ? `${claim.owner} · STALE (${claim.status})`
          : `${claim.owner} · STALE`;
      item.tooltip = [
        `Area: ${claim.area}`,
        `Owner: ${claim.owner}`,
        `Worktree: ${element.worktreeSlug}`,
        "Status: stale",
        claim.staleReason ? `Stale reason: ${claim.staleReason}` : undefined,
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");
      item.contextValue = "claim.stale";
      item.iconPath = new this.vscode.ThemeIcon(
        "warning",
        new this.vscode.ThemeColor("list.warningForeground"),
      );
      return item;
    }

    item.description = claim.status ? `${claim.owner} · ${claim.status}` : claim.owner;
    item.tooltip = `Area: ${claim.area}\nOwner: ${claim.owner}\nWorktree: ${element.worktreeSlug}`;
    item.contextValue = "claim";
    item.iconPath = new this.vscode.ThemeIcon("lock");
    return item;
  }

  getChildren(element?: WorktreeTreeNode): WorktreeTreeNode[] {
    if (!element) {
      return this.worktrees.map((worktree) => ({
        kind: "worktree",
        worktree,
      }));
    }
    if (element.kind === "worktree") {
      return element.worktree.claims.map((claim) => ({
        kind: "claim",
        worktreeSlug: element.worktree.slug,
        claim,
      }));
    }
    return [];
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
