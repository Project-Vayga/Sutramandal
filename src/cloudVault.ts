import { yantraAuth } from './yantraClient';

export type CloudProviderId = 'google-drive' | 'onedrive';

export interface CloudFolderItem {
  id: string;
  name: string;
}

export interface CloudFileItem {
  id: string;
  name: string;
  modifiedTime: string;
}

export function getActiveCloudProvider(): CloudProviderId | null {
  const session = yantraAuth.getSession();
  if (!session) return null;
  if (session.provider === 'google' && yantraAuth.getCloudAccessToken('google-drive')) {
    return 'google-drive';
  }
  if (session.provider === 'microsoft' && yantraAuth.getCloudAccessToken('onedrive')) {
    return 'onedrive';
  }
  return null;
}

function requireToken(provider: CloudProviderId): string {
  const token = yantraAuth.getCloudAccessToken(provider);
  if (!token) {
    throw new Error(
      provider === 'google-drive'
        ? 'Google session expired. Please sign in again via Yantra.'
        : 'Microsoft session expired. Please sign in again via Yantra.'
    );
  }
  return token;
}

export async function listCloudFolder(
  provider: CloudProviderId,
  folderId: string
): Promise<{ folders: CloudFolderItem[]; files: CloudFileItem[] }> {
  const token = requireToken(provider);

  if (provider === 'google-drive') {
    const folderFilter =
      folderId === 'root'
        ? `mimeType = 'application/vnd.google-apps.folder' and trashed = false`
        : `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;

    const resFolders = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(folderFilter)}&orderBy=name&fields=files(id,name)`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const dataFolders = (await resFolders.json()) as { files?: CloudFolderItem[]; error?: { message?: string } };
    if (!resFolders.ok) throw new Error(dataFolders.error?.message || `Google Drive HTTP ${resFolders.status}`);

    const fileFilter =
      folderId === 'root'
        ? `mimeType != 'application/vnd.google-apps.folder' and trashed = false`
        : `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`;

    const resFiles = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(fileFilter)}&orderBy=modifiedTime%20desc&fields=files(id,name,modifiedTime)`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const dataFiles = (await resFiles.json()) as { files?: CloudFileItem[]; error?: { message?: string } };
    if (!resFiles.ok) throw new Error(dataFiles.error?.message || `Google Drive HTTP ${resFiles.status}`);

    const files = (dataFiles.files || []).filter(
      (f) => f.name.endsWith('.mm') || f.name.endsWith('.opml') || f.name.endsWith('.json')
    );
    return { folders: dataFolders.files || [], files };
  }

  // Microsoft OneDrive via Graph API
  const endpoint =
    folderId === 'root'
      ? 'https://graph.microsoft.com/v1.0/me/drive/root/children?$select=id,name,folder,lastModifiedDateTime&$top=100'
      : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}/children?$select=id,name,folder,lastModifiedDateTime&$top=100`;

  const res = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` } });
  const data = (await res.json()) as {
    value?: Array<{ id: string; name: string; folder?: unknown; lastModifiedDateTime?: string }>;
    error?: { message?: string };
  };
  if (!res.ok) throw new Error(data.error?.message || `OneDrive HTTP ${res.status}`);

  const folders: CloudFolderItem[] = [];
  const files: CloudFileItem[] = [];
  for (const item of data.value || []) {
    if (item.folder) {
      folders.push({ id: item.id, name: item.name });
    } else if (item.name.endsWith('.mm') || item.name.endsWith('.opml') || item.name.endsWith('.json')) {
      files.push({
        id: item.id,
        name: item.name,
        modifiedTime: item.lastModifiedDateTime || new Date().toISOString(),
      });
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));
  return { folders, files };
}

export async function createCloudFolder(
  provider: CloudProviderId,
  parentId: string,
  folderName: string
): Promise<CloudFolderItem> {
  const token = requireToken(provider);

  if (provider === 'google-drive') {
    const payload: Record<string, unknown> = {
      name: folderName.trim(),
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId && parentId !== 'root') payload.parents = [parentId];
    const res = await fetch('https://www.googleapis.com/drive/v3/files', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as { id?: string; name?: string; error?: { message?: string } };
    if (!res.ok || !data.id) throw new Error(data.error?.message || 'Could not create Google Drive folder.');
    return { id: data.id, name: data.name || folderName };
  }

  const endpoint =
    parentId === 'root'
      ? 'https://graph.microsoft.com/v1.0/me/drive/root/children'
      : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(parentId)}/children`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: folderName.trim(),
      folder: {},
      '@microsoft.graph.conflictBehavior': 'rename',
    }),
  });
  const data = (await res.json()) as { id?: string; name?: string; error?: { message?: string } };
  if (!res.ok || !data.id) throw new Error(data.error?.message || 'Could not create OneDrive folder.');
  return { id: data.id, name: data.name || folderName };
}

export async function saveCloudMindmap(
  provider: CloudProviderId,
  folderId: string,
  fileName: string,
  xmlContent: string,
  overwriteFileId?: string | null
): Promise<{ id: string; name: string }> {
  const token = requireToken(provider);
  const finalName = fileName.endsWith('.mm') ? fileName : `${fileName}.mm`;

  if (provider === 'google-drive') {
    const isUpdate = Boolean(overwriteFileId);
    const metadata: Record<string, unknown> = { name: finalName, mimeType: 'application/xml' };
    if (!isUpdate && folderId && folderId !== 'root') metadata.parents = [folderId];

    const boundary = '-------mandala_mm_boundary';
    const body = `\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/xml; charset=UTF-8\r\n\r\n${xmlContent}\r\n--${boundary}--`;
    const url = isUpdate
      ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(overwriteFileId!)}?uploadType=multipart`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

    const res = await fetch(url, {
      method: isUpdate ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });
    const data = (await res.json()) as { id?: string; error?: { message?: string } };
    if (!res.ok || !data.id) throw new Error(data.error?.message || `Google Drive save failed (${res.status})`);
    return { id: data.id, name: finalName };
  }

  // Microsoft OneDrive upload
  const url = overwriteFileId
    ? `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(overwriteFileId)}/content`
    : folderId === 'root'
      ? `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeURIComponent(finalName)}:/content`
      : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(folderId)}:/${encodeURIComponent(finalName)}:/content`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/xml' },
    body: xmlContent,
  });
  const data = (await res.json()) as { id?: string; name?: string; error?: { message?: string } };
  if (!res.ok || !data.id) throw new Error(data.error?.message || `OneDrive save failed (${res.status})`);
  return { id: data.id, name: data.name || finalName };
}

export async function loadCloudMindmap(
  provider: CloudProviderId,
  fileId: string
): Promise<string> {
  const token = requireToken(provider);

  if (provider === 'google-drive') {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) throw new Error(`Failed to read Google Drive file (HTTP ${res.status})`);
    return res.text();
  }

  const res = await fetch(
    `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(fileId)}/content`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) throw new Error(`Failed to read OneDrive file (HTTP ${res.status})`);
  return res.text();
}
