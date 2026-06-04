// Embed iframe entry point. Wallet UI is minimal; control comes from the parent
// dApp via postMessage. Wallet logic lives in wallet-core.ts.
//
// Protocol (see docs/embed-protocol.md for the full spec):
//   incoming from parent (source: 'login-2of3:dapp'):
//     { type: 'ping' }                                       → 'pong'
//     { type: 'getAddresses' }                               → 'addresses' | 'not-ready'
//     { type: 'signMessage', payload: { chain, message } }   → 'signed' | 'sign-error'
//     { type: 'disconnect' }                                 → 'disconnected'
//
//   outgoing to parent (source: 'login-2of3:wallet'):
//     'ready'           — embed loaded, waiting for first interaction
//     'authenticated'   — user signed in + wallet reconstructed
//     'addresses'       — { evm, cardano, midnight }
//     'signed'          — { chain, message, signature, address }
//     'error'           — { message }
//     'sign-error'      — { message }
//     'pong'            — heartbeat reply
//
//   Every message includes: { source, version, type, payload, requestId? }
//   Parent should treat requestId as opaque and echo it back.

import { state, resetState, storageKey } from './state';
import { toHex } from './encoding';
import { commitEntropy } from './sss';
import {
  provisionWallet,
  loadShareAFromDrive,
  loadShareBFromIndexedDb,
  setShareCFromHex,
  attemptReconstruct,
  deriveAll,
  getCommitment,
  fullReset,
  importShareB,
} from './wallet-core';
import { initGoogleSignIn, awaitSignIn } from './google';
import { deriveEvm } from './chains/evm';
import { getRecord, listAllRecords } from './storage';

const PROTO_VERSION = 1;
const SOURCE_WALLET = 'login-2of3:wallet';
const SOURCE_DAPP = 'login-2of3:dapp';

interface ParentMessage {
  source: string;
  version?: number;
  type: string;
  payload?: Record<string, unknown>;
  requestId?: string;
}

let parentOrigin: string | null = null;

function postToParent(type: string, payload?: unknown, requestId?: string): void {
  if (window.parent === window) {
    console.warn('[embed] no parent window — running standalone?');
    return;
  }
  const target = parentOrigin ?? '*'; // first response may be before pinning
  window.parent.postMessage(
    { source: SOURCE_WALLET, version: PROTO_VERSION, type, payload, requestId },
    target,
  );
}

// ── DOM helpers ─────────────────────────────────────────────────────────
function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el;
}
function show(id: string, on = true): void {
  $(id).hidden = !on;
}
function setStatus(msg: string): void {
  $('status').textContent = msg;
}

// ── State machine ───────────────────────────────────────────────────────
type Phase =
  | 'init'
  | 'needs-signin'
  | 'needs-drive'      // signed in — click to fetch Share A from Drive (1st popup)
  | 'needs-sync'       // Share A loaded — click to sync Share B (2nd popup)
  | 'needs-provision'  // no wallet exists — click to provision
  | 'needs-recovery'   // need user to paste Share C
  | 'reconstructing'
  | 'ready'
  | 'error';

let phase: Phase = 'init';

function gotoPhase(next: Phase, message?: string): void {
  phase = next;

  // Show only the step content for the current phase.
  show('step-signin', next === 'needs-signin');
  show('step-drive', next === 'needs-drive');
  show('step-sync', next === 'needs-sync');
  show('step-provision', next === 'needs-provision');
  show('step-recovery', next === 'needs-recovery');
  show('step-ready', next === 'ready');

  // Footer buttons: show only the action(s) that apply to this phase.
  show('btn-fetch-drive', next === 'needs-drive');
  show('btn-sync-b', next === 'needs-sync');
  show('btn-recovery', next === 'needs-recovery');
  show('btn-provision', next === 'needs-provision');
  show('btn-disconnect', next === 'ready');

  if (message) setStatus(message);
  void refreshDebug();
}

// ── Debug panel ─────────────────────────────────────────────────────────
function setDbg(id: string, value: string | undefined, kind: 'good' | 'bad' | '' = ''): void {
  const el = document.getElementById(id);
  if (!el) return;
  if (!value) {
    el.textContent = 'absent';
    el.className = 'val absent';
    return;
  }
  el.textContent = value;
  el.className = `val ${kind}`.trim();
}

