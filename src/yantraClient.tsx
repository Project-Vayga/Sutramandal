import React from 'react';
import { loadRemoteOAuthConfig, YantraAuth } from '@project-yantra/yantra-sdk';

export const REMOTE_OAUTH_CONFIG_URL =
  'https://project-yantra.github.io/yantra-sdk/oauth-config.json';

export const yantraAuth = new YantraAuth({
  remoteConfigUrl: REMOTE_OAUTH_CONFIG_URL,
  apkBridgeRedirectUri: 'https://project-vayga.github.io/Sutramandal/',
  apkCustomScheme: 'com.sutralabs.sutramandal',
});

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
