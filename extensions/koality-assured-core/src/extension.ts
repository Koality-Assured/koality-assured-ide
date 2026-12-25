import process from "node:process";
import path from "node:path";
import { HarnessAgentHostService } from "./acp/harnessAgentHostService.ts";
import {
  classifyPermissionToolCall,
  isPlainObject,
  type AcpAgentCapabilities,
  type AcpPermissionDecision,
  type AcpPermissionRequestParams,
  type AcpSessionPromptResult,
  type AcpSessionUpdateNotificationParams,
  type AcpToolCallStatusUpdate,
  type AcpToolCallUpdate,
} from "./acp/protocol.ts";
import { SpokeManagerService } from "./spokes/spokeManagerService.ts";
import type { SpokeSyncResult, WorktreeDiscoveryResult } from "./spokes/spokeTypes.ts";
import { WorktreeDiscoveryService } from "./spokes/worktreeDiscoveryService.ts";
import { HarnessStatusBarController } from "./statusBar.ts";
import type { AgentStartupMode } from "./statusBar.ts";
import { AuthStatusService } from "./vault/authStatusService.ts";
import { HarnessCliRunner } from "./vault/cliRunner.ts";
import { VaultLoginService } from "./vault/vaultLoginService.ts";
import {
  createCliCompletionDelegate,
} from "./vault/vaultLoginService.ts";
import type { VaultLoginResult } from "./vault/vaultLoginService.ts";
import {
  planVaultExecSpawn,
  providerInjectionKeys,
  VaultProxyService,
} from "./vault/vaultProxyService.ts";
import type {
  VaultAuthStatusSnapshot,
} from "./vault/authStatusService.ts";
import { CompactionService } from "./sync/compactionService.ts";
import {
  resolveStateDbPath,
  SessionStoreSyncService,
} from "./sync/sessionStoreSyncService.ts";
import type {
  CompactionCheckpoint,
  HarnessMessage,
  HarnessSession,
} from "./sync/sessionStoreTypes.ts";
import {
  deriveAgentTaskSlugFromArea,
  localTimestampSlug,
  spawnAgentTask,
} from "./worktrees/agentTaskSpawnService.ts";
import type { AgentTaskSpawnResult } from "./worktrees/agentTaskSpawnService.ts";
import { StreamingDiffService } from "./diffs/streamingDiffService.ts";
import type { StreamingDiffEntryResult } from "./diffs/streamingDiffService.ts";
import { applyMergeToFile, MergeApplyError } from "./diffs/mergeApply.ts";
import {
  mergeThreeWay,
  resolveConflicts,
  type MergeResolutionChoice,
  type ThreeWayMergeResult,
} from "./diffs/threeWayMerge.ts";
import {
  ChatViewProvider,
  DEFAULT_CHAT_MAX_STREAM_CHARS,
  type ChatMessage,
  type DiffSummaryPayload,
} from "./views/chatViewProvider.ts";
import { SemanticMergePanel } from "./views/mergeViewProvider.ts";
import type { MergeViewState } from "./views/mergeViewProvider.ts";
import { WorktreeClaimWatcher } from "./worktrees/claimWatcher.ts";
import {
  computeClaimContention,
  extractActiveEditorPaths,
} from "./worktrees/claimContention.ts";
import {
  buildWorktreeVirtualUriString,
  WorktreeDocumentService,
} from "./worktrees/worktreeDocumentProvider.ts";
import { SpokeHubViewProvider, type SpokeEntry } from "./views/spokeHubViewProvider.ts";
import { VaultViewProvider } from "./views/vaultViewProvider.ts";
import { WorktreeViewProvider } from "./views/worktreeViewProvider.ts";
import {
  computeMeteringSnapshot,
  describeReasoningControls,
  normalizeReasoningControls,
  parseReasoningSlashValue,
  type MeteringSnapshot,
  type ReasoningControls,
  type ReasoningParseResult,
} from "./telemetry/modelCatalog.ts";
import {
  DEFAULT_LOCAL_PROBE_TARGETS,
  formatLocalHud,
  parseHardwareProfile,
  probeLocalEndpoint,
  type LocalProbeTarget,
} from "./telemetry/localRuntimeHud.ts";
import {
  classifyProviderFailure,
  isDeferralRecoveryStopReason,
  readSecondaryQuotaState,
  withSecondaryQuotaState,
  type QuotaStateReadResult,
  type SecondaryQuotaState,
} from "./telemetry/frontierDeferral.ts";
import {
  RateGate,
  TerminalAgentBridge,
  buildTerminalContextPrompt,
  type TerminalBridgeMode,
  type TerminalCommandResult,
} from "./terminal/terminalAgentBridge.ts";
import {
  evaluateStagedCommand,
  type CommandSafetyVerdict,
} from "./terminal/commandGuard.ts";
import {
  resolveVscodeApi,
  type Disposable,
  type ExtensionContext,
  type QuickPickItem,
  type VscodeApi,
  type WorkspaceConfiguration,
} from "./vscodeApi.ts";
import {
  DEFAULT_UPDATE_ENDPOINT,
  runUpdateCheck,
  type UpdateCheckOutcome,
} from "./update/updateChecker.ts";

const DEFAULT_CONTEXT_LIMIT_TOKENS = 128_000;
const DEFAULT_ACP_BINARY = "koality-harness";
const DEFAULT_ACP_ARGS: readonly string[] = ["acp"];
const DEFAULT_CANCEL_GRACE_TIMEOUT_MS = 2_000;
const MAX_CONCURRENT_INTERACTIVE_PROMPTS = 4;
const VALID_PERMISSION_MODES = new Set(["ask", "auto-edit", "yolo"]);
const VALID_STARTUP_MODES = new Set(["agent", "editor"]);
const VALID_VAULT_INJECTION_MODES = new Set(["off", "in-memory", "cli-exec"]);
const VALID_TERMINAL_BRIDGE_MODES = new Set(["off", "native", "all"]);
const MAX_STAGED_COMMAND_CHARS = 512;
const TERMINAL_MILESTONE_WINDOW_MS = 60_000;
const TERMINAL_MILESTONE_MAX_EVENTS = 10;
const WORKBENCH_HARNESS_VIEW_COMMAND = "workbench.view.extension.koality-harness";
const CHAT_VIEW_FOCUS_COMMAND = "koality.chatView.focus";
const TURN_STREAM_TRUNCATION_NOTICE = "\n...[stream output truncated]";
const MAIN_WORKSPACE_LABEL = "Main Workspace";
const CONTENTION_DEBOUNCE_MS = 150;
const WORKTREE_CLAIM_WATCHER_DIRS = (workspaceRoot: string): readonly string[] => [
  path.join(workspaceRoot, ".git", "worktree-claims"),
  path.join(workspaceRoot, "scratch", "worktrees"),
];

let activeInteractivePermissionPrompts = 0;

export interface ActivateOptions {
  readonly stateDbPath?: string;
  readonly acpBinaryPath?: string;
  readonly acpBinaryArgs?: readonly string[];
  readonly acpCwd?: string;
  readonly workspaceRoot?: string;
  readonly spokeBinaryPath?: string;
  readonly spokeCliArgsPrefix?: readonly string[];
  readonly spokeCliEnv?: Readonly<Record<string, string | undefined>>;
  readonly enableSpokeDiscovery?: boolean;
  readonly contextLimitTokens?: number;
  readonly enableSessionSync?: boolean;
  readonly cancelGraceTimeoutMs?: number;
  readonly maxAssistantTurnChars?: number;
  readonly vaultLoopbackPort?: number;
  /** Test/diagnostic seam for the Local LLM HUD probes (loopback only). */
  readonly localProbeFetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
  /** Test/diagnostic seam returning the `harness local onboarding --json` payload. */
  readonly localHardwareProfileLoader?: () => Promise<unknown>;
  readonly localProbeTargets?: readonly LocalProbeTarget[];
  /** Test/config seam for the Slice 11 terminal→agent bridge mode. */
  readonly terminalAgentBridgeMode?: TerminalBridgeMode;
  /** Test seam: running IDE/extension version for the Slice 12 updater. */
  readonly ideVersion?: string;
  /** Test/diagnostic seam for the Slice 12 update-endpoint fetch. */
  readonly updateFetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>;
  /** Test seam: monotonic-ish clock for the Slice 12 update interval floor. */
  readonly updateNow?: () => number;
  /** Test seam: update check interval override (ms). */
  readonly updateIntervalMs?: number;
}