async function refreshDebug(): Promise<void> {
  setDbg('dbg-phase', phase);
  setDbg('dbg-share-a', state.shareA ? toHex(state.shareA) : undefined);
  setDbg('dbg-share-b', state.shareB ? toHex(state.shareB) : undefined);
  setDbg('dbg-share-c', state.shareC ? toHex(state.shareC) : undefined);

  let storedCommit: string | undefined;
  try {
    const rec = await getRecord(storageKey());
    storedCommit = rec?.commitmentHex;
  } catch {
    /* ignore */
  }
  setDbg('dbg-stored-commit', storedCommit);

  if (state.entropy) {
    const entropyHex = toHex(state.entropy);
    setDbg('dbg-entropy', entropyHex);
    const computed = toHex(commitEntropy(state.entropy));
    setDbg('dbg-computed-commit', computed);
    if (storedCommit) {
      const match = storedCommit.toLowerCase() === computed.toLowerCase();
      setDbg('dbg-match', match ? '✓ match' : '✗ MISMATCH', match ? 'good' : 'bad');
    } else {
      setDbg('dbg-match', 'no stored commitment to compare');
    }
  } else {
    setDbg('dbg-entropy', undefined);
    setDbg('dbg-computed-commit', undefined);
    setDbg('dbg-match', undefined);
  }

  setDbg('dbg-storage-key', storageKey());

  // Storage Access state. document.hasStorageAccess() only reports cookies;
  // for our wallet-sync we use the popup-proxy approach instead of relying on
  // SAA for IDB. Still surface the cookie flag for completeness.
  try {
    if (window.parent === window) {
      setDbg('dbg-storage-access', 'top-level — N/A');
    } else if (typeof document.hasStorageAccess !== 'function') {
      setDbg('dbg-storage-access', 'API not supported');
    } else {
      const cookieAccess = await document.hasStorageAccess();
      setDbg(
        'dbg-storage-access',
        `cookies=${cookieAccess ? '✓' : '✗'} (IDB sharing via popup-proxy)`,
      );
    }
  } catch {
    setDbg('dbg-storage-access', 'check failed');
  }

  try {
    const rows = await listAllRecords();
    if (!rows.length) {
      setDbg('dbg-all-rows', '(no records)');
    } else {
      const summary = rows
        .map((r) => {
          const b = r.shareBHex ?? '(no B)';
          const bShort = b === '(no B)' ? b : `${b.slice(0, 8)}…${b.slice(-4)}`;
          const c = r.commitmentHex ?? '(no commit)';
          const cShort = c === '(no commit)' ? c : `${c.slice(0, 8)}…${c.slice(-4)}`;
          return `sub=${r.sub}\n  shareB:     ${bShort}\n  commitment: ${cShort}`;
        })
        .join('\n\n');
      setDbg('dbg-all-rows', summary);
    }
  } catch (err) {
    setDbg('dbg-all-rows', `error: ${(err as Error).message}`, 'bad');
  }
}

async function onDebugWipe(): Promise<void> {
  setStatus('Wiping IndexedDB + Drive AppData…');
  try {
    await fullReset({ deleteDriveFile: true });
  } catch (err) {
    setStatus(`Wipe partial failure: ${(err as Error).message}`);
  }
  // Drop in-memory state too and reset UI.
  for (const k of ['shareA', 'shareB', 'shareC', 'entropy', 'usedShares', 'verification'] as const) {
    delete (state as Record<string, unknown>)[k];
  }
  gotoPhase('needs-signin', 'Wiped. Sign in again to re-provision.');
}

