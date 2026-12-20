import { createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

interface DemoReceiveEnv {
  SEPOLIA_DEMO_KEY?: string;
}

const SEPOLIA_MESSAGE_TRANSMITTER_V2 = "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275" as const;
const SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";

const MESSAGE_TRANSMITTER_ABI = parseAbi([
  "function receiveMessage(bytes message, bytes attestation) returns (bool)",
]);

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
  env: DemoReceiveEnv;
}): Promise<Response> => {
  if (!context.env.SEPOLIA_DEMO_KEY) {
    return jsonResponse(
      { ok: false, error: "Server-side Sepolia demo signer is not configured." },
      503,
    );
  }

  let body: { messageHex?: unknown; attestationHex?: unknown };
  try {
    body = (await context.request.json()) as {
      messageHex?: unknown;
      attestationHex?: unknown;
    };
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body." }, 400);
  }

  const messageHex = String(body.messageHex ?? "").trim().toLowerCase();
  const attestationHex = String(body.attestationHex ?? "").trim().toLowerCase();

  if (!/^0x[0-9a-f]{200,8192}$/.test(messageHex)) {
    return jsonResponse({ ok: false, error: "Invalid CCTP V2 messageHex payload." }, 400);
  }
  if (!/^0x[0-9a-f]{128,8192}$/.test(attestationHex)) {
    return jsonResponse({ ok: false, error: "Invalid Circle attestationHex payload." }, 400);
  }

  // Strictly permit only Stellar Testnet (Domain 27 = 0x1b) -> Ethereum Sepolia (Domain 0 = 0x00).
  const sourceDomainHex = messageHex.slice(10, 18);
  const destDomainHex = messageHex.slice(18, 26);
  if (sourceDomainHex !== "0000001b" || destDomainHex !== "00000000") {
    return jsonResponse(
      {
        ok: false,
        error: "Only Stellar Testnet (Domain 27) -> Ethereum Sepolia (Domain 0) messages are accepted.",
      },
      400,
    );
  }

  try {
    const account = privateKeyToAccount(normalizePrivateKey(context.env.SEPOLIA_DEMO_KEY));
    const walletClient = createWalletClient({
      account,
      chain: sepolia,
      transport: http(SEPOLIA_RPC_URL),
    });

    const mintTxHash = await walletClient.writeContract({
      address: SEPOLIA_MESSAGE_TRANSMITTER_V2,
      abi: MESSAGE_TRANSMITTER_ABI,
      functionName: "receiveMessage",
      args: [messageHex as `0x${string}`, attestationHex as `0x${string}`],
    });

    return jsonResponse(
      {
        ok: true,
        mintTxHash,
        receiverWallet: account.address,
        explorerUrl: `https://sepolia.etherscan.io/tx/${mintTxHash}`,
      },
      200,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sepolia receiveMessage failed";
    return jsonResponse({ ok: false, error: message.slice(0, 260) }, 502);
  }
};
