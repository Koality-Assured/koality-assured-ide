import { HarnessStatusBarController } from "./statusBar.ts";
import { ChatViewProvider } from "./views/chatViewProvider.ts";
import { SpokeHubViewProvider } from "./views/spokeHubViewProvider.ts";
import { WorktreeViewProvider } from "./views/worktreeViewProvider.ts";
import {
  resolveVscodeApi,
  type Disposable,
  type ExtensionContext,
  type VscodeApi,
} from "./vscodeApi.ts";

export interface ActivatedExtension {
  readonly statusBar: HarnessStatusBarController;
  readonly chatViewProvider: ChatViewProvider;
  readonly spokeHubViewProvider: SpokeHubViewProvider;
  readonly worktreeViewProvider: WorktreeViewProvider;
}

const activeDisposables: Disposable[] = [];

function trackDisposable<T extends Disposable>(context: ExtensionContext, item: T): T {
  context.subscriptions.push(item);
  activeDisposables.push(item);
  return item;
}

export async function activate(
  context: ExtensionContext,
  vscodeOverride?: VscodeApi
): Promise<ActivatedExtension> {
  const vscode = await resolveVscodeApi(vscodeOverride);

  const statusBar = trackDisposable(context, new HarnessStatusBarController(vscode));
  const spokeHubViewProvider = trackDisposable(context, new SpokeHubViewProvider(vscode));
  const worktreeViewProvider = trackDisposable(context, new WorktreeViewProvider(vscode));
  const chatViewProvider = trackDisposable(
    context,
    new ChatViewProvider(vscode, {
      onCompactRequested: async () => {
        await vscode.commands.executeCommand("koality.compactSession");
      },
    })
  );

  trackDisposable(
    context,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatViewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  trackDisposable(
    context,
    vscode.window.registerTreeDataProvider(SpokeHubViewProvider.viewType, spokeHubViewProvider)
  );
  trackDisposable(
    context,
    vscode.window.registerTreeDataProvider(WorktreeViewProvider.viewType, worktreeViewProvider)
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.openChat", async () => {
      chatViewProvider.focus();
      await vscode.commands.executeCommand("koality.chatView.focus");
    })
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.switchSpoke", async (targetSpokeId?: unknown) => {
      const spokes = spokeHubViewProvider.getSpokes();
      let chosenId = typeof targetSpokeId === "string" ? targetSpokeId : undefined;

      if (!chosenId && spokes.length > 0) {
        chosenId = await vscode.window.showQuickPick(
          spokes.map((s) => s.name),
          { placeHolder: "Select active Koality domain spoke" }
        );
      }

      if (!chosenId) {
        return undefined;
      }

      const selected = spokeHubViewProvider.setActiveSpoke(chosenId);
      if (selected) {
        statusBar.updateSpoke(selected.name);
        chatViewProvider.postMilestone(`Switched active domain spoke to ${selected.name}.`);
      }
      return selected;
    })
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.syncBaseline", async () => {
      const activeId = spokeHubViewProvider.getActiveSpokeId();
      spokeHubViewProvider.setSyncStatus(activeId, "in_sync");
      chatViewProvider.postMilestone(`Baseline synchronized for spoke ${activeId}.`);
      await vscode.window.showInformationMessage(
        `Koality Harness core baseline is in sync for spoke "${activeId}".`
      );
    })
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.compactSession", async () => {
      chatViewProvider.postMilestone("Session context compaction requested.");
      await vscode.window.showInformationMessage("Koality session context compaction queued.");
    })
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.refreshWorktrees", () => {
      worktreeViewProvider.refresh();
      const activeWorktree = worktreeViewProvider.getWorktrees().find((wt) => wt.active);
      if (activeWorktree) {
        statusBar.updateWorktree(activeWorktree.branch, activeWorktree.slug);
      }
    })
  );

  return {
    statusBar,
    chatViewProvider,
    spokeHubViewProvider,
    worktreeViewProvider,
  };
}

export function deactivate(): void {
  while (activeDisposables.length > 0) {
    activeDisposables.pop()?.dispose();
  }
}
