// Pure wallet logic — no DOM, no postMessage. Shared by the standalone UI
// (src/ui.ts) and the embed iframe (src/embed.ts).

import { state, storageKey } from './state';
import { generateEntropy, splitEntropy, commitEntropy } from './sss';
import { tryReconstruct } from './reconstruct';
import { fromHex, toHex } from './encoding';
import {
  getRecord,
  mergeRecord,
  clearAll as clearStorage,
  type UserRecord,
} from './storage';
import {
  requestDriveAccessToken,
  clearDriveToken,
} from './google';
import {
  uploadShareA,
  downloadShareA,
  deleteShareAFile,
} from './google-drive';
import { deriveEvm, type EvmWallet } from './chains/evm';
import { deriveCardano, type CardanoWallet } from './chains/cardano';
import { deriveMidnight, type MidnightWallet } from './chains/midnight';

export interface ProvisionResult {
  shareA: Uint8Array;
  shareB: Uint8Array;
  shareC: Uint8Array; // user must save this offline
  entropy: Uint8Array;
}

export interface DerivedAddresses {
  evm: EvmWallet;
  cardano: CardanoWallet;
  midnight: MidnightWallet;
}

// ── Provisioning ────────────────────────────────────────────────────────
// Requires: state.sub is set (caller signed in with Google).
export async function provisionWallet(): Promise<ProvisionResult> {
  if (!state.sub) throw new Error('not signed in (need Google sub for Drive + storage key)');

  const token = await requestDriveAccessToken();

  const entropy = generateEntropy();
  const { shareA, shareB, shareC } = await splitEntropy(entropy);
  const commitment = commitEntropy(entropy);
  const commitmentHex = toHex(commitment);

  // Drive file now stores Share A AND commitment. The commitment is public, so
  // including it doesn't change the security model — but it lets the embed
  // verify reconstructions even when its partitioned IndexedDB is empty.
  await uploadShareA(token, shareA, commitmentHex);
  await mergeRecord(storageKey(), {
    shareBHex: toHex(shareB),
    commitmentHex,
  });

  state.shareA = shareA;
  state.shareB = shareB;
  state.shareC = shareC;

  // Run a normal reconstruction so verification flag + usedShares get set.
  await tryReconstruct();

  return { shareA, shareB, shareC, entropy };
}

// ── Loading individual shares ───────────────────────────────────────────
export async function loadShareBFromIndexedDb(): Promise<boolean> {
  const rec = await getRecord(storageKey());
  if (rec?.shareBHex) {
    state.shareB = fromHex(rec.shareBHex);
    return true;
  }
  return false;
}

export async function loadShareAFromDrive(): Promise<boolean> {
  const token = await requestDriveAccessToken();
  const backup = await downloadShareA(token);
  if (!backup) return false;
  state.shareA = backup.shareA;

  // If Drive carries a commitment (v2+ file format), persist it to this
  // partition's IDB so reconstruction verification works here too. Drive is
  // authoritative — overwrite any stale local value.
  if (backup.commitmentHex) {
    await mergeRecord(storageKey(), { commitmentHex: backup.commitmentHex });
  }
  return true;
}

// Force-import a Share B that we obtained out-of-band (e.g. from the sync
// helper popup). Persists to this partition's IDB so subsequent visits don't
// need the popup again.
export async function importShareB(
  shareBHex: string,
  commitmentHex?: string,
): Promise<void> {
  state.shareB = fromHex(shareBHex);
  await mergeRecord(storageKey(), {
    shareBHex,
    ...(commitmentHex ? { commitmentHex } : {}),
  });
}

export function setShareCFromHex(hex: string): void {
  state.shareC = fromHex(hex);
}

// ── Reconstruction ──────────────────────────────────────────────────────
export async function attemptReconstruct() {
  return tryReconstruct();
}

export async function getCommitment(): Promise<UserRecord | undefined> {
  return getRecord(storageKey());
}

// ── Derivation ──────────────────────────────────────────────────────────
export async function deriveAll(): Promise<DerivedAddresses> {
  if (!state.entropy) throw new Error('no entropy reconstructed');
  const [evm, cardano, midnight] = await Promise.all([
    deriveEvm(state.entropy),
    deriveCardano(state.entropy),
    deriveMidnight(state.entropy),
  ]);
  return { evm, cardano, midnight };
}

export async function deriveOne(
  chain: 'evm' | 'cardano' | 'midnight',
): Promise<EvmWallet | CardanoWallet | MidnightWallet> {
  if (!state.entropy) throw new Error('no entropy reconstructed');
  if (chain === 'evm') return deriveEvm(state.entropy);
  if (chain === 'cardano') return deriveCardano(state.entropy);
  return deriveMidnight(state.entropy);
}

// ── Reset ───────────────────────────────────────────────────────────────
export async function fullReset(opts?: { deleteDriveFile?: boolean }): Promise<void> {
  if (opts?.deleteDriveFile && state.sub) {
    try {
      const token = await requestDriveAccessToken();
      await deleteShareAFile(token);
    } catch (err) {
      console.warn('Drive cleanup skipped:', err);
    }
  }
  await clearStorage();
  clearDriveToken();
}
