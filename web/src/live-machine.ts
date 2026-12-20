import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  type ActionKind,
  executeZeroXlmLandingTestnet,
  fetchLandingReceipt,
  isTestnetEnv,
  parseDecimalToUnits,
  simulateLandingOnChain,
} from "./clearrail";
import type { AppEnv } from "./env";

const SECP256R1_ORDER =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const SECP256R1_HALF_ORDER = SECP256R1_ORDER >> 1n;

const P256_SPKI_PREFIX = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
  0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

const READONLY_SIM_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const DAILY_SPEND_LIMIT_STROOPS = 500_0000000n; // 500 XLM / USDC equivalent cap on demo Smart Account
const BASE_SEPOLIA_DOMAIN = 6;

export type SignerMode = "instant-p256" | "hardware-passkey";

export type LiveStageId =
  | "friendbot"
  | "deploy-smart-account"
  | "acquire-usdc"
  | "fund-smart-account"
  | "bridge-out"
  | "circle-iris"
  | "sepolia-mint";

export type LiveStageStatus = "idle" | "running" | "done" | "error";

export interface LiveStageState {
  id: LiveStageId;
  title: string;
  subtitle: string;
  status: LiveStageStatus;
  detail?: string;
  txHash?: string;
  ledger?: number;
  externalUrl?: string;
}

export interface LiveMachineRunState {
  running: boolean;
  finished: boolean;
  error?: string;
  mode: SignerMode;
  destinationDomain: 0 | 6;
  amountUsdc: string;
  evmRecipient: string;
  sponsorAddress?: string;
  smartAccountAddress?: string;
  passkeyPubHex?: string;
  usdcAssetLabel?: string;
  smartAccountUsdcBalanceStroops?: bigint;
  bridgeOutsBefore?: bigint;
  bridgeOutsAfter?: bigint;
  volumeOutBefore?: bigint;
  volumeOutAfter?: bigint;
  dailySpentStroops?: bigint;
  amountAtomic6?: bigint;
  irisStatus?: string;
  irisEventNonce?: string;
  irisMessageHex?: string;
  irisAttestationHex?: string;
  irisUrl?: string;
  sepoliaMintTxHash?: string;
  sepoliaMintUrl?: string;
  elapsedMs?: number;
  stages: LiveStageState[];
}

export interface PasskeySigner {
  mode: SignerMode;
  publicKey65: Uint8Array;
  publicKeyHex: string;
  signAuthPayload: (payloadHash32: Uint8Array) => Promise<xdr.ScVal>;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", toArrayBuffer(data));
  return new Uint8Array(digest);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string, expectedLen?: number): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]+$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  if (expectedLen !== undefined && out.length !== expectedLen) {
    throw new Error(`Expected ${expectedLen} bytes, got ${out.length}`);
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (const byte of bytes) {
    result = (result << 8n) | BigInt(byte);
  }
  return result;
}

function bigIntToFixedBytes(value: bigint, length: number): Uint8Array {
  if (value < 0n) throw new Error("Expected non-negative bigint");
  const out = new Uint8Array(length);
  let cur = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  if (cur !== 0n) throw new Error(`Value overflows ${length} bytes`);
  return out;
}

function toLowSRaw64(r: bigint, sInput: bigint): Uint8Array {
  let s = sInput;
  if (r <= 0n || r >= SECP256R1_ORDER || s <= 0n || s >= SECP256R1_ORDER) {
    throw new Error("ECDSA secp256r1 signature out of curve range");
  }
  if (s > SECP256R1_HALF_ORDER) {
    s = SECP256R1_ORDER - s;
  }
  const out = new Uint8Array(64);
  out.set(bigIntToFixedBytes(r, 32), 0);
  out.set(bigIntToFixedBytes(s, 32), 32);
  return out;
}

export function normalizeRawP256ToLowS(raw64: Uint8Array): Uint8Array {
  if (raw64.length !== 64) {
    throw new Error(`Expected 64-byte IEEE P1363 P-256 signature, got ${raw64.length}`);
  }
  return toLowSRaw64(bytesToBigInt(raw64.slice(0, 32)), bytesToBigInt(raw64.slice(32, 64)));
}

export function normalizeDerP256ToLowS(derSig: Uint8Array): Uint8Array {
  if (derSig.length < 8 || derSig[0] !== 0x30) {
    throw new Error("Malformed DER ECDSA signature: missing SEQUENCE tag");
  }
  const seqLen = derSig[1] ?? -1;
  if (seqLen + 2 !== derSig.length) {
    throw new Error("Malformed DER ECDSA signature: length mismatch");
  }
  let offset = 2;
  if (derSig[offset] !== 0x02) throw new Error("Malformed DER signature: missing r tag");
  const rLen = derSig[offset + 1] ?? 0;
  offset += 2;
  if (rLen === 0 || offset + rLen >= derSig.length) {
    throw new Error("Malformed DER signature: invalid r length");
  }
  const rBytes = derSig.slice(offset, offset + rLen);
  offset += rLen;

  if (derSig[offset] !== 0x02) throw new Error("Malformed DER signature: missing s tag");
  const sLen = derSig[offset + 1] ?? 0;
  offset += 2;
  if (sLen === 0 || offset + sLen !== derSig.length) {
    throw new Error("Malformed DER signature: invalid s length");
  }
  const sBytes = derSig.slice(offset, offset + sLen);
  return toLowSRaw64(bytesToBigInt(rBytes), bytesToBigInt(sBytes));
}

export function extractP256UncompressedKey65(spkiOrRaw: Uint8Array): Uint8Array {
  if (spkiOrRaw.length === 65) {
    if (spkiOrRaw[0] !== 0x04) {
      throw new Error("Raw secp256r1 public key must begin with 0x04");
    }
    return new Uint8Array(spkiOrRaw);
  }
  if (spkiOrRaw.length === 91) {
    for (let i = 0; i < P256_SPKI_PREFIX.length; i += 1) {
      if (spkiOrRaw[i] !== P256_SPKI_PREFIX[i]) {
        throw new Error("SPKI DER prefix does not match NIST P-256 (secp256r1)");
      }
    }
    const raw = spkiOrRaw.slice(26);
    if (raw[0] !== 0x04) throw new Error("SPKI P-256 key payload must begin with 0x04");
    return raw;
  }
  throw new Error(`Unsupported P-256 key length: ${spkiOrRaw.length} (expected 65 or 91)`);
}

