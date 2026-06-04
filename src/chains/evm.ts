// EVM derivation from the reconstructed entropy.
// Path: BIP-39(entropy) → mnemonic → BIP-39 seed (PBKDF2) → BIP-32 → m/44'/60'/0'/0/0 → secp256k1.

import { entropyToMnemonic, mnemonicToSeedSync } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english';
import { HDKey } from '@scure/bip32';
import { privateKeyToAccount } from 'viem/accounts';
import { toHex } from '../encoding';

export interface EvmWallet {
  derivationPath: string;
  mnemonic: string;
  address: `0x${string}`;
  publicKey: `0x${string}`;
  privateKey: `0x${string}`;
  signedTestMessage: {
    message: string;
    signature: `0x${string}`;
  };
}

const PATH = "m/44'/60'/0'/0/0";

export async function deriveEvm(entropy: Uint8Array): Promise<EvmWallet> {
  const mnemonic = entropyToMnemonic(entropy, english);
  const seed = mnemonicToSeedSync(mnemonic);
  const root = HDKey.fromMasterSeed(seed);
  const child = root.derive(PATH);
  if (!child.privateKey) throw new Error('failed to derive EVM private key');
  if (!child.publicKey) throw new Error('failed to derive EVM public key');

  const privKeyHex = `0x${toHex(child.privateKey)}` as `0x${string}`;
  const account = privateKeyToAccount(privKeyHex);

  const message = 'login-2of3 test sign — proves the key works';
  const signature = await account.signMessage({ message });

  return {
    derivationPath: PATH,
    mnemonic,
    address: account.address,
    publicKey: `0x${toHex(child.publicKey)}` as `0x${string}`,
    privateKey: privKeyHex,
    signedTestMessage: { message, signature },
  };
}
