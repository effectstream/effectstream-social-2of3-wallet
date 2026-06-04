// Shared in-memory state. The UI module wires up DOM listeners and pokes this state;
// the reconstruction logic reads from here.

export type ShareLabel = 'A' | 'B' | 'C';

export interface AppState {
  // Identity: Google `sub` claim, or undefined if not signed in (then we use '__anon__' in storage).
  sub?: string;
  email?: string;

  // The three candidate shares; each is `undefined` when not currently available.
  shareA?: Uint8Array;
  shareB?: Uint8Array;
  shareC?: Uint8Array;

  // Reconstructed entropy (32 bytes) and which two shares were used for it.
  entropy?: Uint8Array;
  usedShares?: ShareLabel[];

  // Verification result of the latest reconstruction against the stored SHA-256 commitment.
  verification?: 'verified' | 'mismatch' | 'no-commitment';
}

export const state: AppState = {};

// Storage namespace key — preferred Google `sub`, falls back to anonymous bucket
// so the user can still play with Share B before signing in.
export function storageKey(s: AppState = state): string {
  return s.sub ?? '__anon__';
}

export function resetState(): void {
  for (const k of Object.keys(state) as (keyof AppState)[]) {
    delete state[k];
  }
}
