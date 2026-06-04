// DOM bindings for the standalone wallet UI. Wires sections, listens for share
// inputs, and re-runs reconstruction whenever any share changes.
//
// Share A storage backend = Google Drive AppData folder (was: passkey PRF wrap).

import { state, storageKey, resetState } from './state';
import { toHex, fromHex } from './encoding';
import { generateEntropy, splitEntropy, commitEntropy } from './sss';
import { tryReconstruct } from './reconstruct';
import {
  getRecord,
  mergeRecord,
  clearAll,
  setShareB,
  clearShareB,
} from './storage';
import {
  initGoogleSignIn,
  awaitSignIn,
  signOut,
  requestDriveAccessToken,
  clearDriveToken,
} from './google';
import {
  uploadShareA,
  downloadShareA,
  deleteShareAFile,
} from './google-drive';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english';
import { deriveEvm } from './chains/evm';
import { deriveCardano } from './chains/cardano';
import { deriveMidnight } from './chains/midnight';

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`element #${id} not found`);
  return el as T;
}

function setStatus(id: string, msg: string, tone: 'info' | 'good' | 'bad' = 'info'): void {
  const el = $(id);
  el.textContent = msg;
  el.style.color =
    tone === 'good' ? 'var(--good)' : tone === 'bad' ? 'var(--bad)' : 'var(--muted)';
}

function setInput(id: string, value: string): void {
  ($(id) as HTMLInputElement | HTMLTextAreaElement).value = value;
}

function getInput(id: string): string {
  return ($(id) as HTMLInputElement | HTMLTextAreaElement).value;
}

// ── Master key panel ────────────────────────────────────────────────────
async function refreshMasterPanel(): Promise<void> {
  const result = await tryReconstruct();
  const badge = $('verify-badge');
  const used = $('used-shares');

  if (!result.ok && result.verification === 'no-commitment' && !result.entropy) {
    setInput('master-hex', '');
    setInput('master-mnemonic', '');
    badge.textContent = result.reason ?? 'need 2 of 3';
    badge.className = 'badge unknown';
    used.textContent = 'none';
    setChainsEnabled(false);
    return;
  }

  if (state.entropy) {
    setInput('master-hex', toHex(state.entropy));
    setInput('master-mnemonic', entropyToMnemonic(state.entropy, english));
  } else {
    setInput('master-hex', '');
    setInput('master-mnemonic', '');
  }

  used.textContent = state.usedShares?.join(' + ') ?? 'none';

  if (state.verification === 'verified') {
    badge.textContent = '✓ verified';
    badge.className = 'badge good';
    setChainsEnabled(true);
  } else if (state.verification === 'mismatch') {
    badge.textContent = '✗ mismatch — wrong/corrupt share';
    badge.className = 'badge bad';
    setChainsEnabled(false);
  } else if (state.verification === 'no-commitment' && state.entropy) {
    badge.textContent = '? reconstructed (no commitment to check)';
    badge.className = 'badge unknown';
    setChainsEnabled(true);
  } else {
    badge.textContent = result.reason ?? 'need 2 of 3';
    badge.className = 'badge unknown';
    setChainsEnabled(false);
  }
}

function setChainsEnabled(on: boolean): void {
  ($('btn-evm') as HTMLButtonElement).disabled = !on;
  ($('btn-cardano') as HTMLButtonElement).disabled = !on;
  ($('btn-midnight') as HTMLButtonElement).disabled = !on;
}

// ── Share field bindings ────────────────────────────────────────────────
function readShareFromField(id: 'share-a' | 'share-b' | 'share-c'): Uint8Array | undefined {
  const v = getInput(id).trim();
  if (!v) return undefined;
  try {
    return fromHex(v);
  } catch {
    return undefined;
  }
}

function bindShareInputs(): void {
  ($('share-b') as HTMLInputElement).addEventListener('input', async () => {
    state.shareB = readShareFromField('share-b');
    await refreshMasterPanel();
  });
  ($('share-c') as HTMLInputElement).addEventListener('input', async () => {
    state.shareC = readShareFromField('share-c');
    await refreshMasterPanel();
  });
}

// ── Google + Drive + Share A ────────────────────────────────────────────
async function setupGoogle(): Promise<void> {
  try {
    await initGoogleSignIn($('gsi-button'));
  } catch (err) {
    setStatus('status-a', (err as Error).message, 'bad');
  }

  void (async function loop() {
    for (;;) {
      const id = await awaitSignIn();
      state.sub = id.sub;
      state.email = id.email;
      await loadStoredShareB();
      await refreshMasterPanel();
      await onSignedInUpdateLanding();
    }
  })();
}

// ── Landing flow ────────────────────────────────────────────────────────
function showLandingStep(which: 'signin' | 'fresh' | 'returning' | 'none'): void {
  for (const name of ['signin', 'fresh', 'returning'] as const) {
    const el = document.getElementById(`landing-${name}`);
    if (el) el.hidden = which !== name;
  }
  const landing = document.getElementById('landing');
  const working = document.getElementById('working-view');
  if (landing) landing.hidden = which === 'none';
  if (working) working.hidden = which !== 'none';
}

