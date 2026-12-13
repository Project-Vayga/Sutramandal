import React, { useState } from 'react';
import {
  clearLocalEncryptedVault,
  inferProviderFromKey,
  loadKeyFromCloudYantraVault,
  saveLocalEncryptedVault,
  type AIProviderId,
  type VaultKeyConfig,
} from './aiVault';

export interface KeyVaultModalProps {
  open: boolean;
  isOnline: boolean;
  vaultConfig: VaultKeyConfig | null;
  onVaultUpdated: (cfg: VaultKeyConfig | null) => void;
  onClose: () => void;
}

export const KeyVaultModal: React.FC<KeyVaultModalProps> = ({
  open,
  isOnline,
  vaultConfig,
  onVaultUpdated,
  onClose,
}) => {
  const [passphrase, setPassphrase] = useState('');
  const [provider, setProvider] = useState<AIProviderId>(vaultConfig?.provider || 'openrouter');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!open) return null;

  const handleUnlockCloud = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const cfg = await loadKeyFromCloudYantraVault(passphrase);
      if (cfg) {
        await saveLocalEncryptedVault(cfg);
        onVaultUpdated(cfg);
        setPassphrase('');
        setStatusMsg(`Unlocked ${cfg.provider.toUpperCase()} key from Cloud .yantra-vault.`);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not unlock Cloud Yantra Vault.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveKey = async () => {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      setErrorMsg('Please enter an API key.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const cfg: VaultKeyConfig = {
        provider: provider || inferProviderFromKey(trimmed),
        apiKey: trimmed,
      };
      await saveLocalEncryptedVault(cfg);
      onVaultUpdated(cfg);
      setApiKey('');
      setStatusMsg(`Saved encrypted ${cfg.provider.toUpperCase()} key to local vault.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save encrypted key.');
    } finally {
      setBusy(false);
    }
  };

  const handleLock = () => {
    clearLocalEncryptedVault();
    onVaultUpdated(null);
    setStatusMsg('Vault locked and cleared from this device.');
    setErrorMsg(null);
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-card" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span className="modal-title">🔑 Key Vault (Yantra)</span>
          <button className="btn" disabled={busy} onClick={onClose}>✕</button>
        </div>

        <div className="folder-bar">
          <div>
            <span className="file-meta">Vault Status</span>
            <strong style={{ fontSize: 13 }}>
              {vaultConfig
                ? `🔓 Unlocked · ${vaultConfig.provider.toUpperCase()} Ready`
                : '🔒 Locked · No Active API Key'}
            </strong>
          </div>
          {vaultConfig && (
            <button className="btn" disabled={busy} onClick={handleLock}>
              Lock Vault
            </button>
          )}
        </div>

        <div
          style={{
            border: '1px solid var(--stone-border, #D5CBB8)',
            borderRadius: 8,
            padding: 12,
            background: 'var(--canvas-bg, #F3EFE6)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <strong style={{ fontSize: 13 }}>1. Unlock Cloud .yantra-vault (Google Drive / OneDrive)</strong>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              type="password"
              className="text-input"
              style={{ flex: 1, minWidth: 180 }}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="Vault passphrase (if encrypted)"
            />
            <button
              className="btn btn-ink"
              disabled={busy || !isOnline}
              onClick={() => void handleUnlockCloud()}
            >
              ☁ Unlock Cloud Vault
            </button>
          </div>
        </div>

        <div
          style={{
            border: '1px solid var(--stone-border, #D5CBB8)',
            borderRadius: 8,
            padding: 12,
            background: 'var(--canvas-bg, #F3EFE6)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <strong style={{ fontSize: 13 }}>2. Or Save Provider API Key (Encrypted Locally)</strong>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <select
              className="palette-select"
              style={{ width: 140 }}
              value={provider}
              onChange={(e) => setProvider(e.target.value as AIProviderId)}
            >
              <option value="openrouter">OpenRouter</option>
              <option value="gemini">Google Gemini</option>
              <option value="anthropic">Anthropic Claude</option>
              <option value="openai">OpenAI</option>
            </select>
            <input
              type="password"
              className="text-input"
              style={{ flex: 1, minWidth: 180 }}
              value={apiKey}
              onChange={(e) => {
                const v = e.target.value;
                setApiKey(v);
                if (v.trim().length > 6) setProvider(inferProviderFromKey(v));
              }}
              placeholder="Paste API key…"
            />
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleSaveKey()}
            >
              Save Key
            </button>
          </div>
        </div>

        {statusMsg && (
          <div style={{ padding: '8px 10px', borderRadius: 6, background: 'rgba(74,107,93,0.12)', border: '1px solid #4A6B5D', color: '#2F4A3E', fontSize: 12.5 }}>
            ✓ {statusMsg}
          </div>
        )}

        {errorMsg && (
          <div style={{ padding: '8px 10px', borderRadius: 6, background: 'rgba(200,75,49,0.1)', border: '1px solid var(--brand-coral)', color: '#8E2D1E', fontSize: 12.5 }}>
            {errorMsg}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button className="btn btn-ink" disabled={busy} onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
