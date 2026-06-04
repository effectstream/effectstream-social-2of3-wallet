// Sync-helper popup. Single responsibility: read the wallet origin's
// UNPARTITIONED IndexedDB (because this window is top-level at the wallet
// origin, no partition key applies) and post it back to the opener iframe.
//
// We intentionally do NOT do the Drive fetch here. The iframe handles Drive
// itself — it has the cached GIS token + already-loaded SDK. Trying to do
// Drive here means a fresh JS realm without those, plus a popup-from-popup
// chain that browsers sometimes block.
//
// URL: /sync-helper/?sub=<google sub>

import { getRecord } from './storage';

const SOURCE = 'login-2of3:sync';
const TARGET_ORIGIN = window.location.origin;

function setStatus(msg: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = msg;
}

function postReply(msg: Record<string, unknown>): void {
  if (!window.opener) return;
  window.opener.postMessage({ source: SOURCE, ...msg }, TARGET_ORIGIN);
}

async function main(): Promise<void> {
  if (!window.opener) {
    setStatus('This page must be opened from the wallet iframe.');
    return;
  }

  const url = new URL(window.location.href);
  const sub = url.searchParams.get('sub');
  if (!sub) {
    postReply({ type: 'error', message: 'no sub provided' });
    closeSoon();
    return;
  }

  try {
    setStatus('Reading unpartitioned IndexedDB…');
    const rec = await getRecord(sub);
    if (rec) {
      setStatus('Record found — sending to opener.');
      postReply({
        type: 'idb-record',
        sub,
        shareBHex: rec.shareBHex,
        commitmentHex: rec.commitmentHex,
      });
    } else {
      setStatus(`No record for sub=${sub.slice(0, 8)}…`);
      postReply({ type: 'idb-not-found', sub });
    }
  } catch (err) {
    setStatus(`error: ${(err as Error).message}`);
    postReply({ type: 'error', message: (err as Error).message });
  }
  closeSoon();
}

function closeSoon(ms = 250): void {
  setTimeout(() => {
    try {
      window.close();
    } catch {
      /* some browsers won't auto-close popups they didn't open */
    }
  }, ms);
}

void main();
