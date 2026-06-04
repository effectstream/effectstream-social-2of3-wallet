// IndexedDB layer, namespaced by Google `sub` claim (or a single-anon row when not signed in).
// With Drive-backed Share A this record only holds:
//   - shareB:     the local-device factor (hex)
//   - commitment: SHA-256(entropy) for reconstruction verification
// Share A itself lives in Google Drive's AppData folder; never persisted here.
// Share C is never persisted anywhere — it's the offline recovery code.

import { toHex, fromHex } from './encoding';

const DB_NAME = 'login-2of3';
const DB_VERSION = 1;
const STORE = 'records';

export interface UserRecord {
  sub: string; // Google sub, or '__anon__' for the pre-google placeholder row
  shareBHex?: string;
  commitmentHex?: string;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'sub' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const store = t.objectStore(STORE);
        const req = fn(store);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function getRecord(sub: string): Promise<UserRecord | undefined> {
  const row = await tx<UserRecord | undefined>('readonly', (s) => s.get(sub));
  return row;
}

export async function putRecord(rec: UserRecord): Promise<void> {
  await tx('readwrite', (s) => s.put(rec));
}

export async function mergeRecord(sub: string, patch: Partial<UserRecord>): Promise<UserRecord> {
  const existing = (await getRecord(sub)) ?? { sub };
  const merged: UserRecord = { ...existing, ...patch, sub };
  await putRecord(merged);
  return merged;
}

export async function clearAll(): Promise<void> {
  await tx('readwrite', (s) => s.clear());
}

// Debug helper: dump every row keyed by sub.
export async function listAllRecords(): Promise<UserRecord[]> {
  return tx<UserRecord[]>('readonly', (s) => s.getAll() as IDBRequest<UserRecord[]>);
}

export async function setShareB(sub: string, share: Uint8Array): Promise<void> {
  await mergeRecord(sub, { shareBHex: toHex(share) });
}

export async function getShareB(sub: string): Promise<Uint8Array | undefined> {
  const r = await getRecord(sub);
  if (!r?.shareBHex) return undefined;
  return fromHex(r.shareBHex);
}

export async function clearShareB(sub: string): Promise<void> {
  const r = await getRecord(sub);
  if (!r) return;
  delete r.shareBHex;
  await putRecord(r);
}