// ── Boot flow ───────────────────────────────────────────────────────────
async function boot(): Promise<void> {
  await initGoogleSignIn($('gsi-button')).catch((err) => {
    gotoPhase('error', `Google init failed: ${(err as Error).message}`);
  });

  postToParent('ready', { version: PROTO_VERSION });
  gotoPhase('needs-signin', 'Sign in with Google to begin.');

  // Wait for sign-in (button click)
  void (async function signInLoop() {
    for (;;) {
      const id = await awaitSignIn();
      state.sub = id.sub;
      state.email = id.email;
      setStatus(`Signed in as ${id.email ?? id.sub}. Checking wallet…`);
      await onSignedIn();
    }
  })();

  // Wire UI buttons
  $('btn-fetch-drive').addEventListener('click', () => void onFetchDriveClicked());
  $('btn-sync-b').addEventListener('click', () => void onSyncBClicked());
  $('btn-provision').addEventListener('click', () => void onProvisionClicked());
  $('btn-recovery').addEventListener('click', () => void onRecoveryClicked());
  $('btn-disconnect').addEventListener('click', () => void onDisconnect());
  $('btn-debug-refresh').addEventListener('click', () => void refreshDebug());
  $('btn-debug-wipe').addEventListener('click', () => void onDebugWipe());
}

async function onSignedIn(): Promise<void> {
  // After sign-in, always route to needs-drive (step 1 of restore).
  // Each subsequent step gets its own user gesture so popups don't compete.
  gotoPhase(
    'needs-drive',
    `Signed in as ${state.email ?? state.sub}. Click below to fetch Share A from Drive.`,
  );
}

// Step 1 click handler: open Drive popup (the only popup this click triggers).
async function onFetchDriveClicked(): Promise<void> {
  if (!state.sub) {
    setStatus('Sign in first.');
    return;
  }
  setStatus('Fetching Share A from Drive…');
  let driveOk = false;
  try {
    driveOk = await loadShareAFromDrive();
  } catch (err) {
    setStatus(`Drive fetch failed: ${(err as Error).message}`);
    return;
  }
  await refreshDebug();
  if (driveOk) {
    setStatus('✓ Share A loaded. Step 2: sync Share B from wallet origin (or paste Share C).');
    gotoPhase('needs-sync');
  } else {
    setStatus('No Share A file in Drive — provision a new wallet?');
    gotoPhase('needs-provision', 'No wallet found in Drive. Generate a new one?');
  }
}

// Step 2 click handler: open the sync helper popup (the only popup this click triggers).
async function onSyncBClicked(): Promise<void> {
  if (!state.sub) return;
  setStatus('Opening sync popup at wallet origin…');
  const sync = await requestShareBViaPopup(state.sub);

  if (sync.ok) {
    if (sync.shareBHex) {
      await importShareB(sync.shareBHex, sync.commitmentHex);
    } else if (sync.commitmentHex) {
      const { mergeRecord } = await import('./storage');
      await mergeRecord(storageKey(), { commitmentHex: sync.commitmentHex });
    }
    setStatus('✓ Share B synced. Reconstructing…');
  } else {
    setStatus(`Sync popup: ${sync.reason}. Try pasting Share C instead.`);
    // Still attempt partition IDB as a last resort.
    await loadShareBFromIndexedDb();
  }

  await refreshDebug();

  const rec = await getCommitment();
  const hasCommitment = !!rec?.commitmentHex;

  if (state.shareA && state.shareB && hasCommitment) {
    await tryReconstructAndContinue();
    return;
  }
  if (state.shareA && !state.shareB) {
    gotoPhase(
      'needs-recovery',
      'No Share B available from sync popup. Paste your recovery code (Share C) below.',
    );
    return;
  }
  // Other gaps — shouldn't normally happen at this stage.
  setStatus('Unexpected state — try again or use Share C.');
}

async function tryReconstructAndContinue(): Promise<void> {
  gotoPhase('reconstructing', 'Reconstructing wallet…');
  const r = await attemptReconstruct();
  if (r.verification === 'verified') {
    await onReady();
  } else if (r.verification === 'mismatch') {
    gotoPhase(
      'needs-recovery',
      '✗ Reconstruction mismatched the commitment. Enter Share C to retry.',
    );
  } else {
    gotoPhase(
      'needs-recovery',
      'Not enough shares. Enter your recovery code (Share C).',
    );
  }
}

