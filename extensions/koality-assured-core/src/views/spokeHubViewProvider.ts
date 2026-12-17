import type { BaselineSyncStatus, SpokeSyncResult } from "../spokes/spokeTypes.ts";
import {
  TreeItemCollapsibleState,
  type Disposable,
  type Event,
  type EventEmitter,
  type TreeDataProvider,
  type TreeItem,
  type VscodeApi,
} from "../vscodeApi.ts";

export type { BaselineSyncStatus };

export interface SpokeEntry {
  readonly id: string;
  readonly name: string;
  readonly path?: string;
  readonly domain?: string;
  readonly live?: boolean;
  readonly syncStatus: BaselineSyncStatus;
}

const DEFAULT_SPOKES: readonly SpokeEntry[] = [
  {
    id: "default",
    name: "default",
    syncStatus: "in_sync",
  },
];

export class SpokeHubViewProvider implements TreeDataProvider<SpokeEntry>, Disposable {
  static readonly viewType = "koality.spokeHubView";

  readonly onDidChangeTreeData: Event<SpokeEntry | undefined | null | void>;

  private readonly vscode: VscodeApi;
  private readonly emitter: EventEmitter<SpokeEntry | undefined | null | void>;
  private readonly driftPreviews = new Map<string, SpokeSyncResult>();
  private spokes: SpokeEntry[];
  private activeSpokeId: string;

  constructor(
    vscode: VscodeApi,
    initialSpokes: readonly SpokeEntry[] = DEFAULT_SPOKES,
    activeSpokeId?: string
  ) {
    this.vscode = vscode;
    this.emitter = new vscode.EventEmitter<SpokeEntry | undefined | null | void>();
    this.onDidChangeTreeData = this.emitter.event;
    this.spokes = [...initialSpokes];
    this.activeSpokeId = activeSpokeId ?? this.spokes[0]?.id ?? "default";
  }

  getSpokes(): readonly SpokeEntry[] {
    return this.spokes;
  }

  getActiveSpokeId(): string {
    return this.activeSpokeId;
  }

  setSpokes(spokes: readonly SpokeEntry[], activeSpokeId?: string): void {
    this.spokes = [...spokes];
    if (activeSpokeId !== undefined) {
      this.activeSpokeId = activeSpokeId;
    } else if (this.spokes.length > 0 && !this.spokes.some((s) => s.id === this.activeSpokeId)) {
      this.activeSpokeId = this.spokes[0].id;
    }
    this.refresh();
  }

  setActiveSpoke(spokeId: string): SpokeEntry | undefined {
    const match = this.spokes.find((s) => s.id === spokeId || s.name === spokeId);
    if (!match) {
      return undefined;
    }
    this.activeSpokeId = match.id;
    this.refresh();
    return match;
  }

  setSyncStatus(spokeId: string, syncStatus: BaselineSyncStatus): boolean {
    let updated = false;
    this.spokes = this.spokes.map((spoke) => {
      if (spoke.id === spokeId) {
        updated = true;
        return { ...spoke, syncStatus };
      }
      return spoke;
    });
    if (updated) {
      this.refresh();
    }
    return updated;
  }

  setDriftPreview(spokeId: string, result: SpokeSyncResult): void {
    this.driftPreviews.set(spokeId, result);
    this.refresh();
  }

  getDriftPreview(spokeId: string): SpokeSyncResult | undefined {
    return this.driftPreviews.get(spokeId);
  }

  clearDriftPreview(spokeId?: string): void {
    if (spokeId === undefined) {
      if (this.driftPreviews.size > 0) {
        this.driftPreviews.clear();
        this.refresh();
      }
      return;
    }
    if (this.driftPreviews.delete(spokeId)) {
      this.refresh();
    }
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getTreeItem(element: SpokeEntry): TreeItem {
    const isActive = element.id === this.activeSpokeId;
    const preview = this.driftPreviews.get(element.id);
    const collapsibleNone =
      this.vscode.TreeItemCollapsibleState?.None ?? TreeItemCollapsibleState.None;
    const item = new this.vscode.TreeItem(element.name, collapsibleNone);
    item.id = `spoke:${element.id}`;

    const baseDescription = isActive
      ? `active · ${element.syncStatus}`
      : element.syncStatus;
    item.description = this.formatDescription(baseDescription, preview);

    const tooltipLines: Array<string | undefined> = [
      `Spoke: ${element.name}`,
      `Status: ${isActive ? "active" : "inactive"}`,
      `Baseline: ${element.syncStatus}`,
      element.domain ? `Domain: ${element.domain}` : undefined,
      element.path ? `Path: ${element.path}` : undefined,
    ];
    if (preview) {
      tooltipLines.push(
        `Drift Ref: ${preview.ref}${preview.dryRun ? " (dry-run)" : ""}`,
        preview.updates.length > 0
          ? `Updates (${preview.updates.length}): ${preview.updates.join(", ")}`
          : "Updates: none",
        preview.skippedDomain.length > 0
          ? `Skipped Domain (${preview.skippedDomain.length}): ${preview.skippedDomain.join(", ")}`
          : undefined,
        preview.warnings.length > 0
          ? `Warnings (${preview.warnings.length}): ${preview.warnings.join("; ")}`
          : undefined,
        preview.error ? `Error: ${preview.error}` : undefined,
      );
    }
    item.tooltip = tooltipLines
      .filter((line): line is string => Boolean(line))
      .join("\n");
    item.contextValue = isActive ? "spoke.active" : "spoke.inactive";
    item.iconPath = new this.vscode.ThemeIcon(this.resolveIconId(element.syncStatus, isActive));
    item.command = {
      command: "koality.switchSpoke",
      title: "Switch Domain Spoke",
      arguments: [element.id],
    };
    return item;
  }

  private formatDescription(
    baseDescription: string,
    preview: SpokeSyncResult | undefined,
  ): string {
    if (!preview) {
      return baseDescription;
    }
    const details: string[] = [];
    if (preview.updates.length > 0) {
      details.push(
        `${preview.updates.length} update${preview.updates.length === 1 ? "" : "s"}`,
      );
    }
    if (preview.warnings.length > 0) {
      details.push(
        `${preview.warnings.length} warning${preview.warnings.length === 1 ? "" : "s"}`,
      );
    }
    if (preview.error) {
      details.push("error");
    }
    if (details.length === 0) {
      return baseDescription;
    }
    return `${baseDescription} (${details.join(", ")})`;
  }

  getChildren(element?: SpokeEntry): SpokeEntry[] {
    if (element) {
      return [];
    }
    return [...this.spokes];
  }

  private resolveIconId(syncStatus: BaselineSyncStatus, isActive: boolean): string {
    if (syncStatus === "diverged") {
      return "warning";
    }
    if (syncStatus === "updates_available") {
      return "sync";
    }
    return isActive ? "pass-filled" : "layers";
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
