interface DemoWalletsEnv {
  SEPOLIA_DEMO_KEY?: string;
}

const SEPOLIA_WALLET = "0xc51fA5828aB6E3e6cFb5568f6b0cD1450aDb5B91";
const SEPOLIA_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const SEPOLIA_RPC_URLS = [
  "https://ethereum-sepolia-rpc.publicnode.com",
  "https://rpc.sepolia.org",
];

const STELLAR_PRIMARY = "GBGBSLTM342YP3ABDVNT4VZD3CG7XDHY4WTURST2M2ZTHDUCGZEAWNPJ";
const STELLAR_SECONDARY = "GDOM2NU6JX2JYZ3PUUOYIKHK3CJEWXJNVZ6ZUWJMSLQWCLBBGRHCRIEH";
const HORIZON_TESTNET = "https://horizon-testnet.stellar.org";

async function evmRpcCall(method: string, params: unknown[]): Promise<string> {
  let lastErr: unknown;
  for (const rpcUrl of SEPOLIA_RPC_URLS) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: string; error?: { message?: string } };
      if (json.result) return json.result;
      if (json.error?.message) lastErr = new Error(json.error.message);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Sepolia RPC unavailable");
}

function formatUnitsDecimal(raw: bigint, decimals: number, maxFrac: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = raw / divisor;
  const frac = (raw % divisor).toString().padStart(decimals, "0").slice(0, maxFrac);
  return `${whole.toString()}.${frac}`;
}

async function fetchStellarAccount(address: string): Promise<{
  address: string;
  xlm: string;
  usdc: string;
  hasUsdcTrustline: boolean;
  explorerUrl: string;
}> {
  const res = await fetch(`${HORIZON_TESTNET}/accounts/${address}`);
  if (!res.ok) {
    throw new Error(`Horizon HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    balances?: Array<{ asset_type?: string; asset_code?: string; balance?: string }>;
  };
  let xlm = "0.00";
  let usdc = "0.00";
  let hasUsdcTrustline = false;
  for (const b of json.balances ?? []) {
    if (b.asset_type === "native") {
      xlm = Number(b.balance ?? "0").toFixed(2);
    } else if (b.asset_code === "USDC") {
      usdc = Number(b.balance ?? "0").toFixed(4);
      hasUsdcTrustline = true;
    }
  }
  return {
    address,
    xlm,
    usdc,
    hasUsdcTrustline,
    explorerUrl: `https://stellar.expert/explorer/testnet/account/${address}`,
  };
}

export const onRequestGet = async (context: { env: DemoWalletsEnv }): Promise<Response> => {
  const paddedAddr = SEPOLIA_WALLET.slice(2).toLowerCase().padStart(64, "0");
  const [ethRes, usdcRes, primaryRes, secondaryRes] = await Promise.allSettled([
    evmRpcCall("eth_getBalance", [SEPOLIA_WALLET, "latest"]),
    evmRpcCall("eth_call", [{ to: SEPOLIA_USDC, data: `0x70a08231${paddedAddr}` }, "latest"]),
    fetchStellarAccount(STELLAR_PRIMARY),
    fetchStellarAccount(STELLAR_SECONDARY),
  ]);

  const ethStr =
    ethRes.status === "fulfilled" ? formatUnitsDecimal(BigInt(ethRes.value), 18, 4) : "—";
  const usdcStr =
    usdcRes.status === "fulfilled" ? formatUnitsDecimal(BigInt(usdcRes.value), 6, 2) : "—";

  const payload = {
    ok: true,
    hasInboundSigner: Boolean(context.env.SEPOLIA_DEMO_KEY),
    sepolia: {
      address: SEPOLIA_WALLET,
      eth: ethStr,
      usdc: usdcStr,
      explorerUrl: `https://sepolia.etherscan.io/address/${SEPOLIA_WALLET}`,
    },
    stellarPrimary:
      primaryRes.status === "fulfilled"
        ? primaryRes.value
        : {
            address: STELLAR_PRIMARY,
            xlm: "—",
            usdc: "—",
            hasUsdcTrustline: true,
            explorerUrl: `https://stellar.expert/explorer/testnet/account/${STELLAR_PRIMARY}`,
          },
    stellarSecondary:
      secondaryRes.status === "fulfilled"
        ? secondaryRes.value
        : {
            address: STELLAR_SECONDARY,
            xlm: "—",
            usdc: "—",
            hasUsdcTrustline: false,
            explorerUrl: `https://stellar.expert/explorer/testnet/account/${STELLAR_SECONDARY}`,
          },
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
};