async function onReady(): Promise<void> {
  gotoPhase('ready', 'Wallet ready.');
  const { evm, cardano, midnight } = await deriveAll();
  const summary = {
    evm: { address: evm.address },
    cardano: { address: cardano.address, rewardAddress: cardano.rewardAddress },
    midnight: {
      unshielded: midnight.unshielded.address,
      shielded: midnight.shielded.address,
      dust: midnight.dust.address,
    },
  };

  // Render addresses as a clean list of cards.
  const readyEmail = document.getElementById('ready-email');
  if (readyEmail) readyEmail.textContent = state.email ?? state.sub ?? '';

  const addrList = document.getElementById('addr-list');
  if (addrList) {
    addrList.innerHTML = '';
    addrList.appendChild(renderAddressRow('evm', 'EVM', evm.address));
    addrList.appendChild(
      renderAddressRow('cardano', 'Cardano', cardano.address, cardano.rewardAddress ?? undefined),
    );
    addrList.appendChild(
      renderAddressRow(
        'midnight',
        'Midnight (unshielded)',
        midnight.unshielded.address,
        midnight.shielded.address,
      ),
    );
  }

  postToParent('authenticated', {
    sub: state.sub,
    email: state.email,
    addresses: summary,
  });
}

function renderAddressRow(
  chainKey: 'evm' | 'cardano' | 'midnight',
  label: string,
  address: string,
  sub?: string,
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'addr-row';
  const chain = document.createElement('span');
  chain.className = `chain ${chainKey}`;
  chain.textContent = label;
  row.appendChild(chain);
  const addr = document.createElement('div');
  addr.className = 'addr';
  addr.textContent = address;
  row.appendChild(addr);
  if (sub) {
    const subEl = document.createElement('div');
    subEl.className = 'sub';
    subEl.textContent = sub;
    row.appendChild(subEl);
  }
  return row;
}

async function onProvisionClicked(): Promise<void> {
  setStatus('Provisioning…');
  try {
    const { shareC } = await provisionWallet();
    const ta = $('share-c-output') as HTMLTextAreaElement;
    ta.value = toHex(shareC);
    show('provision-result', true);
    await onReady();
  } catch (err) {
    gotoPhase('needs-provision', `Provision failed: ${(err as Error).message}`);
  }
}

async function onRecoveryClicked(): Promise<void> {
  const hex = ($('share-c-input') as HTMLInputElement).value.trim();
  if (!hex) {
    setStatus('Paste your recovery code first.');
    return;
  }
  try {
    setShareCFromHex(hex);
  } catch (err) {
    setStatus(`Invalid hex: ${(err as Error).message}`);
    return;
  }
  await tryReconstructAndContinue();
}

async function onDisconnect(): Promise<void> {
  resetState();
  postToParent('disconnected');
  gotoPhase('needs-signin', 'Disconnected.');
}


// ── postMessage dispatcher ──────────────────────────────────────────────
window.addEventListener('message', (event) => {
  const data = event.data as ParentMessage | undefined;
  if (!data || data.source !== SOURCE_DAPP) return;

  // Pin parent origin on first dApp message; reject subsequent origin changes.
  if (parentOrigin === null) {
    parentOrigin = event.origin;
  } else if (event.origin !== parentOrigin) {
    console.warn('[embed] rejecting message from unexpected origin', event.origin);
    return;
  }

  $('parent-origin').textContent = parentOrigin;
  void dispatchRpc(data);
});

async function dispatchRpc(msg: ParentMessage): Promise<void> {
  const { type, payload, requestId } = msg;

  try {
    switch (type) {
      case 'ping':
        postToParent('pong', { phase }, requestId);
        return;

      case 'getAddresses':
        if (!state.entropy) {
          postToParent('not-ready', { phase }, requestId);
          return;
        }
        const all = await deriveAll();
        postToParent(
          'addresses',
          {
            evm: { address: all.evm.address, publicKey: all.evm.publicKey },
            cardano: {
              address: all.cardano.address,
              rewardAddress: all.cardano.rewardAddress,
            },
            midnight: {
              unshielded: all.midnight.unshielded.address,
              shielded: all.midnight.shielded.address,
              dust: all.midnight.dust.address,
            },
          },
          requestId,
        );
        return;

      case 'signMessage':
        await handleSignMessage(payload, requestId);
        return;

      case 'disconnect':
        await onDisconnect();
        postToParent('disconnected', undefined, requestId);
        return;

      default:
        postToParent('error', { message: `unknown type: ${type}` }, requestId);
    }
  } catch (err) {
    postToParent('error', { message: (err as Error).message }, requestId);
  }
}

