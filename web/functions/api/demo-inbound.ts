import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

interface DemoInboundEnv {
  SEPOLIA_DEMO_KEY?: string;
}

const CLEARRAIL_ROUTER_BYTES32 =
  "0x4e0b3c50ef3dc3c89bdb2cc861eb4ea7f9f57b3921c97517814b0dede894f4b3" as const;
const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as const;
const SEPOLIA_TOKEN_MESSENGER_V2 = "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA" as const;
const SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
const STELLAR_CCTP_DOMAIN = 27;
const FAST_FINALITY_THRESHOLD = 1000;
const ALLOWED_AMOUNTS = new Set(["100000", "250000", "500000"]);
const COOLDOWN_MS = 8_000;

const ERC20_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

const TOKEN_MESSENGER_ABI = parseAbi([
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
]);

let lastBurnMs = 0;

function isAllowedDemoOrigin(request: Request): boolean {
  const raw = request.headers.get("Origin") ?? request.headers.get("Referer");
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    return (
      parsed.origin === "https://clearrail.pages.dev" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function normalizePrivateKey(raw: string): `0x${string}` {
  const clean = raw.trim();
  const prefixed = clean.startsWith("0x") ? clean : `0x${clean}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error("Invalid SEPOLIA_DEMO_KEY format");
  }
  return prefixed as `0x${string}`;
}

export const onRequestPost = async (context: {
  request: Request;
  env: DemoInboundEnv;
}): Promise<Response> => {
  if (!isAllowedDemoOrigin(context.request)) {
    return jsonResponse({ ok: false, error: "Forbidden origin." }, 403);
  }
  if (!context.env.SEPOLIA_DEMO_KEY) {
    return jsonResponse(
      { ok: false, error: "Server-side Sepolia demo signer is not configured." },
      503,
    );
  }

  const now = Date.now();
  if (now - lastBurnMs < COOLDOWN_MS) {
    return jsonResponse(
      { ok: false, error: "Please wait a few seconds between live Sepolia burns." },
      429,
    );
  }

  let body: { amountAtomic6?: unknown; hookCommitmentHex?: unknown };
  try {
    body = (await context.request.json()) as {
      amountAtomic6?: unknown;
      hookCommitmentHex?: unknown;
    };
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body." }, 400);
  }

  const amountStr = String(body.amountAtomic6 ?? "").trim();
  if (!ALLOWED_AMOUNTS.has(amountStr)) {
    return jsonResponse(
      { ok: false, error: "Demo burn amount must be 100000 ($0.10), 250000 ($0.25), or 500000 ($0.50)." },
      400,
    );
  }

  const hookHex = String(body.hookCommitmentHex ?? "").trim();
  if (!/^0x43525631[0-9a-fA-F]{64}$/.test(hookHex)) {
    return jsonResponse(
      { ok: false, error: "hookCommitmentHex must be an exact 36-byte CRV1 commitment (0x43525631...)." },
      400,
    );
  }

  try {
    const account = privateKeyToAccount(normalizePrivateKey(context.env.SEPOLIA_DEMO_KEY));
    const transport = http(SEPOLIA_RPC_URL);
    const publicClient = createPublicClient({ chain: sepolia, transport });
    const walletClient = createWalletClient({ account, chain: sepolia, transport });

    const amount6 = BigInt(amountStr);
    const computedFee = amount6 / 200n;
    const maxFee = computedFee >= 1000n ? computedFee : 1000n;

    const currentAllowance = await publicClient.readContract({
      address: SEPOLIA_USDC,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [account.address, SEPOLIA_TOKEN_MESSENGER_V2],
    });

    if (currentAllowance < amount6) {
      const approveHash = await walletClient.writeContract({
        address: SEPOLIA_USDC,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [SEPOLIA_TOKEN_MESSENGER_V2, 15_000_000n],
      });
      await publicClient.waitForTransactionReceipt({ hash: approveHash });
    }

    lastBurnMs = Date.now();
    const burnTxHash = await walletClient.writeContract({
      address: SEPOLIA_TOKEN_MESSENGER_V2,
      abi: TOKEN_MESSENGER_ABI,
      functionName: "depositForBurnWithHook",
      args: [
        amount6,
        STELLAR_CCTP_DOMAIN,
        CLEARRAIL_ROUTER_BYTES32,
        SEPOLIA_USDC,
        CLEARRAIL_ROUTER_BYTES32,
        maxFee,
        FAST_FINALITY_THRESHOLD,
        hookHex as `0x${string}`,
      ],
    });

    return jsonResponse(
      {
        ok: true,
        burnTxHash,
        sourceDomain: 0,
        sourceWallet: account.address,
        amountAtomic6: amountStr,
        explorerUrl: `https://sepolia.etherscan.io/tx/${burnTxHash}`,
      },
      200,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sepolia CCTP V2 burn failed";
    return jsonResponse({ ok: false, error: message.slice(0, 260) }, 502);
  }
};
