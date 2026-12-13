import React, { useEffect, useState } from 'react';
import {
  KeyVaultUnlockModal,
  ModelRegistryPanel,
  VaultPanel,
} from '@project-yantra/yantra-sdk';
import {
  getMandalaRunnableModels,
  getMandalaVaultSummary,
  loadMandalaStageAssignments,
  pickPreferredMandalaModel,
  saveMandalaStageAssignments,
  yantraAuth,
  yantraVault,
  type MandalaStage,
  type MandalaStageAssignments,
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
  const [draftAssignments, setDraftAssignments] = useState<MandalaStageAssignments>(() =>
    loadMandalaStageAssignments()
  );
  const [saveFeedback, setSaveFeedback] = useState<string>('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!open) {
      setUnlockModalOpen(false);
      return;
    }
    setDraftAssignments(loadMandalaStageAssignments());
    setSaveFeedback('');
  }, [open, tick]);

  if (!open) return null;

  const vaultSummary = getMandalaVaultSummary();
  const runnableModels = getMandalaRunnableModels();

  const stages: Array<{ id: MandalaStage; label: string; desc: string }> = [
    {
      id: 'scan',
      label: '01 · Document Semantic Scan',
      desc: 'Fast, long-context model to scan 200+ page documents and locate conceptual sections + page numbers',
    },
    {
      id: 'synthesize',
      label: '02 · Mindmap Tree & Summary Synthesis',
      desc: 'Structured reasoning model to build concise conceptual node titles + summarized descriptions with page references',
    },
  ];

  const handleSelectStage = (stage: MandalaStage, encoded: string) => {
    setSaveFeedback('');
    if (!encoded) {
      setDraftAssignments((prev) => ({ ...prev, [stage]: undefined }));
      return;
    }
    const [labId, ...rest] = encoded.split('::');
    const modelId = rest.join('::');
    setDraftAssignments((prev) => ({
      ...prev,
      [stage]: { labId, modelId },
    }));
  };

  const handleSaveAssignments = () => {
    saveMandalaStageAssignments(draftAssignments);
    setSaveFeedback('Saved permanently for Mandala across sessions.');
    onVaultStateChange();
  };

  const handleAutoRecommend = () => {
    const recScan = pickPreferredMandalaModel(runnableModels, 'scan');
    const recSynth = pickPreferredMandalaModel(runnableModels, 'synthesize');
    const next: MandalaStageAssignments = {
      scan: recScan ? { labId: recScan.labId, modelId: recScan.model.id } : undefined,
      synthesize: recSynth ? { labId: recSynth.labId, modelId: recSynth.model.id } : undefined,
    };
    setDraftAssignments(next);
    saveMandalaStageAssignments(next);
    setSaveFeedback('Recommended non-free models assigned and saved.');
    onVaultStateChange();
  };

  const openVaultLocator = (reason?: string) => {
    setUnlockReason(reason);
    setUnlockModalOpen(true);
  };

  return (
    <>
      <div
        className="modal-backdrop"
        style={{
          zIndex: 5000,
          display: unlockModalOpen ? 'none' : 'flex',
        }}
        onClick={onClose}
      >
        <div
          className="modal-card"
          style={{ maxWidth: 840, maxHeight: '90vh', overflowY: 'auto' }}
          onClick={(e) => e.stopPropagation()}
          data-tick={tick}
        >
          <div className="modal-header">
            <span className="modal-title">Keys &amp; AI Configuration (Vault · Kosh · Process Allocation)</span>
            <button className="btn" onClick={onClose}>✕</button>
          </div>

          {/* Top Key Vault Status Bar */}
          <div className="folder-bar" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <span className="file-meta">Active Key Vault (Google Drive / OneDrive / Local)</span>
              <strong style={{ fontSize: 13.5 }}>
                {vaultSummary.isUnlocked
                  ? `🔓 Unlocked · ${vaultSummary.vaultName} · ${vaultSummary.runnableCount} Runnable Model(s)`
                  : vaultSummary.status === 'locked'
                    ? `🔒 Locked · ${vaultSummary.vaultName} (Unlock Required)`
                    : '🔍 No Vault Located — Scan Drive / OneDrive or Create New'}
              </strong>
            </div>
            <button
              className="btn btn-primary"
              onClick={() => openVaultLocator('Locate, unlock, or create your Key Vault on Google Drive or OneDrive')}
            >
              {vaultSummary.isUnlocked ? 'Switch / Manage Vault' : '☁ Locate / Unlock / Create Vault'}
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

          {/* Tab 2: Real SDK VaultPanel */}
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

          {/* Tab 3: Process Allocation with Explicit Tool-Level Save */}
          {activeTab === 'routing' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {runnableModels.length === 0 ? (
                <div className="folder-bar" style={{ borderColor: 'var(--brand-coral)', color: '#8E2D1E' }}>
                  <div>
                    <strong style={{ fontSize: 13 }}>No runnable models yet.</strong>
                    <span className="file-meta" style={{ display: 'block' }}>
                      1) Locate/Unlock or Create your Key Vault above, 2) Enable models in Tab 1 (Kosh Model Registry), and 3) Save the matching provider API key in Tab 2 (API Keys).
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  {stages.map((st) => {
                    const curr = draftAssignments[st.id];
                    const currVal = curr ? `${curr.labId}::${curr.modelId}` : '';
                    return (
                      <div key={st.id} className="folder-bar" style={{ flexWrap: 'wrap', gap: 10 }}>
                        <div style={{ flex: 1, minWidth: 220 }}>
                          <strong style={{ fontSize: 13.5 }}>{st.label}</strong>
                          <span className="file-meta" style={{ display: 'block' }}>{st.desc}</span>
                        </div>
                        <select
                          className="palette-select"
                          style={{ minWidth: 260 }}
                          value={currVal}
                          onChange={(e) => handleSelectStage(st.id, e.target.value)}
                        >
                          <option value="">Auto (Recommended Non-Free Model)</option>
                          {runnableModels.map((rm) => (
                            <option key={`${rm.labId}::${rm.model.id}`} value={`${rm.labId}::${rm.model.id}`}>
                              {rm.model.label || rm.model.id} ({rm.labName})
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <button className="btn" onClick={handleAutoRecommend}>
                      ✨ Auto-Assign Recommended Models
                    </button>
                    <button className="btn btn-primary" onClick={handleSaveAssignments}>
                      💾 Save Process Assignments
                    </button>
                  </div>

                  {saveFeedback && (
                    <div style={{ padding: '8px 10px', borderRadius: 6, background: 'rgba(74,107,93,0.12)', border: '1px solid #4A6B5D', color: '#2F4A3E', fontSize: 12.5 }}>
                      ✓ {saveFeedback}
                    </div>
                  )}
                </>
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