export function evmAddressToBytes32(evmAddr: string): Uint8Array {
  const clean = evmAddr.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(clean)) {
    throw new Error("Destination EVM address must be a valid 0x40-hex address");
  }
  const out = new Uint8Array(32);
  out.set(hexToBytes(clean, 20), 12);
  return out;
}

function buildPasskeySignatureScVal(input: {
  keyId: number;
  authenticatorData: Uint8Array;
  clientDataJson: Uint8Array;
  signature64: Uint8Array;
}): xdr.ScVal {
  // Soroban struct map keys MUST be sorted alphabetically.
  return xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Passkey"),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("authenticator_data"),
        val: xdr.ScVal.scvBytes(input.authenticatorData),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("client_data_json"),
        val: xdr.ScVal.scvBytes(input.clientDataJson),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("key_id"),
        val: nativeToScVal(input.keyId, { type: "u32" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("signature"),
        val: xdr.ScVal.scvBytes(input.signature64),
      }),
    ]),
  ]);
}

export async function createInstantPasskeySigner(): Promise<PasskeySigner> {
  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const rawPub = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", keyPair.publicKey));
  const publicKey65 = extractP256UncompressedKey65(rawPub);
  const rpIdHash = await sha256Bytes(new TextEncoder().encode("clearrail.pages.dev"));

  return {
    mode: "instant-p256",
    publicKey65,
    publicKeyHex: `0x${bytesToHex(publicKey65)}`,
    signAuthPayload: async (payloadHash32: Uint8Array) => {
      const authData = new Uint8Array(37);
      authData.set(rpIdHash, 0);
      authData[32] = 0x05; // UP + UV flags
      authData.set([0x00, 0x00, 0x00, 0x01], 33);

      const clientDataJson = new TextEncoder().encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge: toBase64Url(payloadHash32),
          origin: "https://clearrail.pages.dev",
        }),
      );
      const clientHash = await sha256Bytes(clientDataJson);
      const signedPayload = new Uint8Array(authData.length + clientHash.length);
      signedPayload.set(authData, 0);
      signedPayload.set(clientHash, authData.length);

      const sigRaw = new Uint8Array(
        await globalThis.crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          keyPair.privateKey,
          toArrayBuffer(signedPayload),
        ),
      );
      const signature64 = normalizeRawP256ToLowS(sigRaw);
      return buildPasskeySignatureScVal({
        keyId: 0,
        authenticatorData: authData,
        clientDataJson,
        signature64,
      });
    },
  };
}

