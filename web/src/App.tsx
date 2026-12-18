import { useEffect, useMemo, useState } from "react";
import { loadEnv } from "./env";
import {
  type ActionKind,
  type IrisMessageStatus,
  type LandingPreviewView,
  type RouterConfigView,
  checkIrisAttestation,
  contractIdToBytes32Hex,
  fetchRouterConfig,
  formatUsdc7,
  simulateLandingOnChain,
} from "./clearrail";

const SOURCE_CHAINS = [
  { label: "Base Sepolia (Domain 6)", domain: 6 },
  { label: "Ethereum Sepolia (Domain 0)", domain: 0 },
  { label: "Arbitrum Sepolia (Domain 3)", domain: 3 },
  { label: "Solana Devnet (Domain 5)", domain: 5 },
];

export function App() {
  const env = useMemo(() => loadEnv(), []);
  const routerBytes32 = useMemo(
    () => contractIdToBytes32Hex(env.VITE_CONTRACT_ID),
    [env.VITE_CONTRACT_ID],
  );

  const [config, setConfig] = useState<RouterConfigView | null>(null);
  const [sourceDomain, setSourceDomain] = useState(6);
  const [amountUsdc, setAmountUsdc] = useState("100");
  const [recipient, setRecipient] = useState(env.VITE_SIM_SOURCE);
  const [action, setAction] = useState<ActionKind>("Split");
  const [splitTreasury, setSplitTreasury] = useState(
    "GDOM2NU6JX2JYZ3PUUOYIKHK3CJEWXJNVZ6ZUWJMSLQWCLBBGRHCRIEH",
  );
  const [splitPrimaryBps, setSplitPrimaryBps] = useState("9500");
  const [vaultAddress, setVaultAddress] = useState(env.VITE_CONTRACT_ID);
  const [maxRelayerFee, setMaxRelayerFee] = useState("0.50");
  const [requestedFee, setRequestedFee] = useState("0.40");
  const [memoId, setMemoId] = useState("20261218");

  const [preview, setPreview] = useState<LandingPreviewView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [irisTxHash, setIrisTxHash] = useState("");
  const [irisStatus, setIrisStatus] = useState<IrisMessageStatus | null>(null);
  const [irisLoading, setIrisLoading] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const cfg = await fetchRouterConfig(env);
        setConfig(cfg);
      } catch (e) {
        setError(e instanceof Error ? e.message : "Failed to load router config");
      }
    })();
  }, [env]);

  async function handleSimulate() {
    setLoading(true);
    setError(null);
    try {
      const res = await simulateLandingOnChain(env, {
        grossAmountUsdc: Number.parseFloat(amountUsdc) || 100,
        requestedRelayerFeeUsdc: Number.parseFloat(requestedFee) || 0,
        maxRelayerFeeUsdc: Number.parseFloat(maxRelayerFee) || 0,
        recipient: recipient.trim(),
        action,
        splitTreasury: splitTreasury.trim(),
        splitPrimaryBps: Number.parseInt(splitPrimaryBps, 10) || 9500,
        vaultAddress: vaultAddress.trim(),
        memoId: BigInt(memoId.trim() || "0"),
      });
      setPreview(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : "On-chain simulation failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleIrisCheck() {
    if (!irisTxHash.trim()) return;
    setIrisLoading(true);
    setError(null);
    try {
      const st = await checkIrisAttestation(env, sourceDomain, irisTxHash);
      setIrisStatus(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : "IRIS Sandbox lookup failed");
    } finally {
      setIrisLoading(false);
    }
  }

  return (
    <div className="shell">
      <header className="hero">
        <div className="badge">CIRCLE CCTP V2 · DOMAIN 27 · ZERO-XLM LANDING ROUTER</div>
        <h1>ClearRail</h1>
        <p className="subtitle">
          Composable cross-chain USDC onboarding from <strong>Base, Ethereum, Arbitrum &amp; Solana</strong>{" "}
          into <strong>Stellar Protocol 30</strong>. Uses 36-byte <code>CRV1</code> SHA-256 hook
          commitments for gasless zero-XLM landing, atomic payment splits, and fail-safe Soroban
          vault deposits.
        </p>
        <div className="meta-row">
          <a
            className="pill-link"
            href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_CONTRACT_ID}`}
            target="_blank"
            rel="noreferrer"
          >
            Router: {env.VITE_CONTRACT_ID.slice(0, 10)}...{env.VITE_CONTRACT_ID.slice(-6)}
          </a>
          {config && (
            <span className="pill-ok">
              Domain {config.localDomain} · Max Relayer Cap {(config.maxRelayerFeeBps / 100).toFixed(2)}%
            </span>
          )}
        </div>
      </header>

      {error && <div className="alert-error">{error}</div>}

      {config && (
        <section className="grid">
          <div className="card">
            <div className="muted">Circle MessageTransmitterV2</div>
            <div className="mono">{config.messageTransmitter.slice(0, 14)}...{config.messageTransmitter.slice(-6)}</div>
          </div>
          <div className="card">
            <div className="muted">Circle TokenMessengerMinterV2</div>
            <div className="mono">{config.tokenMessenger.slice(0, 14)}...{config.tokenMessenger.slice(-6)}</div>
          </div>
          <div className="card">
            <div className="muted">Native Stellar USDC SAC</div>
            <div className="mono">{config.usdcToken.slice(0, 14)}...{config.usdcToken.slice(-6)}</div>
          </div>
        </section>
      )}

      <section className="panel">
        <h2>1. Build &amp; Simulate Cross-Chain Landing Hook (Live On-Chain)</h2>
        <div className="form-grid">
          <label>
            Source Chain (CCTP V2)
            <select value={sourceDomain} onChange={(e) => setSourceDomain(Number(e.target.value))}>
              {SOURCE_CHAINS.map((c) => (
                <option key={c.domain} value={c.domain}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Landing Action (Atomic on Stellar)
            <select value={action} onChange={(e) => setAction(e.target.value as ActionKind)}>
              <option value="Direct">Direct Transfer</option>
              <option value="Split">Atomic Split (Merchant + Treasury)</option>
              <option value="VaultDeposit">Fail-Safe Soroban Vault Deposit</option>
            </select>
          </label>
          <label>
            Amount (USDC)
            <input type="number" min="1" step="1" value={amountUsdc} onChange={(e) => setAmountUsdc(e.target.value)} />
          </label>
          <label>
            Invoice / Memo ID (u64)
            <input type="text" value={memoId} onChange={(e) => setMemoId(e.target.value)} />
          </label>
          <label className="span-2">
            Primary Stellar Recipient (G... or C...)
            <input type="text" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
          </label>
          {action === "Split" && (
            <>
              <label className="span-2">
                Secondary Split Destination (Treasury / Fee Receiver)
                <input type="text" value={splitTreasury} onChange={(e) => setSplitTreasury(e.target.value)} />
              </label>
              <label>
                Primary Share (bps / 10000)
                <input
                  type="number"
                  min="1"
                  max="9999"
                  value={splitPrimaryBps}
                  onChange={(e) => setSplitPrimaryBps(e.target.value)}
                />
              </label>
            </>
          )}
          {action === "VaultDeposit" && (
            <label className="span-2">
              Target Soroban Vault Contract (C...)
              <input type="text" value={vaultAddress} onChange={(e) => setVaultAddress(e.target.value)} />
            </label>
          )}
          <label>
            User Max Relayer Fee (USDC)
            <input type="number" step="0.05" value={maxRelayerFee} onChange={(e) => setMaxRelayerFee(e.target.value)} />
          </label>
          <label>
            Relayer Requested Fee (USDC)
            <input type="number" step="0.05" value={requestedFee} onChange={(e) => setRequestedFee(e.target.value)} />
          </label>
        </div>

        <button className="btn-primary" disabled={loading} onClick={() => void handleSimulate()}>
          {loading ? "Simulating on Stellar Testnet..." : "Simulate Landing & Compute 36B CRV1 Hook"}
        </button>

        {preview && (
          <div className="result-box">
            <div className="result-stats">
              <div>
                <span className="muted">Gross Minted</span>
                <strong className="num">{formatUsdc7(preview.grossAmount)}</strong>
              </div>
              <div>
                <span className="muted">Protocol-Capped Relayer Fee</span>
                <strong className="num">{formatUsdc7(preview.relayerFee)}</strong>
              </div>
              <div>
                <span className="muted">Net Delivered Atomically</span>
                <strong className="num ok-text">{formatUsdc7(preview.netAmount)}</strong>
              </div>
            </div>

            {preview.splitPayouts.length > 1 && (
              <div className="muted" style={{ marginTop: 10 }}>
                Atomic Split Payouts:{" "}
                {preview.splitPayouts.map((p, idx) => (
                  <span key={idx} className="tag-chip">
                    Leg {idx + 1}: {formatUsdc7(p)}
                  </span>
                ))}
              </div>
            )}

            <h3>Ready-to-Call EVM CCTP V2 Parameters (depositForBurnWithHook)</h3>
            <pre className="code-block">{`destinationDomain: 27 // Stellar
mintRecipient:     "${routerBytes32}" // ClearRailRouter (bytes32)
destinationCaller: "${routerBytes32}"
hookData (36B):    "${preview.hookCommitmentHex}" // "CRV1" || sha256(hook)`}</pre>
          </div>
        )}
      </section>

      <section className="panel">
        <h2>2. Live Circle IRIS V2 Sandbox Attestation Tracker</h2>
        <div className="inline-row">
          <input
            type="text"
            placeholder="Paste Base/Ethereum Sepolia burn tx hash (0x...)"
            value={irisTxHash}
            onChange={(e) => setIrisTxHash(e.target.value)}
            style={{ flex: 1 }}
          />
          <button className="btn-secondary" disabled={irisLoading || !irisTxHash.trim()} onClick={() => void handleIrisCheck()}>
            {irisLoading ? "Checking IRIS..." : "Check Circle Attestation"}
          </button>
        </div>
        {irisStatus && (
          <pre className="code-block" style={{ marginTop: 12 }}>
            {JSON.stringify(irisStatus, null, 2)}
          </pre>
        )}
      </section>
    </div>
  );
}
