# login-2of3 — Social-Login Wallet (Tech Demo)

A 2-of-3 Shamir Secret Sharing wallet for EVM + Cardano + Midnight, deployed as a
wallet-hub at a fixed origin and consumed by third-party dApps via a cross-origin
iframe + `postMessage` protocol.

## Live deployments

| What | URL |
|---|---|
| Wallet (standalone) | <https://login-2of3-wallet.pages.dev/> |
| Wallet (embed) | <https://login-2of3-wallet.pages.dev/embed/> |
| fake-dapp demo | <https://login-2of3-dapp.pages.dev/> |

> **Before testing the live URLs**, the wallet origin `https://login-2of3-wallet.pages.dev`
> must be added to "Authorized JavaScript origins" in the Google Cloud Console for
> the OAuth client referenced by `VITE_GOOGLE_CLIENT_ID`. Without it, sign-in/Drive
> requests will be rejected by Google with `origin not authorized`.

## What's where

One 256-bit master entropy → Shamir split into three shares:

- **Share A — Google factor**: stored in your Google Drive AppData folder (private,
  invisible in the Drive UI, scoped to our OAuth client). Fetched on demand via the
  Drive REST API.
- **Share B — device factor**: in IndexedDB at the wallet origin
  (`login-2of3-wallet.pages.dev`). The wallet-hub model is what makes this work
  across dApps — same IndexedDB regardless of which dApp embeds the iframe.
- **Share C — recovery code**: shown once at provisioning; saved offline by the
  user (paper, password manager, etc).

Any 2 of {A, B, C} reconstruct the entropy. From it we deterministically derive:

- **EVM** — BIP-44 `m/44'/60'/0'/0/0` via `@scure/bip32` + viem
- **Cardano** — Icarus / CIP-1852 via Lucid Evolution (`addr_test1…` Preprod)
- **Midnight** — `@midnight-ntwrk/wallet-sdk-hd` over Zswap / NightExternal / Dust
  roles (`mn_addr_testnet…` / `mn_shield-addr_testnet…` / `mn_dust_testnet…`)

## Layout

```
login-2of3/
├── index.html              standalone wallet UI at /
├── embed/index.html        iframe-targeted UI at /embed/
├── public/_headers         Cloudflare CSP rules (frame-ancestors per route)
├── src/
│   ├── main.ts             standalone entry
│   ├── ui.ts               standalone DOM bindings
│   ├── embed.ts            iframe DOM + postMessage RPC
│   ├── wallet-core.ts      pure logic shared by standalone + embed
│   ├── google.ts           GIS sign-in + Drive OAuth token client
│   ├── google-drive.ts     Drive REST: upload/download/delete Share A
│   ├── storage.ts          IndexedDB (sub-namespaced)
│   ├── reconstruct.ts      combine shares + verify SHA-256 commitment
│   ├── sss.ts              Shamir split/combine wrappers
│   ├── encoding.ts         hex helpers
│   ├── state.ts            in-memory app state
│   └── chains/{evm,cardano,midnight}.ts
└── fake-dapp/
    └── index.html          static demo consumer (vanilla HTML + JS)
```

## Local development

```sh
npm install
cp .env.example .env
# edit .env: set VITE_GOOGLE_CLIENT_ID
npm run dev                  # wallet at http://localhost:9000
```

To exercise the cross-origin embed locally, serve fake-dapp from a different port:

```sh
python3 -m http.server 9001 --directory fake-dapp
# fake-dapp at http://localhost:9001 → embeds the wallet at http://localhost:9000
```

The Vite dev server port is pinned to 9000 because that's the only origin
authorized in the dev OAuth client. If you change it, also update Google Cloud
Console.

## Deployment (Cloudflare Pages)

Two Pages projects, both deployable via `wrangler`:

```sh
npx wrangler login                            # one-time
npm run deploy:wallet                         # builds + pushes wallet
npm run deploy:dapp                           # pushes fake-dapp
npm run deploy                                # both
```

`wrangler` uses your account's existing OAuth token. The deploy scripts call:

```
wrangler pages deploy dist     --project-name=login-2of3-wallet --branch=main
wrangler pages deploy fake-dapp --project-name=login-2of3-dapp  --branch=main
```

`public/_headers` configures the per-route CSP:

| Path | `Content-Security-Policy: frame-ancestors` |
|---|---|
| `/` | `'self'` (standalone refuses to be framed) |
| `/embed/*` | `*` (embed allows any origin) |

## postMessage protocol (dApp ↔ wallet)

The wallet's `/embed/` route is the public RPC surface. Messages exchange via
`window.postMessage` over the iframe boundary. Every message has the shape:

```ts
{
  source: 'login-2of3:dapp' | 'login-2of3:wallet',
  version: 1,
  type: string,
  payload?: object,
  requestId?: string,
}
```

The dApp side pins `walletOrigin` and uses it as the `targetOrigin` argument to
`postMessage`. The wallet side pins the parent origin on the first inbound
message and rejects subsequent origin changes.

### dApp → wallet

