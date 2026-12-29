import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { AppEnv } from "./env";

export type ActionKind = "Direct" | "Split" | "VaultDeposit";

export const BASE_SEPOLIA_CHAIN_ID = "0x14a34";
export const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const BASE_SEPOLIA_TOKEN_MESSENGER_V2 = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";

export const ETH_SEPOLIA_CHAIN_ID = "0xaa36a7";
export const ETH_SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
export const ETH_SEPOLIA_TOKEN_MESSENGER_V2 = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA";

export type EvmTestnetKey = "base-sepolia" | "eth-sepolia";

const EVM_TESTNET_CONFIGS: Record<
  EvmTestnetKey,
  { chainId: string; domain: number; usdc: string; tokenMessengerV2: string }
> = {
  "base-sepolia": {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    domain: 6,
    usdc: BASE_SEPOLIA_USDC,
    tokenMessengerV2: BASE_SEPOLIA_TOKEN_MESSENGER_V2,
  },
  "eth-sepolia": {
    chainId: ETH_SEPOLIA_CHAIN_ID,
    domain: 0,
    usdc: ETH_SEPOLIA_USDC,
    tokenMessengerV2: ETH_SEPOLIA_TOKEN_MESSENGER_V2,
  },
};

const rpcServerCache = new Map<string, rpc.Server>();

function getRpcServer(rpcUrl: string): rpc.Server {
  let cached = rpcServerCache.get(rpcUrl);
  if (!cached) {
    cached = new rpc.Server(rpcUrl);
    rpcServerCache.set(rpcUrl, cached);
  }
  return cached;
}

export interface RouterConfigView {
  admin: string;
  messageTransmitter: string;
  tokenMessenger: string;
  usdcToken: string;
  localDomain: number;
  maxRelayerFeeBps: number;
  paused: boolean;
}

export interface RouterStatsView {
  totalLandings: bigint;
  totalVolumeIn: bigint;
  totalBridgeOuts: bigint;
  totalVolumeOut: bigint;
  claimableTotal: bigint;
}

export interface LandingHookParams {
  recipient: string;
  action: ActionKind;
  splitTreasury?: string;
  splitPrimaryBps?: number;
  vaultAddress?: string;
  maxRelayerFee: bigint;
  memoId: bigint;
}

export interface LandingPreviewView {
  hookCommitmentHex: string;
  grossAmount: bigint;
  relayerFee: bigint;
  netAmount: bigint;
  splitPayouts: bigint[];
  memoId: bigint;
}

export interface IrisMessageStatus {
  status: string;
  attestation?: string;
  message?: string;
  sourceDomain?: number;
}

interface Eip1193Provider {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
}

export function isTestnetEnv(env: AppEnv): boolean {
  return env.VITE_NETWORK_PASSPHRASE.includes("Test SDF");
}

function toBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" || typeof val === "string") return BigInt(val);
  return 0n;
}

/** Parses a decimal token amount string into exact integer units using BigInt (zero float loss). */
export function parseDecimalToUnits(raw: string, decimals: number): bigint {
  const cleaned = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(cleaned)) {
    throw new Error(`Invalid decimal amount: "${raw}"`);
  }
  const [wholePart = "0", fracPart = ""] = cleaned.split(".");
  if (fracPart.length > decimals) {
    throw new Error(`Amount "${raw}" exceeds ${decimals} decimal places`);
  }
  const paddedFrac = fracPart.padEnd(decimals, "0");
  return BigInt(wholePart) * 10n ** BigInt(decimals) + BigInt(paddedFrac || "0");
}

export function parseUsdcToStroops(raw: string): bigint {
  return parseDecimalToUnits(raw, 7);
}

/** Converts a Soroban C... contract ID into the 0x-prefixed 32-byte hex for EVM CCTP V2. */
export function contractIdToBytes32Hex(contractId: string): `0x${string}` {
  const raw = StrKey.decodeContract(contractId);
  const hex = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
  return `0x${hex}`;
}

/** Derives a Protocol 30 CAP-84 `W...` muxed contract strkey from a `C...` contract ID and 64-bit memo ID. */
export function encodeMuxedContractId(contractId: string, memoId: bigint): string {
  const raw = StrKey.decodeContract(contractId);
  const buf = new Uint8Array(40);
  buf.set(raw, 0);
  new DataView(buf.buffer).setBigUint64(32, memoId, false);
  return StrKey.encodeMuxedContract(buf);
}

