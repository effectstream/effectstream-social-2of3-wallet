---
slug: effectstream-social-2of3-wallets
title: "EffectStream Social 2of3 Wallets: One Google Login, Three Chains, No Custody"
authors: [effectstream]
tags: [wallets, social-login, shamir, cardano, midnight, evm, open-source]
---

Self-custodial wallets force users into a choice between two bad defaults: write down a 12-word mnemonic and hope you never lose it, or hand your keys to a custodian and stop being self-custodial. EffectStream Social 2of3 Wallets is a third path. Sign in with Google, save a recovery code once, and you have a single wallet that derives real addresses on EVM, Cardano, and Midnight — fully client-side, no server holds your keys, no mnemonic in the hot path.

<!-- truncate -->

The full source is at [`github.com/effectstream/effectstream-social-2of3-wallet`](https://github.com/effectstream/effectstream-social-2of3-wallet). The wallet runs at [`login-2of3-wallet.pages.dev`](https://login-2of3-wallet.pages.dev/) and the cross-origin demo dApp at [`login-2of3-dapp.pages.dev`](https://login-2of3-dapp.pages.dev/).

## The mechanism, in one paragraph

We generate one 256-bit master entropy and split it with **Shamir Secret Sharing** into three shares with threshold two. Any two of the three reconstruct the entropy; one share alone reveals nothing. Each share lives in a different place: Share A in your Google Drive's per-app private folder, Share B in this browser's IndexedDB, Share C is the offline recovery code shown to you once at provisioning. From the reconstructed entropy we deterministically derive a real wallet on each supported chain — never split per-chain, never re-hashed into something custom. A SHA-256 commitment on the entropy is persisted alongside the shares so any reconstruction is verified — wrong or corrupt shares fail loudly instead of silently producing a wrong secret.

| Share | Where it lives | Failure mode it survives |
|---|---|---|
| **A** — Google factor | Drive AppData folder (per Google account, per OAuth client) | Lost device |
| **B** — Browser factor | IndexedDB at the wallet origin | Lost Google account |
| **C** — Recovery factor | Offline, in the user's hands | Lost device *and* Google account |

The product is the wallet that pops out of this design: open it at the standalone URL to provision, or embed it as an iframe inside any dApp to sign in across the EffectStream ecosystem.

## Three chains, one entropy

Per-chain derivation is deterministic. The same entropy always produces the same addresses, and the per-chain logic uses the canonical derivation primitives — no custom key schedules, no surprises for wallet importers.

| Chain | Library | Path / scheme | Address example |
|---|---|---|---|
| **EVM** | `@scure/bip32` + `viem` | BIP-44 `m/44'/60'/0'/0/0` | `0x3307…3815d` |
| **Cardano** | Lucid Evolution | Icarus / CIP-1852 | `addr_test1qpwtv…2fgtq` (Preprod) |
| **Midnight** | `@midnight-ntwrk/wallet-sdk-hd` + `ledger-v8` | Bech32m over Zswap (shielded), NightExternal (unshielded), Dust roles | `mn_addr_testnet1…`, `mn_shield-addr_testnet1…`, `mn_dust_testnet1…` |

For Cardano specifically we use the Icarus path — the BIP-39 entropy goes through `Bip32PrivateKey.from_bip39_entropy` directly, not through a PBKDF2 BIP-39 seed first. That's what the Cardano standard does, and it's what mainstream Cardano wallets (Eternl, Nami, Yoroi) use, so an entropy provisioned here imports cleanly into them.

For Midnight we use the official `wallet-sdk-hd` package and the `ledger-v8` WASM bundle to produce real bech32m shielded/unshielded/dust addresses — not a stub or a placeholder. The same entropy that produces an EVM `0x…` address produces a `mn_shield-addr_testnet1…` on Midnight, completely deterministically.

```typescript
// src/chains/midnight.ts — real Midnight derivation, no shortcuts
import { HDWallet, Roles } from "@midnight-ntwrk/wallet-sdk-hd";
import * as ledger from "@midnight-ntwrk/ledger-v8";
import {
  ShieldedAddress, ShieldedCoinPublicKey, ShieldedEncryptionPublicKey,
  UnshieldedAddress, DustAddress, MidnightBech32m,
} from "@midnight-ntwrk/wallet-sdk-address-format";

const seedResult = HDWallet.fromSeed(entropy);
const hd = (seedResult as { hdWallet: HDWallet }).hdWallet;

// Unshielded (Night)
const unshieldedSeed = hd.selectAccount(0).selectRole(Roles.NightExternal).deriveKeyAt(0);
const vk = ledger.signatureVerifyingKey(toHex(unshieldedSeed.key));
const unshieldedAddr = new UnshieldedAddress(Buffer.from(ledger.addressFromKey(vk), "hex"));
const bech = MidnightBech32m.encode("testnet", unshieldedAddr).toString();
```

## Setup, top to bottom

The stack is intentionally boring. Vite + TypeScript, vanilla DOM (no React in the wallet itself), and a Cloudflare Pages deployment. No backend — the entire wallet ships as static files.

```sh
git clone https://github.com/effectstream/effectstream-social-2of3-wallet
cd effectstream-social-2of3-wallet
npm install
cp .env.example .env
# fill in VITE_GOOGLE_CLIENT_ID with a Web OAuth client from
# https://console.cloud.google.com/apis/credentials
# Enable the Google Drive API on the same project.
npm run dev   # http://localhost:9000
```

The build produces three static entry points from one Vite project:

```sh
dist/
├── index.html           # standalone wallet (the user's home)
├── embed/index.html     # iframe-targeted UI for dApps to mount
└── sync-helper/index.html  # top-level popup used to bypass storage partitioning
```

Deployment to Cloudflare Pages is two commands:

```sh
npx wrangler login                # one-time
npm run deploy:wallet             # builds + pushes to the configured Pages project
```

A few load-bearing build details worth surfacing because they tripped us up and won't trip you up if you start from this repo:

- **`commonjsOptions.strictRequires: true`** — `@harmoniclabs/cbor` (a Lucid Evolution transitive dep) has a circular CommonJS init that breaks at production minification with `Class extends value undefined`. The `strictRequires: true` setting wraps every CJS module in a lazy proxy, preserving init order.
- **`vite-plugin-wasm` + `vite-plugin-top-level-await`** for Midnight's `ledger-v8` WASM bundle.
- **`vite-plugin-node-polyfills`** for `Buffer` / `process` / `global` references in Lucid Evolution's older CJS deps.
- **`public/_headers`** sets `Content-Security-Policy: frame-ancestors 'self'` on `/` (the standalone refuses to be framed) and `frame-ancestors *` on `/embed/*` so any dApp can embed it.

## Embedding in your dApp

The embed iframe is what makes this a *wallet*, not just a key-derivation toy. A dApp at any origin mounts it as a floating popup pinned to the corner and exchanges a tiny `postMessage` RPC. The dApp sees only addresses and signatures; private keys never leave the wallet origin.

```html
<iframe
  src="https://login-2of3-wallet.pages.dev/embed/"
  allow="publickey-credentials-create; publickey-credentials-get;
         identity-credentials-get; storage-access"
></iframe>

<script>
const WALLET_ORIGIN = "https://login-2of3-wallet.pages.dev";

window.addEventListener("message", (e) => {
  if (e.origin !== WALLET_ORIGIN) return;
  if (e.data?.source !== "login-2of3:wallet") return;
  if (e.data.type === "authenticated") {
    console.log("connected", e.data.payload.addresses);
  }
});

function send(type, payload) {
  document.querySelector("iframe").contentWindow.postMessage(
    { source: "login-2of3:dapp", version: 1, type, payload,
      requestId: crypto.randomUUID() },
    WALLET_ORIGIN,
  );
}
</script>
```

The RPC surface is intentionally small:

| Outgoing (dApp → wallet)   | Reply (wallet → dApp)                                   |
|----------------------------|----------------------------------------------------------|
| `ping`                     | `pong { phase }`                                         |
| `getAddresses`             | `addresses { evm, cardano, midnight }`                  |
| `signMessage { chain, message }` | `signed { chain, signature, address }`           |
| `disconnect`               | `disconnected`                                           |

The reference Demo App ([`fake-dapp/index.html`](https://github.com/effectstream/effectstream-social-2of3-wallet/blob/main/fake-dapp/index.html), live at [`login-2of3-dapp.pages.dev`](https://login-2of3-dapp.pages.dev/)) is a single static HTML file that drives the full RPC — useful as a copy-paste starting point.

### The cross-origin honest moment

Chrome's third-party storage partitioning means an iframe at the wallet origin embedded inside `dapp.example.com` has a *different* IndexedDB than the same wallet origin opened top-level. We discovered this the hard way (the embed saw a different Share B than the standalone). The fix is the **sync-helper popup**: at click time, the embed opens `wallet-origin/sync-helper/?sub=…` as a *top-level* browsing context. The popup reads the unpartitioned IDB, posts the data back via `window.opener.postMessage`, and closes. Every browser allows top-level windows to bypass partitioning by definition — they aren't partition keys. One brief popup flash; no Origin Trial tokens, no Related Website Sets, no platform-specific opt-in. It works in Chrome, Safari, and Firefox today.

## How the blockchain works here

This wallet is not a blockchain. It's a *self-custodial key system* that produces valid keys for three blockchains. That distinction matters: the wallet has no opinion about which chain you transact on, what RPCs you talk to, or whose proofs you produce. It hands your application a real `0x…`, a real `addr_test1…`, and a real `mn_shield-addr_testnet1…`, and gets out of the way.

What blockchains give us in this design:

- **A neutral notion of identity.** The reconstructed entropy is the user's identity across chains. Whether they're proving stake on Cardano, sending shielded payments on Midnight, or signing a permit on an EVM chain, the same root entropy authorises all of it. No identity provider in the middle, no platform that can deplatform them.
- **Real cryptographic accountability.** Every signature this wallet produces is verifiable by anyone with the corresponding public key. The user owns the private key — even Google, which holds *one* of three shares, cannot sign anything without recovering the entropy first. And recovering the entropy from Drive alone is impossible without Share B *or* Share C.
- **Recovery without identity providers.** Share C is the user's offline backup. If Google deletes their account, if Drive purges the file, if the dApp goes away, the user can take Share C and Share B (or just Share C and any device that still has the Drive file) to reconstruct the entropy. The chain doesn't care which path got them back — it only sees a valid signature.

This is the version of blockchain UX we like: invisible when it should be (signing in feels like signing in), present when it should be (the user provably owns their keys), and never asking the user to memorise a 24-word phrase for routine use.

## How EffectStream fits in

[`@effectstream/wallets`](https://www.npmjs.com/package/@effectstream/wallets) already handles multi-chain wallet *interaction* — connection, transaction signing, the [auto-sign](./auto-sign.md) flow that delegates non-financial signatures to a session key so games don't trigger a pop-up on every move. What was missing was the *zeroth* step: getting a user from "I clicked Sign in with Google" to "I have keys on three chains" without a mnemonic.

This is that zeroth step. The 2of3 wallet sits below the EffectStream stack:

```
┌─────────────────────────────────────────┐
│   game / dApp (e.g. midnight.fun)       │
└──────────────────┬──────────────────────┘
                   │ @effectstream/wallets
                   │ (auto-sign, multi-chain RPC, tx signing)
┌──────────────────▼──────────────────────┐
│   EffectStream Social 2of3 Wallets      │
│   (this project — key system + embed)   │
└──────────────────┬──────────────────────┘
                   │ derived per-chain keys
       ┌───────────┼───────────┐
       ▼           ▼           ▼
     EVM       Cardano     Midnight
```

The wallet ships keys; `@effectstream/wallets` uses them. A game on Midnight gets:

1. The user clicks **Connect EffectStream wallet** on the dApp.
2. The 2of3 wallet popup opens, reconstructs the user's entropy from Drive + browser, and posts the Midnight address back.
3. `@effectstream/wallets` takes that address, runs the [auto-sign](./auto-sign.md) delegation handshake, and from that point on the game signs moves silently.

End-to-end the user touched: one Google sign-in, one Drive consent click, one delegation approval. No mnemonic, no seed phrase backup screen, no "store these 24 words now or you lose your wallet forever" prompt during onboarding. Recovery code C is something they can write down later, or save as a file in iCloud / a USB stick / a password manager — it's *not* on the critical path of getting started.

## Extending it

The repo is open source. A few extension points stand out:

### Adding a chain

`src/chains/` contains three small modules — one per chain — that all expose the same shape:

```typescript
export async function deriveX(entropy: Uint8Array): Promise<XWallet> { ... }
```

To add a new chain, drop a new file in there, derive whatever's idiomatic for that chain (BIP-44, Sapling, Mina, whatever), and wire it into `src/wallet-core.ts:deriveAll()` and the UI cards in `index.html`. The Shamir / Drive / postMessage layers don't care.

### Swapping the cloud share storage

`src/google-drive.ts` is ~140 lines of straightforward REST calls against `https://www.googleapis.com/drive/v3` (list / multipart upload / download / delete). Replace it with iCloud Drive via CloudKit, Dropbox via their API, an S3 bucket the user owns — anything that exposes "store this opaque blob keyed by a user identifier" works. The Shamir layer doesn't know what the storage backend is.

### Hardening for production

The current implementation is a tech demo (the source on screen, the address fields readable, the absence of any session-key abstraction make that obvious). For a real product the next pieces are:

- **Aggressive CSP on the wallet origin** — no inline scripts beyond the Google Identity Services tag, no third-party analytics, ideally a service-worker integrity check on the JS bundles. The wallet origin is the critical trust target; XSS there is game-over.
- **A session-key layer** on top of reconstructed entropy so subsequent dApp interactions don't re-touch Drive. `@effectstream/wallets` already does this for the signing side; we'd plug the 2of3 entropy in as the source of the session-key derivation.
- **Polynomial-eval-at-new-x** for Share B so cross-dApp first-visits don't require typing Share C. Briefly: after Share A + Share C reconstruct the entropy, evaluate the Shamir polynomial at a fresh `x` to derive a new Share B' that's consistent with the same secret. Store B' in that dApp's partition IDB. Subsequent visits to that dApp run silently.

All three are well-scoped PRs we'd happily review.

### Forking and brand

The repo is MIT-friendly in spirit (license header to be added before mainstream use). The brand-coupled bits — the EffectStream logo gradient, the "EffectStream Social" name, the deployed Pages URLs — are localised to two HTML files and a `.env`. Replace those and you have your own social-login wallet for your own ecosystem; the cryptographic core ships unmodified.

## What this unlocks

A user installs nothing. They click "Connect EffectStream wallet" in a game. A small wallet panel appears, asks them to sign in with Google, runs in the background, returns three chain addresses. They play. When they want to move funds, the dApp asks for an explicit signature; everything else is silent. If they switch devices, they sign in with Google on the new device — Share A is in Drive, Share C is the recovery code they saved when they first onboarded, and they're back in.

That's the blockchain UX we keep saying we want. The 2of3 wallet is one specific, deployable answer to "how do we get there." It's open source, it works in production today, and it composes cleanly with the rest of the EffectStream stack.

Try it at [`login-2of3-wallet.pages.dev`](https://login-2of3-wallet.pages.dev/), fork it from [`github.com/effectstream/effectstream-social-2of3-wallet`](https://github.com/effectstream/effectstream-social-2of3-wallet), and tell us what you'd build on top.
