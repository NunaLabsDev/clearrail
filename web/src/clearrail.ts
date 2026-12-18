import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { AppEnv } from "./env";

export type ActionKind = "Direct" | "Split" | "VaultDeposit";

export interface RouterConfigView {
  admin: string;
  messageTransmitter: string;
  tokenMessenger: string;
  usdcToken: string;
  localDomain: number;
  maxRelayerFeeBps: number;
  paused: boolean;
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

/** Converts a Soroban C... contract ID into the exact 0x-prefixed 32-byte hex expected by EVM CCTP V2 `mintRecipient` / `destinationCaller`. */
export function contractIdToBytes32Hex(contractId: string): `0x${string}` {
  const raw = StrKey.decodeContract(contractId);
  const hex = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
  return `0x${hex}`;
}

function bytesToHex(data: unknown): `0x${string}` {
  if (data instanceof Uint8Array) {
    return `0x${Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return "0x";
}

function buildHookScVal(params: {
  recipient: string;
  action: ActionKind;
  splitTreasury?: string;
  splitPrimaryBps?: number;
  vaultAddress?: string;
  maxRelayerFee: bigint;
  memoId: bigint;
}): xdr.ScVal {
  let actionVal: xdr.ScVal;
  if (params.action === "Direct") {
    actionVal = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Direct")]);
  } else if (params.action === "Split") {
    const pBps = Math.min(9999, Math.max(1, params.splitPrimaryBps ?? 9500));
    const sBps = 10000 - pBps;
    const secondary = params.splitTreasury || params.recipient;
    const leg1 = nativeToScVal(
      {
        bps: pBps,
        destination: new Address(params.recipient),
      },
      { type: { bps: ["symbol", "u32"], destination: ["symbol", "address"] } },
    );
    const leg2 = nativeToScVal(
      {
        bps: sBps,
        destination: new Address(secondary),
      },
      { type: { bps: ["symbol", "u32"], destination: ["symbol", "address"] } },
    );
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

  // Soroban struct fields sorted alphabetically by key name: action, max_relayer_fee, memo_id, recipient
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
  const server = new rpc.Server(env.VITE_RPC_URL);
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

export async function simulateLandingOnChain(
  env: AppEnv,
  input: {
    grossAmountUsdc: number;
    requestedRelayerFeeUsdc: number;
    maxRelayerFeeUsdc: number;
    recipient: string;
    action: ActionKind;
    splitTreasury?: string;
    splitPrimaryBps?: number;
    vaultAddress?: string;
    memoId: bigint;
  },
): Promise<LandingPreviewView> {
  const grossStroops = BigInt(Math.round(input.grossAmountUsdc * 1e7));
  const reqFeeStroops = BigInt(Math.round(input.requestedRelayerFeeUsdc * 1e7));
  const maxFeeStroops = BigInt(Math.round(input.maxRelayerFeeUsdc * 1e7));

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
    grossAmount: BigInt((raw.gross_amount as bigint | number | string) ?? 0),
    relayerFee: BigInt((raw.relayer_fee as bigint | number | string) ?? 0),
    netAmount: BigInt((raw.net_amount as bigint | number | string) ?? 0),
    splitPayouts: payoutsRaw.map((v) => BigInt((v as bigint | number | string) ?? 0)),
    memoId: BigInt((raw.memo_id as bigint | number | string) ?? 0),
  };
}

export async function checkIrisAttestation(
  env: AppEnv,
  sourceDomain: number,
  txHash: string,
): Promise<IrisMessageStatus> {
  const cleanHash = txHash.trim();
  const url = `${env.VITE_IRIS_API_URL}/${sourceDomain}?transactionHash=${encodeURIComponent(cleanHash)}`;
  const res = await fetch(url);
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

export function formatUsdc7(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").slice(0, 4);
  return `${whole.toLocaleString("en-US")}.${frac} USDC`;
}