function bytesToHex(data: unknown): `0x${string}` {
  if (data instanceof Uint8Array) {
    return `0x${Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return "0x";
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new Error("Invalid hex payload");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function buildHookScVal(params: LandingHookParams): xdr.ScVal {
  let actionVal: xdr.ScVal;
  if (params.action === "Direct") {
    actionVal = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Direct")]);
  } else if (params.action === "Split") {
    const pBps = Math.min(9999, Math.max(1, params.splitPrimaryBps ?? 9500));
    const sBps = 10000 - pBps;
    const secondary = params.splitTreasury || params.recipient;
    const leg1 = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("bps"),
        val: nativeToScVal(pBps, { type: "u32" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("destination"),
        val: new Address(params.recipient).toScVal(),
      }),
    ]);
    const leg2 = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("bps"),
        val: nativeToScVal(sBps, { type: "u32" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("destination"),
        val: new Address(secondary).toScVal(),
      }),
    ]);
    actionVal = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Split"),
      xdr.ScVal.scvVec([leg1, leg2]),
    ]);
  } else {
    const vault = params.vaultAddress || params.recipient;
    actionVal = xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("VaultDeposit"),
      new Address(vault).toScVal(),
    ]);
  }

  // Soroban struct fields sorted alphabetically: action, max_relayer_fee, memo_id, recipient
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("action"), val: actionVal }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("max_relayer_fee"),
      val: nativeToScVal(params.maxRelayerFee, { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("memo_id"),
      val: nativeToScVal(params.memoId, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("recipient"),
      val: new Address(params.recipient).toScVal(),
    }),
  ]);
}

async function simulateContractRead(
  env: AppEnv,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<unknown> {
  const server = getRpcServer(env.VITE_RPC_URL);
  const contract = new Contract(contractId);
  const dummyAccount = new Account(env.VITE_SIM_SOURCE, "0");

  const tx = new TransactionBuilder(dummyAccount, {
    fee: BASE_FEE,
    networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result?.retval) {
    throw new Error(rpc.Api.isSimulationError(sim) ? sim.error : "Simulation failed");
  }
  return scValToNative(sim.result.retval);
}

async function simulateRead(env: AppEnv, method: string, args: xdr.ScVal[]): Promise<unknown> {
  return simulateContractRead(env, env.VITE_CONTRACT_ID, method, args);
}

async function simulateRawError(
  env: AppEnv,
  op: xdr.Operation,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const server = getRpcServer(env.VITE_RPC_URL);
  const dummyAccount = new Account(env.VITE_SIM_SOURCE, "0");
  const tx = new TransactionBuilder(dummyAccount, {
    fee: BASE_FEE,
    networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationSuccess(sim) && sim.result?.retval) {
    return { ok: true, value: scValToNative(sim.result.retval) };
  }
  return {
    ok: false,
    error: rpc.Api.isSimulationError(sim) ? sim.error : "Simulation returned no result",
  };
}

export async function fetchRouterConfig(env: AppEnv): Promise<RouterConfigView> {
  const raw = (await simulateRead(env, "get_config", [])) as Record<string, unknown>;
  return {
    admin: String(raw.admin ?? ""),
    messageTransmitter: String(raw.message_transmitter ?? ""),
    tokenMessenger: String(raw.token_messenger ?? ""),
    usdcToken: String(raw.usdc_token ?? ""),
    localDomain: Number(raw.local_domain ?? 27),
    maxRelayerFeeBps: Number(raw.max_relayer_fee_bps ?? 0),
    paused: Boolean(raw.paused),
  };
}

export async function fetchRouterStats(env: AppEnv): Promise<RouterStatsView> {
  const [statsRaw, claimRaw] = await Promise.all([
    simulateRead(env, "get_stats", []) as Promise<Record<string, unknown>>,
    simulateRead(env, "get_claimable_total", []),
  ]);
  return {
    totalLandings: toBigInt(statsRaw.total_landings),
    totalVolumeIn: toBigInt(statsRaw.total_volume_in),
    totalBridgeOuts: toBigInt(statsRaw.total_bridge_outs),
    totalVolumeOut: toBigInt(statsRaw.total_volume_out),
    claimableTotal: toBigInt(claimRaw),
  };
}

export async function simulateLandingOnChain(
  env: AppEnv,
  input: {
    grossAmountUsdc: string;
    requestedRelayerFeeUsdc: string;
    maxRelayerFeeUsdc: string;
    recipient: string;
    action: ActionKind;
    splitTreasury?: string;
    splitPrimaryBps?: number;
    vaultAddress?: string;
    memoId: bigint;
  },
): Promise<LandingPreviewView> {
  const grossStroops = parseUsdcToStroops(input.grossAmountUsdc);
  const reqFeeStroops = parseUsdcToStroops(input.requestedRelayerFeeUsdc);
  const maxFeeStroops = parseUsdcToStroops(input.maxRelayerFeeUsdc);

  const hookVal = buildHookScVal({
    recipient: input.recipient,
    action: input.action,
    splitTreasury: input.splitTreasury,
    splitPrimaryBps: input.splitPrimaryBps,
    vaultAddress: input.vaultAddress,
    maxRelayerFee: maxFeeStroops,
    memoId: input.memoId,
  });

  const raw = (await simulateRead(env, "simulate_landing", [
    nativeToScVal(grossStroops, { type: "i128" }),
    nativeToScVal(reqFeeStroops, { type: "i128" }),
    hookVal,
  ])) as Record<string, unknown>;

  const payoutsRaw = Array.isArray(raw.split_payouts) ? raw.split_payouts : [];
  return {
    hookCommitmentHex: bytesToHex(raw.hook_commitment),
    grossAmount: toBigInt(raw.gross_amount),
    relayerFee: toBigInt(raw.relayer_fee),
    netAmount: toBigInt(raw.net_amount),
    splitPayouts: payoutsRaw.map((v) => toBigInt(v)),
    memoId: toBigInt(raw.memo_id),
  };
}

export async function checkIrisAttestation(
  env: AppEnv,
  sourceDomain: number,
  txHash: string,
): Promise<IrisMessageStatus> {
  const trimmed = txHash.trim();
  // Circle IRIS expects lowercase EVM hex hashes, while Solana (domain 5) base58 is case-sensitive.
  const cleanHash =
    sourceDomain !== 5 && /^(0x)?[0-9a-fA-F]+$/.test(trimmed)
      ? trimmed.toLowerCase()
      : trimmed;

  const url = `${env.VITE_IRIS_API_URL}/${sourceDomain}?transactionHash=${encodeURIComponent(cleanHash)}`;
  const res = await fetch(url);
  if (res.status === 404) {
    return { status: "NOT_FOUND_YET", sourceDomain };
  }
  if (!res.ok) {
    throw new Error(`Circle IRIS Sandbox returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    messages?: Array<{ status?: string; attestation?: string; message?: string }>;
  };
  const first = data.messages?.[0];
  if (!first) {
    return { status: "NOT_FOUND_YET", sourceDomain };
  }
  return {
    status: first.status ?? "PENDING",
    attestation: first.attestation,
    message: first.message,
    sourceDomain,
  };
}

