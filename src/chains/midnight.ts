// Midnight derivation from the reconstructed entropy.
//
// Pipeline (per the canonical docs-snippets/addresses.no-net.ts):
//   1. HDWallet.fromSeed(entropy) — Midnight's HD scheme over the 32-byte entropy
//   2. selectAccount(0).selectRole(Roles.X).deriveKeyAt(0) → per-role 32-byte seed
//   3. Per-role transforms via @midnight-ntwrk/ledger-v8 (WASM):
//        - NightExternal seed (hex) → signatureVerifyingKey → addressFromKey → UnshieldedAddress
//        - Zswap seed             → ZswapSecretKeys.fromSeed → coinPublicKey + encryptionPublicKey → ShieldedAddress
//        - Dust seed              → DustSecretKey.fromSeed → publicKey (bigint) → DustAddress
//   4. MidnightBech32m.encode(networkId, address).toString() → mn_addr_testnet_... etc.

import { Buffer } from 'buffer';
import { HDWallet, Roles } from '@midnight-ntwrk/wallet-sdk-hd';
import * as ledger from '@midnight-ntwrk/ledger-v8';
import {
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
  UnshieldedAddress,
  DustAddress,
  MidnightBech32m,
} from '@midnight-ntwrk/wallet-sdk-address-format';
import { toHex } from '../encoding';

// NetworkId is `string | typeof mainnet` in the package but only the constant is exported,
// not the type. For testnet we just pass a plain string.
const NETWORK = 'testnet';

export interface MidnightWallet {
  network: string;
  unshielded: {
    path: string;
    seedHex: string;
    address: string; // mn_addr_testnet_...
  };
  shielded: {
    path: string;
    seedHex: string;
    coinPublicKeyHex: string;
    encryptionPublicKeyHex: string;
    address: string; // mn_shield-addr_testnet_...
  };
  dust: {
    path: string;
    seedHex: string;
    address: string; // mn_dust_addr or similar
  };
}

function deriveRoleSeed(hd: HDWallet, role: typeof Roles[keyof typeof Roles]): Uint8Array {
  const result = hd.selectAccount(0).selectRole(role).deriveKeyAt(0);
  if (result.type !== 'keyDerived') {
    throw new Error(`Midnight derivation out-of-bounds for role ${role}`);
  }
  return result.key;
}

export async function deriveMidnight(entropy: Uint8Array): Promise<MidnightWallet> {
  const seedResult = HDWallet.fromSeed(entropy);
  if (seedResult.type !== 'seedOk') {
    throw new Error(
      'Midnight HDWallet.fromSeed failed: ' + JSON.stringify(seedResult.error),
    );
  }
  const hd = seedResult.hdWallet;

  // ── Unshielded (NightExternal) ────────────────────────────────────────
  const unshieldedSeed = deriveRoleSeed(hd, Roles.NightExternal);
  const unshieldedHex = toHex(unshieldedSeed);
  const vk = ledger.signatureVerifyingKey(unshieldedHex);
  const unshieldedAddr = new UnshieldedAddress(
    Buffer.from(ledger.addressFromKey(vk), 'hex'),
  );
  const unshieldedBech = MidnightBech32m.encode(NETWORK, unshieldedAddr).toString();

  // ── Shielded (Zswap) ──────────────────────────────────────────────────
  const zswapSeed = deriveRoleSeed(hd, Roles.Zswap);
  const zswapKeys = ledger.ZswapSecretKeys.fromSeed(zswapSeed);
  const shieldedAddr = new ShieldedAddress(
    new ShieldedCoinPublicKey(Buffer.from(zswapKeys.coinPublicKey, 'hex')),
    new ShieldedEncryptionPublicKey(Buffer.from(zswapKeys.encryptionPublicKey, 'hex')),
  );
  const shieldedBech = MidnightBech32m.encode(NETWORK, shieldedAddr).toString();
  const coinPubHex = zswapKeys.coinPublicKey;
  const encPubHex = zswapKeys.encryptionPublicKey;
  zswapKeys.clear();

  // ── Dust ──────────────────────────────────────────────────────────────
  const dustSeed = deriveRoleSeed(hd, Roles.Dust);
  const dustSk = ledger.DustSecretKey.fromSeed(dustSeed);
  const dustAddr = new DustAddress(dustSk.publicKey);
  const dustBech = MidnightBech32m.encode(NETWORK, dustAddr).toString();

  hd.clear();

  return {
    network: NETWORK,
    unshielded: {
      path: "m/44'/2400'/0'/0/0  (NightExternal)",
      seedHex: unshieldedHex,
      address: unshieldedBech,
    },
    shielded: {
      path: "m/44'/2400'/0'/3/0  (Zswap)",
      seedHex: toHex(zswapSeed),
      coinPublicKeyHex: coinPubHex,
      encryptionPublicKeyHex: encPubHex,
      address: shieldedBech,
    },
    dust: {
      path: "m/44'/2400'/0'/2/0  (Dust)",
      seedHex: toHex(dustSeed),
      address: dustBech,
    },
  };
}
