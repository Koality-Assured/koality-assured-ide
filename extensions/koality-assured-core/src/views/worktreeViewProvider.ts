import {
  TreeItemCollapsibleState,
  type Disposable,
  type Event,
  type EventEmitter,
  type TreeDataProvider,
  type TreeItem,
  type VscodeApi,
} from "../vscodeApi.ts";

export interface AreaClaim {
  readonly area: string;
  readonly owner: string;
  readonly status?: string;
}

export interface WorktreeEntry {
  readonly slug: string;
  readonly branch: string;
  readonly path: string;
  readonly active?: boolean;
  readonly claims: readonly AreaClaim[];
}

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
      const state = wt.claims.length > 0 ? collapsibleExpanded : collapsibleNone;
      const item = new this.vscode.TreeItem(wt.slug, state);
      item.id = `worktree:${wt.slug}`;
      item.description = wt.active ? `${wt.branch} · active` : wt.branch;
      item.tooltip = `Worktree: ${wt.slug}\nBranch: ${wt.branch}\nPath: ${wt.path}\nClaims: ${wt.claims.length}`;
      item.contextValue = wt.active ? "worktree.active" : "worktree";
      item.iconPath = new this.vscode.ThemeIcon(wt.active ? "git-branch" : "folder-library");
      return item;
    }

    const claim = element.claim;
    const item = new this.vscode.TreeItem(claim.area, collapsibleNone);
    item.id = `claim:${element.worktreeSlug}:${claim.area}`;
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
