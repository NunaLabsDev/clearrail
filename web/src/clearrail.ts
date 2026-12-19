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

async function simulateRead(env: AppEnv, method: string, args: xdr.ScVal[]): Promise<unknown> {
  const server = getRpcServer(env.VITE_RPC_URL);
  const contract = new Contract(env.VITE_CONTRACT_ID);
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
