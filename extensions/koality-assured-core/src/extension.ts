import process from "node:process";
import { HarnessAgentHostService } from "./acp/harnessAgentHostService.ts";
import {
  isPlainObject,
  type AcpPermissionDecision,
  type AcpPermissionRequestParams,
  type AcpSessionPromptResult,
  type AcpSessionUpdateNotificationParams,
  type AcpToolCallStatusUpdate,
  type AcpToolCallUpdate,
} from "./acp/protocol.ts";
import { HarnessStatusBarController } from "./statusBar.ts";
import { CompactionService } from "./sync/compactionService.ts";
import { SessionStoreSyncService } from "./sync/sessionStoreSyncService.ts";
import type { CompactionCheckpoint, HarnessMessage } from "./sync/sessionStoreTypes.ts";
import { ChatViewProvider, type ChatMessage } from "./views/chatViewProvider.ts";
import { SpokeHubViewProvider } from "./views/spokeHubViewProvider.ts";
import { WorktreeViewProvider } from "./views/worktreeViewProvider.ts";
import {
  resolveVscodeApi,
  type Disposable,
  type ExtensionContext,
  type VscodeApi,
  type WorkspaceConfiguration,
} from "./vscodeApi.ts";

const DEFAULT_CONTEXT_LIMIT_TOKENS = 128_000;
const DEFAULT_ACP_BINARY = "koality-harness";
const DEFAULT_ACP_ARGS: readonly string[] = ["acp"];

export interface ActivateOptions {
  readonly stateDbPath?: string;
  readonly acpBinaryPath?: string;
  readonly acpBinaryArgs?: readonly string[];
  readonly acpCwd?: string;
  readonly contextLimitTokens?: number;
  readonly enableSessionSync?: boolean;
}

export interface ActivatedExtension {
  readonly statusBar: HarnessStatusBarController;
  readonly chatViewProvider: ChatViewProvider;
  readonly spokeHubViewProvider: SpokeHubViewProvider;
  readonly worktreeViewProvider: WorktreeViewProvider;
  readonly sessionSync: SessionStoreSyncService;
  readonly compactionService: CompactionService;
  readonly agentHost?: HarnessAgentHostService;
  ensureAgentHost(): Promise<HarnessAgentHostService>;
  getActiveSessionId(): string | null;
  setActiveSessionId(sessionId: string | null): void;
}

const activeDisposables: Disposable[] = [];
const activeCleanupPromises: Promise<void>[] = [];

function trackDisposable<T extends Disposable>(context: ExtensionContext, item: T): T {
  context.subscriptions.push(item);
  activeDisposables.push(item);
  return item;
}

function toChatRole(role: HarnessMessage["role"]): ChatMessage["role"] {
  if (role === "user") {
    return "user";
  }
  if (role === "assistant") {
    return "assistant";
  }
  return "system";
}

function extractTextContent(content: unknown): string {
  if (
    isPlainObject(content) &&
    content.type === "text" &&
    typeof content.text === "string"
  ) {
    return content.text;
  }
  return "";
}

function formatToolMilestone(update: AcpToolCallUpdate | AcpToolCallStatusUpdate): string {
  const label =
    ("name" in update && typeof update.name === "string" && update.name) ||
    update.title ||
    update.toolCallId;
  const status = update.status ? ` (${update.status})` : "";
  return `Tool: ${label}${status}`;
}

function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readTrustedApplicationConfigString(
  config: WorkspaceConfiguration | undefined,
  key: string,
  workspaceTrusted: boolean
): string | undefined {
  if (!config) {
    return undefined;
  }
  if (typeof config.inspect === "function") {
    const inspected = config.inspect<unknown>(key);
    if (!inspected) {
      return undefined;
    }
    return (
      normalizeNonEmptyString(inspected.globalValue) ??
      normalizeNonEmptyString(inspected.defaultValue)
    );
  }
  if (!workspaceTrusted) {
    return undefined;
  }
  return normalizeNonEmptyString(config.get<string>(key, ""));
}

export async function resolvePermissionDecision(
  vscode: VscodeApi,
  permissionMode: string,
  params: AcpPermissionRequestParams
): Promise<AcpPermissionDecision> {
  const workspaceTrusted = vscode.workspace?.isTrusted === true;
  if (workspaceTrusted && permissionMode === "yolo") {
    return "allow_session";
  }
  if (workspaceTrusted && permissionMode === "auto-edit" && params.toolCall?.kind === "edit") {
    return "allow_once";
  }

  const toolLabel =
    params.toolCall?.title ||
    params.toolCall?.name ||
    params.title ||
    params.name ||
    "tool invocation";
  const selection = await vscode.window.showWarningMessage(
    `Allow Koality Harness to execute ${toolLabel}?`,
    "Allow Once",
    "Allow Session",
    "Deny"
  );
  if (selection === "Allow Once") {
    return "allow_once";
  }
  if (selection === "Allow Session") {
    return "allow_session";
  }
  return "deny";
}

