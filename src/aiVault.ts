import type { EncryptedPayload } from '@project-yantra/yantra-sdk';
import { getActiveCloudProvider } from './cloudVault';
import { yantraAuth } from './yantraClient';

export type AIProviderId = 'openrouter' | 'gemini' | 'anthropic' | 'openai';

export interface VaultKeyConfig {
  provider: AIProviderId;
  apiKey: string;
}

const LOCAL_VAULT_STORAGE_KEY = 'yantra_mandala_encrypted_vault_v1';

export function inferProviderFromKey(key: string): AIProviderId {
  const k = key.trim();
  if (k.startsWith('sk-or-')) return 'openrouter';
  if (k.startsWith('AIza')) return 'gemini';
  if (k.startsWith('sk-ant-')) return 'anthropic';
  return 'openai';
}

export async function saveLocalEncryptedVault(
  cfg: VaultKeyConfig,
  passphrase = 'local-session'
): Promise<void> {
  const envelope = await yantraAuth.encryptJson(cfg, passphrase);
  try {
    localStorage.setItem(LOCAL_VAULT_STORAGE_KEY, JSON.stringify(envelope));
  } catch {
    // ignore quota errors
  }
}

export async function loadLocalEncryptedVault(
  passphrase = 'local-session'
): Promise<VaultKeyConfig | null> {
  try {
    const raw = localStorage.getItem(LOCAL_VAULT_STORAGE_KEY);
    if (!raw) return null;
    const envelope = JSON.parse(raw) as EncryptedPayload;
    const decoded = await yantraAuth.decryptJson<VaultKeyConfig>(envelope, passphrase);
    if (decoded && decoded.apiKey) return decoded;
  } catch {
    return null;
  }
  return null;
}

export function clearLocalEncryptedVault(): void {
  try {
    localStorage.removeItem(LOCAL_VAULT_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * Attempts to read an encrypted .yantra-vault file from Google Drive or OneDrive
 * and extract an active API key (OpenRouter, Gemini, Anthropic, or OpenAI).
 */
export async function loadKeyFromCloudYantraVault(
  passphrase: string
): Promise<VaultKeyConfig | null> {
  const cloudProv = getActiveCloudProvider();
  if (!cloudProv) {
    throw new Error('Sign in with Google or Microsoft first to access your Cloud Yantra Vault.');
  }
  const token = yantraAuth.getCloudAccessToken(cloudProv);
  if (!token) {
    throw new Error('Cloud session expired. Please sign in again.');
  }

  let vaultRawText: string | null = null;

  if (cloudProv === 'google-drive') {
    const q = `(name = '.yantra-vault' or name = 'yantra-vault.json') and trashed = false`;
    const listRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&orderBy=modifiedTime%20desc`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const listData = (await listRes.json()) as { files?: Array<{ id: string; name: string }> };
    const match = listData.files?.[0];
    if (!match) {
      throw new Error('No .yantra-vault file found in Google Drive. You can enter your API key directly below.');
    }
    const fileRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(match.id)}?alt=media`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!fileRes.ok) throw new Error('Could not download .yantra-vault from Google Drive.');
    vaultRawText = await fileRes.text();
  } else {
    const listRes = await fetch(
      `https://graph.microsoft.com/v1.0/me/drive/root/search(q='yantra-vault')?$select=id,name`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const listData = (await listRes.json()) as { value?: Array<{ id: string; name: string }> };
    const match = listData.value?.find(
      (f) => f.name === '.yantra-vault' || f.name === 'yantra-vault.json'
    );
    if (!match) {
      throw new Error('No .yantra-vault file found in OneDrive. You can enter your API key directly below.');
    }
    const fileRes = await fetch(
      `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(match.id)}/content`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!fileRes.ok) throw new Error('Could not download .yantra-vault from OneDrive.');
    vaultRawText = await fileRes.text();
  }

  const parsed = JSON.parse(vaultRawText) as Record<string, unknown>;
  let secrets: Record<string, unknown> = parsed;

  // If encrypted envelope, decrypt with passphrase
  if ('ciphertext' in parsed && 'iv' in parsed) {
    secrets = await yantraAuth.decryptJson<Record<string, unknown>>(
      parsed as unknown as EncryptedPayload,
      passphrase || 'local-session'
    );
  }

  const nestedKeys = (secrets.keys || secrets.apiKeys || secrets) as Record<string, string | undefined>;
  const openrouter = nestedKeys.openrouter || nestedKeys.openRouter || nestedKeys.OPENROUTER_API_KEY;
  const gemini = nestedKeys.gemini || nestedKeys.google || nestedKeys.GEMINI_API_KEY;
  const anthropic = nestedKeys.anthropic || nestedKeys.claude || nestedKeys.ANTHROPIC_API_KEY;
  const openai = nestedKeys.openai || nestedKeys.OPENAI_API_KEY;

  if (openrouter) return { provider: 'openrouter', apiKey: openrouter.trim() };
  if (gemini) return { provider: 'gemini', apiKey: gemini.trim() };
  if (anthropic) return { provider: 'anthropic', apiKey: anthropic.trim() };
  if (openai) return { provider: 'openai', apiKey: openai.trim() };

  throw new Error('Vault decrypted, but no OpenRouter, Gemini, Claude, or OpenAI key was found inside.');
}

function normalizeModelForProvider(modelId: string, provider: AIProviderId): string {
  if (provider === 'openrouter') return modelId;
  // Strip provider prefix like "google/" or "anthropic/" when calling direct provider APIs
  const stripped = modelId.includes('/') ? modelId.split('/').slice(1).join('/') : modelId;
  if (provider === 'gemini') {
    return stripped.startsWith('gemini') ? stripped : 'gemini-2.5-flash';
  }
  if (provider === 'anthropic') {
    return stripped.startsWith('claude') ? stripped : 'claude-sonnet-4-20250514';
  }
  return stripped.startsWith('gpt') || stripped.startsWith('o') ? stripped : 'gpt-4o-mini';
}

export async function callKoshAIModel(
  vault: VaultKeyConfig,
  modelId: string,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Internet connection required for the AI model to analyze documents.');
  }
  const key = vault.apiKey.trim();
  if (!key) {
    throw new Error('Unlock your Yantra Vault or enter an API key before running AI document analysis.');
  }

  const targetModel = normalizeModelForProvider(modelId, vault.provider);

  if (vault.provider === 'openrouter') {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': typeof window !== 'undefined' ? window.location.origin : 'https://project-vayga.github.io',
        'X-Title': 'Mandala',
      },
      body: JSON.stringify({
        model: targetModel,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(data.error?.message || `OpenRouter HTTP ${res.status}`);
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error('OpenRouter returned an empty response.');
    return content;
  }

  if (vault.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
    });
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(data.error?.message || `Gemini HTTP ${res.status}`);
    const content = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!content) throw new Error('Gemini returned an empty response.');
    return content;
  }

  if (vault.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: targetModel,
        max_tokens: 4096,
        temperature: 0.2,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    const data = (await res.json()) as {
      content?: Array<{ text?: string }>;
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(data.error?.message || `Anthropic HTTP ${res.status}`);
    const content = data.content?.[0]?.text;
    if (!content) throw new Error('Anthropic returned an empty response.');
    return content;
  }

  // OpenAI
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: targetModel,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(data.error?.message || `OpenAI HTTP ${res.status}`);
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error('OpenAI returned an empty response.');
  return content;
}