export interface ActivatedExtension {
  readonly statusBar: HarnessStatusBarController;
  readonly chatViewProvider: ChatViewProvider;
  readonly spokeHubViewProvider: SpokeHubViewProvider;
  readonly worktreeViewProvider: WorktreeViewProvider;
  readonly vaultViewProvider: VaultViewProvider;
  readonly vaultProxy: VaultProxyService;
  readonly sessionSync: SessionStoreSyncService;
  readonly compactionService: CompactionService;
  readonly spokeManager: SpokeManagerService;
  readonly worktreeDiscovery: WorktreeDiscoveryService;
  readonly worktreeDocumentService: WorktreeDocumentService;
  readonly streamingDiff: StreamingDiffService;
  readonly semanticMergePanel: SemanticMergePanel;
  /** Slice 11 terminal→agent bridge (undefined when off/untrusted). */
  readonly terminalBridge?: TerminalAgentBridge;
  /** Slice 12 updater: one information-only check (manual bypasses gates). */
  checkForUpdates(manual?: boolean): Promise<UpdateCheckOutcome | undefined>;
  readonly getTerminalResults: () => readonly TerminalCommandResult[];
  readonly agentHost?: HarnessAgentHostService;
  readonly agentCapabilities?: AcpAgentCapabilities;
  readonly initializeResult?: Record<string, unknown>;
  ensureAgentHost(): Promise<HarnessAgentHostService>;
  getActiveSessionId(): string | null;
  setActiveSessionId(sessionId: string | null): void;
  getCompactionCheckpoint(sessionId: string): CompactionCheckpoint | undefined;
  getReasoningControls(): ReasoningControls;
  probeLocalRuntime(): Promise<string>;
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

/**
 * Boots the workbench into agent mode by revealing the Koality Harness view
 * container and focusing the Agent Chat webview. Behavior is opt-out via the
 * "editor" startup mode and degrades gracefully (never throws) when the
 * workbench commands are unavailable, such as in headless or test runtimes.
 */
export async function executeAgentStartupFocus(
  vscode: VscodeApi,
  startupMode: string
): Promise<boolean> {
  if (startupMode !== "agent") {
    return false;
  }
  if (vscode.workspace?.isTrusted !== true) {
    return false;
  }
  const commands = vscode.commands;
  if (!commands || typeof commands.executeCommand !== "function") {
    return false;
  }
  try {
    await commands.executeCommand(WORKBENCH_HARNESS_VIEW_COMMAND);
    await commands.executeCommand(CHAT_VIEW_FOCUS_COMMAND);
    return true;
  } catch {
    // Workbench commands can be unavailable or rejected; agent-first boot is best-effort.
    return false;
  }
}

export interface ResolvePermissionDecisionOptions {
  readonly trustedRoots?: readonly string[];
  readonly acpCwd?: string;
}

export async function resolvePermissionDecision(
  vscode: VscodeApi,
  permissionMode: string,
  params: AcpPermissionRequestParams,
  options: ResolvePermissionDecisionOptions = {}
): Promise<AcpPermissionDecision> {
  const workspaceTrusted = vscode.workspace?.isTrusted === true;
  const trustedRoots: string[] = [];
  if (workspaceTrusted) {
    for (const folder of vscode.workspace?.workspaceFolders ?? []) {
      const fsPath = normalizeNonEmptyString(folder?.uri?.fsPath);
      if (fsPath) {
        trustedRoots.push(fsPath);
      }
    }
    for (const root of options.trustedRoots ?? []) {
      const normalized = normalizeNonEmptyString(root);
      if (normalized) {
        trustedRoots.push(normalized);
      }
    }
    const explicitCwd = normalizeNonEmptyString(options.acpCwd);
    if (explicitCwd) {
      trustedRoots.push(explicitCwd);
    }
  }

  const classified = classifyPermissionToolCall(
    params,
    workspaceTrusted
      ? {
          trustedRoots,
          acpCwd: normalizeNonEmptyString(options.acpCwd),
        }
      : undefined
  );

  if (workspaceTrusted && permissionMode === "yolo") {
    return "allow_session";
  }
  if (workspaceTrusted && permissionMode === "auto-edit" && classified.hostVerifiedEdit) {
    return "allow_once";
  }

  if (activeInteractivePermissionPrompts >= MAX_CONCURRENT_INTERACTIVE_PROMPTS) {
    return "deny";
  }

  activeInteractivePermissionPrompts += 1;
  try {
    const kindLabel =
      classified.verifiedKind !== "unknown"
        ? classified.verifiedKind
        : classified.reportedKind && classified.reportedKind !== "unknown"
          ? `unverified:${classified.reportedKind}`
          : "unknown";
    const rawInputPart = classified.rawInputSummary
      ? ` args=${classified.rawInputSummary}`
      : "";
    const sessionPart = classified.sessionId || "unknown";
    const selection = await vscode.window.showWarningMessage(
      `Allow Koality Harness to execute "${classified.toolName}" [kind=${kindLabel}, session=${sessionPart}]${rawInputPart}?`,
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
  } finally {
    activeInteractivePermissionPrompts = Math.max(
      0,
      activeInteractivePermissionPrompts - 1
    );
  }
}

export async function activate(
  context: ExtensionContext,
  vscodeOverride?: VscodeApi,
  options: ActivateOptions = {}
): Promise<ActivatedExtension> {
  const vscode = await resolveVscodeApi(vscodeOverride);
  const isWorkspaceTrusted = (): boolean => vscode.workspace?.isTrusted === true;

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
  const maxAssistantTurnChars =
    typeof options.maxAssistantTurnChars === "number" &&
    Number.isFinite(options.maxAssistantTurnChars) &&
    options.maxAssistantTurnChars > 0
      ? Math.floor(options.maxAssistantTurnChars)
      : DEFAULT_CHAT_MAX_STREAM_CHARS;

  let lastWarnedPermissionMode: string | undefined;
  const readRuntimeConfig = (): {
    readonly stateDbPath: string | undefined;
    readonly acpBinary: string;
    readonly defaultModel: string | undefined;
    readonly permissionMode: string;
    readonly startupMode: AgentStartupMode;
    readonly vaultInjectionMode: string;
    readonly terminalAgentBridgeMode: TerminalBridgeMode;
  } => {
    const trusted = isWorkspaceTrusted();
    const koalityConfig = vscode.workspace?.getConfiguration("koality");
    const stateDbPath =
      normalizeNonEmptyString(options.stateDbPath) ??
      (trusted
        ? readTrustedApplicationConfigString(koalityConfig, "stateDbPath", trusted)
        : undefined);
    const acpBinary =
      normalizeNonEmptyString(options.acpBinaryPath) ??
      (trusted
        ? readTrustedApplicationConfigString(koalityConfig, "harnessBinaryPath", trusted)
        : undefined) ??
      DEFAULT_ACP_BINARY;
    const defaultModel = normalizeNonEmptyString(
      koalityConfig?.get<string>("defaultModel", "")
    );
    const rawPermissionMode =
      readTrustedApplicationConfigString(koalityConfig, "permissionMode", trusted) ?? "ask";

    const rawStartupMode =
      readTrustedApplicationConfigString(koalityConfig, "startupMode", trusted) ?? "agent";
    const startupMode: AgentStartupMode = VALID_STARTUP_MODES.has(rawStartupMode)
      ? (rawStartupMode as AgentStartupMode)
      : "agent";
    const rawVaultInjectionMode =
      readTrustedApplicationConfigString(koalityConfig, "vaultInjectionMode", trusted) ??
      "in-memory";
    const vaultInjectionMode = VALID_VAULT_INJECTION_MODES.has(rawVaultInjectionMode)
      ? rawVaultInjectionMode
      : "in-memory";
    // Terminal→agent bridge mode: forced "off" in untrusted workspaces (the
    // feed is read-only, but terminal output is untrusted content that would
    // flow into agent prompts; opting in is an explicit, trusted decision).
    const rawTerminalBridgeMode =
      normalizeNonEmptyString(options.terminalAgentBridgeMode) ??
      readTrustedApplicationConfigString(koalityConfig, "terminalAgentBridge", trusted) ??
      "off";
    const terminalAgentBridgeMode: TerminalBridgeMode = VALID_TERMINAL_BRIDGE_MODES.has(
      rawTerminalBridgeMode
    )
      ? (rawTerminalBridgeMode as TerminalBridgeMode)
      : "off";

    let permissionMode = "ask";
    if (trusted) {
      if (VALID_PERMISSION_MODES.has(rawPermissionMode)) {
        permissionMode = rawPermissionMode;
        lastWarnedPermissionMode = undefined;
      } else {
        if (lastWarnedPermissionMode !== rawPermissionMode) {
          lastWarnedPermissionMode = rawPermissionMode;
          void vscode.window.showWarningMessage(
            `Invalid koality.permissionMode "${rawPermissionMode}"; falling back to "ask".`
          );
        }
        permissionMode = "ask";
      }
    }

    return {
      stateDbPath,
      acpBinary,
      defaultModel,
      permissionMode,
      startupMode,
      vaultInjectionMode,
      terminalAgentBridgeMode,
    };
  };

  const initialConfig = readRuntimeConfig();
  let configuredStateDbPath = initialConfig.stateDbPath;
  let currentAcpBinary = initialConfig.acpBinary;
  let currentDefaultModel = initialConfig.defaultModel;
  let currentPermissionMode = initialConfig.permissionMode;
  let currentVaultInjectionMode = initialConfig.vaultInjectionMode;

  const statusBar = trackDisposable(context, new HarnessStatusBarController(vscode));
  statusBar.updateContextUsage(0, contextLimitTokens);
  statusBar.updateAgentMode(initialConfig.startupMode);

  // --- Reasoning telemetry state (Slice 10) --------------------------------
  // Persisted per session via the typed workspaceState boundary when the host
  // provides one; the CLI's ACP adapter has no native knob (verified gap), so
  // these controls are IDE configuration forwarded on session/new requests.
  const REASONING_WORKSPACE_STATE_KEY = "koality.reasoningControls";
  const loadReasoningControls = (): ReasoningControls => {
    const stored: unknown = context.workspaceState?.get(REASONING_WORKSPACE_STATE_KEY);
    if (!isPlainObject(stored)) {
      return { thinkingBudget: 0, effort: "" };
    }
    return normalizeReasoningControls({
      thinkingBudget: typeof stored.thinkingBudget === "number" ? stored.thinkingBudget : 0,
      effort: typeof stored.effort === "string" ? stored.effort : "",
    });
  };
  let reasoningControls: ReasoningControls = loadReasoningControls();
  const persistReasoningControls = (): void => {
    const updated = context.workspaceState?.update(REASONING_WORKSPACE_STATE_KEY, {
      thinkingBudget: reasoningControls.thinkingBudget,
      effort: reasoningControls.effort,
    });
    if (updated && typeof (updated as Promise<void>).catch === "function") {
      (updated as Promise<void>).catch(() => undefined);
    }
  };
  const buildReasoningSessionMetadata = (): { reasoning: { thinkingBudget: number; effort: string } } | undefined => {
    if (reasoningControls.thinkingBudget <= 0) {
      return undefined;
    }
    return {
      reasoning: {
        thinkingBudget: reasoningControls.thinkingBudget,
        effort: reasoningControls.effort,
      },
    };
  };
  const applyReasoningControls = (next: ReasoningControls, verb: "thinking" | "effort"): void => {
    reasoningControls = next;
    persistReasoningControls();
    chatViewProvider.setReasoningState(reasoningControls);
    chatViewProvider.postMilestone(`${verb} set to ${describeReasoningControls(reasoningControls)}`);
  };

  const spokeHubViewProvider = trackDisposable(context, new SpokeHubViewProvider(vscode));
  const worktreeViewProvider = trackDisposable(
    context,
    new WorktreeViewProvider(vscode, [], { mainWorkspaceName: MAIN_WORKSPACE_LABEL })
  );
  let lastWorktreeDiscovery: WorktreeDiscoveryResult | undefined;
  const worktreeDocumentService = new WorktreeDocumentService(vscode, {
    resolveWorktreeRoot: (worktreeId) =>
      lastWorktreeDiscovery?.worktrees.find((wt) => wt.slug === worktreeId)?.path,
  });
  const registeredFsProvider = worktreeDocumentService.register();
  if (registeredFsProvider) {
    trackDisposable(context, registeredFsProvider);
  }
  trackDisposable(context, worktreeDocumentService);
  const vaultViewProvider = trackDisposable(
    context,
    new VaultViewProvider(vscode, {
      loadStatus: async () => authStatusService.getStatus(isWorkspaceTrusted()),
    })
  );

  const sessionSync = trackDisposable(
    context,
    new SessionStoreSyncService({
      dbPath: configuredStateDbPath,
    })
  );
  let currentStateDbPath = sessionSync.getDbPath();
  const compactionService = new CompactionService();
  const enableSpokeDiscovery = options.enableSpokeDiscovery ?? true;
  const resolveWorkspaceRoot = (): string =>
    normalizeNonEmptyString(options.workspaceRoot) ??
    normalizeNonEmptyString(vscode.workspace?.workspaceFolders?.[0]?.uri.fsPath) ??
    resolvedAcpCwd;

  const vaultProxy = new VaultProxyService();
  const buildVaultCliRunner = (binaryPath: string): HarnessCliRunner =>
    new HarnessCliRunner({
      binaryPath: normalizeNonEmptyString(options.spokeBinaryPath) ?? binaryPath,
      argsPrefix: options.spokeCliArgsPrefix,
      cwd: resolveWorkspaceRoot(),
      env: options.spokeCliEnv,
    });
  let vaultCliRunner = buildVaultCliRunner(currentAcpBinary);
  const authStatusService = new AuthStatusService({ cli: () => vaultCliRunner });
  const openExternalUrl = async (url: string): Promise<void> => {
    const envApi = vscode.env;
    const uriFactory = vscode.Uri;
    if (!envApi?.openExternal || !uriFactory?.parse) {
      throw new Error(
        "Browser launch is unavailable in this environment; complete 'harness auth login <provider>' in a terminal instead."
      );
    }
    await envApi.openExternal(uriFactory.parse(url));
  };
  const vaultLoginService = new VaultLoginService({
    openExternal: openExternalUrl,
    completionDelegate: createCliCompletionDelegate({ cli: () => vaultCliRunner }),
    precheck: () => {
      vaultCliRunner.resolveBinaryPath();
    },
    redact: (text: string) => vaultProxy.redact(text),
    statusProvider: async () => authStatusService.getStatus(isWorkspaceTrusted()),
    ...(options.vaultLoopbackPort !== undefined
      ? { port: options.vaultLoopbackPort }
      : {}),
    onEvent: (message: string) => {
      chatViewProvider.postMilestone(vaultProxy.redact(message));
    },
    onLoginSuccess: (event) => {
      // Default in-memory injection: the derived access token from the login
      // exchange is populated into the proxy at login time so subsequent ACP
      // host and CLI child spawns receive it without any disk persistence.
      if (currentVaultInjectionMode === "off") {
        return;
      }
      const [envKey] = providerInjectionKeys(event.provider);
      if (!envKey) {
        return;
      }
      vaultProxy.setInMemoryCredentials({ [envKey]: event.accessToken });
      const injected =
        currentVaultInjectionMode === "in-memory" || currentVaultInjectionMode === "cli-exec";
      chatViewProvider.postMilestone(
        injected
          ? event.verification === "verified"
            ? `Sign-in for ${event.provider} completed and verified against the harness CLI vault; agent child processes receive the credential in memory.`
            : `Sign-in for ${event.provider} completed but could not be verified against the harness CLI vault (the CLI fingerprint cannot prove equality for long tokens); the IDE-injected value may differ from CLI-stored credentials and agent child processes receive the IDE-captured credential in memory.`
          : `Sign-in for ${event.provider} completed; the credential is held by the harness CLI vault.`
      );
    },
  });

  const buildSpokeManager = (binaryPath: string): SpokeManagerService =>
    new SpokeManagerService({
      binaryPath: normalizeNonEmptyString(options.spokeBinaryPath) ?? binaryPath,
      argsPrefix: options.spokeCliArgsPrefix,
      cwd: resolveWorkspaceRoot(),
      env: vaultProxy.mergeInjectionEnv(options.spokeCliEnv),
    });

  const buildWorktreeDiscovery = (binaryPath: string): WorktreeDiscoveryService =>
    new WorktreeDiscoveryService({
      harnessBinaryPath: normalizeNonEmptyString(options.spokeBinaryPath) ?? binaryPath,
      harnessArgsPrefix: options.spokeCliArgsPrefix,
      env: vaultProxy.mergeInjectionEnv(options.spokeCliEnv),
    });

  let spokeManager = buildSpokeManager(currentAcpBinary);
  let worktreeDiscovery = buildWorktreeDiscovery(currentAcpBinary);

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
  let agentCapabilities: AcpAgentCapabilities | undefined;
  let lastInitializeResult: Record<string, unknown> | undefined;
  let acpSessionId: string | undefined;
  let replayingLoadSessionId: string | undefined;
  let replayLoadToChat = false;
  let nextTurnToken = 1;
  let activeTurn: ActiveTurnState | undefined;
  let activeAssistantTurnBuffer = "";
  let activeAssistantTurnTruncated = false;
  let promptQueue: Promise<void> = Promise.resolve();
  let pendingPromptCount = 0;
  const compactionCheckpoints = new Map<string, CompactionCheckpoint>();
  const inMemoryCompactedBaseOrder = new Map<string, number>();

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
    if (overlayKey) {
      cancelTurnOverlay();
    }
    if (activeTurn?.token === turn.token) {
      activeTurn = undefined;
      chatViewProvider.setTurnActive(false);
    }
  };

  const chatViewProvider = trackDisposable(
    context,
    new ChatViewProvider(
      vscode,
      {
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
            activeAssistantTurnTruncated = false;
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
        onNewSessionRequested: async () => {
          await vscode.commands.executeCommand("koality.newSession");
        },
        onReasoningControlsChanged: async (source, value) => {
          if (disposed) {
            return;
          }
          const next =
            source === "effort"
              ? normalizeReasoningControls({ effort: String(value) })
              : normalizeReasoningControls({ thinkingBudget: Number(value) });
          applyReasoningControls(next, source === "effort" ? "effort" : "thinking");
        },
        onReasoningCommand: async (text) => {
          if (disposed) {
            return;
          }
          const trimmed = text.trim();
          const spaceIndex = trimmed.indexOf(" ");
          const kind = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
          const value = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1);
          if (kind !== "/thinking" && kind !== "/effort") {
            return;
          }
          const parsed: ReasoningParseResult = parseReasoningSlashValue(
            kind === "/thinking" ? "thinking" : "effort",
            value
          );
          if (!parsed.ok) {
            chatViewProvider.postMilestone(parsed.usage);
            return;
          }
          if (parsed.action === "show") {
            const label = kind === "/thinking" ? "thinking" : "effort";
            chatViewProvider.postMilestone(`${label}: ${describeReasoningControls(reasoningControls)}`);
            return;
          }
          applyReasoningControls(parsed.state, kind === "/thinking" ? "thinking" : "effort");
        },
        onLocalHudRequested: async () => {
          await vscode.commands.executeCommand("koality.probeLocalRuntime");
        },
        onRunStagedCommand: async (command) => {
          if (!disposed) {
            await vscode.commands.executeCommand("koality.runStagedTerminalCommand", command);
          }
        },
      },
      { maxStreamChars: maxAssistantTurnChars }
    )
  );

