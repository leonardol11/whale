// One-time setup: mint a session key and authorize it for CLOB trading.
//
// This is the ONLY place your deposit wallet's private key is used. It is read
// from the environment, used to sign one authorization, and never written to
// disk. The bot afterwards runs on the session key alone, which can place orders
// but CANNOT withdraw funds and can be revoked at any time.
//
// Usage:
//   POLYMARKET_PRIVATE_KEY=0x... POLYMARKET_DEPOSIT_WALLET=0x... bun scripts/authorize-session-key.js

const need = name => {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}.`);
    process.exit(1);
  }
  return value;
};

const ownerKey = need("POLYMARKET_PRIVATE_KEY");
const wallet = need("POLYMARKET_DEPOSIT_WALLET");
if (!/^0x[0-9a-fA-F]{64}$/.test(ownerKey)) {
  console.error("POLYMARKET_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key.");
  process.exit(1);
}
if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) {
  console.error("POLYMARKET_DEPOSIT_WALLET must be a 0x-prefixed address.");
  process.exit(1);
}

const SDK = "@polymarket/client";
let sdk, viemAccounts;
try {
  sdk = await import(/* @vite-ignore */ SDK);
  viemAccounts = await import("viem/accounts");
} catch (error) {
  console.error("Install the SDK first:  bun add @polymarket/client");
  process.exit(1);
}

const { generatePrivateKey, privateKeyToAccount } = viemAccounts;
const sessionKeyPrivateKey = generatePrivateKey();
const { address: sessionKeyAddress } = privateKeyToAccount(sessionKeyPrivateKey);

const signerFor = async key => {
  if (sdk.privateKey) return sdk.privateKey(key);
  const viemAdapter = await import(/* @vite-ignore */ `${SDK}/viem`);
  return viemAdapter.privateKey(key);
};

const owner = await sdk.createSecureClient({
  signer: await signerFor(ownerKey),
  wallet,
  ...(process.env.POLYMARKET_BUILDER_API_KEY && sdk.builderApiKey
    ? {
        apiKey: sdk.builderApiKey({
          key: process.env.POLYMARKET_BUILDER_API_KEY,
          secret: process.env.POLYMARKET_BUILDER_SECRET,
          passphrase: process.env.POLYMARKET_BUILDER_PASSPHRASE,
        }),
      }
    : {}),
});

const scope = sdk.SessionKeyKnownScope?.CLOB ?? "CLOB";
await owner.authorizeSessionKey({ address: sessionKeyAddress, scopes: [scope] });

console.log(`
Session key authorized for CLOB trading (expires in 180 days).

  address : ${sessionKeyAddress}
  wallet  : ${wallet}

Add this to your environment — it is shown once and not stored anywhere:

  export POLYMARKET_SESSION_KEY=${sessionKeyPrivateKey}
  export POLYMARKET_DEPOSIT_WALLET=${wallet}

This key can place orders but cannot withdraw funds. Revoke it from your
Polymarket account settings if it is ever exposed. Do not reuse
POLYMARKET_PRIVATE_KEY for the bot; it is not needed again.
`);
