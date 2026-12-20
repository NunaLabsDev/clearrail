import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { loadEnv } from "./env";
import {
  ATTACK_SPECS,
  VERIFIED_PROOFS,
  type ActionKind,
  type AttackTestId,
  type AttackTestResult,
  type DisplayCurrency,
  type EvmTestnetKey,
  type IrisMessageStatus,
  type LandingPreviewView,
  type LandingReceiptView,
  type ReflectorRatesView,
  type RouterConfigView,
  type RouterStatsView,
  burnOnEvmMetaMask,
  checkIrisAttestation,
  contractIdToBytes32Hex,
  encodeMuxedContractId,
  estimateGasUsd,
  executeZeroXlmLandingTestnet,
  fetchLandingReceipt,
  fetchReflectorRates,
  fetchRouterConfig,
  fetchRouterStats,
  formatInCurrency,
  formatUsdc7,
  formatXlmUsd,
  parseUsdcToStroops,
  runSecurityAttackTest,
  simulateLandingOnChain,
} from "./clearrail";

const SOURCE_CHAINS = [
  { label: "Base Sepolia", domain: 6 },
  { label: "Ethereum Sepolia", domain: 0 },
  { label: "Arbitrum Sepolia", domain: 3 },
  { label: "Solana Devnet", domain: 5 },
];

const CURRENCIES: DisplayCurrency[] = ["USD", "BRL", "ARS", "EUR", "THB"];
const QUICK_AMOUNTS = ["10", "50", "100", "500"];

type PresetId = "send-home" | "auto-save" | "passkey-direct";

interface PresetDef {
  id: PresetId;
  title: string;
  caption: string;
  tag: string;
  action: ActionKind;
  amount: string;
  sourceDomain: number;
  splitPct: number;
  memoId: string;
}

const PRESETS: PresetDef[] = [
  {
    id: "send-home",
    title: "Send Home & Save",
    caption: "Split one transfer automatically: family gets 80%, savings gets 20%.",
    tag: "Split",
    action: "Split",
    amount: "100",
    sourceDomain: 6,
    splitPct: 80,
    memoId: "20261220",
  },
  {
    id: "auto-save",
    title: "Auto-Save in Vault",
    caption: "Deposit arriving USDC straight into a Soroban vault in one click.",
    tag: "Vault",
    action: "VaultDeposit",
    amount: "50",
    sourceDomain: 0,
    splitPct: 80,
    memoId: "20261219",
  },
  {
    id: "passkey-direct",
    title: "Direct to Passkey Wallet",
    caption: "Deliver directly with CAP-84 W... invoice tracking and zero XLM setup.",
    tag: "Direct",
    action: "Direct",
    amount: "25",
    sourceDomain: 6,
    splitPct: 80,
    memoId: "20261221",
  },
];

interface ProofCheckState {
  status: "idle" | "checking" | "verified" | "error";
  irisStatus?: string;
  receipt?: LandingReceiptView | null;
  error?: string;
}

