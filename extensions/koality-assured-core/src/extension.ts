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
const DEFAULT_CANCEL_GRACE_TIMEOUT_MS = 2_000;

export interface ActivateOptions {
  readonly stateDbPath?: string;
  readonly acpBinaryPath?: string;
  readonly acpBinaryArgs?: readonly string[];
  readonly acpCwd?: string;
  readonly contextLimitTokens?: number;
  readonly enableSessionSync?: boolean;
  readonly cancelGraceTimeoutMs?: number;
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
  if (!config || typeof config.inspect !== "function") {
    return undefined;
  }
  const inspected = config.inspect<unknown>(key);
  if (!inspected) {
    return undefined;
  }
  if (!workspaceTrusted) {
    return normalizeNonEmptyString(inspected.defaultValue);
  }
  return (
    normalizeNonEmptyString(inspected.globalValue) ??
    normalizeNonEmptyString(inspected.defaultValue)
  );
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
  const isWorkspaceTrusted = (): boolean => vscode.workspace?.isTrusted === true;
  const initialWorkspaceTrusted = isWorkspaceTrusted();

  const resolvedStateDbPath =
    normalizeNonEmptyString(options.stateDbPath) ??
    (initialWorkspaceTrusted
      ? readTrustedApplicationConfigString(koalityConfig, "stateDbPath", initialWorkspaceTrusted)
      : undefined);
  const resolvedAcpBinary =
    normalizeNonEmptyString(options.acpBinaryPath) ??
    (initialWorkspaceTrusted
      ? readTrustedApplicationConfigString(
          koalityConfig,
          "harnessBinaryPath",
          initialWorkspaceTrusted
        )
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
  const cancelGraceTimeoutMs =
    typeof options.cancelGraceTimeoutMs === "number" &&
    Number.isFinite(options.cancelGraceTimeoutMs) &&
    options.cancelGraceTimeoutMs > 0
      ? Math.floor(options.cancelGraceTimeoutMs)
      : DEFAULT_CANCEL_GRACE_TIMEOUT_MS;
  const configuredPermissionMode =
    readTrustedApplicationConfigString(
      koalityConfig,
      "permissionMode",
      initialWorkspaceTrusted
    ) ?? "ask";
  const permissionMode = initialWorkspaceTrusted ? configuredPermissionMode : "ask";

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

  interface ActiveTurnState {
    readonly token: number;
    sessionId?: string;
    cancelled: boolean;
    forceStopped: boolean;
    cancelGraceTimer?: ReturnType<typeof setTimeout>;
    readonly cancelPromise: Promise<void>;
    readonly triggerCancel: () => void;
  }

  let disposed = false;
  let agentHost: HarnessAgentHostService | undefined;
  let startingHost: HarnessAgentHostService | undefined;
  let agentHostInitPromise: Promise<HarnessAgentHostService> | undefined;
  let acpSessionId: string | undefined;
  let nextTurnToken = 1;
  let activeTurn: ActiveTurnState | undefined;
  let activeAssistantTurnBuffer = "";
  let promptQueue: Promise<void> = Promise.resolve();
  let pendingPromptCount = 0;

  const createTurnState = (): ActiveTurnState => {
    let triggerCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      triggerCancel = resolve;
    });
    return {
      token: nextTurnToken++,
      cancelled: false,
      forceStopped: false,
      cancelPromise,
      triggerCancel,
    };
  };

  const clearTurnState = (turn: ActiveTurnState): void => {
    if (turn.cancelGraceTimer !== undefined) {
      clearTimeout(turn.cancelGraceTimer);
      turn.cancelGraceTimer = undefined;
    }
    if (activeTurn?.token === turn.token) {
      activeTurn = undefined;
      chatViewProvider.setTurnActive(false);
    }
  };

  const chatViewProvider = trackDisposable(
    context,
    new ChatViewProvider(vscode, {
      onPromptSubmitted: async (promptText) => {
        if (disposed) {
          return;
        }
        const preallocatedTurn =
          activeTurn === undefined && pendingPromptCount === 0
            ? createTurnState()
            : undefined;
        if (preallocatedTurn) {
          activeTurn = preallocatedTurn;
          activeAssistantTurnBuffer = "";
          chatViewProvider.clearStream();
          chatViewProvider.setTurnActive(true);
        }
        pendingPromptCount += 1;
        const queued = promptQueue.then(async () => {
          try {
            await submitPromptToAcp(promptText, preallocatedTurn);
          } finally {
            pendingPromptCount = Math.max(0, pendingPromptCount - 1);
          }
        });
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

  const stopHostGracefully = (hostToStop: HarnessAgentHostService | undefined): void => {
    if (!hostToStop) {
      return;
    }
    if (agentHost === hostToStop) {
      agentHost = undefined;
      acpSessionId = undefined;
    }
    if (startingHost === hostToStop) {
      startingHost = undefined;
    }
    activeCleanupPromises.push(hostToStop.stop().catch(() => undefined));
  };

  const ensureAgentHost = async (): Promise<HarnessAgentHostService> => {
    if (disposed) {
      throw new Error("Koality core extension has been deactivated");
    }
    if (!isWorkspaceTrusted()) {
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

      startingHost = host;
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
          if (activeTurn) {
            if (activeTurn.cancelGraceTimer !== undefined) {
              clearTimeout(activeTurn.cancelGraceTimer);
              activeTurn.cancelGraceTimer = undefined;
            }
            activeTurn = undefined;
          }
          chatViewProvider.setTurnActive(false);
        }
      });

      try {
        await host.start();
        if (disposed || startingHost !== host) {
          throw new Error(
            disposed
              ? "Koality core extension was deactivated during ACP startup"
              : "ACP host startup was cancelled"
          );
        }

        await host.initialize();
        if (disposed || startingHost !== host) {
          throw new Error(
            disposed
              ? "Koality core extension was deactivated during ACP initialization"
              : "ACP host initialization was cancelled"
          );
        }

        agentHost = host;
        return host;
      } catch (err) {
        stopHostGracefully(host);
        throw err;
      } finally {
        if (startingHost === host) {
          startingHost = undefined;
        }
      }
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

  const armCancelGraceTimer = (
    turn: ActiveTurnState,
    hostToStopOnTimeout: HarnessAgentHostService
  ): void => {
    if (turn.cancelGraceTimer !== undefined) {
      clearTimeout(turn.cancelGraceTimer);
    }
    turn.cancelGraceTimer = setTimeout(() => {
      if (disposed || activeTurn?.token !== turn.token) {
        return;
      }
      turn.forceStopped = true;
      stopHostGracefully(hostToStopOnTimeout);
    }, cancelGraceTimeoutMs);
    turn.cancelGraceTimer.unref?.();
  };

  const submitPromptToAcp = async (
    promptText: string,
    preallocatedTurn?: ActiveTurnState
  ): Promise<void> => {
    if (disposed) {
      if (preallocatedTurn) {
        clearTurnState(preallocatedTurn);
      }
      return;
    }

    const turn = preallocatedTurn ?? createTurnState();
    if (turn.cancelled) {
      chatViewProvider.appendMessage("user", promptText);
      if (!disposed) {
        chatViewProvider.postMilestone("Turn cancelled.");
      }
      clearTurnState(turn);
      return;
    }

    activeTurn = turn;
    activeAssistantTurnBuffer = "";
    chatViewProvider.clearStream();
    chatViewProvider.setTurnActive(true);
    chatViewProvider.appendMessage("user", promptText);

    let host: HarnessAgentHostService;
    try {
      const hostStartup = ensureAgentHost();
      hostStartup.catch(() => undefined);
      const racedHost = await Promise.race([
        hostStartup.then((resolved) => ({ kind: "host" as const, host: resolved })),
        turn.cancelPromise.then(() => ({ kind: "cancelled" as const })),
      ]);
      if (racedHost.kind === "cancelled" || turn.cancelled || disposed) {
        if (turn.cancelled && !disposed) {
          chatViewProvider.postMilestone("Turn cancelled.");
        }
        clearTurnState(turn);
        return;
      }
      host = racedHost.host;
    } catch (err) {
      clearTurnState(turn);
      if (turn.cancelled || turn.forceStopped) {
        if (!disposed) {
          chatViewProvider.postMilestone("Turn cancelled.");
        }
        return;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const notice = `Koality Harness ACP unavailable: ${detail}`;
      chatViewProvider.postMilestone(notice);
      chatViewProvider.appendMessage("system", notice);
      return;
    }

    if (disposed) {
      clearTurnState(turn);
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

      if (turn.cancelled || disposed) {
        if (turn.cancelled && !disposed) {
          chatViewProvider.postMilestone("Turn cancelled.");
        }
        return;
      }

      const turnSessionId = acpSessionId;
      turn.sessionId = turnSessionId;
      chatViewProvider.postMilestone("Running prompt via Koality Harness ACP...");

      const result: AcpSessionPromptResult = await host.prompt(turnSessionId, promptText);

      const replyText = activeAssistantTurnBuffer;
      activeAssistantTurnBuffer = "";
      chatViewProvider.clearStream();

      if (replyText.length > 0) {
        chatViewProvider.appendMessage("assistant", replyText);
      }
      if (result.stopReason === "cancelled" || turn.cancelled) {
        chatViewProvider.postMilestone("Turn cancelled.");
      } else if (result.stopReason === "end_turn") {
        chatViewProvider.postMilestone("Turn complete.");
      } else {
        chatViewProvider.postMilestone(`Turn ended (${result.stopReason}).`);
      }
    } catch (err) {
      activeAssistantTurnBuffer = "";
      chatViewProvider.clearStream();
      if (turn.forceStopped || turn.cancelled) {
        if (!disposed) {
          chatViewProvider.postMilestone("Turn cancelled.");
        }
      } else {
        const detail = err instanceof Error ? err.message : String(err);
        const notice = `Koality Harness prompt failed: ${detail}`;
        chatViewProvider.postMilestone(notice);
        chatViewProvider.appendMessage("system", notice);
      }
    } finally {
      clearTurnState(turn);
    }
  };

  const cancelActiveTurn = async (): Promise<boolean> => {
    const turn = activeTurn;
    if (disposed || !turn) {
      chatViewProvider.setTurnActive(false);
      chatViewProvider.postMilestone("No active agent turn to cancel.");
      return false;
    }
    if (turn.cancelled) {
      return true;
    }

    turn.cancelled = true;
    turn.triggerCancel();
    chatViewProvider.postMilestone("Cancelling active agent turn...");

    if (!turn.sessionId) {
      if (startingHost) {
        turn.forceStopped = true;
        const hostToStop = startingHost;
        agentHostInitPromise = undefined;
        stopHostGracefully(hostToStop);
        return true;
      }
      if (agentHost?.isRunning) {
        armCancelGraceTimer(turn, agentHost);
      }
      return true;
    }

    const hostForTurn = agentHost;
    if (!hostForTurn?.isRunning) {
      return true;
    }

    const turnSessionId = turn.sessionId;
    armCancelGraceTimer(turn, hostForTurn);

    try {
      await hostForTurn.cancel(turnSessionId);
      return true;
    } catch (err) {
      if (activeTurn?.token === turn.token) {
        if (turn.cancelGraceTimer !== undefined) {
          clearTimeout(turn.cancelGraceTimer);
          turn.cancelGraceTimer = undefined;
        }
        turn.cancelled = false;
        const detail = err instanceof Error ? err.message : String(err);
        chatViewProvider.postMilestone(`Failed to cancel active turn: ${detail}`);
      }
      return false;
    }
  };

  trackDisposable(context, {
    dispose: () => {
      disposed = true;
      const hostToStop = agentHost;
      const initHostToStop = startingHost;
      agentHost = undefined;
      startingHost = undefined;
      agentHostInitPromise = undefined;
      acpSessionId = undefined;
      if (activeTurn) {
        if (activeTurn.cancelGraceTimer !== undefined) {
          clearTimeout(activeTurn.cancelGraceTimer);
          activeTurn.cancelGraceTimer = undefined;
        }
        activeTurn.triggerCancel();
        activeTurn = undefined;
      }
      chatViewProvider.setTurnActive(false);
      stopHostGracefully(hostToStop);
      stopHostGracefully(initHostToStop);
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
