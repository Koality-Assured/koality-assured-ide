import type {
  VaultAuthStatusSnapshot,
  VaultProviderStatus,
} from "../vault/authStatusService.ts";
import {
  TreeItemCollapsibleState,
  type Command,
  type Disposable,
  type Event,
  type EventEmitter,
  type TreeDataProvider,
  type TreeItem,
  type VscodeApi,
} from "../vscodeApi.ts";

export interface VaultStatusEntry {
  readonly kind: "notice" | "backend" | "provider" | "action";
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly iconId?: string;
  readonly contextValue?: string;
  readonly command?: Command;
}

export type VaultStatusLoader = () => Promise<VaultAuthStatusSnapshot>;

/** Providers the IDE drives through its own loopback PKCE capture. */
const PKCE_SIGNIN_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "gemini"]);

function capitalize(value: string): string {
  if (value.length === 0) {
    return value;
  }
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatProviderTooltip(provider: VaultProviderStatus): string {
  return [
    `Provider: ${provider.provider}`,
    `Status: ${provider.status}`,
    `Authenticated: ${provider.authenticated ? "yes" : "no"}`,
    `Profile: ${provider.profile || "-"}`,
    `Expires: ${provider.expires || "-"}`,
    `Token type: ${provider.tokenType || "-"}`,
    provider.tokenMasked ? `Token: ${provider.tokenMasked} (masked)` : "Token: -",
  ].join("\n");
}

/**
 * "Secrets & Credentials" tree view. Renders metadata-only credential status
 * (provider, authenticated, expiry, scopes/profile, masked token) from
 * `harness auth status --json`. Raw secret values are never rendered: the
 * auth status service sanitizes masked tokens before they reach this view.
 */
export class VaultViewProvider
  implements TreeDataProvider<VaultStatusEntry>, Disposable
{
  static readonly viewType = "koality.vaultView";

  readonly onDidChangeTreeData: Event<VaultStatusEntry | undefined | null | void>;

  private readonly vscode: VscodeApi;
  private readonly loadStatus: VaultStatusLoader;
  private readonly emitter: EventEmitter<VaultStatusEntry | undefined | null | void>;
  private snapshot: VaultAuthStatusSnapshot | undefined;
  private entriesPromise: Promise<VaultStatusEntry[]> | undefined;

  constructor(
    vscode: VscodeApi,
    options: { readonly loadStatus: VaultStatusLoader },
  ) {
    this.vscode = vscode;
    this.loadStatus = options.loadStatus;
    this.emitter = new vscode.EventEmitter<VaultStatusEntry | undefined | null | void>();
    this.onDidChangeTreeData = this.emitter.event;
  }

  setSnapshot(snapshot: VaultAuthStatusSnapshot): void {
    this.snapshot = snapshot;
    this.entriesPromise = Promise.resolve([...this.buildEntries(snapshot)]);
    this.emitter.fire(undefined);
  }

  refresh(): void {
    this.snapshot = undefined;
    this.entriesPromise = undefined;
    this.emitter.fire(undefined);
  }

  getChildren(): Promise<VaultStatusEntry[]> {
    if (!this.entriesPromise) {
      this.entriesPromise = this.loadStatus().then(
        (snapshot) => {
          this.snapshot = snapshot;
          return [...this.buildEntries(snapshot)];
        },
        (err: unknown) => {
          const detail = err instanceof Error ? err.message : String(err);
          this.snapshot = undefined;
          this.entriesPromise = undefined;
          return [...this.buildNoticeEntries(`Credential status could not be loaded: ${detail}`)];
        },
      );
    }
    return this.entriesPromise;
  }

  getTreeItem(element: VaultStatusEntry): TreeItem {
    const collapsibleNone =
      this.vscode.TreeItemCollapsibleState?.None ?? TreeItemCollapsibleState.None;
    const item = new this.vscode.TreeItem(element.label, collapsibleNone);
    item.id = `vault:${element.id}`;
    if (element.description !== undefined) {
      item.description = element.description;
    }
    if (element.tooltip !== undefined) {
      item.tooltip = element.tooltip;
    }
    if (element.iconId !== undefined) {
      item.iconPath = new this.vscode.ThemeIcon(element.iconId);
    }
    if (element.contextValue !== undefined) {
      item.contextValue = element.contextValue;
    }
    if (element.command !== undefined) {
      item.command = element.command;
    }
    return item;
  }

  private buildEntries(
    snapshot: VaultAuthStatusSnapshot,
  ): readonly VaultStatusEntry[] {
    if (!snapshot.available) {
      return this.buildNoticeEntries(snapshot.detail ?? "Credential status is unavailable.");
    }

    const entries: VaultStatusEntry[] = [];
    if (snapshot.activeVaultBackend) {
      entries.push({
        kind: "backend",
        id: "backend",
        label: `Vault backend: ${snapshot.activeVaultBackend}`,
        description: `${snapshot.providers.length} provider(s)`,
        tooltip: `Active vault backend reported by the harness CLI at ${snapshot.collectedAt}`,
        iconId: "lock",
      });
    }
    for (const provider of snapshot.providers) {
      const signInEligible =
        PKCE_SIGNIN_PROVIDERS.has(provider.provider) && !provider.authenticated;
      entries.push({
        kind: "provider",
        id: `provider:${provider.provider}`,
        label: capitalize(provider.provider),
        description: provider.authenticated ? provider.status : "Not authenticated",
        tooltip: formatProviderTooltip(provider),
        iconId: provider.authenticated ? "pass-filled" : "circle-slash",
        contextValue: signInEligible ? "vaultProvider.signin" : "vaultProvider",
        command: signInEligible
          ? {
              command: "koality.vaultSignIn",
              title: "Sign in to provider vault",
              arguments: [provider.provider],
            }
          : undefined,
      });
    }
    entries.push({
      kind: "action",
      id: "refresh",
      label: "$(refresh) Refresh credential status",
      tooltip: "Re-run 'harness auth status --json' and refresh this view",
      iconId: "refresh",
      contextValue: "vaultAction.refresh",
      command: {
        command: "koality.vaultRefresh",
        title: "Refresh Vault Credential Status",
      },
    });
    return entries;
  }

  private buildNoticeEntries(detail: string): readonly VaultStatusEntry[] {
    return [
      {
        kind: "notice",
        id: "notice",
        label: "Harness credential vault unavailable",
        description: detail,
        tooltip: `${detail}\nStart the harness CLI or check koality.harnessBinaryPath to restore credential status.`,
        iconId: "warning",
        contextValue: "vaultNotice",
      },
      {
        kind: "action",
        id: "refresh",
        label: "$(refresh) Refresh credential status",
        tooltip: "Re-run 'harness auth status --json' and refresh this view",
        iconId: "refresh",
        contextValue: "vaultAction.refresh",
        command: {
          command: "koality.vaultRefresh",
          title: "Refresh Vault Credential Status",
        },
      },
    ];
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