export async function activate(
  context: ExtensionContext,
  vscodeOverride?: VscodeApi,
  options: ActivateOptions = {}
): Promise<ActivatedExtension> {
  const vscode = await resolveVscodeApi(vscodeOverride);
  const koalityConfig = vscode.workspace?.getConfiguration("koality");
  let workspaceTrusted = vscode.workspace?.isTrusted === true;

  if (vscode.workspace?.onDidGrantWorkspaceTrust) {
    trackDisposable(
      context,
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        workspaceTrusted = true;
      })
    );
  }

  const resolvedStateDbPath =
    normalizeNonEmptyString(options.stateDbPath) ??
    (workspaceTrusted
      ? readTrustedApplicationConfigString(koalityConfig, "stateDbPath", workspaceTrusted)
      : undefined);
  const resolvedAcpBinary =
    normalizeNonEmptyString(options.acpBinaryPath) ??
    (workspaceTrusted
      ? readTrustedApplicationConfigString(koalityConfig, "harnessBinaryPath", workspaceTrusted)
      : undefined) ??
    DEFAULT_ACP_BINARY;
  const resolvedAcpArgs = options.acpBinaryArgs ?? DEFAULT_ACP_ARGS;
  const resolvedAcpCwd = normalizeNonEmptyString(options.acpCwd) ?? process.cwd();
  const contextLimitTokens =
    typeof options.contextLimitTokens === "number" &&
    Number.isFinite(options.contextLimitTokens) &&
    options.contextLimitTokens > 0
      ? Math.floor(options.contextLimitTokens)
      : DEFAULT_CONTEXT_LIMIT_TOKENS;
  const enableSessionSync = options.enableSessionSync ?? true;
  const configuredPermissionMode =
    readTrustedApplicationConfigString(koalityConfig, "permissionMode", workspaceTrusted) ?? "ask";
  const permissionMode = workspaceTrusted ? configuredPermissionMode : "ask";

  const statusBar = trackDisposable(context, new HarnessStatusBarController(vscode));
  statusBar.updateContextUsage(0, contextLimitTokens);

  const spokeHubViewProvider = trackDisposable(context, new SpokeHubViewProvider(vscode));
  const worktreeViewProvider = trackDisposable(context, new WorktreeViewProvider(vscode));

  const sessionSync = trackDisposable(
    context,
    new SessionStoreSyncService({
      dbPath: resolvedStateDbPath,
    })
  );
  const compactionService = new CompactionService();

  let disposed = false;
  let agentHost: HarnessAgentHostService | undefined;
  let agentHostInitPromise: Promise<HarnessAgentHostService> | undefined;
  let acpSessionId: string | undefined;
  let activeTurnSessionId: string | undefined;
  let activeTurnCancelled = false;
  let activeAssistantTurnBuffer = "";
  let promptQueue: Promise<void> = Promise.resolve();

  const chatViewProvider = trackDisposable(
    context,
    new ChatViewProvider(vscode, {
      onPromptSubmitted: async (promptText) => {
        const queued = promptQueue.then(() => submitPromptToAcp(promptText));
        promptQueue = queued.catch(() => undefined);
        await queued;
      },
      onCompactRequested: async () => {
        await vscode.commands.executeCommand("koality.compactSession");
      },
      onCancelRequested: async () => {
        await vscode.commands.executeCommand("koality.cancelTurn");
      },
    })
  );

  const syncSessionToUi = (preferredSessionId?: string | null): void => {
    const candidateId =
      preferredSessionId ??
      sessionSync.getActiveSessionId() ??
      sessionSync.listSessions(1)[0]?.id ??
      null;

    if (!candidateId) {
      chatViewProvider.replaceMessages([]);
      statusBar.updateContextUsage(0, contextLimitTokens);
      return;
    }

    const session = sessionSync.getSession(candidateId) ?? sessionSync.listSessions(1)[0] ?? null;
    if (!session) {
      chatViewProvider.replaceMessages([]);
      statusBar.updateContextUsage(0, contextLimitTokens);
      return;
    }

    sessionSync.setActiveSessionId(session.id);
    const messages = sessionSync.getMessages(session.id);
    const usage = sessionSync.getTokenUsage(session.id);

    chatViewProvider.replaceMessages(
      messages.map((msg) => ({
        role: toChatRole(msg.role),
        content: msg.content,
      }))
    );
    statusBar.updateContextUsage(usage.totalTokens, contextLimitTokens);
  };

  const handleSessionUpdate = (params: AcpSessionUpdateNotificationParams): void => {
    if (disposed) {
      return;
    }
    if (acpSessionId && params.sessionId !== acpSessionId) {
      return;
    }

    const { update } = params;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = extractTextContent(update.content);
        if (text.length > 0) {
          activeAssistantTurnBuffer += text;
          chatViewProvider.appendStreamChunk(text);
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = extractTextContent(update.content);
        if (text.length > 0) {
          chatViewProvider.postMilestone(`Thinking: ${text}`);
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        chatViewProvider.postMilestone(formatToolMilestone(update));
        break;
      }
      case "plan_update": {
        chatViewProvider.postMilestone("Agent updated execution plan.");
        break;
      }
      default:
        break;
    }
  };

  const ensureAgentHost = async (): Promise<HarnessAgentHostService> => {
    if (disposed) {
      throw new Error("Koality core extension has been deactivated");
    }
    if (!workspaceTrusted) {
      throw new Error(
        "Workspace is not trusted. Grant Workspace Trust before launching Koality Harness ACP."
      );
    }
    if (agentHost?.isRunning) {
      return agentHost;
    }
    if (agentHostInitPromise) {
      return agentHostInitPromise;
    }

    const startPromise = (async () => {
      const host = new HarnessAgentHostService({
        command: resolvedAcpBinary,
        args: resolvedAcpArgs,
        cwd: resolvedAcpCwd,
        env: resolvedStateDbPath ? { HARNESS_STATE_DB: sessionSync.getDbPath() } : undefined,
        onPermissionRequest: (params) => resolvePermissionDecision(vscode, permissionMode, params),
      });

      host.on("sessionUpdate", handleSessionUpdate);
      host.on("error", (err) => {
        if (!disposed) {
          chatViewProvider.postMilestone(`ACP host error: ${err.message}`);
        }
      });
      host.on("exit", () => {
        if (agentHost === host) {
          agentHost = undefined;
          acpSessionId = undefined;
          activeTurnSessionId = undefined;
          activeTurnCancelled = false;
          chatViewProvider.setTurnActive(false);
        }
      });

      await host.start();
      if (disposed) {
        await host.stop();
        throw new Error("Koality core extension was deactivated during ACP startup");
      }

      await host.initialize();
      if (disposed) {
        await host.stop();
        throw new Error("Koality core extension was deactivated during ACP initialization");
      }

      agentHost = host;
      return host;
    })();

    agentHostInitPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (agentHostInitPromise === startPromise) {
        agentHostInitPromise = undefined;
      }
    }
  };

  const submitPromptToAcp = async (promptText: string): Promise<void> => {
    if (disposed) {
      return;
    }

    let host: HarnessAgentHostService;
    try {
      host = await ensureAgentHost();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const notice = `Koality Harness ACP unavailable: ${detail}`;
      chatViewProvider.postMilestone(notice);
      chatViewProvider.appendMessage("system", notice);
      return;
    }

    if (disposed) {
      return;
    }

    try {
      if (!acpSessionId) {
        const created = await host.newSession(resolvedAcpCwd, []);
        acpSessionId = created.sessionId;
        if (!sessionSync.getActiveSessionId()) {
          sessionSync.setActiveSessionId(acpSessionId);
        }
      }

      const turnSessionId = acpSessionId;
      activeAssistantTurnBuffer = "";
      activeTurnSessionId = turnSessionId;
      activeTurnCancelled = false;
      chatViewProvider.clearStream();
      chatViewProvider.setTurnActive(true);
      chatViewProvider.postMilestone("Running prompt via Koality Harness ACP...");

      let result: AcpSessionPromptResult;
      try {
        result = await host.prompt(turnSessionId, promptText);
      } finally {
        if (activeTurnSessionId === turnSessionId) {
          activeTurnSessionId = undefined;
        }
        activeTurnCancelled = false;
        chatViewProvider.setTurnActive(false);
      }

      const replyText = activeAssistantTurnBuffer;
      activeAssistantTurnBuffer = "";
      chatViewProvider.clearStream();

      if (replyText.length > 0) {
        chatViewProvider.appendMessage("assistant", replyText);
      }
      if (result.stopReason === "cancelled") {
        chatViewProvider.postMilestone("Turn cancelled.");
      } else if (result.stopReason === "end_turn") {
        chatViewProvider.postMilestone("Turn complete.");
      } else {
        chatViewProvider.postMilestone(`Turn ended (${result.stopReason}).`);
      }
    } catch (err) {
      activeAssistantTurnBuffer = "";
      chatViewProvider.clearStream();
      const detail = err instanceof Error ? err.message : String(err);
      const notice = `Koality Harness prompt failed: ${detail}`;
      chatViewProvider.postMilestone(notice);
      chatViewProvider.appendMessage("system", notice);
    }
  };

  const cancelActiveTurn = async (): Promise<boolean> => {
    if (disposed || !agentHost?.isRunning || !activeTurnSessionId) {
      chatViewProvider.setTurnActive(false);
      chatViewProvider.postMilestone("No active agent turn to cancel.");
      return false;
    }
    if (activeTurnCancelled) {
      return true;
    }
    activeTurnCancelled = true;
    chatViewProvider.postMilestone("Cancelling active agent turn...");
    try {
      await agentHost.cancel(activeTurnSessionId);
      return true;
    } catch (err) {
      activeTurnCancelled = false;
      const detail = err instanceof Error ? err.message : String(err);
      chatViewProvider.postMilestone(`Failed to cancel active turn: ${detail}`);
      return false;
    }
  };

  trackDisposable(context, {
    dispose: () => {
      disposed = true;
      const hostToStop = agentHost;
      agentHost = undefined;
      acpSessionId = undefined;
      activeTurnSessionId = undefined;
      activeTurnCancelled = false;
      chatViewProvider.setTurnActive(false);
      if (hostToStop) {
        activeCleanupPromises.push(hostToStop.stop());
      } else if (agentHostInitPromise) {
        activeCleanupPromises.push(
          agentHostInitPromise
            .then((startedHost) => startedHost.stop())
            .catch(() => undefined)
        );
      }
    },
  });

  if (enableSessionSync) {
    sessionSync.on("change", (event) => {
      if (disposed) {
        return;
      }
      if (event.reason === "db-removed") {
        chatViewProvider.replaceMessages([]);
        statusBar.updateContextUsage(0, contextLimitTokens);
        return;
      }
      syncSessionToUi();
    });

    sessionSync.start();
    if (sessionSync.listSessions(1).length > 0) {
      syncSessionToUi();
    }
  }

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
    vscode.commands.registerCommand(
      "koality.compactSession",
      async (): Promise<CompactionCheckpoint | undefined> => {
        const targetId =
          sessionSync.getActiveSessionId() ?? sessionSync.listSessions(1)[0]?.id ?? null;
        const session = targetId ? sessionSync.getSession(targetId) : null;
        const messages = targetId ? sessionSync.getMessages(targetId) : [];

        if (session && messages.length > 0) {
          const checkpoint = compactionService.createCheckpoint(session, messages);
          const digestPrefix = checkpoint.digestSha256.slice(0, 12);
          const milestone = `Compaction checkpoint ${checkpoint.checkpointId}: compacted ${checkpoint.compactedMessageCount} messages (digest ${digestPrefix}).`;
          chatViewProvider.postMilestone(milestone);
          await vscode.window.showInformationMessage(milestone);
          return checkpoint;
        }

        const fallbackMessage = "No active session messages to compact; compaction queued.";
        chatViewProvider.postMilestone(fallbackMessage);
        await vscode.window.showInformationMessage(fallbackMessage);
        return undefined;
      }
    )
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

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.cancelTurn", async (): Promise<boolean> => {
      return cancelActiveTurn();
    })
  );

  return {
    statusBar,
    chatViewProvider,
    spokeHubViewProvider,
    worktreeViewProvider,
    sessionSync,
    compactionService,
    get agentHost(): HarnessAgentHostService | undefined {
      return agentHost;
    },
    ensureAgentHost,
    getActiveSessionId: () => sessionSync.getActiveSessionId(),
    setActiveSessionId: (sessionId: string | null) => {
      sessionSync.setActiveSessionId(sessionId);
      if (sessionId !== null && sessionSync.getSession(sessionId)) {
        syncSessionToUi(sessionId);
      }
    },
  };
}

export function deactivate(): Promise<void> | undefined {
  while (activeDisposables.length > 0) {
    activeDisposables.pop()?.dispose();
  }
  if (activeCleanupPromises.length > 0) {
    const pending = activeCleanupPromises.splice(0, activeCleanupPromises.length);
    return Promise.allSettled(pending).then(() => undefined);
  }
  return undefined;
}