export async function createHardwarePasskeySigner(): Promise<PasskeySigner> {
  if (
    typeof window === "undefined" ||
    typeof PublicKeyCredential === "undefined" ||
    !navigator.credentials?.create
  ) {
    throw new Error(
      "Hardware WebAuthn Passkeys are unavailable in this browser. Switch to Instant Passkey (Browser secp256r1).",
    );
  }

  const userId = new Uint8Array(16);
  globalThis.crypto.getRandomValues(userId);
  const challenge = new Uint8Array(32);
  globalThis.crypto.getRandomValues(challenge);

  const created = (await navigator.credentials.create({
    publicKey: {
      rp: { name: "ClearRail Testnet Demo" },
      user: {
        id: toArrayBuffer(userId),
        name: "clearrail-demo@testnet",
        displayName: "ClearRail Demo Passkey",
      },
      challenge: toArrayBuffer(challenge),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], // ES256 (secp256r1)
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred",
      },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;

  if (!created) {
    throw new Error("Passkey registration was cancelled.");
  }

  const attResponse = created.response as AuthenticatorAttestationResponse;
  const spkiBuf =
    typeof attResponse.getPublicKey === "function" ? attResponse.getPublicKey() : null;
  if (!spkiBuf) {
    throw new Error(
      "This authenticator did not expose a raw P-256 public key. Switch to Instant Passkey (Browser secp256r1).",
    );
  }
  const publicKey65 = extractP256UncompressedKey65(new Uint8Array(spkiBuf));
  const rawId = new Uint8Array(created.rawId);

  return {
    mode: "hardware-passkey",
    publicKey65,
    publicKeyHex: `0x${bytesToHex(publicKey65)}`,
    signAuthPayload: async (payloadHash32: Uint8Array) => {
      const assertion = (await navigator.credentials.get({
        publicKey: {
          challenge: toArrayBuffer(payloadHash32),
          allowCredentials: [{ id: toArrayBuffer(rawId), type: "public-key" }],
          userVerification: "preferred",
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;

      if (!assertion) {
        throw new Error("Passkey approval was cancelled.");
      }
      const assertResp = assertion.response as AuthenticatorAssertionResponse;
      const authData = new Uint8Array(assertResp.authenticatorData);
      const clientDataJson = new Uint8Array(assertResp.clientDataJSON);
      const signature64 = normalizeDerP256ToLowS(new Uint8Array(assertResp.signature));
      return buildPasskeySignatureScVal({
        keyId: 0,
        authenticatorData: authData,
        clientDataJson,
        signature64,
      });
    },
  };
}

async function deriveSmartAccount(
  guardianG: string,
  wasmHashHex: string,
  networkPassphrase: string,
): Promise<{ contractAddress: string; saltBytes: Uint8Array }> {
  const enc = new TextEncoder();
  const saltBytes = await sha256Bytes(
    enc.encode(`clearrail:live-demo:v1:${guardianG}:${wasmHashHex.toLowerCase()}`),
  );
  const networkId = await sha256Bytes(enc.encode(networkPassphrase));
  const fromAddress = new xdr.ContractIdPreimageFromAddress({
    address: new Address(guardianG).toScAddress(),
    salt: saltBytes,
  });
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId,
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(fromAddress),
    }),
  );
  const contractHash = await sha256Bytes(preimage.toXDR());
  return {
    contractAddress: StrKey.encodeContract(contractHash),
    saltBytes,
  };
}

function buildSmartAccountConstructorArgs(
  guardianG: string,
  dailySpendLimitStroops: bigint,
  passkeyPub65: Uint8Array,
): xdr.ScVal[] {
  return [
    new Address(guardianG).toScVal(),
    xdr.ScVal.scvBytes(StrKey.decodeEd25519PublicKey(guardianG)),
    nativeToScVal(dailySpendLimitStroops, { type: "i128" }),
    xdr.ScVal.scvBytes(passkeyPub65),
  ];
}

async function simReadContract(
  server: rpc.Server,
  contractId: string,
  networkPassphrase: string,
  method: string,
  args: xdr.ScVal[],
): Promise<unknown> {
  const tx = new TransactionBuilder(new Account(READONLY_SIM_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
    throw new Error(
      `RPC read failed (${method}): ${rpc.Api.isSimulationError(sim) ? sim.error : "no retval"}`,
    );
  }
  return scValToNative(sim.result.retval);
}

async function submitAndConfirm(
  server: rpc.Server,
  tx: ReturnType<TransactionBuilder["build"]>,
  signerKp: Keypair,
  label: string,
): Promise<{ hash: string; ledger: number }> {
  tx.sign(signerKp);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: sendTransaction rejected (${JSON.stringify(sent.errorResult)})`);
  }
  for (let i = 0; i < 35; i += 1) {
    const res = await server.getTransaction(sent.hash);
    if (res.status === "SUCCESS") {
      return { hash: sent.hash, ledger: res.ledger };
    }
    if (res.status === "FAILED") {
      throw new Error(`${label}: transaction ${sent.hash} failed on-chain`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`${label}: confirmation timed out (${sent.hash})`);
}

async function prepareAndAuthorizeSmartAccountTx(input: {
  server: rpc.Server;
  submitterAddress: string;
  smartAccountAddress: string;
  operation: xdr.Operation;
  networkPassphrase: string;
  signer: PasskeySigner;
}): Promise<ReturnType<TransactionBuilder["build"]>> {
  const account = await input.server.getAccount(input.submitterAddress);
  const startSeq = account.sequenceNumber();

  const draftTx = new TransactionBuilder(new Account(input.submitterAddress, startSeq), {
    fee: BASE_FEE,
    networkPassphrase: input.networkPassphrase,
  })
    .addOperation(input.operation)
    .setTimeout(120)
    .build();

  const sim1 = await input.server.simulateTransaction(draftTx);
  if (!rpc.Api.isSimulationSuccess(sim1)) {
    throw new Error(
      `Pass 1 simulation failed: ${rpc.Api.isSimulationError(sim1) ? sim1.error : "unknown error"}`,
    );
  }

  const validUntilLedgerSeq = sim1.latestLedger + 100;
  const rawAuthEntries = sim1.result?.auth ?? [];
  const signedAuthEntries: xdr.SorobanAuthorizationEntry[] = [];

  for (const entry of rawAuthEntries) {
    const cred = entry.credentials;
    const addrCreds =
      cred.type === "sorobanCredentialsAddress"
        ? cred.address
        : cred.type === "sorobanCredentialsAddressV2"
          ? cred.addressV2
          : cred.type === "sorobanCredentialsAddressWithDelegates"
            ? cred.addressWithDelegates.addressCredentials
            : null;

    let isSmartAccountCred = false;
    if (addrCreds) {
      try {
        isSmartAccountCred =
          Address.fromScAddress(addrCreds.address).toString() === input.smartAccountAddress;
      } catch {
        isSmartAccountCred = false;
      }
    }

    if (isSmartAccountCred) {
      const authorized = await authorizeEntry(
        entry,
        async (preimage) => {
          const digest = await sha256Bytes(preimage.toXDR());
          const signatureScVal = await input.signer.signAuthPayload(digest);
          return { signatureScVal };
        },
        validUntilLedgerSeq,
        input.networkPassphrase,
      );
      signedAuthEntries.push(authorized);
    } else {
      signedAuthEntries.push(entry);
    }
  }

  if (input.operation.body.type !== "invokeHostFunction") {
    throw new Error("Smart Account operation must be invokeHostFunction");
  }
  const hostFn = input.operation.body.invokeHostFunctionOp.hostFunction;

  const txWithSignedAuth = new TransactionBuilder(new Account(input.submitterAddress, startSeq), {
    fee: BASE_FEE,
    networkPassphrase: input.networkPassphrase,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: hostFn,
        auth: signedAuthEntries,
      }),
    )
    .setTimeout(120)
    .build();

  const sim2 = await input.server.simulateTransaction(txWithSignedAuth);
  if (!rpc.Api.isSimulationSuccess(sim2)) {
    throw new Error(
      `Pass 2 (__check_auth) simulation failed: ${rpc.Api.isSimulationError(sim2) ? sim2.error : "unknown error"}`,
    );
  }
  return rpc.assembleTransaction(txWithSignedAuth, sim2).build();
}

export function createInitialLiveMachineState(
  mode: SignerMode,
  amountUsdc: string,
  evmRecipient: string,
  destinationDomain: 0 | 6 = 0,
): LiveMachineRunState {
  const destLabel = destinationDomain === 0 ? "Ethereum Sepolia" : "Base Sepolia";
  const stages: LiveStageState[] = [
    {
      id: "friendbot",
      title: "1. Fund Disposable Sponsor (G...)",
      subtitle: "Creates an in-memory Testnet gas sponsor via Friendbot (never saved).",
      status: "idle",
    },
    {
      id: "deploy-smart-account",
      title: "2. Deploy Passkey Smart Account (C...)",
      subtitle: "Deploys real AstroSmartAccount CAP-46 WASM with your secp256r1 key.",
      status: "idle",
    },
    {
      id: "acquire-usdc",
      title: "3. Swap XLM → Real Circle USDC on SDEX",
      subtitle: "Acquires native Testnet USDC live from the Classic orderbook.",
      status: "idle",
    },
    {
      id: "fund-smart-account",
      title: "4. Fund Smart Account via USDC SAC",
      subtitle: "Transfers USDC into your new C... contract and verifies live balance.",
      status: "idle",
    },
    {
      id: "bridge-out",
      title: "5. Passkey Signs ClearRailRouter::bridge_out",
      subtitle: `Verifies secp256r1 WebAuthn inside __check_auth & burns to ${destLabel}.`,
      status: "idle",
    },
    {
      id: "circle-iris",
      title: "6. Circle IRIS V2 Live Attestation",
      subtitle: `Polls Circle Sandbox API until Domain 27 → ${destinationDomain} completes.`,
      status: "idle",
    },
  ];
  if (destinationDomain === 0) {
    stages.push({
      id: "sepolia-mint",
      title: "7. Mint USDC Back on Ethereum Sepolia",
      subtitle: "Calls MessageTransmitterV2.receiveMessage so USDC returns to Sepolia.",
      status: "idle",
    });
  }
  return {
    running: false,
    finished: false,
    mode,
    destinationDomain,
    amountUsdc,
    evmRecipient,
    stages,
  };
}

function toBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" || typeof val === "string") return BigInt(val);
  return 0n;
}

export async function runLiveTestnetMachine(
  env: AppEnv,
  input: {
    mode: SignerMode;
    amountUsdc: string;
    evmRecipient: string;
    destinationDomain?: 0 | 6;
  },
  onUpdate: (state: LiveMachineRunState) => void,
): Promise<LiveMachineRunState> {
  if (!isTestnetEnv(env)) {
    throw new Error("Live Testnet Machine is disabled outside Stellar Testnet.");
  }
  if (!/^(1|2|5)$/.test(input.amountUsdc.trim())) {
    throw new Error("Demo amount must be 1, 2, or 5 USDC.");
  }
  const destDomain: 0 | 6 = input.destinationDomain ?? 0;
  const evmBytes32 = evmAddressToBytes32(input.evmRecipient);
  const wholeUsdc = BigInt(input.amountUsdc.trim());
  const amountStroops = wholeUsdc * 10_000_000n;
  const amountAtomic6 = amountStroops / 10n;

  const startedAt = Date.now();
  const state = createInitialLiveMachineState(
    input.mode,
    input.amountUsdc.trim(),
    input.evmRecipient.trim(),
    destDomain,
  );
  state.running = true;

  const emit = () => {
    onUpdate({
      ...state,
      stages: state.stages.map((s) => ({ ...s })),
    });
  };
  const setStage = (id: LiveStageId, patch: Partial<LiveStageState>) => {
    const idx = state.stages.findIndex((s) => s.id === id);
    const current = state.stages[idx];
    if (idx >= 0 && current) {
      state.stages[idx] = { ...current, ...patch };
    }
    emit();
  };

  let activeStage: LiveStageId = "friendbot";
  const server = new rpc.Server(env.VITE_RPC_URL);

  try {
    // Stage 1: Friendbot disposable sponsor (in-memory only)
    activeStage = "friendbot";
    setStage("friendbot", { status: "running", detail: "Requesting Testnet XLM from Friendbot..." });
    const guardianKp = Keypair.random();
    const guardianG = guardianKp.publicKey();
    const fbRes = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(guardianG)}`);
    if (!fbRes.ok) {
      throw new Error(`Friendbot funding failed (HTTP ${fbRes.status})`);
    }
    state.sponsorAddress = guardianG;
    setStage("friendbot", {
      status: "done",
      detail: `Funded ${guardianG.slice(0, 8)}...${guardianG.slice(-6)}`,
      externalUrl: `https://stellar.expert/explorer/testnet/account/${guardianG}`,
    });

    // Stage 2: Create Passkey signer & deploy AstroSmartAccount (C...)
    activeStage = "deploy-smart-account";
    setStage("deploy-smart-account", {
      status: "running",
      detail:
        input.mode === "hardware-passkey"
          ? "Approve passkey creation on your device..."
          : "Generating real secp256r1 key & deploying C... contract...",
    });
    const signer =
      input.mode === "hardware-passkey"
        ? await createHardwarePasskeySigner()
        : await createInstantPasskeySigner();

    const { contractAddress: smartAddr, saltBytes } = await deriveSmartAccount(
      guardianG,
      env.VITE_SMART_ACCOUNT_WASM_HASH,
      env.VITE_NETWORK_PASSPHRASE,
    );
    const constructorArgs = buildSmartAccountConstructorArgs(
      guardianG,
      DAILY_SPEND_LIMIT_STROOPS,
      signer.publicKey65,
    );
    const gAcc1 = await server.getAccount(guardianG);
    const deployDraft = new TransactionBuilder(gAcc1, {
      fee: BASE_FEE,
      networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
    })
      .addOperation(
        Operation.createCustomContract({
          address: new Address(guardianG),
          wasmHash: hexToBytes(env.VITE_SMART_ACCOUNT_WASM_HASH, 32),
          salt: saltBytes,
          constructorArgs,
        }),
      )
      .setTimeout(120)
      .build();
    const deployPrepared = await server.prepareTransaction(deployDraft);
    const deployTx = await submitAndConfirm(
      server,
      deployPrepared,
      guardianKp,
      "AstroSmartAccount deploy",
    );
    state.smartAccountAddress = smartAddr;
    state.passkeyPubHex = signer.publicKeyHex;
    setStage("deploy-smart-account", {
      status: "done",
      txHash: deployTx.hash,
      ledger: deployTx.ledger,
      detail: `${smartAddr.slice(0, 8)}...${smartAddr.slice(-6)} deployed`,
      externalUrl: `https://lab.stellar.org/r/testnet/contract/${smartAddr}`,
    });

    // Stage 3: Dynamically resolve Circle Testnet USDC SAC & buy exact USDC on Classic SDEX
    activeStage = "acquire-usdc";
    setStage("acquire-usdc", {
      status: "running",
      detail: `Swapping Testnet XLM for ${wholeUsdc.toString()}.00 USDC on SDEX...`,
    });
    const routerCfg = (await simReadContract(
      server,
      env.VITE_CONTRACT_ID,
      env.VITE_NETWORK_PASSPHRASE,
      "get_config",
      [],
    )) as Record<string, unknown>;
    const usdcSacId = String(routerCfg.usdc_token ?? "");
    const usdcName = String(
      await simReadContract(server, usdcSacId, env.VITE_NETWORK_PASSPHRASE, "name", []),
    );
    const [usdcCode, usdcIssuer] = usdcName.split(":");
    if (!usdcCode || !usdcIssuer || !StrKey.isValidEd25519PublicKey(usdcIssuer)) {
      throw new Error(`Unexpected USDC SAC asset metadata: ${usdcName}`);
    }
    const circleUsdc = new Asset(usdcCode, usdcIssuer);
    const sendMaxXlm = String(Number(wholeUsdc) * 40);
    const gAcc2 = await server.getAccount(guardianG);
    const acquireDraft = new TransactionBuilder(gAcc2, {
      fee: BASE_FEE,
      networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
    })
      .addOperation(Operation.changeTrust({ asset: circleUsdc }))
      .addOperation(
        Operation.pathPaymentStrictReceive({
          sendAsset: Asset.native(),
          sendMax: sendMaxXlm,
          destination: guardianG,
          destAsset: circleUsdc,
          destAmount: `${wholeUsdc.toString()}.0000000`,
          path: [],
        }),
      )
      .setTimeout(120)
      .build();
    const acquireTx = await submitAndConfirm(
      server,
      acquireDraft,
      guardianKp,
      "SDEX acquire USDC",
    );
    state.usdcAssetLabel = `${usdcCode}:${usdcIssuer.slice(0, 6)}...${usdcIssuer.slice(-4)}`;
    setStage("acquire-usdc", {
      status: "done",
      txHash: acquireTx.hash,
      ledger: acquireTx.ledger,
      detail: `Bought ${wholeUsdc.toString()}.0000000 ${usdcCode}`,
    });

    // Stage 4: Transfer Circle USDC into Smart Account (C...) via SAC
    activeStage = "fund-smart-account";
    setStage("fund-smart-account", {
      status: "running",
      detail: `Transferring ${wholeUsdc.toString()}.00 USDC into ${smartAddr.slice(0, 8)}...`,
    });
    const gAcc3 = await server.getAccount(guardianG);
    const fundDraft = new TransactionBuilder(gAcc3, {
      fee: BASE_FEE,
      networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: usdcSacId,
          function: "transfer",
          args: [
            new Address(guardianG).toScVal(),
            new Address(smartAddr).toScVal(),
            nativeToScVal(amountStroops, { type: "i128" }),
          ],
        }),
      )
      .setTimeout(120)
      .build();
    const fundPrepared = await server.prepareTransaction(fundDraft);
    const fundTx = await submitAndConfirm(
      server,
      fundPrepared,
      guardianKp,
      "SAC fund Smart Account",
    );
    const sacBal = toBigInt(
      await simReadContract(server, usdcSacId, env.VITE_NETWORK_PASSPHRASE, "balance", [
        new Address(smartAddr).toScVal(),
      ]),
    );
    state.smartAccountUsdcBalanceStroops = sacBal;
    setStage("fund-smart-account", {
      status: "done",
      txHash: fundTx.hash,
      ledger: fundTx.ledger,
      detail: `Verified C... USDC balance: ${(Number(sacBal) / 1e7).toFixed(2)} USDC`,
    });

    // Stage 5: Read ClearRail stats BEFORE, authorize bridge_out via Passkey __check_auth, confirm & read AFTER
    activeStage = "bridge-out";
    setStage("bridge-out", {
      status: "running",
      detail:
        input.mode === "hardware-passkey"
          ? "Approve bridge_out with your fingerprint / security key..."
          : "Signing SorobanAuthorizationEntry with secp256r1 Passkey...",
    });
    const statsBefore = (await simReadContract(
      server,
      env.VITE_CONTRACT_ID,
      env.VITE_NETWORK_PASSPHRASE,
      "get_stats",
      [],
    )) as Record<string, unknown>;
    state.bridgeOutsBefore = toBigInt(statsBefore.total_bridge_outs);
    state.volumeOutBefore = toBigInt(statsBefore.total_volume_out);

    const bridgeOutOp = Operation.invokeContractFunction({
      contract: env.VITE_CONTRACT_ID,
      function: "bridge_out",
      args: [
        new Address(smartAddr).toScVal(),
        nativeToScVal(amountStroops, { type: "i128" }),
        nativeToScVal(destDomain, { type: "u32" }),
        xdr.ScVal.scvBytes(evmBytes32),
        xdr.ScVal.scvBytes(new Uint8Array(32)),
        nativeToScVal(100_000n, { type: "i128" }),
        nativeToScVal(1000, { type: "u32" }),
        xdr.ScVal.scvBytes(new Uint8Array(0)),
      ],
    });
    const bridgeOutPrepared = await prepareAndAuthorizeSmartAccountTx({
      server,
      submitterAddress: guardianG,
      smartAccountAddress: smartAddr,
      operation: bridgeOutOp,
      networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
      signer,
    });
    const bridgeOutTx = await submitAndConfirm(
      server,
      bridgeOutPrepared,
      guardianKp,
      "Passkey ClearRailRouter::bridge_out",
    );

    const dayUtc = BigInt(Math.floor(Date.now() / 86_400_000));
    const [statsAfter, spentAfter] = await Promise.all([
      simReadContract(
        server,
        env.VITE_CONTRACT_ID,
        env.VITE_NETWORK_PASSPHRASE,
        "get_stats",
        [],
      ) as Promise<Record<string, unknown>>,
      simReadContract(
        server,
        smartAddr,
        env.VITE_NETWORK_PASSPHRASE,
        "get_daily_spent",
        [nativeToScVal(dayUtc, { type: "u64" })],
      ),
    ]);
    state.bridgeOutsAfter = toBigInt(statsAfter.total_bridge_outs);
    state.volumeOutAfter = toBigInt(statsAfter.total_volume_out);
    state.dailySpentStroops = toBigInt(spentAfter);
    state.amountAtomic6 = amountAtomic6;

    setStage("bridge-out", {
      status: "done",
      txHash: bridgeOutTx.hash,
      ledger: bridgeOutTx.ledger,
      detail: `Burned ${amountStroops.toString()} (7-dec) → ${amountAtomic6.toString()} (6-dec)`,
    });

    // Stage 6: Live poll Circle IRIS V2 Sandbox (Domain 27 -> 6)
    activeStage = "circle-iris";
    const irisUrl = `${env.VITE_IRIS_API_URL}/27?transactionHash=${encodeURIComponent(bridgeOutTx.hash)}`;
    state.irisUrl = irisUrl;
    setStage("circle-iris", {
      status: "running",
      detail: "Waiting for Circle IRIS V2 attestation...",
      externalUrl: irisUrl,
    });

    const deadline = Date.now() + 50_000;
    let finalIrisStatus = "pending_confirmations";
    while (Date.now() < deadline) {
      try {
        const res = await fetch(irisUrl);
        if (res.ok) {
          const json = (await res.json()) as {
            messages?: Array<{
              status?: string;
              eventNonce?: string;
              message?: string;
              attestation?: string;
            }>;
          };
          const first = json.messages?.[0];
          if (first?.status) {
            finalIrisStatus = first.status;
            state.irisStatus = first.status;
            if (first.eventNonce) state.irisEventNonce = first.eventNonce;
            if (first.message) state.irisMessageHex = first.message;
            if (first.attestation) state.irisAttestationHex = first.attestation;
            if (first.status === "complete") {
              break;
            }
            setStage("circle-iris", {
              status: "running",
              detail: `Circle IRIS status: ${first.status}...`,
              externalUrl: irisUrl,
            });
          }
        } else if (res.status === 404) {
          finalIrisStatus = "NOT_FOUND_YET";
          state.irisStatus = finalIrisStatus;
          setStage("circle-iris", {
            status: "running",
            detail: "Indexing Stellar burn on Circle IRIS...",
            externalUrl: irisUrl,
          });
        }
      } catch {
        // Retry on transient Sandbox fetch issues
      }
      await new Promise((r) => setTimeout(r, 2500));
    }

    const destLabel = destDomain === 0 ? "Ethereum Sepolia" : "Base Sepolia";
    setStage("circle-iris", {
      status: "done",
      detail:
        finalIrisStatus === "complete"
          ? `Attestation complete — ready to mint on ${destLabel}`
          : `Live IRIS status: ${finalIrisStatus} (open link to inspect)`,
      externalUrl: irisUrl,
    });

    // Stage 7: Auto-mint back onto Ethereum Sepolia (self-replenishing loop)
    if (destDomain === 0) {
      activeStage = "sepolia-mint";
      if (finalIrisStatus === "complete" && state.irisMessageHex && state.irisAttestationHex) {
        setStage("sepolia-mint", {
          status: "running",
          detail: "Calling MessageTransmitterV2.receiveMessage on Ethereum Sepolia...",
        });
        try {
          const rxRes = await fetch("/api/demo-receive-sepolia", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              messageHex: state.irisMessageHex,
              attestationHex: state.irisAttestationHex,
            }),
          });
          const rxJson = (await rxRes.json()) as {
            ok?: boolean;
            mintTxHash?: string;
            explorerUrl?: string;
            error?: string;
          };
          if (rxRes.ok && rxJson.ok && rxJson.mintTxHash) {
            state.sepoliaMintTxHash = rxJson.mintTxHash;
            state.sepoliaMintUrl = rxJson.explorerUrl;
            setStage("sepolia-mint", {
              status: "done",
              detail: `Minted ${wholeUsdc.toString()}.00 USDC back on Ethereum Sepolia`,
              externalUrl: rxJson.explorerUrl,
            });
          } else {
            setStage("sepolia-mint", {
              status: "error",
              detail: rxJson.error ?? `Sepolia mint endpoint HTTP ${rxRes.status}`,
              externalUrl: irisUrl,
            });
          }
        } catch (rxErr) {
          setStage("sepolia-mint", {
            status: "error",
            detail: rxErr instanceof Error ? rxErr.message : "Sepolia mint failed",
            externalUrl: irisUrl,
          });
        }
      } else {
        setStage("sepolia-mint", {
          status: "idle",
          detail: "Attestation still pending — open Raw IRIS JSON link above to finish minting.",
          externalUrl: irisUrl,
        });
      }
    }

    state.running = false;
    state.finished = true;
    state.elapsedMs = Date.now() - startedAt;
    emit();
    return state;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Live Testnet execution failed";
    state.error = msg;
    state.running = false;
    state.elapsedMs = Date.now() - startedAt;
    setStage(activeStage, { status: "error", detail: msg });
    return state;
  }
}

