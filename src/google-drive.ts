// Google Drive AppData storage for Share A + commitment.
//
// The AppData folder is a special, app-private folder that:
//   - is invisible in the user's Drive UI
//   - is automatically scoped to our OAuth client_id
//   - the user can revoke via "Apps with access" in their Google account
//
// We store a single small JSON file `share-a.json` containing:
//   - shareAHex:     Share A as hex (33 bytes from shamir-secret-sharing)
//   - commitmentHex: SHA-256(entropy) — public, used to verify any A+B or A+C
//                    combination. Including it here lets the embed verify
//                    reconstructions even when the partition's IndexedDB is
//                    empty (Chrome's third-party storage partitioning).
//
// Auth: callers obtain an access token via google.ts's requestDriveAccessToken()
// using the `drive.appdata` scope. Tokens are ~1h and not refresh-tokened in the
// implicit grant flow used by GIS — re-request as needed.

import { toHex, fromHex } from './encoding';

const FILE_NAME = 'share-a.json';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

export interface DriveBackup {
  shareA: Uint8Array;
  commitmentHex: string;
}

interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
}

async function findShareAFileId(accessToken: string): Promise<string | null> {
  const url =
    `${DRIVE_API}/files?spaces=appDataFolder` +
    `&q=${encodeURIComponent(`name='${FILE_NAME}' and trashed=false`)}` +
    `&fields=${encodeURIComponent('files(id,name,modifiedTime)')}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Drive list failed: ${res.status} ${await res.text()}`);
  }
  const { files } = (await res.json()) as { files: DriveFile[] };
  if (!files?.length) return null;
  // Most-recently-modified wins if duplicates exist.
  files.sort((a, b) => (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''));
  return files[0].id;
}

export async function uploadShareA(
  accessToken: string,
  share: Uint8Array,
  commitmentHex: string,
): Promise<string> {
  // Replace any existing share-a.json so we don't accumulate duplicates.
  const existingId = await findShareAFileId(accessToken);
  if (existingId) {
    await deleteFile(accessToken, existingId);
  }

  const metadata = {
    name: FILE_NAME,
    parents: ['appDataFolder'],
    mimeType: 'application/json',
  };
  const body = JSON.stringify({
    version: 2,
    shareAHex: toHex(share),
    commitmentHex,
    createdAt: Date.now(),
  });

  const boundary = 'b_' + crypto.randomUUID().replace(/-/g, '');
  const multipart =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify(metadata) +
    `\r\n--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    body +
    `\r\n--${boundary}--`;

  const res = await fetch(
    `${UPLOAD_API}/files?uploadType=multipart&fields=id`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: multipart,
    },
  );
  if (!res.ok) {
    throw new Error(`Drive upload failed: ${res.status} ${await res.text()}`);
  }
  const { id } = (await res.json()) as { id: string };
  return id;
}

export async function downloadShareA(
  accessToken: string,
): Promise<DriveBackup | null> {
  const fileId = await findShareAFileId(accessToken);
  if (!fileId) return null;
  const res = await fetch(`${DRIVE_API}/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Drive download failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as {
    shareAHex: string;
    commitmentHex?: string;
    version?: number;
  };
  return {
    shareA: fromHex(body.shareAHex),
    // v1 files (pre-commitment) → empty string; caller must fall back to IDB.
    commitmentHex: body.commitmentHex ?? '',
  };
}

export async function deleteShareAFile(accessToken: string): Promise<void> {
  const fileId = await findShareAFileId(accessToken);
  if (!fileId) return;
  await deleteFile(accessToken, fileId);
}

async function deleteFile(accessToken: string, fileId: string): Promise<void> {
  const res = await fetch(`${DRIVE_API}/files/${fileId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`Drive delete failed: ${res.status} ${await res.text()}`);
  }
}