export function App() {
  const env = useMemo(() => loadEnv(), []);
  const routerBytes32 = useMemo(
    () => contractIdToBytes32Hex(env.VITE_CONTRACT_ID),
    [env.VITE_CONTRACT_ID],
  );

  const [config, setConfig] = useState<RouterConfigView | null>(null);
  const [stats, setStats] = useState<RouterStatsView | null>(null);
  const [rates, setRates] = useState<ReflectorRatesView | null>(null);
  const [currency, setCurrency] = useState<DisplayCurrency>("USD");

  const [activePreset, setActivePreset] = useState<PresetId>("send-home");
  const [sourceDomain, setSourceDomain] = useState(6);
  const [burnNetwork, setBurnNetwork] = useState<EvmTestnetKey>("base-sepolia");
  const [amountUsdc, setAmountUsdc] = useState("100");
  const [recipient, setRecipient] = useState(env.VITE_SIM_SOURCE);
  const [action, setAction] = useState<ActionKind>("Split");
  const [splitTreasury, setSplitTreasury] = useState(env.VITE_DEMO_SECONDARY_RECIPIENT);
  const [splitPct, setSplitPct] = useState(80);
  const [vaultAddress, setVaultAddress] = useState(env.VITE_DEMO_VAULT_ID);
  const [maxRelayerFee, setMaxRelayerFee] = useState("0.50");
  const [requestedFee, setRequestedFee] = useState("0.25");
  const [memoId, setMemoId] = useState("20261220");

  const [preview, setPreview] = useState<LandingPreviewView | null>(null);
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);

  const [burnLoading, setBurnLoading] = useState(false);
  const [burnTxHash, setBurnTxHash] = useState<string | null>(null);
  const [irisTxHash, setIrisTxHash] = useState("");
  const [irisStatus, setIrisStatus] = useState<IrisMessageStatus | null>(null);
  const [irisLoading, setIrisLoading] = useState(false);
  const [landingLoading, setLandingLoading] = useState(false);
  const [landingResult, setLandingResult] = useState<{ hash: string; via: string } | null>(null);
  const [devError, setDevError] = useState<string | null>(null);

  const [bridgeOutInput, setBridgeOutInput] = useState("25.0000000");

  const [attackResults, setAttackResults] = useState<Partial<Record<AttackTestId, AttackTestResult>>>({});
  const [attackRunning, setAttackRunning] = useState<Partial<Record<AttackTestId, boolean>>>({});
  const [runningAllAttacks, setRunningAllAttacks] = useState(false);

  const [proofChecks, setProofChecks] = useState<Record<string, ProofCheckState>>({});
  const [verifyingAllProofs, setVerifyingAllProofs] = useState(false);

  const initialSimDone = useRef(false);

  const refreshMeta = useCallback(async () => {
    const [cfgRes, stRes, rateRes] = await Promise.allSettled([
      fetchRouterConfig(env),
      fetchRouterStats(env),
      fetchReflectorRates(env),
    ]);
    if (cfgRes.status === "fulfilled") setConfig(cfgRes.value);
    if (stRes.status === "fulfilled") setStats(stRes.value);
    if (rateRes.status === "fulfilled") setRates(rateRes.value);
  }, [env]);

  const runSimulation = useCallback(
    async (override?: {
      grossAmountUsdc?: string;
      action?: ActionKind;
      recipient?: string;
      splitPct?: number;
      memoId?: string;
      requestedFee?: string;
      maxFee?: string;
    }) => {
      setSimLoading(true);
      setSimError(null);
      const nextAmount = override?.grossAmountUsdc ?? amountUsdc;
      const nextAction = override?.action ?? action;
      const nextRecipient = (override?.recipient ?? recipient).trim();
      const nextSplitPct = override?.splitPct ?? splitPct;
      const nextMemo = (override?.memoId ?? memoId).trim() || "0";
      const nextReqFee = override?.requestedFee ?? requestedFee;
      const nextMaxFee = override?.maxFee ?? maxRelayerFee;
      try {
        const res = await simulateLandingOnChain(env, {
          grossAmountUsdc: nextAmount,
          requestedRelayerFeeUsdc: nextReqFee,
          maxRelayerFeeUsdc: nextMaxFee,
          recipient: nextRecipient,
          action: nextAction,
          splitTreasury: splitTreasury.trim(),
          splitPrimaryBps: Math.min(9900, Math.max(100, Math.round(nextSplitPct * 100))),
          vaultAddress: vaultAddress.trim(),
          memoId: BigInt(nextMemo),
        });
        setPreview(res);
      } catch (e) {
        setSimError(e instanceof Error ? e.message : "On-chain simulation failed");
      } finally {
        setSimLoading(false);
      }
    },
    [action, amountUsdc, env, maxRelayerFee, memoId, recipient, requestedFee, splitPct, splitTreasury, vaultAddress],
  );

  useEffect(() => {
    void refreshMeta();
    if (!initialSimDone.current) {
      initialSimDone.current = true;
      void runSimulation({
        grossAmountUsdc: "100",
        action: "Split",
        recipient: env.VITE_SIM_SOURCE,
        splitPct: 80,
        memoId: "20261220",
      });
    }
  }, [env.VITE_SIM_SOURCE, refreshMeta, runSimulation]);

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

  function handleSelectPreset(preset: PresetDef) {
    setActivePreset(preset.id);
    setAction(preset.action);
    setAmountUsdc(preset.amount);
    setSourceDomain(preset.sourceDomain);
    setSplitPct(preset.splitPct);
    setMemoId(preset.memoId);

    let nextRecipient = env.VITE_SIM_SOURCE;
    if (preset.id === "passkey-direct") {
      try {
        nextRecipient = encodeMuxedContractId(env.VITE_DEMO_VAULT_ID, BigInt(preset.memoId));
      } catch {
        nextRecipient = env.VITE_SIM_SOURCE;
      }
    }
    setRecipient(nextRecipient);
    void runSimulation({
      grossAmountUsdc: preset.amount,
      action: preset.action,
      recipient: nextRecipient,
      splitPct: preset.splitPct,
      memoId: preset.memoId,
    });
  }

  function handleUseMuxedW() {
    try {
      const mId = BigInt(memoId.trim() || "20261221");
      const wAddr = encodeMuxedContractId(env.VITE_DEMO_VAULT_ID, mId);
      setRecipient(wAddr);
      setAction("Direct");
      setDevError(null);
    } catch (e) {
      setDevError(e instanceof Error ? e.message : "Failed to derive CAP-84 W... address");
    }
  }

  async function handleEvmBurn() {
    if (!preview) return;
    setBurnLoading(true);
    setDevError(null);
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
      setDevError(e instanceof Error ? e.message : "EVM burn failed");
    } finally {
      setBurnLoading(false);
    }
  }

  async function handleIrisCheck() {
    if (!irisTxHash.trim()) return;
    setIrisLoading(true);
    setDevError(null);
    setLandingResult(null);
    try {
      const st = await checkIrisAttestation(env, sourceDomain, irisTxHash);
      setIrisStatus(st);
    } catch (e) {
      setDevError(e instanceof Error ? e.message : "IRIS Sandbox lookup failed");
    } finally {
      setIrisLoading(false);
    }
  }

  async function handleExecuteZeroXlmLanding() {
    if (!irisStatus?.message || !irisStatus?.attestation) return;
    setLandingLoading(true);
    setDevError(null);
    try {
      const res = await executeZeroXlmLandingTestnet(env, {
        messageHex: irisStatus.message,
        attestationHex: irisStatus.attestation,
        requestedFeeUsdc: requestedFee,
        hook: {
          recipient: recipient.trim(),
          action,
          splitTreasury: splitTreasury.trim(),
          splitPrimaryBps: Math.min(9900, Math.max(100, Math.round(splitPct * 100))),
          vaultAddress: vaultAddress.trim(),
          maxRelayerFee: parseUsdcToStroops(maxRelayerFee),
          memoId: BigInt(memoId.trim() || "0"),
        },
      });
      setLandingResult(res);
      await refreshMeta();
    } catch (e) {
      setDevError(e instanceof Error ? e.message : "Zero-XLM landing execution failed");
    } finally {
      setLandingLoading(false);
    }
  }

  async function handleRunAttack(attackId: AttackTestId) {
    setAttackRunning((prev) => ({ ...prev, [attackId]: true }));
    const res = await runSecurityAttackTest(env, attackId);
    setAttackResults((prev) => ({ ...prev, [attackId]: res }));
    setAttackRunning((prev) => ({ ...prev, [attackId]: false }));
  }

  async function handleRunAllAttacks() {
    setRunningAllAttacks(true);
    for (const spec of ATTACK_SPECS) {
      setAttackRunning((prev) => ({ ...prev, [spec.id]: true }));
      const res = await runSecurityAttackTest(env, spec.id);
      setAttackResults((prev) => ({ ...prev, [spec.id]: res }));
      setAttackRunning((prev) => ({ ...prev, [spec.id]: false }));
    }
    setRunningAllAttacks(false);
  }

  async function handleVerifyAllProofs() {
    setVerifyingAllProofs(true);
    const initial: Record<string, ProofCheckState> = {};
    for (const p of VERIFIED_PROOFS) {
      initial[p.id] = { status: "checking" };
    }
    setProofChecks(initial);

    await Promise.allSettled(
      VERIFIED_PROOFS.map(async (proof) => {
        try {
          const [irisRes, receiptRes] = await Promise.all([
            checkIrisAttestation(env, proof.sourceDomain, proof.irisTxHash),
            proof.nonceHex ? fetchLandingReceipt(env, proof.sourceDomain, proof.nonceHex) : Promise.resolve(null),
          ]);
          setProofChecks((prev) => ({
            ...prev,
            [proof.id]: {
              status: irisRes.status === "complete" ? "verified" : "error",
              irisStatus: irisRes.status,
              receipt: receiptRes,
            },
          }));
        } catch (e) {
          setProofChecks((prev) => ({
            ...prev,
            [proof.id]: {
              status: "error",
              error: e instanceof Error ? e.message : "Check failed",
            },
          }));
        }
      }),
    );
    setVerifyingAllProofs(false);
  }

  const passedAttacksCount = useMemo(
    () => ATTACK_SPECS.filter((s) => attackResults[s.id]?.passed).length,
    [attackResults],
  );

  const selectedChainLabel =
    SOURCE_CHAINS.find((c) => c.domain === sourceDomain)?.label ?? `Domain ${sourceDomain}`;

  const fmtAmount = (stroops: bigint) => formatInCurrency(stroops, currency, rates);

  const isFiatAvailable = (c: DisplayCurrency) =>
    c === "USD" || Boolean(rates?.fxUsdPerUnit14[c]);

  return (
    <div className="shell">
      <header className="hero">
        <div className="hero-top">
          <span className="status-pill">Live on Stellar Testnet · No Wallet Required</span>
        </div>
        <h1>ClearRail</h1>
        <p className="hero-lead">
          Move digital dollars (USDC) from Ethereum or Base to Stellar — no gas setup, automatic splits,
          and unbreakable safety rails.
        </p>
        <div className="eco-strip">
          <span className="eco-chip">Circle CCTP V2 · Native USDC</span>
          <span className="eco-chip">Reflector · On-Chain FX &amp; Gas Oracle</span>
          <span className="eco-chip">Passkey Smart Accounts Ready</span>
        </div>
        <div className="cta-row">
          <a className="btn btn-cta" href="#simulator">
            Try Live Simulator
          </a>
          <a className="btn btn-glass" href="#security">
            Try to Break It
          </a>
        </div>
      </header>

      <main>
        <section id="simulator" className="panel">
          <div className="section-head">
            <div>
              <h2>1. See How Your Money Arrives</h2>
              <p className="muted">
                Pick a real-world scenario below. Every number comes live from{" "}
                <code>ClearRailRouter</code> on Stellar Testnet.
              </p>
            </div>
            <div className="currency-switch" role="group" aria-label="Display currency from Reflector FX">
              {CURRENCIES.map((c) => {
                const available = isFiatAvailable(c);
                return (
                  <button
                    key={c}
                    type="button"
                    disabled={!available}
                    className={currency === c ? "curr-pill curr-pill-active" : "curr-pill"}
                    onClick={() => setCurrency(c)}
                  >
                    {c}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="oracle-bar">
            <span>
              <strong>Reflector Live:</strong> XLM{" "}
              <span className="num">{formatXlmUsd(rates?.xlmUsd14 ?? null)}</span>
            </span>
            <span className="dot-sep" aria-hidden="true">
              ·
            </span>
            <span>
              Sponsored Stellar Gas:{" "}
              <span className="num">{estimateGasUsd(rates?.xlmUsd14 ?? null)}</span> (receiver pays{" "}
              <strong>$0 XLM</strong>)
            </span>
            <a
              className="subtle-link"
              href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_REFLECTOR_FX_ID}`}
              target="_blank"
              rel="noreferrer"
            >
              Inspect Reflector Oracle ↗
            </a>
          </div>

          <div className="preset-grid">
            {PRESETS.map((preset) => {
              const selected = activePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={selected ? "preset-card preset-card-active" : "preset-card"}
                  onClick={() => handleSelectPreset(preset)}
                >
                  <div className="preset-top">
                    <span className="preset-title">{preset.title}</span>
                    <span className="preset-tag">{preset.tag}</span>
                  </div>
                  <p className="preset-caption">{preset.caption}</p>
                  <div className="preset-meta">
                    ${preset.amount} USDC ·{" "}
                    {SOURCE_CHAINS.find((c) => c.domain === preset.sourceDomain)?.label}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="simple-controls">
            <label className="field">
              <span>From Chain</span>
              <select
                value={sourceDomain}
                onChange={(e) => setSourceDomain(Number(e.target.value))}
              >
                {SOURCE_CHAINS.map((c) => (
                  <option key={c.domain} value={c.domain}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="field">
              <label htmlFor="sim-amount">Amount (USDC)</label>
              <input
                id="sim-amount"
                type="text"
                inputMode="decimal"
                value={amountUsdc}
                onChange={(e) => setAmountUsdc(e.target.value)}
              />
              <div className="chip-row">
                {QUICK_AMOUNTS.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    className={amountUsdc === amt ? "amt-chip amt-chip-active" : "amt-chip"}
                    onClick={() => {
                      setAmountUsdc(amt);
                      void runSimulation({ grossAmountUsdc: amt });
                    }}
                  >
                    ${amt}
                  </button>
                ))}
              </div>
            </div>

            {action === "Split" && (
              <div className="field field-wide">
                <label htmlFor="split-slider">
                  Split Ratio: <strong>Primary {splitPct}%</strong> ·{" "}
                  <strong>Secondary {100 - splitPct}%</strong>
                </label>
                <input
                  id="split-slider"
                  className="range-input"
                  type="range"
                  min="10"
                  max="95"
                  step="5"
                  value={splitPct}
                  onChange={(e) => setSplitPct(Number(e.target.value))}
                />
              </div>
            )}

            <div className="field-action">
              <button
                type="button"
                className="btn btn-primary"
                disabled={simLoading}
                onClick={() => void runSimulation()}
              >
                {simLoading ? "Checking on Stellar..." : "Update Preview"}
              </button>
            </div>
          </div>

          {simError && <div className="alert-error">{simError}</div>}

          {preview && (
            <div className="flow-card" aria-live="polite">
              <div className="flow-grid">
                <div className="flow-step">
                  <span className="step-num">1. Sent</span>
                  <strong className="flow-val num">{fmtAmount(preview.grossAmount)}</strong>
                  <span className="step-sub">
                    {currency === "USD" ? "USDC" : formatUsdc7(preview.grossAmount)} from{" "}
                    {selectedChainLabel}
                  </span>
                </div>

                <div className="flow-arrow" aria-hidden="true">
                  →
                </div>

                <div className="flow-step">
                  <span className="step-num">2. Gas Sponsored</span>
                  <strong className="flow-val num">-{fmtAmount(preview.relayerFee)}</strong>
                  <span className="step-sub">
                    {config
                      ? `${(config.maxRelayerFeeBps / 100).toFixed(2)}% max on-chain cap`
                      : "Capped on-chain"}{" "}
                    · Receiver pays $0 XLM
                  </span>
                </div>

                <div className="flow-arrow" aria-hidden="true">
                  →
                </div>

                <div className="flow-step flow-step-ok">
                  <span className="step-num">3. Delivered Atomically</span>
                  <strong className="flow-val flow-val-ok num">{fmtAmount(preview.netAmount)}</strong>
                  <span className="step-sub">
                    {currency === "USD" ? "USDC" : formatUsdc7(preview.netAmount)} ·{" "}
                    {action === "Split"
                      ? `Split ${splitPct}% / ${100 - splitPct}% in 1 tx`
                      : action === "VaultDeposit"
                        ? "Straight into Soroban Vault"
                        : "Direct CAP-84 delivery"}
                  </span>
                </div>
              </div>

              {action === "Split" && preview.splitPayouts.length > 1 && (
                <div className="split-summary">
                  {preview.splitPayouts.map((payout, idx) => (
                    <div key={idx} className="split-pill">
                      <span>{idx === 0 ? "Primary recipient" : idx === 1 ? "Savings / Treasury" : "Remainder"}</span>
                      <strong className="num">
                        {fmtAmount(payout)}
                        {currency !== "USD" ? ` (${formatUsdc7(payout)})` : ""}
                      </strong>
                    </div>
                  ))}
                </div>
              )}

              <p className="safety-note">
                <strong>Fail-safe guarantee:</strong> If a destination wallet cannot accept USDC yet
                (for example, a missing trustline), the other transfers still complete and that share
                moves safely into <code>ClaimableCredit</code> escrow — never lost.
              </p>
            </div>
          )}

          <details className="dev-drawer">
            <summary>Developer Tools, Live MetaMask Burn &amp; IRIS Relayer</summary>
            <div className="dev-body">
              {devError && <div className="alert-error">{devError}</div>}

              <div className="form-grid">
                <label>
                  Landing Action
                  <select value={action} onChange={(e) => setAction(e.target.value as ActionKind)}>
                    <option value="Direct">Direct Transfer</option>
                    <option value="Split">Atomic Split</option>
                    <option value="VaultDeposit">Soroban Vault Deposit</option>
                  </select>
                </label>
                <label>
                  Invoice / Memo ID (u64)
                  <input type="text" value={memoId} onChange={(e) => setMemoId(e.target.value)} />
                </label>
                <label className="span-2">
                  Primary Stellar Recipient (G..., C..., M..., or CAP-84 W...)
                  <input
                    type="text"
                    value={recipient}
                    onChange={(e) => setRecipient(e.target.value)}
                  />
                </label>
                {action === "Split" && (
                  <label className="span-2">
                    Secondary Split Destination
                    <input
                      type="text"
                      value={splitTreasury}
                      onChange={(e) => setSplitTreasury(e.target.value)}
                    />
                  </label>
                )}
                {action === "VaultDeposit" && (
                  <label className="span-2">
                    Target Soroban Vault Contract (C...)
                    <input
                      type="text"
                      value={vaultAddress}
                      onChange={(e) => setVaultAddress(e.target.value)}
                    />
                  </label>
                )}
                <label>
                  User Max Relayer Fee (USDC)
                  <input
                    type="text"
                    value={maxRelayerFee}
                    onChange={(e) => setMaxRelayerFee(e.target.value)}
                  />
                </label>
                <label>
                  Relayer Requested Fee (USDC)
                  <input
                    type="text"
                    value={requestedFee}
                    onChange={(e) => setRequestedFee(e.target.value)}
                  />
                </label>
              </div>

              <div className="inline-row">
                <button
                  type="button"
                  className="btn btn-glass"
                  disabled={simLoading}
                  onClick={() => void runSimulation()}
                >
                  Re-compute 36B CRV1 Hook
                </button>
                <button type="button" className="btn btn-glass" onClick={handleUseMuxedW}>
                  Use CAP-84 W... Muxed Contract
                </button>
              </div>

              {preview && (
                <div className="dev-block">
                  <h3>EVM CCTP V2 Parameters (depositForBurnWithHook)</h3>
                  <pre className="code-block">{`destinationDomain: 27 // Stellar
mintRecipient:     "${routerBytes32}"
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
                      type="button"
                      className="btn btn-glass"
                      disabled={burnLoading}
                      onClick={() => void handleEvmBurn()}
                    >
                      {burnLoading ? "Sending MetaMask Tx..." : "Burn via MetaMask"}
                    </button>
                    {burnTxHash && (
                      <span className="muted">
                        Burn Tx: <code>{burnTxHash.slice(0, 14)}...{burnTxHash.slice(-8)}</code>
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className="dev-block">
                <h3>Circle IRIS V2 Attestation Tracker &amp; Zero-XLM Relayer</h3>
                <div className="inline-row">
                  <input
                    className="flex-1"
                    type="text"
                    placeholder="Paste Base/Ethereum Sepolia burn tx hash (0x...) or Solana sig"
                    value={irisTxHash}
                    onChange={(e) => setIrisTxHash(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-glass"
                    disabled={irisLoading || !irisTxHash.trim()}
                    onClick={() => void handleIrisCheck()}
                  >
                    {irisLoading ? "Checking..." : "Check IRIS"}
                  </button>
                </div>
                {irisStatus && (
                  <div className="spaced-top">
                    <pre className="code-block">{JSON.stringify(irisStatus, null, 2)}</pre>
                    {irisStatus.status === "complete" &&
                      irisStatus.message &&
                      irisStatus.attestation && (
                        <div className="inline-row spaced-top">
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={landingLoading}
                            onClick={() => void handleExecuteZeroXlmLanding()}
                          >
                            {landingLoading
                              ? "Settling on Stellar Testnet..."
                              : "Execute Zero-XLM Landing"}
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
              </div>

              <div className="dev-block">
                <h3>Outbound 7→6 Decimal Dust Guard (bridge_out)</h3>
                <p className="muted">
                  Stellar USDC uses 7 decimals while EVM/Solana uses 6. Try{" "}
                  <code>25.0000005</code> to see why dust truncation is blocked.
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
                        ? `SAFE (${bridgeOutCheck.stroops.toString()} % 10 == 0)`
                        : `BLOCKED (${bridgeOutCheck.dust.toString()} stroops lost)`}
                  </span>
                </div>
              </div>
            </div>
          </details>
        </section>

        <section id="security" className="panel">
          <div className="section-head">
            <div>
              <h2>2. Try to Break ClearRail</h2>
              <p className="muted">
                Every button fires a real simulation against our live Stellar Testnet contract. No
                wallet needed — see the contract refuse every attack.
              </p>
            </div>
            <div className="attack-summary">
              {passedAttacksCount > 0 && (
                <span className="pill-gold num">
                  {passedAttacksCount}/{ATTACK_SPECS.length} Blocked
                </span>
              )}
              <button
                type="button"
                className="btn btn-cta"
                disabled={runningAllAttacks}
                onClick={() => void handleRunAllAttacks()}
              >
                {runningAllAttacks ? "Running Attacks..." : "Run All 5 Attacks on Live Testnet"}
              </button>
            </div>
          </div>

          <div className="attack-list">
            {ATTACK_SPECS.map((spec) => {
              const res = attackResults[spec.id];
              const isRunning = Boolean(attackRunning[spec.id]);
              return (
                <div key={spec.id} className="attack-row">
                  <div className="attack-copy">
                    <div className="attack-title">{spec.title}</div>
                    <p className="attack-desc">
                      <strong>Attack:</strong> {spec.attempt}
                    </p>
                    <p className="attack-desc">
                      <strong>Rule:</strong> {spec.defense}
                    </p>
                    {res && (
                      <div className={res.passed ? "attack-result ok-text" : "attack-result danger-text"}>
                        <strong>{res.headline}</strong> · <code>{res.code}</code> ·{" "}
                        <span className="num">{res.elapsedMs} ms</span>
                        <div className="muted">{res.detail}</div>
                      </div>
                    )}
                  </div>
                  <div className="attack-action">
                    {res && (
                      <span className={res.passed ? "pill-ok" : "pill-danger"}>
                        {res.passed ? "Blocked" : "Failed"}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-glass btn-sm"
                      disabled={isRunning || runningAllAttacks}
                      onClick={() => void handleRunAttack(spec.id)}
                    >
                      {isRunning ? "Testing..." : res ? "Re-run" : "Test"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section id="proofs" className="panel">
          <div className="section-head">
            <div>
              <h2>3. Verified Live Cross-Chain Receipts</h2>
              <p className="muted">
                Three real USDC transfers settled across Ethereum Sepolia, Base Sepolia, and Stellar
                Testnet — including a Passkey Smart Account (<code>C...</code>).
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={verifyingAllProofs}
              onClick={() => void handleVerifyAllProofs()}
            >
              {verifyingAllProofs ? "Verifying Live..." : "Verify Live on Circle IRIS & Stellar"}
            </button>
          </div>

          <div className="proof-grid">
            {VERIFIED_PROOFS.map((proof) => {
              const check = proofChecks[proof.id];
              return (
                <article key={proof.id} className="proof-card">
                  <div className="proof-head">
                    <span className="preset-tag">{proof.tag}</span>
                    {check?.status === "verified" && (
                      <span className="pill-ok">IRIS: {check.irisStatus}</span>
                    )}
                    {check?.status === "checking" && <span className="muted">Checking...</span>}
                    {check?.status === "error" && (
                      <span className="pill-danger">{check.irisStatus ?? "Error"}</span>
                    )}
                  </div>
                  <h3>{proof.title}</h3>
                  <p className="muted">{proof.routeLabel}</p>
                  <div className="proof-amount num">{proof.amountLabel}</div>
                  {check?.receipt && (
                    <div className="receipt-line num">
                      On-chain receipt: {formatUsdc7(check.receipt.netAmount)} net (fee{" "}
                      {formatUsdc7(check.receipt.relayerFee)})
                    </div>
                  )}
                  <div className="proof-links">
                    <a
                      className="subtle-link"
                      href={`https://stellar.expert/explorer/testnet/tx/${proof.stellarTxHash}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Stellar Tx ↗
                    </a>
                    <a
                      className="subtle-link"
                      href={`${env.VITE_IRIS_API_URL}/${proof.sourceDomain}?transactionHash=${encodeURIComponent(proof.irisTxHash)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Circle IRIS ↗
                    </a>
                    {proof.externalExplorerUrl && (
                      <a
                        className="subtle-link"
                        href={proof.externalExplorerUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Etherscan ↗
                      </a>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      </main>

      <footer className="trust-footer">
        <div className="footer-stats">
          <div>
            <span className="muted">Inbound Landings</span>
            <strong className="num">{stats ? stats.totalLandings.toString() : "—"}</strong>
          </div>
          <div>
            <span className="muted">Outbound Bridges</span>
            <strong className="num">{stats ? stats.totalBridgeOuts.toString() : "—"}</strong>
          </div>
          <div>
            <span className="muted">Escrowed Credit</span>
            <strong className="num">{stats ? formatUsdc7(stats.claimableTotal) : "—"}</strong>
          </div>
          <div>
            <span className="muted">Protocol Fee Cap</span>
            <strong className="num">
              {config ? `${(config.maxRelayerFeeBps / 100).toFixed(2)}%` : "0.25%"}
            </strong>
          </div>
        </div>

        <div className="formal-strip">
          14 Rust Tests · 768 Fuzz Cases · 6 Kani Formal Proofs · 4 Z3 SMT Theorems · MIT Open Source
        </div>

        <div className="footer-links">
          <a href="https://github.com/NunaLabsDev/clearrail" target="_blank" rel="noreferrer">
            GitHub Repo ↗
          </a>
          <a
            href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_CONTRACT_ID}`}
            target="_blank"
            rel="noreferrer"
          >
            Router Contract ↗
          </a>
          <a
            href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_DEMO_VAULT_ID}`}
            target="_blank"
            rel="noreferrer"
          >
            Demo Vault ↗
          </a>
          <a
            href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_REFLECTOR_FX_ID}`}
            target="_blank"
            rel="noreferrer"
          >
            Reflector FX ↗
          </a>
          <a
            href={`https://lab.stellar.org/r/testnet/contract/${env.VITE_REFLECTOR_EXT_ID}`}
            target="_blank"
            rel="noreferrer"
          >
            Reflector Crypto ↗
          </a>
        </div>
      </footer>
    </div>
  );
}
