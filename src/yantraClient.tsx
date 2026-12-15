import React from 'react';
import {
  ByodStorage,
  createYantraMediaStore,
  createYantraTaskRunner,
  loadRemoteOAuthConfig,
  VaultManager,
  YantraAuth,
  YantraModelAPI,
  type ModelSpec,
  type ProviderWalletState,
  type RoutingGoal,
  type WalletLedgerEntry,
} from '@project-yantra/yantra-sdk';

export type { ProviderWalletState, RoutingGoal, WalletLedgerEntry };

export const REMOTE_OAUTH_CONFIG_URL =
  'https://project-yantra.github.io/yantra-sdk/oauth-config.json';

export const KOSH_CATALOG_URL =
  'https://project-yantra.github.io/yantra-kosh/catalog.json';

const MANDALA_ASSIGNMENTS_KEY = 'mandala_tool_process_assignments_v1';

export const yantraAuth = new YantraAuth({
  remoteConfigUrl: REMOTE_OAUTH_CONFIG_URL,
  apkBridgeRedirectUri: 'https://project-vayga.github.io/Sutramandal/',
  apkCustomScheme: 'com.sutralabs.sutramandal',
});

export const yantraStorage = new ByodStorage(yantraAuth);

export const yantraVault = new VaultManager(
  yantraAuth,
  yantraStorage,
  KOSH_CATALOG_URL,
  'mandala_cache'
);

export const yantraModelApi = new YantraModelAPI(yantraVault);

const mandalaMediaStore = createYantraMediaStore({ dbName: 'mandala_media_blobs_v1' });

export const mandalaTaskRunner = createYantraTaskRunner({
  vaultManager: yantraVault,
  mediaStore: mandalaMediaStore,
  appId: 'mandala',
});

const MANDALA_GOAL_KEY = 'mandala_processing_goal_v1';

export function loadMandalaProcessingGoal(): RoutingGoal {
  try {
    const saved = localStorage.getItem(MANDALA_GOAL_KEY);
    if (saved === 'cheapest' || saved === 'fastest' || saved === 'best_quality') {
      return saved;
    }
  } catch {
    // ignore storage read errors
  }
  return 'cheapest';
}

export function saveMandalaProcessingGoal(goal: RoutingGoal): void {
  try {
    localStorage.setItem(MANDALA_GOAL_KEY, goal);
  } catch {
    // ignore storage write errors
  }
}

export function getMandalaWalletSummary() {
  return yantraVault.getWalletSummary();
}

export function getMandalaProviderWallets(): Record<string, ProviderWalletState> {
  return yantraVault.getProviderWallets();
}

export function getMandalaWalletLedger(limit = 6): WalletLedgerEntry[] {
  return yantraVault.listWalletLedger(limit);
}

export async function refreshMandalaOpenRouterWallet(): Promise<ProviderWalletState | null> {
  return yantraVault.refreshOpenRouterWallet('openrouter');
}

export async function runMandalaSynthesize(params: {
  systemPrompt: string;
  userContent: string;
  preferredModelId?: string;
  goal?: RoutingGoal;
  signal?: AbortSignal;
}): Promise<{ text: string; displayLabel: string; actualCostUsd?: number }> {
  const goal = params.goal || loadMandalaProcessingGoal();
  const res = await mandalaTaskRunner.synthesize({
    systemPrompt: params.systemPrompt,
    userContent: params.userContent,
    preferredModelId: params.preferredModelId,
    goal,
    signal: params.signal,
  });
  return {
    text: res.data.markdownText,
    displayLabel: res.displayLabel,
    actualCostUsd: res.actualCostUsd,
  };
}

export type MandalaStage = 'scan' | 'synthesize';

export interface MandalaStageAssignment {
  labId: string;
  modelId: string;
}

export interface MandalaStageAssignments {
  scan?: MandalaStageAssignment;
  synthesize?: MandalaStageAssignment;
}

export interface RunnableMandalaModel {
  labId: string;
  labName: string;
  model: ModelSpec;
}

export interface MandalaVaultSummary {
  status: string;
  isUnlocked: boolean;
  vaultName: string;
  runnableCount: number;
}

export function getMandalaRunnableModels(): RunnableMandalaModel[] {
  return yantraVault.getEnabledModelsForStage('chat');
}

export function isFreeRouterModel(rm: RunnableMandalaModel): boolean {
  const id = (rm.model.id || '').toLowerCase();
  const lbl = (rm.model.label || '').toLowerCase();
  return id === 'openrouter/free' || id.endsWith(':free') || lbl.includes('free router');
}

/**
 * Picks the best runnable model automatically, avoiding slow/rate-limited
 * OpenRouter Free Router whenever a paid/fast model is available.
 */