async function handleSignMessage(
  payload: Record<string, unknown> | undefined,
  requestId: string | undefined,
): Promise<void> {
  if (!state.entropy) {
    postToParent('sign-error', { message: 'wallet not ready' }, requestId);
    return;
  }
  const chain = payload?.chain as string | undefined;
  const message = payload?.message as string | undefined;
  if (!message) {
    postToParent('sign-error', { message: 'missing message' }, requestId);
    return;
  }

  // Only EVM messageSign is implemented for the demo. Cardano/Midnight tx
  // signing requires real transaction structures and is out of scope here.
  if (chain !== 'evm') {
    postToParent(
      'sign-error',
      { message: `signing for chain="${chain}" is not implemented yet` },
      requestId,
    );
    return;
  }

  const evm = await deriveEvm(state.entropy);
  // viem privateKeyToAccount → signMessage was already used at derivation;
  // re-derive to get the signing account again.
  const { privateKeyToAccount } = await import('viem/accounts');
  const account = privateKeyToAccount(evm.privateKey);
  const signature = await account.signMessage({ message });
  postToParent(
    'signed',
    { chain: 'evm', message, signature, address: evm.address },
    requestId,
  );
}

// ── Sync helper popup proxy ─────────────────────────────────────────────
// Chrome's third-party storage partitioning means this iframe's IndexedDB is
// NOT the same as the wallet origin's top-level IndexedDB. We can't break out
// of that via `requestStorageAccess({indexedDB})` in stable Chrome (silently
// no-ops). The portable workaround: open the wallet origin as a TOP-LEVEL
// popup. The popup's IDB is unpartitioned by definition (top-level frames
// aren't partition keys). It reads Share B + commitment for our `sub` and
// posts the data back via window.opener.postMessage, then closes.

interface SyncReply {
  source: 'login-2of3:sync';
  type: 'idb-record' | 'idb-not-found' | 'error';
  sub?: string;
  shareBHex?: string;
  commitmentHex?: string;
  message?: string;
}

interface SyncResult {
  ok: boolean;
  shareBHex?: string;
  commitmentHex?: string;
  reason?: string;
}

async function requestShareBViaPopup(sub: string): Promise<SyncResult> {
  const walletOrigin = window.location.origin;
  const popupUrl = `${walletOrigin}/sync-helper/?sub=${encodeURIComponent(sub)}`;

  const popup = window.open(
    popupUrl,
    'wallet-sync',
    'popup,width=420,height=240,noopener=no',
  );
  if (!popup) {
    return { ok: false, reason: 'popup blocked by browser' };
  }

  return new Promise<SyncResult>((resolve) => {
    const timeoutMs = 15_000;
    let resolved = false;

    // popup is guaranteed non-null here (we returned early above if null) — capture for closures.
    const win = popup;

    function done(result: SyncResult): void {
      if (resolved) return;
      resolved = true;
      window.removeEventListener('message', handler);
      try {
        if (!win.closed) win.close();
      } catch {
        /* cross-origin close may throw, ignore */
      }
      resolve(result);
    }

    function handler(event: MessageEvent): void {
      if (event.origin !== walletOrigin) return;
      if (event.source !== win) return;
      const data = event.data as SyncReply | undefined;
      if (!data || data.source !== 'login-2of3:sync') return;

      if (data.type === 'idb-record') {
        done({
          ok: true,
          shareBHex: data.shareBHex,
          commitmentHex: data.commitmentHex,
        });
      } else if (data.type === 'idb-not-found') {
        done({ ok: false, reason: `no IDB record for sub=${data.sub?.slice(0, 8)}…` });
      } else {
        done({ ok: false, reason: data.message ?? 'sync error' });
      }
    }

    window.addEventListener('message', handler);

    setTimeout(() => {
      done({ ok: false, reason: 'sync timed out (popup never replied)' });
    }, timeoutMs);
  });
}

void boot();