| `type` | `payload` | Reply |
|---|---|---|
| `ping` | — | `pong` |
| `getAddresses` | — | `addresses` ({evm, cardano, midnight}) or `not-ready` |
| `signMessage` | `{ chain: 'evm', message: string }` | `signed` ({chain, message, signature, address}) or `sign-error` |
| `disconnect` | — | `disconnected` |

### wallet → dApp (unsolicited)

| `type` | `payload` | When |
|---|---|---|
| `ready` | `{ version }` | embed has finished loading |
| `authenticated` | `{ sub, email, addresses }` | reconstruction succeeded |
| `disconnected` | — | user clicked disconnect inside the embed |
| `error` | `{ message }` | something went wrong outside a request lifecycle |

A minimum dApp integration looks like:

```html
<iframe src="https://login-2of3-wallet.pages.dev/embed/"
        allow="publickey-credentials-create; publickey-credentials-get"></iframe>
<script>
  const WALLET_ORIGIN = 'https://login-2of3-wallet.pages.dev';
  const iframe = document.querySelector('iframe');

  window.addEventListener('message', e => {
    if (e.origin !== WALLET_ORIGIN) return;
    if (e.data?.source !== 'login-2of3:wallet') return;
    if (e.data.type === 'authenticated') {
      console.log('Connected:', e.data.payload);
    }
  });

  function send(type, payload) {
    iframe.contentWindow.postMessage(
      { source: 'login-2of3:dapp', version: 1, type, payload, requestId: crypto.randomUUID() },
      WALLET_ORIGIN,
    );
  }
</script>
```

Full reference implementation: [fake-dapp/index.html](fake-dapp/index.html).

## Google OAuth client setup

One client ID is used in both dev and prod. In Google Cloud Console under
**APIs & Services → Credentials → OAuth 2.0 Client IDs**:

- **Authorized JavaScript origins** must include both:
  - `http://localhost:9000` (dev)
  - `https://login-2of3-wallet.pages.dev` (prod)
- Enable the **Google Drive API** under the project (used for the AppData
  scope).
- On the OAuth consent screen, the scope `https://www.googleapis.com/auth/drive.appdata`
  must be listed. For an "Internal" or "Testing" consent screen this is automatic;
  for "External" you'll need verification before broad use.

## Demo script (manual acceptance)

These map to the project's design properties and should all pass in production
once OAuth origins are configured:

1. **Provision** at <https://login-2of3-wallet.pages.dev/> — sign in with Google,
   click "Generate new wallet". Shares populate, commitment verifies, recovery
   code Share C appears for you to copy.
2. **A + B**: clear the field for C. Reconstruction still verifies (uses A + B).
3. **A + C**: clear field B, paste the recovery code. Reconstructs.
4. **B + C**: click "Clear A" (drops the Drive factor in-memory). B + C reconstruct.
5. **Single share**: clear two — badge shows `need 2 of 3 (have 1)`.
6. **Cross-dApp portability**: open <https://login-2of3-dapp.pages.dev/>, click
   Connect with wallet → the iframe loads, embed sees IndexedDB Share B from your
   prior provisioning + fetches Share A from Drive → master entropy reconstructs
   → wallet posts `authenticated` to the dApp with all three chains' addresses.
7. **Cross-device recovery**: in a fresh browser profile, visit the dApp →
   embed sees no Share B → prompts for recovery code → A (from Drive) + C
   reconstructs.
8. **Wrong share**: paste a corrupted recovery code → `✗ mismatch` (commitment
   catches it).
9. **EVM sign**: in fake-dapp, click "Sign message" → wallet returns ECDSA
   signature deterministic for the reconstructed entropy.

## Trust model & limitations

- **The wallet origin is the critical target.** XSS at
  `login-2of3-wallet.pages.dev` is game-over: an attacker can read IndexedDB
  shares and trigger Drive reads. Use aggressive CSP, no inline scripts, no
  third-party JS beyond GIS itself.
- **Google sees Share A.** AppData files are encrypted at rest by Google but
  not by us. This is a deliberate trade — the alternative (passkey PRF) gave
  zero-trust to Google at the cost of platform fragmentation (Apple ↔ Google
  vault gap, no iOS Safari PRF, localhost passkeys not synced).
- **Share C must not also be in Google's ecosystem.** If you back up your
  recovery code to Drive/Gmail, Google holds 2 of 3 and can unilaterally
  reconstruct. Save Share C offline.
- **Only EVM message signing is wired** through the postMessage protocol so far.
  Cardano + Midnight transaction signing requires building real transaction
  structures; both libraries are loaded but not exposed via RPC yet.
- **Demo, not a product.** No transaction broadcasting, no balance queries,
  no recovery-code rotation, no key-zeroization (JS memory can't really be
  cleared), no per-session "access key" (every operation re-derives from
  entropy in memory).

## Out of scope (vs. the original spec)

UX polish, mobile responsive design, multi-account, multi-wallet, transaction
broadcasting, RPC calls, server-side ID-token verification (no backend),
BIP-39 word-encoding for shares (hex is fine here).