  const toDiffSummaryPayload = (result: StreamingDiffEntryResult): DiffSummaryPayload => ({
    fileKey: result.fileKey,
    runIndex: result.runIndex,
    final: result.final,
    degraded: result.degraded,
    insertions: result.insertions,
    deletions: result.deletions,
    hunkCount: result.hunks.length,
    hunks: result.hunks.map((hunk) => ({
      type: hunk.type,
      oldStart: hunk.oldStart,
      newStart: hunk.newStart,
      preview: (hunk.newLines[0] ?? hunk.oldLines[0] ?? "").slice(0, 160),
    })),
    diagnosticsSuppressed: result.diagnostics.suppressed,
    diagnosticsStable: result.diagnostics.stable,
  });

  const streamingDiff = trackDisposable(
    context,
    new StreamingDiffService({
      onResult: (result) => {
        if (!disposed) {
          chatViewProvider.postDiffSummary(toDiffSummaryPayload(result));
        }
      },
    })
  );

  chatViewProvider.setReasoningState(reasoningControls);

  // --- Terminal→agent bridge (Slice 11) -------------------------------------
  // Read-only terminal command feed, default OFF (`koality.terminalAgentBridge`).
  // Registration is trust-gated: no subscription, no parsing, and no feed
  // commands run in untrusted workspaces. The feed never executes anything.
  let terminalBridge: TerminalAgentBridge | undefined;
  const terminalMilestoneGate = new RateGate({
    maxEvents: TERMINAL_MILESTONE_MAX_EVENTS,
    windowMs: TERMINAL_MILESTONE_WINDOW_MS,
  });
  const handleTerminalCommandResult = (result: TerminalCommandResult): void => {
    if (disposed || result.exitCode === 0) {
      return;
    }
    const commandLabel =
      typeof result.command === "string" && result.command.length > 0
        ? result.command
        : "unknown command";
    if (terminalMilestoneGate.tryConsume()) {
      chatViewProvider.postMilestone(
        `terminal: ${commandLabel} exited ${result.exitCode}`
      );
    }
  };
  const reconcileTerminalBridge = (mode: TerminalBridgeMode): void => {
    if (terminalBridge && (mode === "off" || !isWorkspaceTrusted())) {
      terminalBridge.dispose();
      terminalBridge = undefined;
    }
    if (!terminalBridge && mode !== "off" && isWorkspaceTrusted()) {
      terminalBridge = new TerminalAgentBridge(vscode, {
        mode,
        onCommandResult: handleTerminalCommandResult,
      });
    }
  };
  if (initialConfig.terminalAgentBridgeMode !== "off") {
    reconcileTerminalBridge(initialConfig.terminalAgentBridgeMode);
  }
  const lastTerminalResultInternal = (): TerminalCommandResult | undefined => {
    const results = terminalBridge?.getResults() ?? [];
    return results.length > 0 ? results[results.length - 1] : undefined;
  };

  // Speculative overlay wiring: each agent turn streams its edit text into a
  // bounded overlay keyed by the turn token; the throttled background diff
  // worker compares against the previous assistant turn's final text. The
  // turn/cancel state machine is untouched: overlay lifecycle is derived
  // purely from existing events.
  let lastAssistantTurnText = "";
  let overlayKey: string | undefined;
  const beginTurnOverlay = (): void => {
    if (overlayKey) {
      streamingDiff.cancelEdit(overlayKey);
    }
    overlayKey = `turn:${activeTurn?.token ?? 0}`;
    streamingDiff.beginEdit(overlayKey, lastAssistantTurnText);
  };
  const appendTurnOverlay = (text: string): void => {
    if (overlayKey && text.length > 0) {
      streamingDiff.appendEdit(overlayKey, text);
    }
  };
  const endTurnOverlay = (finalText: string): void => {
    if (!overlayKey) {
      return;
    }
    if (finalText.length > 0) {
      lastAssistantTurnText = finalText;
    }
    streamingDiff.endEdit(overlayKey);
    overlayKey = undefined;
  };
  const cancelTurnOverlay = (): void => {
    if (overlayKey) {
      streamingDiff.cancelEdit(overlayKey);
      overlayKey = undefined;
    }
  };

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
    const checkpoint = compactionCheckpoints.get(session.id);
    const metering: MeteringSnapshot = computeMeteringSnapshot({
      provider: session.provider,
      model: session.model,
      inputTokens: usage.totalInputTokens,
      outputTokens: usage.totalOutputTokens,
      // The harness CLI reports no cached-token counts over ACP or in
      // state.db (verified); the cache indicator renders "n/a" until a
      // runtime emits them.
      cachedTokens: null,
      fallbackCeilingTokens: contextLimitTokens,
    });

    if (checkpoint) {
      const retained = messages.filter(
        (msg) => msg.messageOrder > checkpoint.compactedUpToOrder
      );
      chatViewProvider.replaceMessages([
        { role: "system", content: checkpoint.summary },
        ...retained.map((msg) => ({
          role: toChatRole(msg.role),
          content: msg.content,
        })),
      ]);
      statusBar.updateContextUsage(usage.totalTokens, contextLimitTokens, metering);
      statusBar.markCompacted(
        checkpoint.compactedUpToOrder,
        checkpoint.digestSha256.slice(0, 12)
      );
      return;
    }