async function onSignedInUpdateLanding(): Promise<void> {
  if (!state.sub) return;
  // Decide fresh vs returning based on whether this Google account has a
  // commitment locally OR a Drive file. Cheapest check first: IDB.
  const rec = await getRecord(storageKey());
  const hasLocal = !!rec?.commitmentHex && !!rec?.shareBHex;

  const emailLine = `Signed in as ${state.email ?? state.sub}.`;
  const freshEmail = document.getElementById('landing-email-fresh');
  if (freshEmail) freshEmail.textContent = emailLine;
  const returningEmail = document.getElementById('landing-email-returning');
  if (returningEmail) returningEmail.textContent = emailLine;

  showLandingStep(hasLocal ? 'returning' : 'fresh');
}

async function leaveLandingToWorking(): Promise<void> {
  showLandingStep('none');
  setStatus(
    'status-a',
    state.sub ? `Signed in as ${state.email ?? state.sub}.` : 'Not signed in.',
    'info',
  );
}

async function onLandingNew(): Promise<void> {
  await leaveLandingToWorking();
  await handleProvision();
}
async function onLandingRestore(): Promise<void> {
  await leaveLandingToWorking();
  await handleGetShareA();
}
async function onLandingReconnect(): Promise<void> {
  await leaveLandingToWorking();
  // Same flow as Restore, but the local IDB already has Share B so it'll
  // reconstruct automatically after Share A loads.
  await handleGetShareA();
}
async function onLandingClear(): Promise<void> {
  if (!confirm('Clear local Share B and delete the Drive AppData file? This cannot be undone.')) return;
  await handleReset();
  showLandingStep(state.sub ? 'fresh' : 'signin');
}

async function loadStoredShareB(): Promise<void> {
  const rec = await getRecord(storageKey());
  if (rec?.shareBHex) {
    setInput('share-b', rec.shareBHex);
    state.shareB = fromHex(rec.shareBHex);
  } else {
    setInput('share-b', '');
    state.shareB = undefined;
  }
}

async function handleGetShareA(): Promise<void> {
  if (!state.sub) {
    setStatus('status-a', 'Sign in with Google first.', 'bad');
    return;
  }
  setStatus('status-a', 'Requesting Drive access…', 'info');
  try {
    const token = await requestDriveAccessToken();
    setStatus('status-a', 'Fetching Share A from Drive…', 'info');
    const backup = await downloadShareA(token);
    if (!backup) {
      setStatus(
        'status-a',
        'No Share A file found in this Google account. Run "Generate new wallet" first.',
        'bad',
      );
      return;
    }
    state.shareA = backup.shareA;
    setInput('share-a', toHex(backup.shareA));
    // Persist Drive commitment to local IDB so verification works even if this
    // partition's IDB was wiped or never wrote it.
    if (backup.commitmentHex) {
      await mergeRecord(storageKey(), { commitmentHex: backup.commitmentHex });
    }
    setStatus('status-a', 'Share A loaded from Google Drive.', 'good');
    await refreshMasterPanel();
  } catch (err) {
    setStatus('status-a', `Drive fetch failed: ${(err as Error).message}`, 'bad');
  }
}

function handleClearA(): void {
  state.shareA = undefined;
  setInput('share-a', '');
  setStatus('status-a', 'Share A cleared (Google factor dropped in memory).', 'info');
  void refreshMasterPanel();
}

// ── Provisioning ────────────────────────────────────────────────────────
async function handleProvision(): Promise<void> {
  if (!state.sub) {
    setStatus(
      'status-a',
      'Sign in with Google before provisioning (Share A is stored in your Drive).',
      'bad',
    );
    return;
  }

  setStatus('status-a', 'Requesting Drive access…', 'info');
  let token: string;
  try {
    token = await requestDriveAccessToken();
  } catch (err) {
    setStatus('status-a', `Drive auth failed: ${(err as Error).message}`, 'bad');
    return;
  }

  setStatus('status-a', 'Generating entropy and splitting into 3 shares…', 'info');
  const entropy = generateEntropy();
  const { shareA, shareB, shareC } = await splitEntropy(entropy);
  const commitment = commitEntropy(entropy);

  setStatus('status-a', 'Uploading Share A to Google Drive (appDataFolder)…', 'info');
  try {
    await uploadShareA(token, shareA, toHex(commitment));
  } catch (err) {
    setStatus('status-a', `Drive upload failed: ${(err as Error).message}`, 'bad');
    return;
  }

  await mergeRecord(storageKey(), {
    shareBHex: toHex(shareB),
    commitmentHex: toHex(commitment),
  });

  state.shareA = shareA;
  state.shareB = shareB;
  state.shareC = shareC;

  setInput('share-a', toHex(shareA));
  setInput('share-b', toHex(shareB));
  setInput('share-c', toHex(shareC));

  setStatus(
    'status-a',
    'Provisioned. Share A is in your Google Drive. COPY Share C — it is your only offline recovery factor.',
    'good',
  );

  await refreshMasterPanel();
}

