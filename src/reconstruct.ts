// Reconstruction logic. Reads whichever shares are currently in state, picks any two,
// combines them, verifies against the stored SHA-256 commitment.

import { combineShares, commitEntropy } from './sss';
import { toHex, bytesEqual, fromHex } from './encoding';
import { getRecord } from './storage';
import { state, storageKey, type ShareLabel } from './state';

export interface ReconstructResult {
  ok: boolean;
  entropy?: Uint8Array;
  used?: ShareLabel[];
  verification: 'verified' | 'mismatch' | 'no-commitment';
  reason?: string;
}

export async function tryReconstruct(): Promise<ReconstructResult> {
  const available: { label: ShareLabel; share: Uint8Array }[] = [];
  if (state.shareA) available.push({ label: 'A', share: state.shareA });
  if (state.shareB) available.push({ label: 'B', share: state.shareB });
  if (state.shareC) available.push({ label: 'C', share: state.shareC });

  if (available.length < 2) {
    state.entropy = undefined;
    state.usedShares = undefined;
    state.verification = undefined;
    return {
      ok: false,
      verification: 'no-commitment',
      reason: `need 2 of 3 (have ${available.length})`,
    };
  }

  // Use the first two available — order is A, B, C if all are present.
  const picked = available.slice(0, 2);
  let entropy: Uint8Array;
  try {
    entropy = await combineShares(picked.map((p) => p.share));
  } catch (err) {
    return {
      ok: false,
      verification: 'mismatch',
      reason: `combine failed: ${(err as Error).message}`,
    };
  }

  // Verify against stored commitment if we have one (i.e., provisioning happened).
  const rec = await getRecord(storageKey());
  let verification: ReconstructResult['verification'] = 'no-commitment';
  if (rec?.commitmentHex) {
    const expected = fromHex(rec.commitmentHex);
    const actual = commitEntropy(entropy);
    verification = bytesEqual(expected, actual) ? 'verified' : 'mismatch';
  }

  state.entropy = entropy;
  state.usedShares = picked.map((p) => p.label);
  state.verification = verification;

  return {
    ok: verification !== 'mismatch',
    entropy,
    used: picked.map((p) => p.label),
    verification,
    reason: verification === 'mismatch' ? 'commitment mismatch — wrong/corrupt share' : undefined,
  };
}

export function entropyHex(): string {
  return state.entropy ? toHex(state.entropy) : '';
}
