export type BaselineSyncStatus = "in_sync" | "updates_available" | "diverged";

export interface RegisteredHarnessEntry {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly domain: string;
  readonly registeredAt: string;
  readonly lastSwitchedAt: string | null;
  readonly isActive: boolean;
  readonly live: boolean;
}

export interface HarnessListResponse {
  readonly count: number;
  readonly harnesses: readonly RegisteredHarnessEntry[];
}

export interface HarnessSwitchRecord {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly domain: string;
  readonly registeredAt: string;
  readonly lastSwitchedAt: string | null;
}

export interface HarnessSwitchResponse {
  readonly activeHarness: string;
  readonly record: HarnessSwitchRecord;
  readonly catalog?: SpokeCatalogSnapshot;
}

export interface SpokeSyncResult {
  readonly ok: boolean;
  readonly spoke: string;
  readonly spokeId: string;
  readonly ref: string;
  readonly dryRun: boolean;
  readonly branch?: string;
  readonly baseBranch?: string;
  readonly updates: readonly string[];
  readonly skippedDomain: readonly string[];
  readonly regeneratedIndexes: readonly string[];
  readonly warnings: readonly string[];
  readonly error?: string;
}

export interface SpokeAreaEntry {
  readonly id: string;
  readonly purpose?: string;
  readonly defaultAgent?: string;
  readonly load?: string;
  readonly writeBack?: string;
}

export interface SpokeSkillDispatchRow {
  readonly skill: string;
  readonly skillPath?: string;
  readonly agent: string;
  readonly agentPath?: string;
  readonly isolation: string;
  readonly description: string;
}

export interface SpokeAgentDispatchRow {
  readonly agentId: string;
  readonly agentPath?: string;
  readonly name: string;
  readonly modelTier: string;
  readonly isolationModes: readonly string[];
  readonly description: string;
}

export interface SpokeCatalogSnapshot {
  readonly spokePath: string;
  readonly hasAreasYaml: boolean;
  readonly hasSkillDispatch: boolean;
  readonly hasAgentDispatch: boolean;
  readonly areaIds: readonly string[];
  readonly areas: readonly SpokeAreaEntry[];
  readonly skillDispatchRows: readonly SpokeSkillDispatchRow[];
  readonly agentDispatchRows: readonly SpokeAgentDispatchRow[];
  readonly loadedAt: string;
}

export interface SpokeSwitchResult extends HarnessSwitchResponse {
  readonly catalog: SpokeCatalogSnapshot;
}

export interface ClaimInspectEntry {
  readonly harnessId: string;
  readonly harnessPath: string;
  readonly slug: string;
  readonly branch: string;
  readonly areas: readonly string[];
  readonly agent: string;
  readonly createdAt: string;
  readonly ageHuman: string;
  readonly ageHours: number;
  readonly existsOnDisk: boolean;
  readonly isStale: boolean;
  readonly staleReason?: string;
}

export interface ClaimInspectReport {
  readonly totalClaims: number;
  readonly staleClaims: number;
  readonly staleThresholdHours: number;
  readonly claims: readonly ClaimInspectEntry[];
  readonly warnings: readonly string[];
}

export interface AreaClaim {
  readonly area: string;
  readonly owner: string;
  readonly status?: string;
  readonly isStale?: boolean;
  readonly staleReason?: string;
  /** Humanized claim age, when known from claim inspection. */
  readonly ageHuman?: string;
}

export interface WorktreeEntry {
  readonly slug: string;
  readonly branch: string;
  readonly path: string;
  readonly active?: boolean;
  readonly claims: readonly AreaClaim[];
}

export interface WorktreeDiscoveryResult {
  readonly workspaceRoot: string;
  readonly isGitRepo: boolean;
  readonly worktrees: readonly WorktreeEntry[];
  readonly claimReport: ClaimInspectReport;
  readonly warnings: readonly string[];
}