export function pickPreferredMandalaModel(
  runnable: RunnableMandalaModel[],
  stage: MandalaStage
): RunnableMandalaModel | null {
  if (!runnable.length) return null;
  const nonFree = runnable.filter((rm) => !isFreeRouterModel(rm));
  const pool = nonFree.length ? nonFree : runnable;

  if (stage === 'scan') {
    const fastMatch = pool.find((rm) => {
      const id = rm.model.id.toLowerCase();
      return (
        id.includes('gemini-2.5-flash') ||
        id.includes('gemini-2.0-flash') ||
        id.includes('flash') ||
        id.includes('haiku') ||
        id.includes('gpt-4o-mini')
      );
    });
    return fastMatch || pool[0];
  }

  // Synthesize prefers strong structured reasoning models
  const synthMatch = pool.find((rm) => {
    const id = rm.model.id.toLowerCase();
    return (
      id.includes('sonnet') ||
      id.includes('gemini-2.5-pro') ||
      id.includes('gpt-5') ||
      id.includes('gpt-4o') ||
      id.includes('flash')
    );
  });
  return synthMatch || pool[0];
}

export function getMandalaVaultSummary(): MandalaVaultSummary {
  const status = yantraVault.getKeyVaultStatus();
  const isUnlocked = status === 'unlocked';
  const desc = yantraVault.getActiveVaultDescriptor();
  const runnable = getMandalaRunnableModels();
  return {
    status,
    isUnlocked,
    vaultName: desc?.name || (isUnlocked ? 'Active Key Vault' : 'No Vault Selected'),
    runnableCount: runnable.length,
  };
}

export function loadMandalaStageAssignments(): MandalaStageAssignments {
  let local: MandalaStageAssignments = {};
  try {
    const rawLocal = localStorage.getItem(MANDALA_ASSIGNMENTS_KEY);
    if (rawLocal) {
      local = JSON.parse(rawLocal) as MandalaStageAssignments;
    }
  } catch {
    // ignore storage read errors
  }

  const sdkRaw = (yantraVault.getStageAssignments() || {}) as Record<
    string,
    MandalaStageAssignment | undefined
  >;

  return {
    scan: local.scan || sdkRaw.mandala_scan || sdkRaw.scan,
    synthesize: local.synthesize || sdkRaw.mandala_synthesize || sdkRaw.synthesize,
  };
}

export function saveMandalaStageAssignments(assignments: MandalaStageAssignments): void {
  try {
    localStorage.setItem(MANDALA_ASSIGNMENTS_KEY, JSON.stringify(assignments));
  } catch {
    // ignore storage quota errors
  }

  try {
    const existing = (yantraVault.getStageAssignments() || {}) as Record<
      string,
      MandalaStageAssignment
    >;
    const next: Record<string, MandalaStageAssignment> = { ...existing };
    if (assignments.scan) next.mandala_scan = assignments.scan;
    if (assignments.synthesize) next.mandala_synthesize = assignments.synthesize;
    yantraVault.setStageAssignments(next);
    void yantraVault.pushWorkspacesToCloud().catch(() => {});
  } catch {
    // tool-level localStorage persistence still holds even if no cloud workspace is active
  }
}

export function resolveMandalaStageModel(stage: MandalaStage): RunnableMandalaModel | null {
  const runnable = getMandalaRunnableModels();
  if (!runnable.length) return null;

  const assignments = loadMandalaStageAssignments();
  const saved = assignments[stage];
  if (saved?.modelId) {
    const exact = runnable.find(
      (rm) => rm.model.id === saved.modelId && (!saved.labId || rm.labId === saved.labId)
    );
    if (exact) return exact;
    const byModelId = runnable.find((rm) => rm.model.id === saved.modelId);
    if (byModelId) return byModelId;
  }

  return pickPreferredMandalaModel(runnable, stage);
}

let remoteConfigPromise: Promise<void> | null = null;

export function ensureRemoteOAuthConfig(): Promise<void> {
  if (!remoteConfigPromise) {
    remoteConfigPromise = loadRemoteOAuthConfig(REMOTE_OAUTH_CONFIG_URL, yantraAuth).then(() => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('yantra:oauth-config-updated'));
      }
    });
  }
  return remoteConfigPromise;
}

export const MandalaSealIcon: React.FC<{ size?: number }> = ({ size = 28 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 100 100"
    aria-hidden="true"
    style={{ flexShrink: 0, display: 'block' }}
  >
    <circle cx="50" cy="50" r="44" fill="none" stroke="currentColor" strokeWidth="2.2" strokeOpacity="0.85" />
    <circle cx="50" cy="50" r="38" fill="none" stroke="currentColor" strokeWidth="1" strokeOpacity="0.3" strokeDasharray="2 4" />
    <rect x="24" y="24" width="52" height="52" fill="none" stroke="currentColor" strokeWidth="1.8" strokeOpacity="0.78" />
    <rect x="24" y="24" width="52" height="52" fill="none" stroke="#C84B31" strokeWidth="1.7" strokeOpacity="0.82" transform="rotate(45 50 50)" />
    <circle cx="50" cy="50" r="22" fill="var(--surface-bg, #FAF8F4)" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.75" />
    <circle cx="50" cy="50" r="11" fill="#C84B31" fillOpacity="0.18" />
    <circle cx="50" cy="50" r="6.5" fill="#C84B31" />
  </svg>
);
