import React, { useState } from 'react';
import {
  KeyVaultUnlockModal,
  ModelRegistryPanel,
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

export const KeyVaultModal: React.FC<KeyVaultModalProps> = ({
  open,
  onVaultStateChange,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<'vault' | 'models' | 'process'>('vault');
  const [tick, setTick] = useState(0);

  if (!open) return null;

  // Tab 1: Exact SDK KeyVaultUnlockModal (Google Drive / OneDrive scan, folder picker, decoupled passphrase)
  if (activeTab === 'vault') {
    return (
      <div style={{ position: 'relative', zIndex: 5000 }}>
        <KeyVaultUnlockModal
          isOpen={true}
          auth={yantraAuth}
          vaultManager={yantraVault}
          reason="Unlock your Key Vault to enable Kosh AI models in Mandala"
          onUnlocked={() => {
            setTick((t) => t + 1);
            onVaultStateChange();
          }}
          onVaultStateChange={() => {
            setTick((t) => t + 1);
            onVaultStateChange();
          }}
          onClose={onClose}
        />
        <div
          style={{
            position: 'fixed',
            bottom: 18,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 9999,
            display: 'flex',
            gap: 8,
            background: 'var(--surface-bg, #FAF8F4)',
            border: '1px solid var(--stone-border, #D5CBB8)',
            borderRadius: 999,
            padding: '6px 12px',
            boxShadow: '0 8px 24px rgba(0,0,0,0.2)',
          }}
        >
          <button className="btn btn-ink" onClick={() => setActiveTab('vault')}>1. Key Vault</button>
          <button className="btn" onClick={() => setActiveTab('models')}>2. Kosh Models</button>
          <button className="btn" onClick={() => setActiveTab('process')}>3. Process Allocation</button>
        </div>
      </div>
    );
  }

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

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        style={{ maxWidth: 760, maxHeight: '88vh', overflowY: 'auto' }}
        onClick={(e) => e.stopPropagation()}
        data-tick={tick}
      >
        <div className="modal-header">
          <span className="modal-title">Keys, Kosh Models &amp; Process Allocation</span>
          <button className="btn" onClick={onClose}>✕</button>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" onClick={() => setActiveTab('vault')}>1. Key Vault (Drive / OneDrive)</button>
          <button className={`btn ${activeTab === 'models' ? 'btn-ink' : ''}`} onClick={() => setActiveTab('models')}>2. Kosh Model Registry</button>
          <button className={`btn ${activeTab === 'process' ? 'btn-ink' : ''}`} onClick={() => setActiveTab('process')}>3. Process Allocation</button>
        </div>

        {activeTab === 'models' ? (
          <ModelRegistryPanel
            vaultManager={yantraVault}
            onRegistryChange={() => {
              setTick((t) => t + 1);
              onVaultStateChange();
            }}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {runnableModels.length === 0 ? (
              <div className="folder-bar" style={{ borderColor: 'var(--brand-coral)', color: '#8E2D1E' }}>
                <div>
                  <strong style={{ fontSize: 13 }}>No runnable models yet.</strong>
                  <span className="file-meta" style={{ display: 'block' }}>
                    Unlock your Key Vault in Tab 1 and enable at least one keyed model in Tab 2 (Kosh Model Registry).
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
  );
};
