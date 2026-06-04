// Cardano (Icarus / CIP-1852) derivation from the reconstructed entropy.
// We use Lucid Evolution's walletFromSeed, which internally:
//   1. mnemonicToEntropy(seed)              ← we round-trip our entropy through BIP-39 words
//   2. CML.Bip32PrivateKey.from_bip39_entropy(entropy, password=∅)
//   3. derives m/1852'/1815'/account'/{0|2}/0 → payment / stake
//   4. assembles a Base address from payment + stake credentials
// End result is identical to calling Bip32PrivateKey.from_bip39_entropy directly with our
// 32-byte entropy — Lucid Evolution just expects the words on the way in.

import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english';
import { walletFromSeed } from '@lucid-evolution/wallet';

export interface CardanoWallet {
  network: 'Preprod';
  paymentPath: string;
  stakePath: string;
  address: string; // addr_test1...
  rewardAddress: string | null;
  paymentKeyBech32: string;
  stakeKeyBech32: string | null;
}

const PAYMENT_PATH = "m/1852'/1815'/0'/0/0";
const STAKE_PATH = "m/1852'/1815'/0'/2/0";

export async function deriveCardano(entropy: Uint8Array): Promise<CardanoWallet> {
  const mnemonic = entropyToMnemonic(entropy, english);
  const w = walletFromSeed(mnemonic, {
    addressType: 'Base',
    accountIndex: 0,
    network: 'Preprod',
  });

  return {
    network: 'Preprod',
    paymentPath: PAYMENT_PATH,
    stakePath: STAKE_PATH,
    address: w.address,
    rewardAddress: w.rewardAddress,
    paymentKeyBech32: w.paymentKey,
    stakeKeyBech32: w.stakeKey,
  };
}