    chatViewProvider.replaceMessages(
      messages.map((msg) => ({
        role: toChatRole(msg.role),
        content: msg.content,
      }))
    );
    statusBar.updateContextUsage(usage.totalTokens, contextLimitTokens, metering);
  };

  const handleSessionUpdate = (params: AcpSessionUpdateNotificationParams): void => {
    if (disposed || !acpSessionId || params.sessionId !== acpSessionId) {
      return;
    }

    const { update } = params;
    if (replayingLoadSessionId === params.sessionId) {
      if (
        replayLoadToChat &&
        (update.sessionUpdate === "user_message_chunk" ||
          update.sessionUpdate === "agent_message_chunk")
      ) {
        const text = extractTextContent(update.content);
        if (text.length > 0) {
          chatViewProvider.appendMessage(
            update.sessionUpdate === "user_message_chunk" ? "user" : "assistant",
            text
          );
        }
      }
      return;
    }

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = extractTextContent(update.content);
        if (text.length > 0) {
          if (!activeAssistantTurnTruncated) {
            if (maxAssistantTurnChars <= TURN_STREAM_TRUNCATION_NOTICE.length) {
              const remaining = Math.max(
                0,
                maxAssistantTurnChars - activeAssistantTurnBuffer.length
              );
              if (text.length > remaining) {
                activeAssistantTurnBuffer += text.slice(0, remaining);
                activeAssistantTurnTruncated = true;
              } else {
                activeAssistantTurnBuffer += text;
              }
            } else {
              const maxPayload =
                maxAssistantTurnChars - TURN_STREAM_TRUNCATION_NOTICE.length;
              if (activeAssistantTurnBuffer.length + text.length > maxPayload) {
                const room = Math.max(0, maxPayload - activeAssistantTurnBuffer.length);
                activeAssistantTurnBuffer += `${text.slice(0, room)}${TURN_STREAM_TRUNCATION_NOTICE}`;
                activeAssistantTurnTruncated = true;
              } else {
                activeAssistantTurnBuffer += text;
              }
            }
          }
          chatViewProvider.appendStreamChunk(text);
          appendTurnOverlay(text);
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
        // Tool-call edit content blocks also feed the speculative overlay so
        // streamed file edits produce live hunks (bounded, session-scoped).
        if (Array.isArray(update.content)) {
          for (const block of update.content) {
            const blockText = extractTextContent(block);
            if (blockText.length > 0) {
              appendTurnOverlay(blockText);
            }
          }
        }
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
      agentCapabilities = undefined;
      lastInitializeResult = undefined;
      acpSessionId = undefined;
    }
    if (startingHost === hostToStop) {
      startingHost = undefined;
    }
    activeCleanupPromises.push(hostToStop.stop().catch(() => undefined));
  };

  const closeAcpSessionIfSupported = async (
    host: HarnessAgentHostService | undefined,
    sessionId: string | undefined
  ): Promise<void> => {
    if (
      !sessionId ||
      !host?.isRunning ||
      !isPlainObject(agentCapabilities?.sessionCapabilities?.close)
    ) {
      return;
    }
    try {
      await host.closeSession(sessionId);
    } catch {
      // Session may exist only in local store or already be closed on ACP host.
    }
  };

  const collectExplicitTrustedRoots = (): readonly string[] => {
    const roots: string[] = [];
    for (const folder of vscode.workspace?.workspaceFolders ?? []) {
      const fsPath = normalizeNonEmptyString(folder?.uri?.fsPath);
      if (fsPath) {
        roots.push(fsPath);
      }
    }
    const explicitWorkspaceRoot = normalizeNonEmptyString(options.workspaceRoot);
    if (explicitWorkspaceRoot) {
      roots.push(explicitWorkspaceRoot);
    }
    const explicitAcpCwd = normalizeNonEmptyString(options.acpCwd);
    if (explicitAcpCwd) {
      roots.push(explicitAcpCwd);
    }
    return roots;
  };

  // --- Semantic 3-way merge canvas (Slice 9) -------------------------------

  const semanticMergePanel = trackDisposable(
    context,
    new SemanticMergePanel(vscode, {
      onResolve: (conflictIndex, choice) => {
        applyMergeChoice(conflictIndex, choice);
      },
      onApply: async () => {
        await applyMergeResolutionInternal();
      },
    })
  );

  interface PendingSemanticMerge {
    readonly merge: ThreeWayMergeResult;
    readonly baseText: string;
    readonly oursText: string;
    readonly theirsText: string;
    readonly label: string;
    readonly filePath: string | undefined;
    readonly choices: Map<number, MergeResolutionChoice>;
  }

  let pendingMerge: PendingSemanticMerge | undefined;

  const buildMergeViewState = (applyError?: string): MergeViewState => {
    const pending = pendingMerge;
    if (!pending) {
      return {
        merge: {
          mergedLines: [],
          mergedText: "",
          conflicts: [],
          cleanRegionCount: 0,
          conflicted: false,
          variant: "myers",
          trailingNewline: false,
          degraded: false,
        },
        label: "No pending merge",
        baseText: "",
        resolvedChoices: new Map(),
        applyError,
      };
    }
    return {
      merge: pending.merge,
      label: pending.label,
      filePath: pending.filePath,
      baseText: pending.baseText,
      resolvedChoices: pending.choices,
      applyError,
    };
  };

  const applyMergeChoice = (conflictIndex: number, choice: MergeResolutionChoice): void => {
    const pending = pendingMerge;
    if (!pending || disposed) {
      return;
    }
    pending.choices.set(conflictIndex, choice);
    semanticMergePanel.update(buildMergeViewState());
    const unresolvedCount = pending.merge.conflicts.filter(
      (conflict) => !pending.choices.has(conflict.index)
    ).length;
    chatViewProvider.postMilestone(
      unresolvedCount === 0
        ? `Merge conflict ${conflictIndex + 1} resolved (${choice}); all conflicts resolved. Use "Apply Resolution to File" to write the result.`
        : `Merge conflict ${conflictIndex + 1} resolved (${choice}); ${unresolvedCount} remaining.`
    );
  };

  const applyMergeResolutionInternal = async (): Promise<void> => {
    const pending = pendingMerge;
    if (!pending || disposed) {
      return;
    }
    if (!pending.filePath) {
      const notice =
        "This merge canvas is preview-only (no target file); agent edits stay in isolated worktrees until explicitly applied.";
      chatViewProvider.postMilestone(notice);
      await vscode.window.showInformationMessage(notice);
      return;
    }
    const unresolved = pending.merge.conflicts.filter(
      (conflict) => !pending.choices.has(conflict.index)
    );
    if (unresolved.length > 0) {
      const notice = `Resolve all ${unresolved.length} remaining conflict(s) before applying.`;
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return;
    }
    const resolvedText = resolveConflicts(pending.merge, pending.choices);
    try {
      const result = await applyMergeToFile({
        targetPath: pending.filePath,
        mergedText: resolvedText,
        expectedBaseText: pending.baseText,
        trustedRoots: collectExplicitTrustedRoots(),
      });
      chatViewProvider.postMilestone(
        `Merge resolution applied to ${result.targetPath} (${result.bytesWritten} bytes written via exclusive-create temp + rename).`
      );
      pendingMerge = undefined;
      semanticMergePanel.update(buildMergeViewState());
    } catch (err) {
      const detail = err instanceof MergeApplyError ? `${err.code}: ${err.message}` : String(err);
      const notice = `Merge apply failed: ${detail}`;
      chatViewProvider.postMilestone(notice);
      semanticMergePanel.update(buildMergeViewState(detail));
    }
  };

  const openSemanticMergeInternal = async (request?: unknown): Promise<ThreeWayMergeResult | undefined> => {
    if (disposed) {
      return undefined;
    }
    if (!isWorkspaceTrusted()) {
      const notice = "Workspace is not trusted; the semantic merge canvas is disabled.";
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
    const req = isPlainObject(request) ? request : {};
    const baseText = typeof req.baseText === "string" ? req.baseText : "";
    const oursText = typeof req.oursText === "string" ? req.oursText : "";
    const theirsText = typeof req.theirsText === "string" ? req.theirsText : "";
    const filePath = normalizeNonEmptyString(req.filePath);
    const label =
      normalizeNonEmptyString(req.label) ?? filePath ?? "agent edit";
    const merge = mergeThreeWay(baseText, oursText, theirsText);
    pendingMerge = {
      merge,
      baseText,
      oursText,
      theirsText,
      label,
      filePath,
      choices: new Map(),
    };
    const opened = semanticMergePanel.open(buildMergeViewState());
    if (!opened) {
      chatViewProvider.postMilestone(
        "Semantic merge canvas is unavailable in this environment; the merge result is computed but unresolved."
      );
    } else {
      chatViewProvider.postMilestone(
        `Semantic merge opened for "${label}": ${merge.conflicts.length} conflict(s), ${merge.cleanRegionCount} clean region(s).`
      );
    }
    return merge;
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
      const effectiveStateDbPath = enableSessionSync
        ? sessionSync.getDbPath()
        : currentStateDbPath;
      let hostCommand = currentAcpBinary;
      let hostArgs: readonly string[] = resolvedAcpArgs;
      if (currentVaultInjectionMode === "cli-exec") {
        const plan = planVaultExecSpawn(hostCommand, hostArgs, currentAcpBinary);
        hostCommand = plan.command;
        hostArgs = plan.args;
      }
      const host = new HarnessAgentHostService({
        command: hostCommand,
        args: hostArgs,
        cwd: resolvedAcpCwd,
        env: vaultProxy.mergeInjectionEnv(
          configuredStateDbPath ? { HARNESS_STATE_DB: effectiveStateDbPath } : undefined
        ),
        onPermissionRequest: (params) => {
          if (
            disposed ||
            activeTurn === undefined ||
            acpSessionId === undefined ||
            params.sessionId !== acpSessionId
          ) {
            return "deny";
          }
          return resolvePermissionDecision(vscode, currentPermissionMode, params, {
            trustedRoots: collectExplicitTrustedRoots(),
            acpCwd: normalizeNonEmptyString(options.acpCwd),
          });
        },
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
          agentCapabilities = undefined;
          lastInitializeResult = undefined;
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

        const initResult = await host.initialize();
        if (disposed || startingHost !== host) {
          throw new Error(
            disposed
              ? "Koality core extension was deactivated during ACP initialization"
              : "ACP host initialization was cancelled"
          );
        }

        agentCapabilities = initResult.agentCapabilities;
        lastInitializeResult = initResult as unknown as Record<string, unknown>;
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
    activeAssistantTurnTruncated = false;
    chatViewProvider.clearStream();
    chatViewProvider.setTurnActive(true);
    chatViewProvider.appendMessage("user", promptText);
    beginTurnOverlay();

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
        const created = await host.newSession(resolvedAcpCwd, [], {
          ...(currentDefaultModel ? { model: currentDefaultModel } : {}),
          ...buildReasoningSessionMetadata(),
        });
        acpSessionId = created.sessionId;
        sessionSync.setActiveSessionId(acpSessionId);
        if (reasoningControls.thinkingBudget > 0) {
          chatViewProvider.postMilestone(
            `Reasoning config forwarded with session/new metadata: thinking ${describeReasoningControls(
              reasoningControls
            )}. Note: the current harness CLI ACP adapter (internal/chat/acp.go) does not yet consume these fields; the values apply to future sessions.`
          );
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
      activeAssistantTurnTruncated = false;
      chatViewProvider.clearStream();
      endTurnOverlay(replyText);

      if (replyText.length > 0) {
        chatViewProvider.appendMessage("assistant", replyText);
      }
      if (result.stopReason === "cancelled" || turn.cancelled) {
        chatViewProvider.postMilestone("Turn cancelled.");
      } else if (isDeferralRecoveryStopReason(result.stopReason)) {
        // A successful turn is the recovery signal for both badges.
        statusBar.updateDeferral({ active: false });
        statusBar.updateProviderFailure({ active: false });
        chatViewProvider.postMilestone("Turn complete.");
      } else {
        chatViewProvider.postMilestone(`Turn ended (${result.stopReason}).`);
      }
    } catch (err) {
      activeAssistantTurnBuffer = "";
      activeAssistantTurnTruncated = false;
      chatViewProvider.clearStream();
      if (turn.forceStopped || turn.cancelled) {
        if (!disposed) {
          chatViewProvider.postMilestone("Turn cancelled.");
        }
      } else {
        const detail = err instanceof Error ? err.message : String(err);
        const failure = classifyProviderFailure(detail);
        if (failure.kind !== "other" && !disposed) {
          // Quota check happens on failure events ONLY (never on a timer):
          // the ACP error carries no quota signal, so the deferral-specific
          // badge requires the CLI's scratch/quota_state.json lockout.
          const quotaRead =
            failure.kind === "generic_failure"
              ? await readSecondaryQuotaState(resolveWorkspaceRoot()).catch(
                  (): QuotaStateReadResult => ({ state: null, rootSource: "workspace-root-fallback" })
                )
              : { state: null as SecondaryQuotaState | null, rootSource: "workspace-root-fallback" as const };
          const resolved = withSecondaryQuotaState(failure, quotaRead.state);
          const notice =
            resolved.kind === "quota_deferred" || resolved.kind === "generic_failure"
              ? resolved.notice
              : undefined;
          statusBar.updateProviderFailure(
            resolved.kind === "quota_deferred"
              ? { active: false }
              : resolved.kind === "generic_failure"
                ? { active: true, notice: resolved.notice }
                : { active: false }
          );
          statusBar.updateDeferral(
            resolved.kind === "quota_deferred"
              ? { active: true, notice: resolved.notice }
              : { active: false }
          );
          if (notice && !disposed) {
            chatViewProvider.postMilestone(notice);
            chatViewProvider.appendMessage("system", notice);
          }
        } else {
          const notice = `Koality Harness prompt failed: ${detail}`;
          chatViewProvider.postMilestone(notice);
          chatViewProvider.appendMessage("system", notice);
        }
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
      agentCapabilities = undefined;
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
      vaultProxy.clear();
    },
  });

  const handleRuntimeConfigChange = (): void => {
    if (disposed) {
      return;
    }
    const next = readRuntimeConfig();
    currentDefaultModel = next.defaultModel;
    currentPermissionMode = next.permissionMode;
    statusBar.updateAgentMode(next.startupMode);
    currentVaultInjectionMode = next.vaultInjectionMode;
    reconcileTerminalBridge(next.terminalAgentBridgeMode);

    const binaryChanged = next.acpBinary !== currentAcpBinary;
    const nextResolvedStateDbPath = resolveStateDbPath(next.stateDbPath);
    const dbPathChanged = nextResolvedStateDbPath !== currentStateDbPath;
    configuredStateDbPath = next.stateDbPath;
    currentAcpBinary = next.acpBinary;
    currentStateDbPath = nextResolvedStateDbPath;
    if (binaryChanged) {
      spokeManager = buildSpokeManager(currentAcpBinary);
      worktreeDiscovery = buildWorktreeDiscovery(currentAcpBinary);
      vaultCliRunner = buildVaultCliRunner(currentAcpBinary);
    }

    if (binaryChanged || dbPathChanged) {
      const changedKeys: string[] = [];
      if (binaryChanged) {
        changedKeys.push("harnessBinaryPath");
      }
      if (dbPathChanged) {
        changedKeys.push("stateDbPath");
      }
      const activeOrStartingHost = agentHost?.isRunning ? agentHost : startingHost;
      if (dbPathChanged && enableSessionSync) {
        void vscode.window
          .showInformationMessage(
            binaryChanged
              ? `Koality stateDbPath updated (${changedKeys.join(", ")}). Reload the window to rebind session sync and apply configuration changes.`
              : "Koality stateDbPath updated. Reload the window to rebind session sync.",
            "Reload Window"
          )
          .then((choice) => {
            if (!disposed && choice === "Reload Window") {
              void vscode.commands.executeCommand("workbench.action.reloadWindow");
            }
          });
      } else if (activeOrStartingHost) {
        void vscode.window
          .showInformationMessage(
            `Koality configuration updated (${changedKeys.join(", ")}). Restart the ACP host or reload the window to apply.`,
            "Restart Host",
            "Reload Window"
          )
          .then((choice) => {
            if (disposed) {
              return;
            }
            if (choice === "Restart Host") {
              stopHostGracefully(agentHost ?? startingHost ?? activeOrStartingHost);
            } else if (choice === "Reload Window") {
              void vscode.commands.executeCommand("workbench.action.reloadWindow");
            }
          });
      }
    }
  };

  if (vscode.workspace?.onDidChangeConfiguration) {
    trackDisposable(
      context,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("koality")) {
          handleRuntimeConfigChange();
        }
      })
    );
  }
  const applyContentionUpdate = (): void => {
    if (disposed) {
      return;
    }
    if (!isWorkspaceTrusted()) {
      worktreeViewProvider.setContention([]);
      statusBar.updateContention(undefined);
      return;
    }
    const editorPaths = extractActiveEditorPaths(vscode);
    const matches =
      editorPaths.length > 0 && lastWorktreeDiscovery
        ? computeClaimContention(lastWorktreeDiscovery.worktrees, editorPaths, {
            workspaceRoot: resolveWorkspaceRoot(),
          })
        : [];
    worktreeViewProvider.setContention(matches);
    if (matches.length > 0) {
      const openFileCount = new Set(matches.flatMap((match) => match.matchedFiles)).size;
      statusBar.updateContention(`${matches.length} claim(s), ${openFileCount} file(s)`);
    } else {
      statusBar.updateContention(undefined);
    }
  };

  let contentionTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleContentionUpdate = (): void => {
    if (disposed) {
      return;
    }
    if (contentionTimer !== undefined) {
      clearTimeout(contentionTimer);
    }
    contentionTimer = setTimeout(() => {
      contentionTimer = undefined;
      applyContentionUpdate();
    }, CONTENTION_DEBOUNCE_MS);
    contentionTimer.unref?.();
  };

  trackDisposable(context, {
    dispose: () => {
      if (contentionTimer !== undefined) {
        clearTimeout(contentionTimer);
        contentionTimer = undefined;
      }
    },
  });

  if (vscode.window?.onDidChangeActiveTextEditor) {
    trackDisposable(context, vscode.window.onDidChangeActiveTextEditor(() => scheduleContentionUpdate()));
  }
  if (vscode.window?.onDidChangeVisibleTextEditors) {
    trackDisposable(
      context,
      vscode.window.onDidChangeVisibleTextEditors(() => scheduleContentionUpdate())
    );
  }

  const refreshWorktreesInternal = async (): Promise<WorktreeDiscoveryResult | undefined> => {
    if (disposed) {
      return undefined;
    }
    if (!isWorkspaceTrusted()) {
      worktreeViewProvider.setWorktrees([]);
      worktreeViewProvider.setMainWorkspace(undefined);
      worktreeViewProvider.setContention([]);
      lastWorktreeDiscovery = undefined;
      statusBar.updateWorktree("untrusted");
      statusBar.updateContention(undefined);
      chatViewProvider.postMilestone(
        "Workspace is not trusted; external worktree discovery disabled."
      );
      return undefined;
    }
    try {
      const result = await worktreeDiscovery.discover(resolveWorkspaceRoot());
      if (disposed) {
        return result;
      }
      lastWorktreeDiscovery = result;
      worktreeViewProvider.setWorktrees(result.worktrees);
      const activeWorktree =
        result.worktrees.find((wt) => wt.active) ?? result.worktrees[0];
      worktreeViewProvider.setMainWorkspace({
        name: MAIN_WORKSPACE_LABEL,
        path: result.workspaceRoot,
        branch: activeWorktree?.branch,
        slug: activeWorktree?.slug,
        claims: activeWorktree?.claims ?? [],
      });
      if (result.isGitRepo && activeWorktree) {
        statusBar.updateWorktree(activeWorktree.branch, activeWorktree.slug);
      } else if (!result.isGitRepo) {
        statusBar.updateWorktree("no-git");
      }
      applyContentionUpdate();
      if (result.warnings.length > 0) {
        chatViewProvider.postMilestone(
          `Worktrees refreshed with warning: ${result.warnings[0]}`
        );
      }
      return result;
    } catch (err) {
      if (!disposed) {
        const detail = err instanceof Error ? err.message : String(err);
        chatViewProvider.postMilestone(`Worktree discovery unavailable: ${detail}`);
      }
      return undefined;
    }
  };

  const refreshSpokesInternal = async (): Promise<void> => {
    if (disposed || !isWorkspaceTrusted()) {
      return;
    }
    try {
      const listResult = await spokeManager.listHarnesses();
      if (disposed) {
        return;
      }
      const existingStatusById = new Map(
        spokeHubViewProvider.getSpokes().map((s) => [s.id, s.syncStatus])
      );
      const entries: SpokeEntry[] = listResult.harnesses.map((harness) => ({
        id: harness.id,
        name: harness.name || harness.id,
        path: harness.path,
        domain: harness.domain,
        live: harness.live,
        syncStatus: existingStatusById.get(harness.id) ?? "in_sync",
      }));
      if (entries.length > 0) {
        const activeHarness =
          listResult.harnesses.find((h) => h.isActive) ?? listResult.harnesses[0];
        spokeHubViewProvider.setSpokes(entries, activeHarness.id);
        statusBar.updateSpoke(activeHarness.name || activeHarness.id);
        if (activeHarness.path) {
          await spokeManager.loadCatalogSnapshot(activeHarness.path).catch(() => undefined);
        }
      }
    } catch {
      // Non-fatal when live harness CLI is absent; preserve workspace catalog snapshot if present.
      await spokeManager.loadCatalogSnapshot(resolveWorkspaceRoot()).catch(() => undefined);
    }
  };

  let claimWatcher: WorktreeClaimWatcher | undefined;
  if (enableSpokeDiscovery) {
    claimWatcher = new WorktreeClaimWatcher({
      claimDirs: WORKTREE_CLAIM_WATCHER_DIRS(resolveWorkspaceRoot()),
      onChange: () => {
        if (!disposed) {
          void refreshWorktreesInternal().catch(() => undefined);
        }
      },
      debounceMs: CONTENTION_DEBOUNCE_MS,
    });
    claimWatcher.start();
    trackDisposable(context, claimWatcher);
  }

  const openWorktreeFileInternal = async (
    slugArg?: unknown,
    relPathArg?: unknown
  ): Promise<string | undefined> => {
    if (disposed) {
      return undefined;
    }
    if (!isWorkspaceTrusted()) {
      const notice = "Workspace is not trusted; virtual worktree documents are disabled.";
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
    const worktrees = lastWorktreeDiscovery?.worktrees ?? [];
    let slug =
      typeof slugArg === "string" && slugArg.trim().length > 0 ? slugArg.trim() : undefined;
    if (!slug) {
      const agentWorktrees = worktrees.filter((wt) => !wt.active);
      if (agentWorktrees.length === 0) {
        chatViewProvider.postMilestone(
          "No agent worktrees available to open; spawn an agent task first."
        );
        return undefined;
      }
      slug =
        (await vscode.window.showQuickPick(
          agentWorktrees.map((wt) => wt.slug),
          { placeHolder: "Select agent worktree" }
        )) ?? undefined;
      if (!slug) {
        return undefined;
      }
    }
    const entry = worktrees.find((wt) => wt.slug === slug);
    if (!entry) {
      const msg = `Unknown worktree "${slug}". Refresh the Workspaces & Agent Claims drawer first.`;
      chatViewProvider.postMilestone(msg);
      await vscode.window.showWarningMessage(msg);
      return undefined;
    }
    let relPath =
      typeof relPathArg === "string" && relPathArg.trim().length > 0
        ? relPathArg.trim()
        : undefined;
    if (!relPath) {
      const candidates = worktreeDocumentService.listRootFiles(entry.path);
      if (candidates.length === 0) {
        chatViewProvider.postMilestone(`No readable files at the root of worktree "${slug}".`);
        return undefined;
      }
      relPath =
        (await vscode.window.showQuickPick(candidates, {
          placeHolder: `Select file in ${slug}`,
        })) ?? undefined;
      if (!relPath) {
        return undefined;
      }
    }
    const uriString = buildWorktreeVirtualUriString(slug, relPath);
    try {
      // Containment + unknown-id validation happens before any editor call.
      worktreeDocumentService.resolveAccess(slug, relPath);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const notice = `Could not open worktree document ${uriString}: ${detail}`;
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
    if (!vscode.workspace?.openTextDocument || !vscode.window?.showTextDocument) {
      const notice = `Virtual document opening is unavailable in this environment (${uriString}).`;
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
    const uri = vscode.Uri?.parse
      ? vscode.Uri.parse(uriString)
      : {
          scheme: "koality",
          authority: "worktree",
          path: `/${slug}/${relPath}`,
          toString: () => uriString,
        };
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: true });
      chatViewProvider.postMilestone(
        `Opened ${uriString} as a read-only virtual document; workspace folder and dirty buffers unchanged.`
      );
      return uriString;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const notice = `Could not open worktree document ${uriString}: ${detail}`;
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
  };

  const spawnAgentTaskInternal = async (
    request?: unknown
  ): Promise<AgentTaskSpawnResult | undefined> => {
    if (disposed) {
      return undefined;
    }
    if (!isWorkspaceTrusted()) {
      const notice = "Workspace is not trusted; agent task worktree spawning is disabled.";
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
    const req = isPlainObject(request) ? request : {};
    const explicitAreas = Array.isArray(req.areas)
      ? req.areas.filter(
          (area): area is string => typeof area === "string" && area.trim().length > 0
        )
      : [];
    const workspaceRoot = resolveWorkspaceRoot();
    let areas = explicitAreas;
    if (areas.length === 0) {
      const segments = new Set<string>();
      for (const editorPath of extractActiveEditorPaths(vscode)) {
        const rel = path.relative(workspaceRoot, editorPath);
        if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
          continue;
        }
        const first = rel.split(/[\\/]+/)[0];
        if (first && first.length > 0) {
          segments.add(first);
        }
      }
      areas = [...segments].sort();
    }
    if (areas.length === 0) {
      const notice =
        "Agent task needs an area claim: open an editor file inside a top-level folder or pass areas in the request.";
      chatViewProvider.postMilestone(notice);
      return undefined;
    }
    const explicitSlug = normalizeNonEmptyString(req.slug);
    const slug =
      explicitSlug ??
      (deriveAgentTaskSlugFromArea(areas[0]) || localTimestampSlug());
    const agent = normalizeNonEmptyString(req.agent) ?? "koality-ide";
    try {
      const result = await spawnAgentTask({
        workspaceRoot,
        slug,
        areas,
        agent,
        harnessBinaryPath: currentAcpBinary,
        harnessArgsPrefix: options.spokeCliArgsPrefix,
        env: vaultProxy.mergeInjectionEnv(options.spokeCliEnv),
      });
      if (disposed) {
        return result;
      }
      chatViewProvider.postMilestone(
        `Spawned isolated agent worktree "${result.slug}" on branch ${result.branch} (${
          result.mode === "harness-cli" ? "harness CLI" : "local git fallback"
        }) under scratch/worktrees; developer buffers untouched.`
      );
      await vscode.commands.executeCommand("koality.refreshWorktrees");
      return result;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const notice = `Agent task spawn failed: ${detail}`;
      chatViewProvider.postMilestone(notice);
      await vscode.window.showWarningMessage(notice);
      return undefined;
    }
  };

  if (vscode.workspace?.onDidGrantWorkspaceTrust) {
    trackDisposable(
      context,
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        handleRuntimeConfigChange();
        reconcileTerminalBridge(readRuntimeConfig().terminalAgentBridgeMode);
        void executeAgentStartupFocus(vscode, readRuntimeConfig().startupMode).catch(
          () => undefined
        );
        if (enableSpokeDiscovery) {
          void refreshWorktreesInternal().catch(() => undefined);
          void refreshSpokesInternal().catch(() => undefined);
        }
      })
    );
  }

  if (enableSessionSync) {
    sessionSync.on("change", (event) => {
      if (disposed) {
        return;
      }
      if (event.reason === "db-removed") {
        compactionCheckpoints.clear();
        inMemoryCompactedBaseOrder.clear();
        chatViewProvider.replaceMessages([]);
        statusBar.updateContextUsage(0, contextLimitTokens);
        return;
      }
      if (acpSessionId && !sessionSync.getSession(acpSessionId)) {
        sessionSync.setActiveSessionId(acpSessionId);
        return;
      }
      if (activeTurn) {
        if (event.activeTokenUsage) {
          statusBar.updateContextUsage(
            event.activeTokenUsage.totalTokens,
            contextLimitTokens
          );
        }
        return;
      }
      syncSessionToUi();
    });

    try {
      sessionSync.start();
      if (sessionSync.listSessions(1).length > 0) {
        syncSessionToUi();
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      chatViewProvider.postMilestone(`Session sync unavailable: ${detail}`);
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
    vscode.window.registerTreeDataProvider(VaultViewProvider.viewType, vaultViewProvider)
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.openChat", async () => {
      chatViewProvider.focus();
      await vscode.commands.executeCommand("koality.chatView.focus");
    })
  );

  interface SpokeQuickPickItem extends QuickPickItem {
    readonly spokeId: string;
  }

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.switchSpoke", async (targetSpokeId?: unknown) => {
      const spokes = spokeHubViewProvider.getSpokes();
      let chosenId =
        typeof targetSpokeId === "string" && targetSpokeId.trim().length > 0
          ? targetSpokeId.trim()
          : undefined;

      if (!chosenId && spokes.length > 0) {
        const items: SpokeQuickPickItem[] = spokes.map((s) => ({
          label: s.name,
          description: s.id,
          detail: s.domain ? `${s.domain} | ${s.syncStatus}` : s.syncStatus,
          spokeId: s.id,
        }));
        const picked = await vscode.window.showQuickPick<SpokeQuickPickItem>(items, {
          placeHolder: "Select active Koality domain spoke",
        });
        if (typeof picked === "string") {
          chosenId = picked;
        } else if (picked && typeof picked.spokeId === "string") {
          chosenId = picked.spokeId;
        }
      }

      if (!chosenId) {
        return undefined;
      }

      if (isWorkspaceTrusted()) {
        try {
          const switchResult = await spokeManager.switchSpoke(chosenId);
          const existing = spokeHubViewProvider
            .getSpokes()
            .find((s) => s.id === switchResult.record.id);
          if (!existing) {
            spokeHubViewProvider.setSpokes(
              [
                ...spokeHubViewProvider.getSpokes(),
                {
                  id: switchResult.record.id,
                  name: switchResult.record.name || switchResult.record.id,
                  path: switchResult.record.path,
                  domain: switchResult.record.domain,
                  syncStatus: "in_sync",
                },
              ],
              switchResult.record.id
            );
          }
          const selected =
            spokeHubViewProvider.setActiveSpoke(switchResult.record.id) ??
            ({
              id: switchResult.record.id,
              name: switchResult.record.name || switchResult.record.id,
              path: switchResult.record.path,
              domain: switchResult.record.domain,
              syncStatus: "in_sync",
            } satisfies SpokeEntry);
          statusBar.updateSpoke(selected.name);
          chatViewProvider.postMilestone(
            `Switched active domain spoke to ${selected.name} (${switchResult.catalog.areaIds.length} areas).`
          );
          return selected;
        } catch {
          // Degrade cleanly to in-memory spoke selection when harness CLI is unavailable.
        }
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
    vscode.commands.registerCommand(
      "koality.syncBaseline",
      async (targetSpokeId?: unknown): Promise<SpokeSyncResult | undefined> => {
        const activeId =
          typeof targetSpokeId === "string" && targetSpokeId.trim().length > 0
            ? targetSpokeId.trim()
            : spokeHubViewProvider.getActiveSpokeId();

        if (!isWorkspaceTrusted()) {
          const notice = `Workspace is not trusted; cannot execute baseline sync for spoke "${activeId}".`;
          chatViewProvider.postMilestone(notice);
          await vscode.window.showWarningMessage(notice);
          return undefined;
        }

        try {
          const driftPreview = await spokeManager.inspectDrift(activeId);
          spokeHubViewProvider.setDriftPreview(activeId, driftPreview);
          const previewStatus = spokeManager.computeSyncStatus(driftPreview);
          if (!driftPreview.ok) {
            spokeHubViewProvider.setSyncStatus(activeId, previewStatus);
            const detail = driftPreview.error ?? "baseline drift check failed";
            const notice = `Baseline drift detected for spoke "${activeId}" (${previewStatus}): ${detail}`;
            chatViewProvider.postMilestone(notice);
            await vscode.window.showWarningMessage(notice);
            return driftPreview;
          }

          const syncResult = await spokeManager.syncBaseline(activeId);
          spokeHubViewProvider.setDriftPreview(activeId, syncResult);
          const finalStatus = spokeManager.computeSyncStatus(syncResult);
          spokeHubViewProvider.setSyncStatus(activeId, finalStatus);

          const summary =
            finalStatus === "in_sync"
              ? `Baseline synchronized for spoke "${activeId}" (in_sync, ${driftPreview.updates.length} drifted file(s) resolved).`
              : `Baseline sync status for spoke "${activeId}": ${finalStatus} (${syncResult.updates.length} pending update(s)).`;
          chatViewProvider.postMilestone(summary);
          await vscode.window.showInformationMessage(summary);
          return syncResult;
        } catch (err) {
          spokeHubViewProvider.setSyncStatus(activeId, "diverged");
          const detail = err instanceof Error ? err.message : String(err);
          const notice = `Baseline sync unavailable for spoke "${activeId}": ${detail}`;
          chatViewProvider.postMilestone(notice);
          await vscode.window.showWarningMessage(notice);
          return undefined;
        }
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.compactSession",
      async (): Promise<CompactionCheckpoint | undefined> => {
        const targetId =
          sessionSync.getActiveSessionId() ??
          acpSessionId ??
          sessionSync.listSessions(1)[0]?.id ??
          null;
        const dbSession = targetId ? sessionSync.getSession(targetId) : null;
        const dbMessages =
          targetId && dbSession ? sessionSync.getMessages(targetId) : [];

        let session: HarnessSession | null = null;
        let sourceMessages: readonly HarnessMessage[] = [];
        let isInMemory = false;

        if (dbSession && dbMessages.length > 0) {
          session = dbSession;
          sourceMessages = dbMessages;
        } else {
          const uiMessages = chatViewProvider
            .getMessages()
            .filter(
              (msg, idx) =>
                !(
                  idx === 0 &&
                  msg.role === "system" &&
                  msg.content.startsWith("# Compaction Checkpoint:")
                )
            );
          if (uiMessages.length > 0) {
            isInMemory = true;
            const effectiveId = targetId ?? acpSessionId ?? "acp-in-memory";
            const baseOrder = inMemoryCompactedBaseOrder.get(effectiveId) ?? 0;
            const now = new Date().toISOString();
            session = {
              id: effectiveId,
              title: "ACP Session",
              cwd: resolvedAcpCwd,
              provider: "acp",
              model: currentDefaultModel ?? "",
              busyMode: "interrupt",
              createdAt: now,
              updatedAt: now,
            };
            sourceMessages = uiMessages.map((msg, idx) => ({
              id: `acp-msg-${baseOrder + idx + 1}`,
              sessionId: effectiveId,
              messageOrder: baseOrder + idx + 1,
              role: msg.role,
              content: msg.content,
              inputTokens: null,
              outputTokens: null,
              providerData: null,
              createdAt: now,
            }));
          }
        }

        if (!session || sourceMessages.length === 0) {
          const emptyMessage = "No active session messages to compact.";
          chatViewProvider.postMilestone(emptyMessage);
          await vscode.window.showInformationMessage(emptyMessage);
          return undefined;
        }

        const previousCheckpoint = compactionCheckpoints.get(session.id);
        const afterOrder = previousCheckpoint?.compactedUpToOrder;
        const split = compactionService.selectCompactionSplit(sourceMessages, {
          afterOrder,
        });

        if (split.compacted.length === 0) {
          const noPrefixMessage =
            afterOrder !== undefined
              ? `No new messages eligible for compaction beyond order ${afterOrder}.`
              : `Session has ${sourceMessages.length} message(s); no eligible prefix to compact (minimum 5 messages required).`;
          chatViewProvider.postMilestone(noPrefixMessage);
          await vscode.window.showInformationMessage(noPrefixMessage);
          return undefined;
        }

        const checkpoint = compactionService.createCheckpoint(
          session,
          sourceMessages,
          { afterOrder, previousSummary: previousCheckpoint?.summary }
        );
        compactionCheckpoints.set(session.id, checkpoint);
        if (isInMemory) {
          inMemoryCompactedBaseOrder.set(session.id, checkpoint.compactedUpToOrder);
        }

        const digestPrefix = checkpoint.digestSha256.slice(0, 12);
        chatViewProvider.replaceMessages([
          { role: "system", content: checkpoint.summary },
          ...split.retained.map((msg) => ({
            role: toChatRole(msg.role),
            content: msg.content,
          })),
        ]);
        statusBar.markCompacted(checkpoint.compactedUpToOrder, digestPrefix);

        const milestone = `Compaction checkpoint ${checkpoint.checkpointId}: compacted ${checkpoint.compactedMessageCount} messages (digest ${digestPrefix}).`;
        chatViewProvider.postMilestone(milestone);
        await vscode.window.showInformationMessage(milestone);
        return checkpoint;
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.refreshWorktrees",
      async (): Promise<WorktreeDiscoveryResult | undefined> => {
        return refreshWorktreesInternal();
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.openWorktreeFile",
      async (slugArg?: unknown, relPathArg?: unknown): Promise<string | undefined> => {
        return openWorktreeFileInternal(slugArg, relPathArg);
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.spawnAgentTask",
      async (request?: unknown): Promise<AgentTaskSpawnResult | undefined> => {
        return spawnAgentTaskInternal(request);
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.openSemanticMerge",
      async (request?: unknown): Promise<ThreeWayMergeResult | undefined> => {
        return openSemanticMergeInternal(request);
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.vaultRefresh",
      async (): Promise<VaultAuthStatusSnapshot> => {
        const snapshot = await authStatusService.getStatus(isWorkspaceTrusted());
        vaultViewProvider.setSnapshot(snapshot);
        if (!snapshot.available && snapshot.detail) {
          chatViewProvider.postMilestone(vaultProxy.redact(snapshot.detail));
        }
        return snapshot;
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.vaultSignIn",
      async (providerId?: unknown): Promise<VaultLoginResult | undefined> => {
        const provider =
          typeof providerId === "string" && providerId.trim().length > 0
            ? providerId.trim().toLowerCase()
            : "";
        if (provider.length === 0) {
          const missingProvider = "Specify a provider to authenticate, for example \"anthropic\" or \"gemini\".";
          chatViewProvider.postMilestone(missingProvider);
          await vscode.window.showWarningMessage(missingProvider);
          return undefined;
        }
        if (!isWorkspaceTrusted()) {
          const notice = `Workspace is not trusted; vault authentication for "${provider}" is disabled.`;
          chatViewProvider.postMilestone(notice);
          await vscode.window.showWarningMessage(notice);
          return undefined;
        }

        chatViewProvider.postMilestone(`Starting PKCE sign-in for ${provider}...`);
        const result = await vaultLoginService.login(provider);
        if (result.ok) {
          if (result.injected === false) {
            chatViewProvider.postMilestone(
              `Sign-in for ${provider} completed; the IDE did not inject credentials because the harness CLI vault holds a different value for this provider.`
            );
          }
          await vscode.commands.executeCommand("koality.vaultRefresh");
        } else {
          const detail = result.detail ?? result.reason ?? "unknown failure";
          const notice = `Sign-in for ${provider} failed: ${detail}`;
          chatViewProvider.postMilestone(vaultProxy.redact(notice));
          await vscode.window.showWarningMessage(vaultProxy.redact(notice));
        }
        return result;
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.cancelTurn", async (): Promise<boolean> => {
      return cancelActiveTurn();
    })
  );

  interface SessionQuickPickItem extends QuickPickItem {
    readonly sessionId: string;
  }

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.switchSession",
      async (targetSessionId?: unknown): Promise<string | undefined> => {
        if (activeTurn || pendingPromptCount > 0) {
          chatViewProvider.postMilestone(
            "Cannot switch sessions while an agent turn is active."
          );
          return undefined;
        }

        let chosenId =
          typeof targetSessionId === "string" && targetSessionId.trim().length > 0
            ? targetSessionId.trim()
            : undefined;

        if (!chosenId) {
          const sessions = sessionSync.listSessions();
          if (sessions.length === 0) {
            const msg = "No saved Harness sessions found.";
            chatViewProvider.postMilestone(msg);
            await vscode.window.showInformationMessage(msg);
            return undefined;
          }

          const items: SessionQuickPickItem[] = sessions.map((session) => ({
            label: session.title || session.id,
            description: session.id,
            detail: [session.provider, session.model, session.updatedAt]
              .filter((part) => part.length > 0)
              .join(" | "),
            sessionId: session.id,
          }));
          const picked = await vscode.window.showQuickPick<SessionQuickPickItem>(items, {
            placeHolder: "Select a Koality Harness session",
          });
          if (typeof picked === "string") {
            chosenId = picked;
          } else if (picked && typeof picked.sessionId === "string") {
            chosenId = picked.sessionId;
          }
        }

        if (!chosenId) {
          return undefined;
        }

        activeAssistantTurnBuffer = "";
        activeAssistantTurnTruncated = false;
        chatViewProvider.clearStream();
        const previousAcpSessionId = acpSessionId;
        acpSessionId = undefined;

        const dbSession = sessionSync.getSession(chosenId);
        const dbMessages = dbSession ? sessionSync.getMessages(chosenId) : [];
        sessionSync.setActiveSessionId(chosenId);
        if (dbSession) {
          syncSessionToUi(chosenId);
        } else {
          chatViewProvider.replaceMessages([]);
          statusBar.updateContextUsage(0, contextLimitTokens);
        }

        if (agentHost?.isRunning) {
          if (previousAcpSessionId && previousAcpSessionId !== chosenId) {
            await closeAcpSessionIfSupported(agentHost, previousAcpSessionId);
          }
          if (agentCapabilities?.loadSession === true) {
            acpSessionId = chosenId;
            replayingLoadSessionId = chosenId;
            replayLoadToChat = dbMessages.length === 0;
            try {
              await agentHost.loadSession(chosenId, resolvedAcpCwd, []);
            } catch {
              acpSessionId = undefined;
            } finally {
              replayingLoadSessionId = undefined;
              replayLoadToChat = false;
            }
          } else {
            acpSessionId = undefined;
          }
        }

        chatViewProvider.postMilestone(`Switched active session to ${chosenId}.`);
        return chosenId;
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.newSession",      async (): Promise<string | null | undefined> => {
        if (activeTurn || pendingPromptCount > 0) {
          chatViewProvider.postMilestone(
            "Cannot start a new session while an agent turn is active."
          );
          return undefined;
        }

        activeAssistantTurnBuffer = "";
        activeAssistantTurnTruncated = false;
        chatViewProvider.clearStream();
        chatViewProvider.replaceMessages([]);
        statusBar.updateContextUsage(0, contextLimitTokens);
        sessionSync.setActiveSessionId(null);
        const previousAcpSessionId = acpSessionId;
        acpSessionId = undefined;

        if (agentHost?.isRunning) {
          if (previousAcpSessionId) {
            await closeAcpSessionIfSupported(agentHost, previousAcpSessionId);
          }
          try {
            const created = await agentHost.newSession(resolvedAcpCwd, [], {
              ...(currentDefaultModel ? { model: currentDefaultModel } : {}),
              ...buildReasoningSessionMetadata(),
            });
            acpSessionId = created.sessionId;
            sessionSync.setActiveSessionId(acpSessionId);
            if (reasoningControls.thinkingBudget > 0) {
              chatViewProvider.postMilestone(
                `Reasoning config forwarded with session/new metadata: thinking ${describeReasoningControls(
                  reasoningControls
                )}. Note: the current harness CLI ACP adapter (internal/chat/acp.go) does not yet consume these fields.`
              );
            }
            chatViewProvider.postMilestone(`Started new ACP session ${acpSessionId}.`);
            return acpSessionId;
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            chatViewProvider.postMilestone(`Failed to start new ACP session: ${detail}`);
            return null;
          }
        }

        chatViewProvider.postMilestone("Started new chat session.");
        return null;
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.closeSession",
      async (targetSessionId?: unknown): Promise<boolean> => {
        if (activeTurn || pendingPromptCount > 0) {
          chatViewProvider.postMilestone(
            "Cannot close a session while an agent turn is active."
          );
          return false;
        }

        const explicitId =
          typeof targetSessionId === "string" && targetSessionId.trim().length > 0
            ? targetSessionId.trim()
            : undefined;
        const targetId =
          explicitId ?? acpSessionId ?? sessionSync.getActiveSessionId() ?? undefined;
        if (!targetId) {
          chatViewProvider.postMilestone("No active session to close.");
          return false;
        }

        await closeAcpSessionIfSupported(agentHost, targetId);

        compactionCheckpoints.delete(targetId);
        inMemoryCompactedBaseOrder.delete(targetId);
        if (acpSessionId === targetId) {
          acpSessionId = undefined;
        }
        if (sessionSync.getActiveSessionId() === targetId) {
          sessionSync.setActiveSessionId(null);
          activeAssistantTurnBuffer = "";
          activeAssistantTurnTruncated = false;
          chatViewProvider.clearStream();
          chatViewProvider.replaceMessages([]);
          statusBar.updateContextUsage(0, contextLimitTokens);
        }

        chatViewProvider.postMilestone(`Closed session ${targetId}.`);
        return true;
      }
    )
  );

  // --- Local LLM HUD (Slice 10) --------------------------------------------
  // Manual, explicit-user-action probe only: loopback endpoints with bounded
  // timeouts; hardware tier via `harness local onboarding --profile-only
  // --json` when the CLI is resolvable. Nothing here scans at startup.
  const localHardwareProfileLoader = async (): Promise<unknown> => {
    if (options.localHardwareProfileLoader) {
      return options.localHardwareProfileLoader();
    }
    const localCliRunner = new HarnessCliRunner({
      binaryPath: normalizeNonEmptyString(options.spokeBinaryPath) ?? currentAcpBinary,
      argsPrefix: options.spokeCliArgsPrefix,
      cwd: resolveWorkspaceRoot(),
      env: vaultProxy.mergeInjectionEnv(options.spokeCliEnv),
      timeoutMs: 8_000,
    });
    return localCliRunner.runJson(["local", "onboarding", "--profile-only", "--json"]);
  };
  const probeLocalRuntimeInternal = async (): Promise<string> => {
    if (disposed) {
      return "";
    }
    const fetchImpl =
      options.localProbeFetch ??
      ((url: string, init?: { signal?: AbortSignal }) => fetch(url, init));
    const targets = options.localProbeTargets ?? DEFAULT_LOCAL_PROBE_TARGETS;
    const [results, hardwareRaw] = await Promise.all([
      Promise.all(targets.map((target) => probeLocalEndpoint(fetchImpl, { target }))),
      localHardwareProfileLoader().catch(() => undefined),
    ]);
    const hud = formatLocalHud(results, parseHardwareProfile(hardwareRaw));
    if (!disposed) {
      chatViewProvider.postLocalHud(hud);
      const onlineCount = results.filter((result) => result.status === "online").length;
      chatViewProvider.postMilestone(
        `Local LLM HUD refreshed: ${onlineCount}/${results.length} runtime endpoint(s) online (manual probe).`
      );
    }
    return hud;
  };
  trackDisposable(
    context,
    vscode.commands.registerCommand("koality.probeLocalRuntime", async (): Promise<string> => {
      return probeLocalRuntimeInternal();
    })
  );

  // --- Auto-updater (Slice 12) ----------------------------------------------
  // Information-only update checker. Both knobs are application-scoped, so
  // workspace content can never set them; the consent gate is the explicit
  // `koality.updateCheckEnabled` opt-in (default false). The automatic path
  // is additionally floored by MIN_CHECK_INTERVAL_MS (no polling loops);
  // `koality.checkForUpdates` is an explicit user action and bypasses both
  // gates. NO auto-download, NO auto-install: a newer release surfaces as an
  // information notification whose only action opens the release page.
  const resolveRunningIdeVersion = (): string | undefined => {
    const explicit = normalizeNonEmptyString(options.ideVersion);
    if (explicit) {
      return explicit;
    }
    // Feature-detected: the packaged extension resolves its own manifest.
    const self = vscode.extensions?.getExtension?.("koality-assured.koality-assured-core");
    const version = self?.packageJSON?.version;
    return typeof version === "string" ? version : undefined;
  };
  const checkForUpdatesInternal = async (
    manual?: boolean
  ): Promise<UpdateCheckOutcome | undefined> => {
    if (disposed) {
      return undefined;
    }
    const koalityConfig = vscode.workspace?.getConfiguration?.("koality");
    const enabled = koalityConfig?.get<boolean>("updateCheckEnabled", false) === true;
    const endpoint =
      koalityConfig?.get<string>("updateEndpoint", DEFAULT_UPDATE_ENDPOINT) ??
      DEFAULT_UPDATE_ENDPOINT;
    const fetchImpl =
      options.updateFetch ??
      ((url: string, init?: { signal?: AbortSignal }) => fetch(url, init));
    return runUpdateCheck({
      vscode,
      enabled,
      endpoint,
      currentVersion: resolveRunningIdeVersion(),
      globalState: context.globalState,
      fetchImpl,
      now: options.updateNow,
      manual,
      ...(options.updateIntervalMs !== undefined
        ? { intervalMs: options.updateIntervalMs }
        : {}),
    });
  };
  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.checkForUpdates",
      async (): Promise<UpdateCheckOutcome | undefined> => {
        return checkForUpdatesInternal(true);
      }
    )
  );

  // --- Terminal→agent feed commands (Slice 11) ------------------------------
  // Explicit user invocation only: injects the latest bounded terminal result
  // into the EXISTING prompt path (submitPrompt → onPromptSubmitted →
  // submitPromptToAcp). Nothing is auto-sent, nothing is auto-run.
  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.sendTerminalContextToAgent",
      async (request?: unknown): Promise<boolean> => {
        if (disposed) {
          return false;
        }
        if (!isWorkspaceTrusted()) {
          const notice =
            "Workspace is not trusted; the terminal context feed is disabled.";
          chatViewProvider.postMilestone(notice);
          await vscode.window.showWarningMessage(notice);
          return false;
        }
        const last = lastTerminalResultInternal();
        if (!last) {
          const notice =
            "No terminal command results captured yet. Enable koality.terminalAgentBridge (\"native\" or \"all\") and run a command in a terminal with shell integration.";
          chatViewProvider.postMilestone(notice);
          await vscode.window.showInformationMessage(notice);
          return false;
        }
        const explicitRequest = isPlainObject(request)
          ? typeof (request as Record<string, unknown>).requestText === "string"
            ? ((request as Record<string, unknown>).requestText as string)
            : undefined
          : undefined;
        const promptPayload = buildTerminalContextPrompt(last, {
          requestText: explicitRequest,
        });
        chatViewProvider.postMilestone(
          `Sending last terminal result (${last.command ?? "unknown command"}, exit ${last.exitCode}) to the agent...`
        );
        await chatViewProvider.submitPrompt(promptPayload);
        return true;
      }
    )
  );

  trackDisposable(
    context,
    vscode.commands.registerCommand(
      "koality.runStagedTerminalCommand",
      async (
        commandArg?: unknown
      ): Promise<{ ran: boolean; mode: "native" | "clipboard" | "blocked" } | undefined> => {
        if (disposed) {
          return undefined;
        }
        const command =
          typeof commandArg === "string" ? commandArg.trim().slice(0, MAX_STAGED_COMMAND_CHARS) : "";
        if (command.length === 0) {
          return undefined;
        }
        if (!isWorkspaceTrusted()) {
          const notice =
            "Workspace is not trusted; staged terminal commands are disabled.";
          chatViewProvider.postMilestone(notice);
          await vscode.window.showWarningMessage(notice);
          return { ran: false, mode: "blocked" };
        }
        // Fail-closed staged-run classification: auto-run ONLY when the guard
        // positively classifies the command as safe. Destructive AND
        // unclassifiable commands (shell operators with unmodeled targets,
        // unknown programs, dot-sourced scripts) degrade to the manual path.
        const verdict: CommandSafetyVerdict = evaluateStagedCommand(command);
        const shellIntegration = vscode.window.activeTerminal?.shellIntegration;
        const canExecute =
          verdict.classification === "safe" &&
          typeof shellIntegration?.executeCommand === "function";
        if (canExecute && shellIntegration?.executeCommand) {
          // Explicit user invocation (Enter on a staged chip): the command was
          // proposed by the agent but the human pressed the key. Destructive
          // commands never reach this branch (denylist guard below).
          shellIntegration.executeCommand(command);
          chatViewProvider.postMilestone(
            `Staged command sent to terminal: ${command}`
          );
          return { ran: true, mode: "native" };
        }
        // Degrade path: never auto-run; copy to clipboard + open a terminal so
        // the user pastes manually. This staging UX is a convenience, NOT a
        // security boundary.
        const reason =
          verdict.classification === "destructive"
            ? `auto-run blocked by the destructive-command guard (${verdict.reason})`
            : verdict.classification === "unclassified"
              ? `auto-run blocked (unclassifiable command; fail-closed guard: ${verdict.reason})`
              : "native shell integration unavailable";
        let copied = false;
        if (vscode.env?.clipboard) {
          try {
            await vscode.env.clipboard.writeText(command);
            copied = true;
          } catch {
            copied = false;
          }
        }
        let opened = false;
        try {
          await vscode.commands.executeCommand("workbench.action.terminal.new");
          opened = true;
        } catch {
          opened = false;
        }
        chatViewProvider.postMilestone(
          `Staged command NOT executed (${reason}).${
            copied ? " Copied to clipboard" : " Clipboard unavailable; select the command in the chat"
          }${opened ? " and opened a terminal for manual paste" : ""}. Staging is a convenience, not a security boundary.`
        );
        return { ran: false, mode: "clipboard" };
      }
    )
  );

  if (enableSpokeDiscovery && isWorkspaceTrusted()) {
    void refreshWorktreesInternal().catch(() => undefined);
    void refreshSpokesInternal().catch(() => undefined);
  }

  // Slice 12: one opt-in automatic update check per activation (bounded,
  // information-only, default OFF). Fire-and-forget; failures degrade to a
  // skipped/none outcome inside runUpdateCheck and never block activation.
  void checkForUpdatesInternal(false).catch(() => undefined);

  // Agent-first boot: reveal the Koality Harness view container and focus Agent Chat.
  await executeAgentStartupFocus(vscode, initialConfig.startupMode);

  return {
    statusBar,
    chatViewProvider,
    spokeHubViewProvider,
    worktreeViewProvider,
    vaultViewProvider,
    vaultProxy,
    sessionSync,
    compactionService,
    get spokeManager(): SpokeManagerService {
      return spokeManager;
    },
    get worktreeDiscovery(): WorktreeDiscoveryService {
      return worktreeDiscovery;
    },
    worktreeDocumentService,
    streamingDiff,
    semanticMergePanel,
    get terminalBridge(): TerminalAgentBridge | undefined {
      return terminalBridge;
    },
    checkForUpdates: (manual?: boolean): Promise<UpdateCheckOutcome | undefined> =>
      checkForUpdatesInternal(manual),
    getTerminalResults: (): readonly TerminalCommandResult[] =>
      terminalBridge?.getResults() ?? [],
    get agentHost(): HarnessAgentHostService | undefined {
      return agentHost;
    },
    get agentCapabilities(): AcpAgentCapabilities | undefined {
      return agentCapabilities;
    },
    get initializeResult(): Record<string, unknown> | undefined {
      return lastInitializeResult;
    },
    ensureAgentHost,
    getActiveSessionId: () => sessionSync.getActiveSessionId(),
    getCompactionCheckpoint: (sessionId: string) => compactionCheckpoints.get(sessionId),
    getReasoningControls: () => ({ ...reasoningControls }),
    probeLocalRuntime: probeLocalRuntimeInternal,
    setActiveSessionId: (sessionId: string | null) => {
      if (sessionId === null) {
        const previousAcpSessionId = acpSessionId;
        sessionSync.setActiveSessionId(null);
        acpSessionId = undefined;
        activeAssistantTurnBuffer = "";
        activeAssistantTurnTruncated = false;
        chatViewProvider.clearStream();
        chatViewProvider.replaceMessages([]);
        statusBar.updateContextUsage(0, contextLimitTokens);
        if (previousAcpSessionId) {
          void closeAcpSessionIfSupported(agentHost, previousAcpSessionId);
        }
        return;
      }
      if (acpSessionId && acpSessionId !== sessionId) {
        const previousAcpSessionId = acpSessionId;
        acpSessionId = undefined;
        void closeAcpSessionIfSupported(agentHost, previousAcpSessionId);
      }
      sessionSync.setActiveSessionId(sessionId);
      if (sessionSync.getSession(sessionId)) {
        syncSessionToUi(sessionId);
      } else {
        chatViewProvider.clearStream();
        chatViewProvider.replaceMessages([]);
        statusBar.updateContextUsage(0, contextLimitTokens);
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
