import { useCallback, useEffect, useMemo, useState } from "react";
import { loadEnv } from "./env";
import {
  type ActionKind,
  type EvmTestnetKey,
  type IrisMessageStatus,
  type LandingPreviewView,
  type RouterConfigView,
  type RouterStatsView,
  burnOnEvmMetaMask,
  checkIrisAttestation,
  contractIdToBytes32Hex,
  encodeMuxedContractId,
  executeZeroXlmLandingTestnet,
  fetchRouterConfig,
  fetchRouterStats,
  formatUsdc7,
  parseUsdcToStroops,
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
  const [stats, setStats] = useState<RouterStatsView | null>(null);
  const [sourceDomain, setSourceDomain] = useState(6);
  const [burnNetwork, setBurnNetwork] = useState<EvmTestnetKey>("base-sepolia");
  const [amountUsdc, setAmountUsdc] = useState("100");
  const [recipient, setRecipient] = useState(env.VITE_SIM_SOURCE);
  const [action, setAction] = useState<ActionKind>("Split");
  const [splitTreasury, setSplitTreasury] = useState(
    "GDOM2NU6JX2JYZ3PUUOYIKHK3CJEWXJNVZ6ZUWJMSLQWCLBBGRHCRIEH",
  );
  const [splitPrimaryBps, setSplitPrimaryBps] = useState("9500");
  const [vaultAddress, setVaultAddress] = useState(env.VITE_DEMO_VAULT_ID);
  const [maxRelayerFee, setMaxRelayerFee] = useState("0.50");
  const [requestedFee, setRequestedFee] = useState("0.25");
  const [memoId, setMemoId] = useState("20261218");

  const [preview, setPreview] = useState<LandingPreviewView | null>(null);
  const [loading, setLoading] = useState(false);
  const [burnLoading, setBurnLoading] = useState(false);
  const [burnTxHash, setBurnTxHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [irisTxHash, setIrisTxHash] = useState("");
  const [irisStatus, setIrisStatus] = useState<IrisMessageStatus | null>(null);
  const [irisLoading, setIrisLoading] = useState(false);
  const [landingLoading, setLandingLoading] = useState(false);
  const [landingResult, setLandingResult] = useState<{ hash: string; via: string } | null>(null);

  const [bridgeOutInput, setBridgeOutInput] = useState("25.0000000");

  const refreshMeta = useCallback(async () => {
    try {
      const [cfg, st] = await Promise.all([fetchRouterConfig(env), fetchRouterStats(env)]);
      setConfig(cfg);
      setStats(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load router telemetry");
    }
  }, [env]);

  useEffect(() => {
    void refreshMeta();
  }, [refreshMeta]);

  const bridgeOutCheck = useMemo(() => {
    try {
      const stroops = parseUsdcToStroops(bridgeOutInput);
      const valid = stroops > 0n && stroops % 10n === 0n;
      const dust = stroops % 10n;
      return { valid, stroops, dust, err: null as string | null };
    } catch (e) {
      return {
        valid: false,
        stroops: 0n,
        dust: 0n,
        err: e instanceof Error ? e.message : "Invalid amount",
      };
    }
  }, [bridgeOutInput]);

  async function handleSimulate() {
    setLoading(true);
    setError(null);
    try {
      const res = await simulateLandingOnChain(env, {
        grossAmountUsdc: amountUsdc,
        requestedRelayerFeeUsdc: requestedFee,
        maxRelayerFeeUsdc: maxRelayerFee,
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

  function handleUseMuxedW() {
    try {
      const mId = BigInt(memoId.trim() || "20261218");
      const wAddr = encodeMuxedContractId(env.VITE_DEMO_VAULT_ID, mId);
      setRecipient(wAddr);
      setAction("Direct");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to derive CAP-84 W... address");
    }
  }

  async function handleEvmBurn() {
    if (!preview) return;
    setBurnLoading(true);
    setError(null);
    setBurnTxHash(null);
    try {
      const { burnTxHash: tx, sourceDomain: domain } = await burnOnEvmMetaMask({
        network: burnNetwork,
        amountUsdc,
        routerBytes32Hex: routerBytes32,
        hookCommitmentHex: preview.hookCommitmentHex as `0x${string}`,
      });
      setBurnTxHash(tx);
      setSourceDomain(domain);
      setIrisTxHash(tx);
    } catch (e) {
      setError(e instanceof Error ? e.message : "EVM burn failed");
    } finally {
      setBurnLoading(false);
    }
  }

  async function handleIrisCheck() {
    if (!irisTxHash.trim()) return;
    setIrisLoading(true);
    setError(null);
    setLandingResult(null);
    try {
      const st = await checkIrisAttestation(env, sourceDomain, irisTxHash);
      setIrisStatus(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : "IRIS Sandbox lookup failed");
    } finally {
      setIrisLoading(false);
    }
  }

  async function handleExecuteZeroXlmLanding() {
    if (!irisStatus?.message || !irisStatus?.attestation) return;
    setLandingLoading(true);
    setError(null);
    try {
      const res = await executeZeroXlmLandingTestnet(env, {
        messageHex: irisStatus.message,
        attestationHex: irisStatus.attestation,
        requestedFeeUsdc: requestedFee,
        hook: {
          recipient: recipient.trim(),
          action,
          splitTreasury: splitTreasury.trim(),
          splitPrimaryBps: Number.parseInt(splitPrimaryBps, 10) || 9500,
          vaultAddress: vaultAddress.trim(),
          maxRelayerFee: parseUsdcToStroops(maxRelayerFee),
          memoId: BigInt(memoId.trim() || "0"),
        },
      });
      setLandingResult(res);
      await refreshMeta();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Zero-XLM landing execution failed");
    } finally {
      setLandingLoading(false);
    }
  }

  return (
    <div className="shell">
      <header className="hero">
        <div className="badge">CIRCLE CCTP V2 · DOMAIN 27 · v0.2.0 CAP-84 MUXED ROUTER</div>
        <h1>ClearRail</h1>
        <p className="subtitle">
          Composable cross-chain USDC onboarding from <strong>Base, Ethereum, Arbitrum &amp; Solana</strong>{" "}
          into <strong>Stellar Protocol 30</strong>. Features 36-byte <code>CRV1</code> SHA-256 hook
          commitments, native <strong>CAP-84 <code>W...</code>/<code>M...</code></strong> muxed routing,
          fail-safe <code>ClaimableCredit</code> escrow, and outbound 7→6 decimal dust protection.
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
          <a
            className="pill-link"
            href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_DEMO_VAULT_ID}`}
            target="_blank"
            rel="noreferrer"
          >
            Demo Vault: {env.VITE_DEMO_VAULT_ID.slice(0, 8)}...{env.VITE_DEMO_VAULT_ID.slice(-6)}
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
            <div className="muted">Live Router Telemetry</div>
            <div className="mono">
              {stats
                ? `In: ${stats.totalLandings.toString()} · Out: ${stats.totalBridgeOuts.toString()} · Escrowed: ${formatUsdc7(stats.claimableTotal)}`
                : "..."}
            </div>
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
            Amount (USDC, exact BigInt 7-dec)
            <input type="text" value={amountUsdc} onChange={(e) => setAmountUsdc(e.target.value)} />
          </label>
          <label>
            Invoice / Memo ID (u64)
            <input type="text" value={memoId} onChange={(e) => setMemoId(e.target.value)} />
          </label>
          <label className="span-2">
            Primary Stellar Recipient (G..., C..., M..., or CAP-84 W...)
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
            <input type="text" value={maxRelayerFee} onChange={(e) => setMaxRelayerFee(e.target.value)} />
          </label>
          <label>
            Relayer Requested Fee (USDC)
            <input type="text" value={requestedFee} onChange={(e) => setRequestedFee(e.target.value)} />
          </label>
        </div>

        <div className="inline-row">
          <button className="btn-primary" disabled={loading} onClick={() => void handleSimulate()}>
            {loading ? "Simulating on Stellar Testnet..." : "Simulate Landing & Compute 36B CRV1 Hook"}
          </button>
          <button className="btn-secondary" type="button" onClick={handleUseMuxedW}>
            Use CAP-84 W... Muxed Contract Recipient
          </button>
        </div>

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
              <div className="muted spaced-top">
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

            <div className="inline-row spaced-top">
              <select
                aria-label="MetaMask burn network"
                value={burnNetwork}
                onChange={(e) => setBurnNetwork(e.target.value as EvmTestnetKey)}
              >
                <option value="base-sepolia">Base Sepolia (Domain 6)</option>
                <option value="eth-sepolia">Ethereum Sepolia (Domain 0)</option>
              </select>
              <button
                className="btn-secondary"
                disabled={burnLoading}
                onClick={() => void handleEvmBurn()}
              >
                {burnLoading
                  ? "Sending MetaMask Tx..."
                  : burnNetwork === "base-sepolia"
                    ? "Burn on Base Sepolia (MetaMask)"
                    : "Burn on Ethereum Sepolia (MetaMask)"}
              </button>
              {burnTxHash && (
                <span className="muted">
                  Burn Tx: <code>{burnTxHash.slice(0, 14)}...{burnTxHash.slice(-8)}</code>
                </span>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="panel">
        <h2>2. Live Circle IRIS V2 Sandbox Attestation Tracker &amp; Zero-XLM Relayer</h2>
        <div className="inline-row">
          <input
            className="flex-1"
            type="text"
            placeholder="Paste Base/Ethereum Sepolia burn tx hash (0x...) or Solana sig"
            value={irisTxHash}
            onChange={(e) => setIrisTxHash(e.target.value)}
          />
          <button
            className="btn-secondary"
            disabled={irisLoading || !irisTxHash.trim()}
            onClick={() => void handleIrisCheck()}
          >
            {irisLoading ? "Checking IRIS..." : "Check Circle Attestation"}
          </button>
        </div>
        {irisStatus && (
          <div className="spaced-top">
            <pre className="code-block">{JSON.stringify(irisStatus, null, 2)}</pre>
            {irisStatus.status === "complete" && irisStatus.message && irisStatus.attestation && (
              <div className="inline-row spaced-top">
                <button
                  className="btn-primary"
                  disabled={landingLoading}
                  onClick={() => void handleExecuteZeroXlmLanding()}
                >
                  {landingLoading
                    ? "Settling on Stellar Testnet..."
                    : "Execute Zero-XLM Landing on Stellar Testnet"}
                </button>
              </div>
            )}
          </div>
        )}
        {landingResult && (
          <div className="alert-ok">
            Settled via <code>{landingResult.via}</code>:{" "}
            <a
              className="inline-link"
              href={`https://lab.stellar.org/r/testnet/tx/${landingResult.hash}`}
              target="_blank"
              rel="noreferrer"
            >
              {landingResult.hash.slice(0, 16)}...{landingResult.hash.slice(-10)}
            </a>
          </div>
        )}
      </section>

      <section className="panel">
        <h2>3. Outbound bridge_out Preview &amp; 7→6 Decimal Dust Guard</h2>
        <p className="muted">
          Stellar USDC uses 7 decimals while EVM/Solana USDC uses 6. ClearRail blocks burns where{" "}
          <code>stroops % 10 != 0</code> and automatically branches empty hooks to{" "}
          <code>deposit_for_burn</code> (avoiding Circle&apos;s <code>HookDataEmpty #7107</code> revert).
        </p>
        <div className="inline-row">
          <input
            className="flex-1"
            type="text"
            value={bridgeOutInput}
            onChange={(e) => setBridgeOutInput(e.target.value)}
            placeholder="e.g. 25.0000000 or 25.0000005"
          />
          <span className={bridgeOutCheck.valid ? "pill-ok" : "pill-danger"}>
            {bridgeOutCheck.err
              ? bridgeOutCheck.err
              : bridgeOutCheck.valid
                ? `SAFE (${bridgeOutCheck.stroops.toString()} stroops % 10 == 0)`
                : `BLOCKED: DustPrecisionLoss (${bridgeOutCheck.dust.toString()} stroops lost)`}
          </span>
        </div>
      </section>
    </div>
  );
}
