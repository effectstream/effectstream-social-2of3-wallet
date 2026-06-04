import { split, combine } from 'shamir-secret-sharing';
import { sha256 } from '@noble/hashes/sha256';

// 32-byte master entropy → 3 shares, threshold 2.
// Each share is 33 bytes (32-byte secret + 1-byte x-index).
export async function splitEntropy(entropy: Uint8Array): Promise<{
  shareA: Uint8Array;
  shareB: Uint8Array;
  shareC: Uint8Array;
}> {
  if (entropy.length !== 32) throw new Error('entropy must be 32 bytes');
  const shares = await split(entropy, 3, 2);
  return { shareA: shares[0], shareB: shares[1], shareC: shares[2] };
}

export async function combineShares(shares: Uint8Array[]): Promise<Uint8Array> {
  if (shares.length < 2) throw new Error('need at least 2 shares');
  return combine(shares);
}

export function commitEntropy(entropy: Uint8Array): Uint8Array {
  return sha256(entropy);
}

export function generateEntropy(): Uint8Array {
  const e = new Uint8Array(32);
  crypto.getRandomValues(e);
  return e;
}
