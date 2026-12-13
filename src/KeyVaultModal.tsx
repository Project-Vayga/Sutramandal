import React, { useState } from 'react';
import {
  KeyVaultUnlockModal,
  ModelRegistryPanel,
  VaultPanel,
} from '@project-yantra/yantra-sdk';
import {
  getMandalaRunnableModels,
  loadMandalaStageAssignments,
  saveMandalaStageAssignments,
  yantraAuth,
  yantraVault,
  type MandalaStage,
} from './yantraClient';

export interface KeyVaultModalProps {
  open: boolean;
  onVaultStateChange: () => void;
  onClose: () => void;
}

type ConsoleTab = 'registry' | 'keys' | 'routing';

export const KeyVaultModal: React.FC<KeyVaultModalProps> = ({
  open,
  onVaultStateChange,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<ConsoleTab>('keys');
  const [unlockModalOpen, setUnlockModalOpen] = useState<boolean>(false);
  const [unlockReason, setUnlockReason] = useState<string | undefined>(undefined);
  const [tick, setTick] = useState(0);

  if (!open) return null;

  const vaultStatus = yantraVault.getKeyVaultStatus();
  const isUnlocked = vaultStatus === 'unlocked';
  const activeVaultDesc = yantraVault.getActiveVaultDescriptor();
  const runnableModels = getMandalaRunnableModels();
  const assignments = loadMandalaStageAssignments();

  const stages: Array<{ id: MandalaStage; label: string; desc: string }> = [
    {
      id: 'scan',
      label: '01 · Document Semantic Scan',
      desc: 'Scans 200+ page documents to locate conceptual sections & page numbers',
    },
    {
      id: 'synthesize',
      label: '02 · Mindmap Tree & Summary Synthesis',
      desc: 'Builds short conceptual node titles + summarized descriptions with page citations',
    },
  ];

  const handleAssign = (stage: MandalaStage, encoded: string) => {
    if (!encoded) return;
    const [labId, ...rest] = encoded.split('::');
    const modelId = rest.join('::');
    const next = { ...assignments, [stage]: { labId, modelId } };
    saveMandalaStageAssignments(next);
    setTick((t) => t + 1);
    onVaultStateChange();
  };

  const openVaultLocator = (reason?: string) => {
    setUnlockReason(reason);
    setUnlockModalOpen(true);
  };

  return (
    <>
      <div className="modal-backdrop" onClick={onClose}>
        <div
          className="modal-card"
          style={{ maxWidth: 820, maxHeight: '90vh', overflowY: 'auto' }}
          onClick={(e) => e.stopPropagation()}
          data-tick={tick}
        >
          <div className="modal-header">
            <span className="modal-title">Keys, Kosh Models &amp; Process Allocation</span>
            <button className="btn" onClick={onClose}>✕</button>
          </div>

          {/* Top Key Vault Bar (Matches Saar YantraKeyringPanel) */}
          <div className="folder-bar" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <span className="file-meta">Active Key Vault (Google Drive / OneDrive / Local)</span>
              <strong style={{ fontSize: 13 }}>
                {isUnlocked
                  ? `🔓 Unlocked · ${activeVaultDesc?.name || 'Key Vault'}`
                  : vaultStatus === 'locked'
                    ? `🔒 Locked · ${activeVaultDesc?.name || 'Vault Found — Unlock Required'}`
                    : '🔍 No Vault Located — Scan Drive / OneDrive or Create New'}
              </strong>
            </div>
            <button
              className="btn btn-primary"
              onClick={() => openVaultLocator('Locate, unlock, or create your Key Vault on Google Drive or OneDrive')}
            >
              {isUnlocked ? 'Switch / Manage Vault' : '☁ Locate / Unlock / Create Vault'}
            </button>
          </div>

          {/* 3-Tab Saar-Style Console */}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              className={`btn ${activeTab === 'registry' ? 'btn-ink' : ''}`}
              onClick={() => setActiveTab('registry')}
            >
              1. Kosh Model Registry
            </button>
            <button
              className={`btn ${activeTab === 'keys' ? 'btn-ink' : ''}`}
              onClick={() => setActiveTab('keys')}
            >
              2. API Keys (Key Vault)
            </button>
            <button
              className={`btn ${activeTab === 'routing' ? 'btn-ink' : ''}`}
              onClick={() => setActiveTab('routing')}
            >
              3. Process Allocation ({runnableModels.length})
            </button>
          </div>

          {/* Tab 1: Live Yantra Kosh Model Registry */}
          {activeTab === 'registry' && (
            <ModelRegistryPanel
              vaultManager={yantraVault}
              onRegistryChange={() => {
                setTick((t) => t + 1);
                onVaultStateChange();
              }}
            />
          )}

          {/* Tab 2: Real SDK VaultPanel (Enter / Save / Manage any provider API keys) */}
          {activeTab === 'keys' && (
            <VaultPanel
              auth={yantraAuth}
              vaultManager={yantraVault}
              onVaultStateChange={() => {
                setTick((t) => t + 1);
                onVaultStateChange();
              }}
              onOpenKeyVaultModal={(reason) => openVaultLocator(reason)}
            />
          )}

          {/* Tab 3: Process Allocation (Strict Selected ∩ Keyed Models) */}
          {activeTab === 'routing' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {runnableModels.length === 0 ? (
                <div className="folder-bar" style={{ borderColor: 'var(--brand-coral)', color: '#8E2D1E' }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>No runnable models yet.</strong>
                    <span className="file-meta" style={{ display: 'block' }}>
                      1) Locate/Unlock or Create your Key Vault above, 2) Select models in Tab 1 (Kosh Model Registry), and 3) Save the matching provider API key in Tab 2 (API Keys).
                    </span>
                  </div>
                </div>
              ) : (
                stages.map((st) => {
                  const curr = assignments[st.id];
                  const currVal = curr ? `${curr.labId}::${curr.modelId}` : '';
                  return (
                    <div key={st.id} className="folder-bar" style={{ flexWrap: 'wrap', gap: 10 }}>
                      <div style={{ flex: 1, minWidth: 220 }}>
                        <strong style={{ fontSize: 13.5 }}>{st.label}</strong>
                        <span className="file-meta" style={{ display: 'block' }}>{st.desc}</span>
                      </div>
                      <select
                        className="palette-select"
                        style={{ minWidth: 240 }}
                        value={currVal}
                        onChange={(e) => handleAssign(st.id, e.target.value)}
                      >
                        <option value="">-- Select Runnable Model --</option>
                        {runnableModels.map((rm) => (
                          <option key={`${rm.labId}::${rm.model.id}`} value={`${rm.labId}::${rm.model.id}`}>
                            {rm.model.label || rm.model.id} ({rm.labName})
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })
              )}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button className="btn btn-ink" onClick={onClose}>Done</button>
          </div>
        </div>
      </div>

      {/* Real SDK KeyVaultUnlockModal (Scans Drive/OneDrive, Folder Picker, Create or Unlock Vault) */}
      <KeyVaultUnlockModal
        isOpen={unlockModalOpen}
        auth={yantraAuth}
        vaultManager={yantraVault}
        reason={unlockReason}
        onUnlocked={() => {
          setUnlockModalOpen(false);
          setTick((t) => t + 1);
          onVaultStateChange();
        }}
        onVaultStateChange={() => {
          setTick((t) => t + 1);
          onVaultStateChange();
        }}
        onClose={() => setUnlockModalOpen(false)}
      />
    </>
  );
};