// ── Reset ───────────────────────────────────────────────────────────────
async function handleReset(): Promise<void> {
  // Try to also remove the Drive file (best-effort — needs an active Drive token).
  if (state.sub) {
    try {
      const token = await requestDriveAccessToken();
      await deleteShareAFile(token);
    } catch (err) {
      console.warn('Drive cleanup skipped:', err);
    }
  }
  await clearAll();
  await signOut(state.sub);
  clearDriveToken();
  resetState();
  for (const id of ['share-a', 'share-b', 'share-c', 'master-hex', 'master-mnemonic']) {
    setInput(id, '');
  }
  for (const id of ['out-evm', 'out-cardano', 'out-midnight']) {
    $(id).textContent = '';
  }
  setStatus('status-a', 'Cleared. Sign in again to start over.', 'info');
  await refreshMasterPanel();
}

// ── Save / Clear Share B ────────────────────────────────────────────────
async function handleSaveB(): Promise<void> {
  const v = getInput('share-b').trim();
  if (!v) {
    await clearShareB(storageKey());
    state.shareB = undefined;
    await refreshMasterPanel();
    return;
  }
  let bytes: Uint8Array;
  try {
    bytes = fromHex(v);
  } catch (err) {
    setStatus('status-a', `Share B invalid hex: ${(err as Error).message}`, 'bad');
    return;
  }
  await setShareB(storageKey(), bytes);
  state.shareB = bytes;
  await refreshMasterPanel();
}

function handleClearB(): void {
  setInput('share-b', '');
  state.shareB = undefined;
  void clearShareB(storageKey()).then(() => refreshMasterPanel());
}

// ── Chain creation buttons ──────────────────────────────────────────────
async function handleChain(
  kind: 'evm' | 'cardano' | 'midnight',
  outId: string,
): Promise<void> {
  if (!state.entropy) {
    $(outId).textContent = '(master key not available — reconstruct first)';
    return;
  }
  $(outId).textContent = 'deriving…';
  try {
    let out: Record<string, unknown>;
    if (kind === 'evm') out = (await deriveEvm(state.entropy)) as unknown as Record<string, unknown>;
    else if (kind === 'cardano')
      out = (await deriveCardano(state.entropy)) as unknown as Record<string, unknown>;
    else out = (await deriveMidnight(state.entropy)) as unknown as Record<string, unknown>;
    $(outId).textContent = formatKv(out);
  } catch (err) {
    $(outId).textContent = `error: ${(err as Error).message}\n${(err as Error).stack ?? ''}`;
  }
}

function formatKv(o: unknown, indent = 0): string {
  if (o === null || o === undefined) return String(o);
  if (typeof o !== 'object') return String(o);
  const pad = '  '.repeat(indent);
  const entries = Object.entries(o as Record<string, unknown>);
  return entries
    .map(([k, v]) => {
      if (v && typeof v === 'object') return `${pad}${k}:\n${formatKv(v, indent + 1)}`;
      return `${pad}${k}: ${v}`;
    })
    .join('\n');
}

// ── Boot ────────────────────────────────────────────────────────────────
export async function boot(): Promise<void> {
  bindShareInputs();
  // Working-view controls (revealed after landing action)
  $('btn-provision').addEventListener('click', () => void handleProvision());
  $('btn-reset').addEventListener('click', async () => {
    await handleReset();
    showLandingStep(state.sub ? 'fresh' : 'signin');
  });
  $('btn-prf').addEventListener('click', () => void handleGetShareA());
  $('btn-clear-a').addEventListener('click', handleClearA);
  $('btn-save-b').addEventListener('click', () => void handleSaveB());
  $('btn-clear-b').addEventListener('click', handleClearB);
  $('btn-evm').addEventListener('click', () => void handleChain('evm', 'out-evm'));
  $('btn-cardano').addEventListener('click', () => void handleChain('cardano', 'out-cardano'));
  $('btn-midnight').addEventListener('click', () => void handleChain('midnight', 'out-midnight'));

  // Landing controls
  $('btn-landing-new').addEventListener('click', () => void onLandingNew());
  $('btn-landing-restore').addEventListener('click', () => void onLandingRestore());
  $('btn-landing-reconnect').addEventListener('click', () => void onLandingReconnect());
  $('btn-landing-clear').addEventListener('click', () => void onLandingClear());

  // Start in landing-signin; once Google sign-in fires, we'll route to fresh
  // or returning based on local IDB state for that sub.
  showLandingStep('signin');

  await setupGoogle();
  await loadStoredShareB();
  await refreshMasterPanel();
}