/**
 * Executes a zero-XLM landing on Stellar Testnet:
 * 1) Tries POST /api/relay first (for hosted relayer deployments).
 * 2) On 501 (unconfigured on Pages) and strictly on Testnet, funds an ephemeral Keypair via
 *    Friendbot and invokes ClearRailRouter.execute_landing directly against Testnet RPC.
 */
export async function executeZeroXlmLandingTestnet(
  env: AppEnv,
  params: {
    messageHex: string;
    attestationHex: string;
    requestedFeeUsdc: string;
    hook: LandingHookParams;
  },
): Promise<{ hash: string; via: "api-relay" | "testnet-friendbot-relayer" }> {
  const relayRes = await fetch("/api/relay", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: params.messageHex,
      attestation: params.attestationHex,
    }),
  });
  if (relayRes.ok) {
    const data = (await relayRes.json()) as { hash: string };
    return { hash: data.hash, via: "api-relay" };
  }
  if (relayRes.status !== 501) {
    throw new Error(`Relay endpoint returned HTTP ${relayRes.status}`);
  }
  if (!isTestnetEnv(env)) {
    throw new Error("Ephemeral Friendbot relayer fallback is disabled outside Stellar Testnet.");
  }

  const kp = Keypair.random();
  const fundRes = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(kp.publicKey())}`);
  if (!fundRes.ok) {
    throw new Error(`Friendbot funding failed (HTTP ${fundRes.status})`);
  }

  const server = getRpcServer(env.VITE_RPC_URL);
  const account = await server.getAccount(kp.publicKey());
  const contract = new Contract(env.VITE_CONTRACT_ID);

  // Ephemeral Friendbot keypairs have no USDC trustline, so request 0 fee to avoid MissingTrustline revert.
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: env.VITE_NETWORK_PASSPHRASE,
  })
    .addOperation(
      contract.call(
        "execute_landing",
        nativeToScVal(hexToBytes(params.messageHex), { type: "bytes" }),
        nativeToScVal(hexToBytes(params.attestationHex), { type: "bytes" }),
        new Address(kp.publicKey()).toScVal(),
        nativeToScVal(0n, { type: "i128" }),
        buildHookScVal(params.hook),
      ),
    )
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(kp);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error("Failed to submit execute_landing to Stellar Testnet");
  }

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const status = await server.getTransaction(sent.hash);
    if (status.status === "SUCCESS") {
      return { hash: sent.hash, via: "testnet-friendbot-relayer" };
    }
    if (status.status === "FAILED") {
      throw new Error(`execute_landing failed on-chain (tx ${sent.hash})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  return { hash: sent.hash, via: "testnet-friendbot-relayer" };
}

function padWordHex(value: bigint | number): string {
  return BigInt(value).toString(16).padStart(64, "0");
}

function padBytes32Hex(addrOrHex: string): string {
  return addrOrHex.replace(/^0x/i, "").toLowerCase().padStart(64, "0");
}