// -----------------------------------------------------------------------------
// Live Demo Wallets Status (Zero Secrets in Browser)
// -----------------------------------------------------------------------------

export interface DemoWalletsStatus {
  ok: boolean;
  hasInboundSigner: boolean;
  sepolia: {
    address: string;
    eth: string;
    usdc: string;
    explorerUrl: string;
  };
  stellarPrimary: {
    address: string;
    xlm: string;
    usdc: string;
    hasUsdcTrustline: boolean;
    explorerUrl: string;
  };
  stellarSecondary: {
    address: string;
    xlm: string;
    usdc: string;
    hasUsdcTrustline: boolean;
    explorerUrl: string;
  };
}

export async function fetchDemoWalletsStatus(): Promise<DemoWalletsStatus | null> {
  try {
    const res = await fetch("/api/demo-wallets", { cache: "no-store" });
    if (!res.ok) return null;
    const data = (await res.json()) as DemoWalletsStatus;
    return data.ok ? data : null;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Live Inbound Machine (IDA: Ethereum Sepolia Domain 0 -> Stellar Domain 27)
// -----------------------------------------------------------------------------

export type InboundPresetMode =
  | "vault-deposit"
  | "split-failsafe"
  | "direct-classic"
  | "direct-smart";

export type InboundStageId = "compute-hook" | "sepolia-burn" | "circle-iris" | "stellar-settle";

export interface InboundStageState {
  id: InboundStageId;
  title: string;
  subtitle: string;
  status: LiveStageStatus;
  detail?: string;
  txHash?: string;
  externalUrl?: string;
}

export interface LiveInboundRunState {
  running: boolean;
  finished: boolean;
  error?: string;
  amountUsdc: string;
  mode: InboundPresetMode;
  hookCommitmentHex?: string;
  burnTxHash?: string;
  burnExplorerUrl?: string;
  irisStatus?: string;
  irisEventNonce?: string;
  irisUrl?: string;
  landingTxHash?: string;
  landingVia?: string;
  landingsBefore?: bigint;
  landingsAfter?: bigint;
  claimableBefore?: bigint;
  claimableAfter?: bigint;
  receiptNetStroops?: bigint;
  receiptFeeStroops?: bigint;
  receiptFallbackUsed?: boolean;
  elapsedMs?: number;
  stages: InboundStageState[];
}

export function createInitialInboundState(
  amountUsdc = "0.10",
  mode: InboundPresetMode = "split-failsafe",
): LiveInboundRunState {
  return {
    running: false,
    finished: false,
    amountUsdc,
    mode,
    stages: [
      {
        id: "compute-hook",
        title: "1. Compute 36-Byte CRV1 Commitment",
        subtitle: "Simulates landing rules on Stellar Testnet & snapshots live stats.",
        status: "idle",
      },
      {
        id: "sepolia-burn",
        title: "2. Burn Real USDC on Ethereum Sepolia",
        subtitle: "Server-side Pages API invokes TokenMessengerV2.depositForBurnWithHook.",
        status: "idle",
      },
      {
        id: "circle-iris",
        title: "3. Circle IRIS V2 Fast Transfer Attestation",
        subtitle: "Polls Circle Sandbox API for Domain 0 → 27 proof (12–30s typical).",
        status: "idle",
      },
      {
        id: "stellar-settle",
        title: "4. Zero-XLM execute_landing on Stellar",
        subtitle: "Disposable Friendbot relayer settles atomically & verifies receipt.",
        status: "idle",
      },
    ],
  };
}

export async function runLiveInboundMachine(
  env: AppEnv,
  input: {
    amountUsdc: "0.10" | "0.25" | "0.50";
    mode: InboundPresetMode;
    smartAccountAddress?: string;
  },
  onUpdate: (state: LiveInboundRunState) => void,
): Promise<LiveInboundRunState> {
  if (!isTestnetEnv(env)) {
    throw new Error("Live Inbound Machine is disabled outside Stellar Testnet.");
  }

  const amountAtomic6 = parseDecimalToUnits(input.amountUsdc, 6);
  if (amountAtomic6 !== 100_000n && amountAtomic6 !== 250_000n && amountAtomic6 !== 500_000n) {
    throw new Error("Demo inbound amount must be 0.10, 0.25, or 0.50 USDC.");
  }

  let action: ActionKind = "Direct";
  let recipient = env.VITE_SIM_SOURCE;
  let splitTreasury = env.VITE_DEMO_SECONDARY_RECIPIENT;
  let splitPrimaryBps = 8000;
  let vaultAddress = env.VITE_DEMO_VAULT_ID;
  if (input.mode === "vault-deposit") {
    action = "VaultDeposit";
  } else if (input.mode === "split-failsafe") {
    action = "Split";
  } else if (input.mode === "direct-smart" && input.smartAccountAddress) {
    action = "Direct";
    recipient = input.smartAccountAddress;
  }

  const memoId = BigInt(Math.floor(Date.now() / 1000));
  const startedAt = Date.now();
  const state = createInitialInboundState(input.amountUsdc, input.mode);
  state.running = true;

  const emit = () => {
    onUpdate({
      ...state,
      stages: state.stages.map((s) => ({ ...s })),
    });
  };
  const setStage = (id: InboundStageId, patch: Partial<InboundStageState>) => {
    const idx = state.stages.findIndex((s) => s.id === id);
    const cur = state.stages[idx];
    if (idx >= 0 && cur) {
      state.stages[idx] = { ...cur, ...patch };
    }
    emit();
  };

  let activeStage: InboundStageId = "compute-hook";
  const server = new rpc.Server(env.VITE_RPC_URL);

  try {
    // Stage 1: Simulate landing on-chain & snapshot stats before
    activeStage = "compute-hook";
    setStage("compute-hook", {
      status: "running",
      detail: "Computing CRV1 commitment & reading router state...",
    });

    const [simPreview, statsBefore, claimableBefore] = await Promise.all([
      simulateLandingOnChain(env, {
        grossAmountUsdc: input.amountUsdc,
        requestedRelayerFeeUsdc: "0",
        maxRelayerFeeUsdc: "0.01",
        recipient,
        action,
        splitTreasury,
        splitPrimaryBps,
        vaultAddress,
        memoId,
      }),
      simReadContract(server, env.VITE_CONTRACT_ID, env.VITE_NETWORK_PASSPHRASE, "get_stats", []) as Promise<
        Record<string, unknown>
      >,
      simReadContract(server, env.VITE_CONTRACT_ID, env.VITE_NETWORK_PASSPHRASE, "get_claimable_total", []),
    ]);

    state.hookCommitmentHex = simPreview.hookCommitmentHex;
    state.landingsBefore = toBigInt(statsBefore.total_landings);
    state.claimableBefore = toBigInt(claimableBefore);

    setStage("compute-hook", {
      status: "done",
      detail: `CRV1 ${simPreview.hookCommitmentHex.slice(0, 18)}...`,
    });

    // Stage 2: Server-side real Sepolia burn
    activeStage = "sepolia-burn";
    setStage("sepolia-burn", {
      status: "running",
      detail: `Burning $${input.amountUsdc} USDC on Ethereum Sepolia...`,
    });
    const burnRes = await fetch("/api/demo-inbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        amountAtomic6: amountAtomic6.toString(),
        hookCommitmentHex: simPreview.hookCommitmentHex,
      }),
    });
    const burnJson = (await burnRes.json()) as {
      ok?: boolean;
      burnTxHash?: string;
      explorerUrl?: string;
      error?: string;
    };
    if (!burnRes.ok || !burnJson.ok || !burnJson.burnTxHash) {
      throw new Error(burnJson.error ?? `Sepolia burn API returned HTTP ${burnRes.status}`);
    }
    state.burnTxHash = burnJson.burnTxHash;
    state.burnExplorerUrl = burnJson.explorerUrl;
    setStage("sepolia-burn", {
      status: "done",
      txHash: burnJson.burnTxHash,
      detail: `Sepolia burn broadcasted ($${input.amountUsdc} USDC)`,
      externalUrl: burnJson.explorerUrl,
    });

    // Stage 3: Live Circle IRIS V2 poll (Domain 0 -> 27)
    activeStage = "circle-iris";
    const irisUrl = `${env.VITE_IRIS_API_URL}/0?transactionHash=${encodeURIComponent(burnJson.burnTxHash.toLowerCase())}`;
    state.irisUrl = irisUrl;
    setStage("circle-iris", {
      status: "running",
      detail: "Waiting for Circle Fast Transfer attestation (12–30s)...",
      externalUrl: irisUrl,
    });

    let messageHex = "";
    let attestationHex = "";
    let eventNonce = "";
    const deadline = Date.now() + 75_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(irisUrl);
        if (res.ok) {
          const json = (await res.json()) as {
            messages?: Array<{
              status?: string;
              message?: string;
              attestation?: string;
              eventNonce?: string;
            }>;
          };
          const first = json.messages?.[0];
          if (first?.status) {
            state.irisStatus = first.status;
            if (first.eventNonce) eventNonce = first.eventNonce;
            if (first.status === "complete" && first.message && first.attestation) {
              messageHex = first.message;
              attestationHex = first.attestation;
              state.irisEventNonce = first.eventNonce;
              break;
            }
            setStage("circle-iris", {
              status: "running",
              detail: `Circle IRIS status: ${first.status}...`,
              externalUrl: irisUrl,
            });
          }
        } else if (res.status === 404) {
          state.irisStatus = "NOT_FOUND_YET";
          setStage("circle-iris", {
            status: "running",
            detail: "Indexing Sepolia burn on Circle IRIS...",
            externalUrl: irisUrl,
          });
        }
      } catch {
        // retry transient poll error
      }
      await new Promise((r) => setTimeout(r, 2500));
    }

    if (!messageHex || !attestationHex) {
      throw new Error(
        `Circle IRIS attestation still pending after 75s. Check status manually at ${irisUrl}`,
      );
    }

    setStage("circle-iris", {
      status: "done",
      detail: "Circle IRIS V2 attestation complete",
      externalUrl: irisUrl,
    });

    // Stage 4: Zero-XLM relayer executes ClearRailRouter.execute_landing on Stellar Testnet
    activeStage = "stellar-settle";
    setStage("stellar-settle", {
      status: "running",
      detail: "Disposable Friendbot relayer settling execute_landing on Stellar...",
    });

    const settled = await executeZeroXlmLandingTestnet(env, {
      messageHex,
      attestationHex,
      requestedFeeUsdc: "0",
      hook: {
        recipient,
        action,
        splitTreasury,
        splitPrimaryBps,
        vaultAddress,
        maxRelayerFee: parseDecimalToUnits("0.01", 7),
        memoId,
      },
    });
    state.landingTxHash = settled.hash;
    state.landingVia = settled.via;

    const [statsAfter, claimableAfter, receipt] = await Promise.all([
      simReadContract(server, env.VITE_CONTRACT_ID, env.VITE_NETWORK_PASSPHRASE, "get_stats", []) as Promise<
        Record<string, unknown>
      >,
      simReadContract(server, env.VITE_CONTRACT_ID, env.VITE_NETWORK_PASSPHRASE, "get_claimable_total", []),
      eventNonce ? fetchLandingReceipt(env, 0, eventNonce) : Promise.resolve(null),
    ]);

    state.landingsAfter = toBigInt(statsAfter.total_landings);
    state.claimableAfter = toBigInt(claimableAfter);
    if (receipt) {
      state.receiptNetStroops = receipt.netAmount;
      state.receiptFeeStroops = receipt.relayerFee;
      state.receiptFallbackUsed = receipt.fallbackUsed;
    }

    setStage("stellar-settle", {
      status: "done",
      txHash: settled.hash,
      detail: receipt?.fallbackUsed
        ? "Settled atomically — missing-trustline leg escrowed to ClaimableCredit!"
        : "Settled atomically on Stellar Testnet (0 XLM paid by recipient)",
      externalUrl: `https://stellar.expert/explorer/testnet/tx/${settled.hash}`,
    });

    state.running = false;
    state.finished = true;
    state.elapsedMs = Date.now() - startedAt;
    emit();
    return state;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Inbound live run failed";
    state.error = msg;
    state.running = false;
    state.elapsedMs = Date.now() - startedAt;
    setStage(activeStage, { status: "error", detail: msg });
    return state;
  }
}
