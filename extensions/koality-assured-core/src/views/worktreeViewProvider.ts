import type { AreaClaim, WorktreeEntry } from "../spokes/spokeTypes.ts";
import type { ContentionMatch } from "../worktrees/claimContention.ts";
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

export interface MainWorkspaceEntry {
  readonly name: string;
  readonly path?: string;
  readonly branch?: string;
  /** Slug of the worktree representing the main workspace, if known. */
  readonly slug?: string;
  readonly claims?: readonly AreaClaim[];
}

export type WorktreeTreeNode =
  | {
      readonly kind: "workspace";
      readonly workspace: MainWorkspaceEntry;
    }
  | {
      readonly kind: "worktree";
      readonly worktree: WorktreeEntry;
    }
  | {
      readonly kind: "claim";
      readonly worktreeSlug: string;
      readonly claim: AreaClaim;
    };

export interface WorktreeViewProviderOptions {
  /** Label used for the main workspace drawer entry. */
  readonly mainWorkspaceName?: string;
}

const MAX_TREE_LABEL_CHARS = 96;
const LABEL_TRUNCATION_MARKER = "...";

function clampTreeLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_TREE_LABEL_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_TREE_LABEL_CHARS - LABEL_TRUNCATION_MARKER.length)}${LABEL_TRUNCATION_MARKER}`;
}

/**
 * "Workspaces & Agent Claims" drawer: a main workspace entry plus one entry
 * per active agent worktree (branch, claim holder, claim age, staleness),
 * with area contention badges when agent claims intersect files the
 * developer has open in the editor.
 */
export class WorktreeViewProvider implements TreeDataProvider<WorktreeTreeNode>, Disposable {
  static readonly viewType = "koality.worktreeView";

  readonly onDidChangeTreeData: Event<WorktreeTreeNode | undefined | null | void>;

  private readonly vscode: VscodeApi;
  private readonly emitter: EventEmitter<WorktreeTreeNode | undefined | null | void>;
  private readonly mainWorkspaceName?: string;
  private worktrees: WorktreeEntry[];
  private mainWorkspace: MainWorkspaceEntry | undefined;
  private contention: readonly ContentionMatch[];

  constructor(
    vscode: VscodeApi,
    initialWorktrees: readonly WorktreeEntry[] = [],
    options: WorktreeViewProviderOptions = {},
  ) {
    this.vscode = vscode;
    this.emitter = new vscode.EventEmitter<WorktreeTreeNode | undefined | null | void>();
    this.onDidChangeTreeData = this.emitter.event;
    this.worktrees = [...initialWorktrees];
    this.mainWorkspaceName = options.mainWorkspaceName;
    this.contention = [];
  }

  getWorktrees(): readonly WorktreeEntry[] {
    return this.worktrees;
  }

  setWorktrees(worktrees: readonly WorktreeEntry[]): void {
    this.worktrees = [...worktrees];
    this.refresh();
  }

  setMainWorkspace(workspace: MainWorkspaceEntry | undefined): void {
    this.mainWorkspace = workspace
      ? {
          ...workspace,
          name: workspace.name.trim() || this.mainWorkspaceName || "Main Workspace",
        }
      : undefined;
    this.refresh();
  }

  getMainWorkspace(): MainWorkspaceEntry | undefined {
    return this.mainWorkspace;
  }

  setContention(matches: readonly ContentionMatch[]): void {
    this.contention = [...matches];
    this.refresh();
  }

  getContention(): readonly ContentionMatch[] {
    return this.contention;
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: WorktreeTreeNode): TreeItem {
    const collapsibleNone =
      this.vscode.TreeItemCollapsibleState?.None ?? TreeItemCollapsibleState.None;
    const collapsibleExpanded =
      this.vscode.TreeItemCollapsibleState?.Expanded ?? TreeItemCollapsibleState.Expanded;

    if (element.kind === "workspace") {
      const ws = element.workspace;
      const item = new this.vscode.TreeItem(clampTreeLabel(ws.name), collapsibleExpanded);
      item.id = `workspace:${ws.slug ?? ws.name}`;
      item.description = ws.branch ? `${ws.branch} · main workspace` : "main workspace";
      item.tooltip = [
        "Main Workspace (developer working tree)",
        ws.branch ? `Branch: ${ws.branch}` : undefined,
        ws.path ? `Path: ${ws.path}` : undefined,
        `Claims: ${ws.claims?.length ?? 0}`,
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");
      item.contextValue = "workspace.main";
      item.iconPath = new this.vscode.ThemeIcon("home");
      return item;
    }

    if (element.kind === "worktree") {
      const wt = element.worktree;
      const staleCount = wt.claims.filter((claim) => claim.isStale).length;
      const match = this.contention.find((entry) => entry.worktreeSlug === wt.slug);
      const contended = match !== undefined;
      const state = wt.claims.length > 0 ? collapsibleExpanded : collapsibleNone;
      const item = new this.vscode.TreeItem(clampTreeLabel(wt.slug), state);
      item.id = `worktree:${wt.slug}`;
      item.description = [
        wt.active ? `${wt.branch} · active` : wt.branch,
        contended ? "⚠ contention" : undefined,
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ");
      item.tooltip = [
        `Worktree: ${wt.slug}`,
        `Branch: ${wt.branch}`,
        `Path: ${wt.path}`,
        `Claims: ${wt.claims.length}`,
        staleCount > 0 ? `Stale claims: ${staleCount}` : undefined,
        contended && match
          ? `Contention: agent claim covers ${match.areas.join(", ")} (${match.matchedFiles.length} open editor file(s))`
          : undefined,
      ]
        .filter((line): line is string => Boolean(line))
        .join("\n");
      item.contextValue = contended ? "worktree.contention" : wt.active ? "worktree.active" : "worktree";
      item.iconPath = new this.vscode.ThemeIcon(
        contended ? "warning" : wt.active ? "git-branch" : "folder-library",
        contended ? new this.vscode.ThemeColor("list.warningForeground") : undefined,
      );
      return item;
    }

    const claim = element.claim;
    const item = new this.vscode.TreeItem(clampTreeLabel(claim.area), collapsibleNone);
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
        claim.ageHuman ? `Age: ${claim.ageHuman}` : undefined,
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
    item.tooltip = [
      `Area: ${claim.area}`,
      `Owner: ${claim.owner}`,
      `Worktree: ${element.worktreeSlug}`,
      claim.ageHuman ? `Age: ${claim.ageHuman}` : undefined,
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n");
    item.contextValue = "claim";
    item.iconPath = new this.vscode.ThemeIcon("lock");
    return item;
  }

  getChildren(element?: WorktreeTreeNode): WorktreeTreeNode[] {
    if (!element) {
      const nodes: WorktreeTreeNode[] = [];
      if (this.mainWorkspace) {
        nodes.push({ kind: "workspace", workspace: this.mainWorkspace });
      }
      for (const worktree of this.worktrees) {
        // The main workspace is represented by the dedicated entry; agent
        // worktrees are the remaining (non-active) worktrees.
        if (this.mainWorkspace?.slug && worktree.slug === this.mainWorkspace.slug) {
          continue;
        }
        nodes.push({ kind: "worktree", worktree });
      }
      return nodes;
    }
    if (element.kind === "workspace") {
      return (element.workspace.claims ?? []).map((claim) => ({
        kind: "claim",
        worktreeSlug: element.workspace.slug ?? element.workspace.name,
        claim,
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