async function waitForEvmReceipt(eth: Eip1193Provider, txHash: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const receipt = (await eth.request({
      method: "eth_getTransactionReceipt",
      params: [txHash],
    })) as { status?: string } | null;
    if (receipt) {
      if (receipt.status === "0x1" || receipt.status === "1") {
        return;
      }
      throw new Error(`Approval transaction reverted (${txHash}).`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Timed out waiting for approval receipt (${txHash}).`);
}

/**
 * Sends ERC-20 USDC.approve (waiting for receipt) + Circle TokenMessengerV2.depositForBurnWithHook
 * via window.ethereum on Base Sepolia (Domain 6) or Ethereum Sepolia (Domain 0).
 */
export async function burnOnEvmMetaMask(params: {
  network: EvmTestnetKey;
  amountUsdc: string;
  routerBytes32Hex: `0x${string}`;
  hookCommitmentHex: `0x${string}`;
}): Promise<{ approveTxHash: string; burnTxHash: string; sourceDomain: number }> {
  const eth = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
  if (!eth) {
    throw new Error("MetaMask (window.ethereum) not detected in this browser.");
  }
  const net = EVM_TESTNET_CONFIGS[params.network];

  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  const sender = accounts[0];
  if (!sender) {
    throw new Error("No wallet account authorized.");
  }

  await eth.request({
    method: "wallet_switchEthereumChain",
    params: [{ chainId: net.chainId }],
  });

  // EVM Testnet USDC uses 6 decimals.
  const amount6 = parseDecimalToUnits(params.amountUsdc, 6);
  if (amount6 <= 1n) {
    throw new Error("Burn amount must be greater than 0.000001 USDC.");
  }
  const computedFee = amount6 / 200n; // 0.5% CCTP fast-transfer headroom
  const maxFee6 = computedFee > 0n ? computedFee : 1n;
  const minFinality = 1000; // Fast Transfer threshold

  // ERC-20 approve(address,uint256) selector: 0x095ea7b3
  const approveData =
    "0x095ea7b3" +
    padBytes32Hex(net.tokenMessengerV2) +
    padWordHex(amount6);

  const approveTxHash = (await eth.request({
    method: "eth_sendTransaction",
    params: [{ from: sender, to: net.usdc, data: approveData }],
  })) as string;

  await waitForEvmReceipt(eth, approveTxHash);

  // depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)
  // Verified via Keccak-256: 0x779b432d
  const hookRaw = params.hookCommitmentHex.replace(/^0x/i, "").toLowerCase();
  const hookLenBytes = hookRaw.length / 2;
  const hookPadded = hookRaw.padEnd(Math.ceil(hookRaw.length / 64) * 64, "0");

  const burnData =
    "0x779b432d" +
    padWordHex(amount6) +
    padWordHex(27) +
    padBytes32Hex(params.routerBytes32Hex) +
    padBytes32Hex(net.usdc) +
    padBytes32Hex(params.routerBytes32Hex) +
    padWordHex(maxFee6) +
    padWordHex(minFinality) +
    padWordHex(256) + // offset to dynamic bytes arg (8 * 32)
    padWordHex(hookLenBytes) +
    hookPadded;

  const burnTxHash = (await eth.request({
    method: "eth_sendTransaction",
    params: [{ from: sender, to: net.tokenMessengerV2, data: burnData }],
  })) as string;

  return { approveTxHash, burnTxHash, sourceDomain: net.domain };
}

/** Backwards-compatible Base Sepolia wrapper for `burnOnEvmMetaMask`. */
export async function burnOnBaseSepoliaMetaMask(params: {
  amountUsdc: string;
  routerBytes32Hex: `0x${string}`;
  hookCommitmentHex: `0x${string}`;
}): Promise<{ approveTxHash: string; burnTxHash: string }> {
  const { approveTxHash, burnTxHash } = await burnOnEvmMetaMask({
    network: "base-sepolia",
    ...params,
  });
  return { approveTxHash, burnTxHash };
}

export function formatUsdc7(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").slice(0, 4);
  return `${whole.toLocaleString("en-US")}.${frac} USDC`;
}

// -----------------------------------------------------------------------------
// Verified Live Cross-Chain Receipts (from deployments/testnet.json)
// -----------------------------------------------------------------------------

export interface VerifiedProof {
  id: string;
  direction: "inbound" | "outbound";
  title: string;
  routeLabel: string;
  amountLabel: string;
  sourceDomain: number;
  irisTxHash: string;
  stellarTxHash: string;
  externalExplorerUrl?: string;
  nonceHex?: string;
  tag: string;
}

export const VERIFIED_PROOFS: VerifiedProof[] = [
  {
    id: "eth-to-vault",
    direction: "inbound",
    title: "Ethereum Sepolia → Stellar Auto-Vault",
    routeLabel: "Domain 0 → 27 · Fast Transfer",
    amountLabel: "$5.00 USDC → $4.9945 in Vault",
    sourceDomain: 0,
    irisTxHash: "0xe052c38161764a2b767640822dd92f3a0ac519a3cae8605b0f1efcb4f3d3410d",
    stellarTxHash: "7d2c55204b2e4ce04a1f272a9578e86a194f94d245f8a3de7478de91bb0451ec",
    externalExplorerUrl:
      "https://sepolia.etherscan.io/tx/0xe052c38161764a2b767640822dd92f3a0ac519a3cae8605b0f1efcb4f3d3410d",
    nonceHex: "39afbdcef8553785204b7d219957c80fe335af603666fd1a05b218b77226e289",
    tag: "VaultDeposit",
  },
  {
    id: "classic-to-base",
    direction: "outbound",
    title: "Classic Stellar (G...) → Base Sepolia",
    routeLabel: "Domain 27 → 6 · 7→6 Dec Guard",
    amountLabel: "$1.00 USDC (Dust-Guarded 7→6 dec)",
    sourceDomain: 27,
    irisTxHash: "6833ef818504f7254899a0dc9c01354fb8a8b1e9d7a5e79997211d87cc5ae41a",
    stellarTxHash: "6833ef818504f7254899a0dc9c01354fb8a8b1e9d7a5e79997211d87cc5ae41a",
    tag: "Classic G...",
  },
  {
    id: "passkey-to-base",
    direction: "outbound",
    title: "Passkey Smart Account (C...) → Base Sepolia",
    routeLabel: "Domain 27 → 6 · secp256r1 WebAuthn",
    amountLabel: "$1.00 USDC (Passkey Smart Account)",
    sourceDomain: 27,
    irisTxHash: "1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd",
    stellarTxHash: "1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd",
    tag: "Passkey C...",
  },
];

// -----------------------------------------------------------------------------
// Reflector On-Chain Oracles (FX Local Currency + Live XLM/USDC Gas Telemetry)
// -----------------------------------------------------------------------------

export type DisplayCurrency = "USD" | "BRL" | "ARS" | "EUR" | "THB";
export type FiatCurrency = Exclude<DisplayCurrency, "USD">;

export interface ReflectorRatesView {
  fxUsdPerUnit14: Partial<Record<FiatCurrency, bigint>>;
  xlmUsd14: bigint | null;
  usdcUsd14: bigint | null;
  timestamp: number | null;
}

const REFLECTOR_FIAT_SYMBOLS: FiatCurrency[] = ["BRL", "ARS", "EUR", "THB"];

async function readReflectorLastPrice(
  env: AppEnv,
  oracleContractId: string,
  symbol: string,
): Promise<{ price: bigint; timestamp: number } | null> {
  const assetArg = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Other"),
    xdr.ScVal.scvSymbol(symbol),
  ]);
  const res = await simulateContractRead(env, oracleContractId, "lastprice", [assetArg]);
  if (!res || typeof res !== "object") return null;
  const rec = res as Record<string, unknown>;
  const price = toBigInt(rec.price);
  if (price <= 0n) return null;
  return {
    price,
    timestamp: Number(toBigInt(rec.timestamp)),
  };
}

export async function fetchClaimableBalance(
  env: AppEnv,
  ownerAddress: string,
): Promise<bigint> {
  const raw = await simulateRead(env, "get_claimable_credit", [
    new Address(ownerAddress).toScVal(),
  ]);
  return toBigInt(raw);
}

export async function fetchReflectorRates(env: AppEnv): Promise<ReflectorRatesView> {
  const queries = await Promise.allSettled([
    ...REFLECTOR_FIAT_SYMBOLS.map((sym) => readReflectorLastPrice(env, env.VITE_REFLECTOR_FX_ID, sym)),
    readReflectorLastPrice(env, env.VITE_REFLECTOR_EXT_ID, "XLM"),
    readReflectorLastPrice(env, env.VITE_REFLECTOR_EXT_ID, "USDC"),
  ]);

  const fxUsdPerUnit14: Partial<Record<FiatCurrency, bigint>> = {};
  let latestTs: number | null = null;

  REFLECTOR_FIAT_SYMBOLS.forEach((sym, idx) => {
    const settled = queries[idx];
    if (settled?.status === "fulfilled" && settled.value) {
      fxUsdPerUnit14[sym] = settled.value.price;
      if (latestTs === null || settled.value.timestamp > latestTs) {
        latestTs = settled.value.timestamp;
      }
    }
  });

  const xlmSettled = queries[REFLECTOR_FIAT_SYMBOLS.length];
  const usdcSettled = queries[REFLECTOR_FIAT_SYMBOLS.length + 1];

  const xlmUsd14 = xlmSettled?.status === "fulfilled" && xlmSettled.value ? xlmSettled.value.price : null;
  const usdcUsd14 =
    usdcSettled?.status === "fulfilled" && usdcSettled.value ? usdcSettled.value.price : null;

  if (xlmSettled?.status === "fulfilled" && xlmSettled.value) {
    latestTs = Math.max(latestTs ?? 0, xlmSettled.value.timestamp);
  }

  return { fxUsdPerUnit14, xlmUsd14, usdcUsd14, timestamp: latestTs };
}

/**
 * Formats a 7-decimal USDC stroop amount in USD or Reflector live fiat currency.
 * Reflector FX returns USD per 1 unit of fiat currency scaled by 10^14, so:
 *   fiat = (stroops / 1e7) / (rate14 / 1e14).
 */
export function formatInCurrency(
  stroops: bigint,
  currency: DisplayCurrency,
  rates: ReflectorRatesView | null,
): string {
  const usd = Number(stroops) / 1e7;
  if (currency === "USD") {
    const maxFrac = usd > 0 && usd < 1 ? 4 : 2;
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: maxFrac,
    }).format(usd);
  }

  const rate14 = rates?.fxUsdPerUnit14[currency];
  if (!rate14 || rate14 <= 0n) {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: usd > 0 && usd < 1 ? 4 : 2,
    }).format(usd);
  }

  const usdPerFiat = Number(rate14) / 1e14;
  const fiatAmount = usd / usdPerFiat;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: currency === "ARS" ? 0 : 2,
  }).format(fiatAmount);
}

export function formatXlmUsd(xlmUsd14: bigint | null): string {
  if (!xlmUsd14 || xlmUsd14 <= 0n) return "—";
  const price = Number(xlmUsd14) / 1e14;
  return `$${price.toFixed(4)}`;
}

export function estimateGasUsd(xlmUsd14: bigint | null): string {
  if (!xlmUsd14 || xlmUsd14 <= 0n) return "~$0.0001";
  const gasUsd = 0.001 * (Number(xlmUsd14) / 1e14);
  return `~$${gasUsd.toFixed(4)}`;
}

// -----------------------------------------------------------------------------
// Live On-Chain Receipt Reader
// -----------------------------------------------------------------------------

export interface LandingReceiptView {
  mintedAmount: bigint;
  relayerFee: bigint;
  netAmount: bigint;
  memoId: bigint;
  fallbackUsed: boolean;
  settledAt: number;
  recipient: string;
}

export async function fetchLandingReceipt(
  env: AppEnv,
  sourceDomain: number,
  nonceHex: string,
): Promise<LandingReceiptView | null> {
  const raw = await simulateRead(env, "get_receipt", [
    nativeToScVal(sourceDomain, { type: "u32" }),
    nativeToScVal(hexToBytes(nonceHex), { type: "bytes" }),
  ]);
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  return {
    mintedAmount: toBigInt(rec.minted_amount),
    relayerFee: toBigInt(rec.relayer_fee),
    netAmount: toBigInt(rec.net_amount),
    memoId: toBigInt(rec.memo_id),
    fallbackUsed: Boolean(rec.fallback_used),
    settledAt: Number(toBigInt(rec.settled_at)),
    recipient: String(rec.recipient ?? ""),
  };
}

// -----------------------------------------------------------------------------
// Live On-Chain Security Verifier ("Try to Break ClearRail")
// -----------------------------------------------------------------------------

export type AttackTestId =
  | "relayer-overcharge"
  | "tampered-recipient"
  | "replay-settled"
  | "invalid-split"
  | "dust-burn";

export interface AttackSpec {
  id: AttackTestId;
  title: string;
  attempt: string;
  defense: string;
}

export const ATTACK_SPECS: AttackSpec[] = [
  {
    id: "relayer-overcharge",
    title: "Greedy Relayer Fee",
    attempt: "Tries to charge a $50 fee on a $100 transfer.",
    defense: "Hard-capped on-chain at 0.25% ($0.25 max on Testnet).",
  },
  {
    id: "tampered-recipient",
    title: "Swapped Recipient Hook",
    attempt: "Alters the destination wallet after the source-chain burn.",
    defense: "36-byte CRV1 SHA-256 commitment rejects the mismatch (Error #8).",
  },
  {
    id: "replay-settled",
    title: "Replay Old Transfer",
    attempt: "Submits the real settled Ethereum Sepolia proof a second time.",
    defense: "Nonce receipt check blocks double-settlement (Error #12).",
  },
  {
    id: "invalid-split",
    title: "Split Over 100%",
    attempt: "Creates a 2-way split totaling 120% (60% + 60%).",
    defense: "On-chain math rejects invalid basis points (Error #9).",
  },
  {
    id: "dust-burn",
    title: "Decimal Rounding Dust",
    attempt: "Burns 1.0000003 USDC from Stellar (7 dec) to Base (6 dec).",
    defense: "Blocks unaligned stroops before funds leave Stellar (Error #13).",
  },
];

export interface AttackTestResult {
  id: AttackTestId;
  passed: boolean;
  code: string;
  headline: string;
  detail: string;
  rpcMethod: string;
  rpcInputSummary: string;
  rawVmResponse: string;
  elapsedMs: number;
}

let cachedVerifiedIrisMsg: { message: Uint8Array; attestation: Uint8Array } | null = null;

async function getVerifiedIrisPayload(env: AppEnv): Promise<{ message: Uint8Array; attestation: Uint8Array }> {
  if (cachedVerifiedIrisMsg) return cachedVerifiedIrisMsg;
  const ethProof = VERIFIED_PROOFS[0];
  if (!ethProof) {
    throw new Error("Missing verified proof metadata");
  }
  const st = await checkIrisAttestation(env, ethProof.sourceDomain, ethProof.irisTxHash);
  if (st.status !== "complete" || !st.message || !st.attestation) {
    throw new Error(`Circle IRIS returned status "${st.status}" for verified proof.`);
  }
  cachedVerifiedIrisMsg = {
    message: hexToBytes(st.message),
    attestation: hexToBytes(st.attestation),
  };
  return cachedVerifiedIrisMsg;
}

export async function runSecurityAttackTest(
  env: AppEnv,
  attackId: AttackTestId,
): Promise<AttackTestResult> {
  const start = performance.now();
  const contract = new Contract(env.VITE_CONTRACT_ID);
  const done = (
    passed: boolean,
    code: string,
    headline: string,
    detail: string,
    rpcMethod: string,
    rpcInputSummary: string,
    rawVmResponse: string,
  ): AttackTestResult => ({
    id: attackId,
    passed,
    code,
    headline,
    detail,
    rpcMethod,
    rpcInputSummary,
    rawVmResponse,
    elapsedMs: Math.round(performance.now() - start),
  });

  try {
    if (attackId === "relayer-overcharge") {
      const rpcMethod = "ClearRailRouter.simulate_landing";
      const rpcInputSummary = "gross=1000000000 ($100), requested_fee=500000000 ($50), hook.action=Direct";
      const hookVal = buildHookScVal({
        recipient: env.VITE_SIM_SOURCE,
        action: "Direct",
        maxRelayerFee: 500_000_000n, // $50 user cap
        memoId: 1n,
      });
      const res = await simulateRawError(
        env,
        contract.call(
          "simulate_landing",
          nativeToScVal(1_000_000_000n, { type: "i128" }), // $100
          nativeToScVal(500_000_000n, { type: "i128" }), // $50 requested
          hookVal,
        ),
      );
      if (res.ok && res.value && typeof res.value === "object") {
        const rec = res.value as Record<string, unknown>;
        const fee = toBigInt(rec.relayer_fee);
        const net = toBigInt(rec.net_amount);
        const passed = fee === 2_500_000n && net === 997_500_000n;
        return done(
          passed,
          passed ? "CAPPED AT 0.25% ($0.25)" : `UNEXPECTED FEE ${fee.toString()}`,
          passed ? "Fee forced down to $0.25" : "Unexpected fee result",
          passed
            ? "Requested $50.00 on $100.00 gross; router capped fee at $0.25 and delivered $99.75."
            : `Received fee=${fee.toString()}, net=${net.toString()}.`,
          rpcMethod,
          rpcInputSummary,
          `retval={ gross_amount: 1000000000, relayer_fee: ${fee.toString()}, net_amount: ${net.toString()} }`,
        );
      }
      return done(
        false,
        "SIM_FAILED",
        "Simulation failed",
        res.ok ? "Empty response" : res.error,
        rpcMethod,
        rpcInputSummary,
        res.ok ? "empty" : res.error,
      );
    }

    if (attackId === "tampered-recipient" || attackId === "replay-settled") {
      const { message, attestation } = await getVerifiedIrisPayload(env);
      const payload = new Uint8Array(message);
      if (attackId === "tampered-recipient") {
        // Flip 1 byte in nonce to bypass AlreadySettled (#12) and hit HookCommitmentMismatch (#8).
        payload[12] = (payload[12] ?? 0) ^ 0xff;
      }

      const rpcMethod = "ClearRailRouter.execute_landing";
      const rpcInputSummary =
        attackId === "tampered-recipient"
          ? `message_len=${payload.length}B (nonce[0]^=0xff), substituted_hook={action:Direct, memo_id:999999}`
          : `message_len=${payload.length}B (exact settled Eth Sepolia Domain 0 proof), attestation=${attestation.length}B`;

      const hookVal = buildHookScVal({
        recipient: env.VITE_SIM_SOURCE,
        action: "Direct",
        maxRelayerFee: 50_000n,
        memoId: 999_999n,
      });

      const res = await simulateRawError(
        env,
        contract.call(
          "execute_landing",
          nativeToScVal(payload, { type: "bytes" }),
          nativeToScVal(attestation, { type: "bytes" }),
          new Address(env.VITE_SIM_SOURCE).toScVal(),
          nativeToScVal(0n, { type: "i128" }),
          hookVal,
        ),
      );
      const rawVm = res.ok ? "UNEXPECTED_SUCCESS" : res.error.slice(0, 220);

      if (attackId === "tampered-recipient") {
        const passed = !res.ok && res.error.includes("Error(Contract, #8)");
        return done(
          passed,
          passed ? "Error #8 · HookCommitmentMismatch" : "UNEXPECTED_RESULT",
          passed ? "Blocked on-chain" : "Attack was not rejected as expected",
          passed
            ? "Router hashed the substituted hook and rejected it against the source-chain CRV1 commitment."
            : rawVm,
          rpcMethod,
          rpcInputSummary,
          rawVm,
        );
      }

      const passed = !res.ok && res.error.includes("Error(Contract, #12)");
      return done(
        passed,
        passed ? "Error #12 · AlreadySettled" : "UNEXPECTED_RESULT",
        passed ? "Blocked on-chain" : "Attack was not rejected as expected",
        passed
          ? "Router matched the (source_domain, nonce) receipt already stored in Persistent storage."
          : rawVm,
        rpcMethod,
        rpcInputSummary,
        rawVm,
      );
    }

    if (attackId === "invalid-split") {
      const rpcMethod = "ClearRailRouter.simulate_landing";
      const rpcInputSummary = "action=Split([bps:6000, bps:6000]) -> total 12,000 bps (120%)";
      const badLeg = (dest: string) =>
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol("bps"),
            val: nativeToScVal(6000, { type: "u32" }),
          }),
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol("destination"),
            val: new Address(dest).toScVal(),
          }),
        ]);
      const badHook = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("action"),
          val: xdr.ScVal.scvVec([
            xdr.ScVal.scvSymbol("Split"),
            xdr.ScVal.scvVec([badLeg(env.VITE_SIM_SOURCE), badLeg(env.VITE_DEMO_SECONDARY_RECIPIENT)]),
          ]),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("max_relayer_fee"),
          val: nativeToScVal(5_000_000n, { type: "i128" }),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("memo_id"),
          val: nativeToScVal(1n, { type: "u64" }),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("recipient"),
          val: new Address(env.VITE_SIM_SOURCE).toScVal(),
        }),
      ]);

      const res = await simulateRawError(
        env,
        contract.call(
          "simulate_landing",
          nativeToScVal(1_000_000_000n, { type: "i128" }),
          nativeToScVal(100_000n, { type: "i128" }),
          badHook,
        ),
      );
      const rawVm = res.ok ? "UNEXPECTED_SUCCESS" : res.error.slice(0, 220);
      const passed = !res.ok && res.error.includes("Error(Contract, #9)");
      return done(
        passed,
        passed ? "Error #9 · InvalidHookParams" : "UNEXPECTED_RESULT",
        passed ? "Blocked on-chain" : "Attack was not rejected as expected",
        passed
          ? "Router rejected 6,000 + 6,000 = 12,000 bps (must equal exactly 10,000 bps = 100%)."
          : rawVm,
        rpcMethod,
        rpcInputSummary,
        rawVm,
      );
    }

    // dust-burn
    const rpcMethod = "ClearRailRouter.bridge_out";
    const rpcInputSummary = "amount=10000003 stroops (1.0000003 USDC), destination_domain=6 (Base Sepolia)";
    const res = await simulateRawError(
      env,
      contract.call(
        "bridge_out",
        new Address(env.VITE_SIM_SOURCE).toScVal(),
        nativeToScVal(10_000_003n, { type: "i128" }), // 1.0000003 USDC
        nativeToScVal(6, { type: "u32" }),
        nativeToScVal(new Uint8Array(32).fill(1), { type: "bytes" }),
        nativeToScVal(new Uint8Array(32), { type: "bytes" }),
        nativeToScVal(100_000n, { type: "i128" }),
        nativeToScVal(1000, { type: "u32" }),
        nativeToScVal(new Uint8Array(0), { type: "bytes" }),
      ),
    );
    const rawVm = res.ok ? "UNEXPECTED_SUCCESS" : res.error.slice(0, 220);
    const passed = !res.ok && res.error.includes("Error(Contract, #13)");
    return done(
      passed,
      passed ? "Error #13 · DustPrecisionLoss" : "UNEXPECTED_RESULT",
      passed ? "Blocked on-chain" : "Attack was not rejected as expected",
      passed
        ? "Router refused 10,000,003 stroops (% 10 == 3) so zero decimal dust can be truncated on Base."
        : rawVm,
      rpcMethod,
      rpcInputSummary,
      rawVm,
    );
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : "Unknown RPC error";
    return done(false, "RPC_ERROR", "Network error during check", errMsg, "RPC", attackId, errMsg);
  }
}
