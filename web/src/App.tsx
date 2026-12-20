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
import {
  type DemoWalletsStatus,
  type InboundPresetMode,
  type LiveInboundRunState,
  type LiveMachineRunState,
  type SignerMode,
  createInitialInboundState,
  createInitialLiveMachineState,
  fetchDemoWalletsStatus,
  runLiveInboundMachine,
  runLiveTestnetMachine,
} from "./live-machine";

type LabTab = "inbound" | "outbound" | "errors";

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

const INBOUND_AMOUNTS: Array<"0.10" | "0.25" | "0.50"> = ["0.10", "0.25", "0.50"];

const INBOUND_MODES: Array<{ id: InboundPresetMode; label: string; desc: string }> = [
  {
    id: "split-failsafe",
    label: "80/20 Split + Fail-Safe Escrow",
    desc: "20% targets GDOM...RIEH (no trustline) → triggers live ClaimableCredit escrow.",
  },
  {
    id: "vault-deposit",
    label: "Auto-Deposit to Vault",
    desc: "Deposits net USDC directly into ClearRailDemoVault in the same transaction.",
  },
  {
    id: "direct-classic",
    label: "Direct to Stellar Wallet",
    desc: "Sends net USDC directly to primary demo wallet GBGB...WNPJ (0 XLM paid by receiver).",
  },
];

interface ProofCheckState {
  status: "idle" | "checking" | "verified" | "error";
  irisStatus?: string;
  receipt?: LandingReceiptView | null;
  error?: string;
}

function shortAddr(addr: string): string {
  if (addr.length <= 16) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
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
  const [wallets, setWallets] = useState<DemoWalletsStatus | null>(null);
  const [walletsLoading, setWalletsLoading] = useState(false);
  const [currency, setCurrency] = useState<DisplayCurrency>("USD");
  const [activeTab, setActiveTab] = useState<LabTab>("inbound");

  // Inbound (IDA: Sepolia -> Stellar) Live Machine
  const [inboundAmount, setInboundAmount] = useState<"0.10" | "0.25" | "0.50">("0.10");
  const [inboundMode, setInboundMode] = useState<InboundPresetMode>("split-failsafe");
  const [inboundState, setInboundState] = useState<LiveInboundRunState>(() =>
    createInitialInboundState("0.10", "split-failsafe"),
  );

  // Outbound (VUELTA: Stellar Passkey C... -> Sepolia / Base) Live Machine
  const [machineDest, setMachineDest] = useState<0 | 6>(0);
  const [machineMode, setMachineMode] = useState<SignerMode>("instant-p256");
  const [machineAmount, setMachineAmount] = useState("1");
  const [machineEvmRecipient, setMachineEvmRecipient] = useState(env.VITE_DEFAULT_EVM_RECIPIENT);
  const [machineState, setMachineState] = useState<LiveMachineRunState>(() =>
    createInitialLiveMachineState("instant-p256", "1", env.VITE_DEFAULT_EVM_RECIPIENT, 0),
  );

  // Inbound Simulator & Developer Drawer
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

  // Attacks & Historical Proofs
  const [attackResults, setAttackResults] = useState<Partial<Record<AttackTestId, AttackTestResult>>>({});
  const [attackRunning, setAttackRunning] = useState<Partial<Record<AttackTestId, boolean>>>({});
  const [runningAllAttacks, setRunningAllAttacks] = useState(false);
  const [proofChecks, setProofChecks] = useState<Record<string, ProofCheckState>>({});
  const [verifyingAllProofs, setVerifyingAllProofs] = useState(false);

  const initialSimDone = useRef(false);

  const refreshWallets = useCallback(async () => {
    setWalletsLoading(true);
    const data = await fetchDemoWalletsStatus();
    if (data) setWallets(data);
    setWalletsLoading(false);
  }, []);

  const refreshMeta = useCallback(async () => {
    const [cfgRes, stRes, rateRes, walletsRes] = await Promise.allSettled([
      fetchRouterConfig(env),
      fetchRouterStats(env),
      fetchReflectorRates(env),
      fetchDemoWalletsStatus(),
    ]);
    if (cfgRes.status === "fulfilled") setConfig(cfgRes.value);
    if (stRes.status === "fulfilled") setStats(stRes.value);
    if (rateRes.status === "fulfilled") setRates(rateRes.value);
    if (walletsRes.status === "fulfilled" && walletsRes.value) setWallets(walletsRes.value);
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
      try {
        const res = await simulateLandingOnChain(env, {
          grossAmountUsdc: override?.grossAmountUsdc ?? amountUsdc,
          requestedRelayerFeeUsdc: override?.requestedFee ?? requestedFee,
          maxRelayerFeeUsdc: override?.maxFee ?? maxRelayerFee,
          recipient: (override?.recipient ?? recipient).trim(),
          action: override?.action ?? action,
          splitTreasury: splitTreasury.trim(),
          splitPrimaryBps: Math.min(9900, Math.max(100, Math.round((override?.splitPct ?? splitPct) * 100))),
          vaultAddress: vaultAddress.trim(),
          memoId: BigInt((override?.memoId ?? memoId).trim() || "0"),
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
      return { valid, stroops, dust: stroops % 10n, err: null as string | null };
    } catch (e) {
      return {
        valid: false,
        stroops: 0n,
        dust: 0n,
        err: e instanceof Error ? e.message : "Invalid amount",
      };
    }
  }, [bridgeOutInput]);

  async function handleLaunchInbound() {
    const finalState = await runLiveInboundMachine(
      env,
      {
        amountUsdc: inboundAmount,
        mode: inboundMode,
        smartAccountAddress: machineState.smartAccountAddress,
      },
      (snap) => setInboundState(snap),
    );
    setInboundState(finalState);
    await refreshMeta();
  }

  async function handleLaunchOutbound() {
    const finalState = await runLiveTestnetMachine(
      env,
      {
        mode: machineMode,
        amountUsdc: machineAmount,
        evmRecipient: machineEvmRecipient,
        destinationDomain: machineDest,
      },
      (snap) => setMachineState(snap),
    );
    setMachineState(finalState);
    await refreshMeta();
  }

  function handleSelectDest(domain: 0 | 6) {
    setMachineDest(domain);
    setMachineState(createInitialLiveMachineState(machineMode, machineAmount, machineEvmRecipient, domain));
  }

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
      setRecipient(encodeMuxedContractId(env.VITE_DEMO_VAULT_ID, mId));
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
      setIrisStatus(await checkIrisAttestation(env, sourceDomain, irisTxHash));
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
    for (const p of VERIFIED_PROOFS) initial[p.id] = { status: "checking" };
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
  const isFiatAvailable = (c: DisplayCurrency) => c === "USD" || Boolean(rates?.fxUsdPerUnit14[c]);

  const anyInboundModeOptions = machineState.smartAccountAddress
    ? [
        ...INBOUND_MODES,
        {
          id: "direct-smart" as InboundPresetMode,
          label: `Direct to Session Passkey (${shortAddr(machineState.smartAccountAddress)})`,
          desc: "Delivers Sepolia USDC straight into the C... Smart Account you just deployed.",
        },
      ]
    : INBOUND_MODES;

  return (
    <div className="shell">
      <header className="hero">
        <div className="hero-top">
          <span className="status-pill">Live Two-Way Testnet Lab · Zero Secrets Exposed</span>
        </div>
        <h1>ClearRail</h1>
        <p className="hero-lead">
          Send real digital dollars (USDC) <strong>back and forth</strong> between Ethereum Sepolia
          and Stellar Testnet — zero gas setup, automatic splits, fail-safe escrow, and Passkey Smart
          Accounts.
        </p>

        <div className="oracle-bar">
          <span>
            <strong>Reflector Live:</strong> XLM{" "}
            <span className="num">{formatXlmUsd(rates?.xlmUsd14 ?? null)}</span>
          </span>
          <span className="dot-sep" aria-hidden="true">
            ·
          </span>
          <span>
            Sponsored Gas: <span className="num">{estimateGasUsd(rates?.xlmUsd14 ?? null)}</span>{" "}
            (receiver pays <strong>$0 XLM</strong>)
          </span>
          <div className="currency-switch" role="group" aria-label="Display currency from Reflector FX">
            {CURRENCIES.map((c) => (
              <button
                key={c}
                type="button"
                disabled={!isFiatAvailable(c)}
                className={currency === c ? "curr-pill curr-pill-active" : "curr-pill"}
                onClick={() => setCurrency(c)}
              >
                {c}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main>
        {/* LIVE TESTNET DEMO WALLETS STRIP */}
        <section className="wallets-strip" aria-label="Live Testnet demo wallets">
          <article className="wallet-card">
            <div className="wallet-head">
              <span className="preset-tag">Ethereum Sepolia · Domain 0</span>
              <span className="pill-idle">Keys Secured Server-Side</span>
            </div>
            <div className="wallet-addr num">
              {wallets ? shortAddr(wallets.sepolia.address) : "0xc51f...5B91"}
            </div>
            <div className="wallet-bals num">
              <strong>{wallets ? `${wallets.sepolia.usdc} USDC` : "—"}</strong>
              <span className="dot-sep">·</span>
              <span className="muted">{wallets ? `${wallets.sepolia.eth} ETH` : "—"}</span>
            </div>
            <div className="wallet-links">
              <a
                className="subtle-link"
                href={
                  wallets?.sepolia.explorerUrl ??
                  `https://sepolia.etherscan.io/address/${env.VITE_DEFAULT_EVM_RECIPIENT}`
                }
                target="_blank"
                rel="noreferrer"
              >
                Sepolia Etherscan ↗
              </a>
              <span className="muted">Never sent to browser</span>
            </div>
          </article>

          <article className="wallet-card">
            <div className="wallet-head">
              <span className="preset-tag">Stellar Testnet · Domain 27</span>
              <button
                type="button"
                className="refresh-btn"
                disabled={walletsLoading}
                onClick={() => void refreshWallets()}
              >
                {walletsLoading ? "Updating..." : "Refresh Balances"}
              </button>
            </div>
            <div className="wallet-row">
              <div>
                <div className="wallet-label">Primary (Has USDC Trustline)</div>
                <div className="wallet-addr num">{shortAddr(env.VITE_SIM_SOURCE)}</div>
              </div>
              <div className="wallet-right num">
                <strong>{wallets ? `${wallets.stellarPrimary.usdc} USDC` : "—"}</strong>
                <span className="muted">{wallets ? `${wallets.stellarPrimary.xlm} XLM` : "—"}</span>
              </div>
            </div>
            <div className="wallet-row">
              <div>
                <div className="wallet-label">Secondary (No Trustline · Escrow Test)</div>
                <div className="wallet-addr num">{shortAddr(env.VITE_DEMO_SECONDARY_RECIPIENT)}</div>
              </div>
              <div className="wallet-right num">
                <span className="pill-danger-sm">
                  {wallets?.stellarSecondary.hasUsdcTrustline ? "Trustline OK" : "No Trustline"}
                </span>
                <span className="muted">{wallets ? `${wallets.stellarSecondary.xlm} XLM` : "—"}</span>
              </div>
            </div>
            {machineState.smartAccountAddress && (
              <div className="wallet-row">
                <div>
                  <div className="wallet-label">Session Passkey Smart Account (C...)</div>
                  <div className="wallet-addr num">{shortAddr(machineState.smartAccountAddress)}</div>
                </div>
                <a
                  className="subtle-link"
                  href={`https://lab.stellar.org/r/testnet/contract/${machineState.smartAccountAddress}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Inspect C... ↗
                </a>
              </div>
            )}
            <div className="wallet-links">
              <a
                className="subtle-link"
                href={`https://stellar.expert/explorer/testnet/account/${env.VITE_SIM_SOURCE}`}
                target="_blank"
                rel="noreferrer"
              >
                Primary Explorer ↗
              </a>
              <a
                className="subtle-link"
                href={`https://stellar.expert/explorer/testnet/account/${env.VITE_DEMO_SECONDARY_RECIPIENT}`}
                target="_blank"
                rel="noreferrer"
              >
                Secondary Explorer ↗
              </a>
            </div>
          </article>
        </section>

        {/* 3-TAB TWO-WAY LIVE LAB */}
        <section id="live-lab" className="panel panel-highlight">
          <div className="tab-bar" role="tablist" aria-label="Live cross-chain lab modes">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "inbound"}
              className={activeTab === "inbound" ? "tab-btn tab-btn-active" : "tab-btn"}
              onClick={() => setActiveTab("inbound")}
            >
              Sepolia → Stellar (Inbound)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "outbound"}
              className={activeTab === "outbound" ? "tab-btn tab-btn-active" : "tab-btn"}
              onClick={() => setActiveTab("outbound")}
            >
              Stellar Passkey C... → EVM (Return)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "errors"}
              className={activeTab === "errors" ? "tab-btn tab-btn-active" : "tab-btn"}
              onClick={() => setActiveTab("errors")}
            >
              Live Errors &amp; VM Traces
            </button>
          </div>

          {activeTab === "inbound" && (
            <div className="tab-body">
              <div className="section-head">
                <div>
                  <h2>Real Inbound Transfer: Ethereum Sepolia → Stellar</h2>
                  <p className="muted">
                    Burns real USDC from the pre-funded Sepolia demo wallet (server-side secret,
                    capped at $0.50), polls Circle IRIS V2 live, and settles atomically on Stellar
                    with <strong>0 XLM</strong> paid by the recipient.
                  </p>
                </div>
              </div>

              <div className="machine-controls">
                <div className="field">
                  <span>Amount to Send from Sepolia</span>
                  <div className="chip-row">
                    {INBOUND_AMOUNTS.map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        disabled={inboundState.running}
                        className={inboundAmount === amt ? "amt-chip amt-chip-active" : "amt-chip"}
                        onClick={() => setInboundAmount(amt)}
                      >
                        ${amt} USDC
                      </button>
                    ))}
                  </div>
                  <span className="muted num">
                    {formatInCurrency(
                      BigInt(Math.round(Number(inboundAmount) * 10_000_000)),
                      currency,
                      rates,
                    )}{" "}
                    via Reflector FX
                  </span>
                </div>

                <div className="field-action">
                  <button
                    type="button"
                    className="btn btn-cta"
                    disabled={inboundState.running}
                    onClick={() => void handleLaunchInbound()}
                  >
                    {inboundState.running
                      ? "Bridging Sepolia → Stellar..."
                      : `Send Real $${inboundAmount} USDC: Sepolia → Stellar`}
                  </button>
                </div>
              </div>

              <div className="preset-grid spaced-top">
                {anyInboundModeOptions.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={inboundState.running}
                    className={
                      inboundMode === m.id ? "preset-card preset-card-active" : "preset-card"
                    }
                    onClick={() => setInboundMode(m.id)}
                  >
                    <div className="preset-title">{m.label}</div>
                    <p className="preset-caption">{m.desc}</p>
                  </button>
                ))}
              </div>

              {inboundState.error && <div className="alert-error spaced-top">{inboundState.error}</div>}

              <div className="pipeline" aria-live="polite">
                {inboundState.stages.map((stage) => (
                  <div
                    key={stage.id}
                    className={
                      stage.status === "done"
                        ? "stage-row stage-done"
                        : stage.status === "running"
                          ? "stage-row stage-active"
                          : stage.status === "error"
                            ? "stage-row stage-error"
                            : "stage-row"
                    }
                  >
                    <div className="stage-copy">
                      <div className="stage-title">{stage.title}</div>
                      <div className="muted">{stage.detail ?? stage.subtitle}</div>
                      <div className="stage-links">
                        {stage.txHash && stage.externalUrl && (
                          <a
                            className="subtle-link num"
                            href={stage.externalUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Tx {shortAddr(stage.txHash)} ↗
                          </a>
                        )}
                        {!stage.txHash && stage.externalUrl && (
                          <a
                            className="subtle-link"
                            href={stage.externalUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Inspect ↗
                          </a>
                        )}
                      </div>
                    </div>
                    <span
                      className={
                        stage.status === "done"
                          ? "pill-ok"
                          : stage.status === "running"
                            ? "pill-gold"
                            : stage.status === "error"
                              ? "pill-danger"
                              : "pill-idle"
                      }
                    >
                      {stage.status === "done"
                        ? "Confirmed"
                        : stage.status === "running"
                          ? "Running"
                          : stage.status === "error"
                            ? "Error"
                            : "Waiting"}
                    </span>
                  </div>
                ))}
              </div>

              {inboundState.landingsAfter !== undefined && inboundState.landingsBefore !== undefined && (
                <div className="diff-grid spaced-top">
                  <div className="diff-card">
                    <span className="muted">total_landings</span>
                    <strong className="num ok-text">
                      {inboundState.landingsBefore.toString()} →{" "}
                      {inboundState.landingsAfter.toString()}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">ClaimableCredit Escrow</span>
                    <strong className="num">
                      {inboundState.claimableBefore !== undefined &&
                      inboundState.claimableAfter !== undefined
                        ? `${formatUsdc7(inboundState.claimableBefore)} → ${formatUsdc7(inboundState.claimableAfter)}`
                        : "—"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">fallback_used</span>
                    <strong className="num">
                      {inboundState.receiptFallbackUsed === undefined
                        ? "—"
                        : inboundState.receiptFallbackUsed
                          ? "true (Escrowed Safely)"
                          : "false (Delivered)"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Total Run Time</span>
                    <strong className="num">
                      {inboundState.elapsedMs !== undefined
                        ? `${(inboundState.elapsedMs / 1000).toFixed(1)}s`
                        : "—"}
                    </strong>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === "outbound" && (
            <div className="tab-body">
              <div className="section-head">
                <div>
                  <h2>Real Return Transfer: Stellar Passkey (C...) → EVM</h2>
                  <p className="muted">
                    Deploys a real CAP-46 <code>AstroSmartAccount</code> (same WASM used by{" "}
                    <a
                      className="subtle-link"
                      href="https://t.me/AstroNunaWalletBot/wallet"
                      target="_blank"
                      rel="noreferrer"
                    >
                      AstroWallet ↗
                    </a>
                    ), swaps XLM → USDC on SDEX, signs <code>bridge_out</code> inside{" "}
                    <code>__check_auth</code>, and auto-mints back onto Ethereum Sepolia.
                  </p>
                </div>
              </div>

              <div className="controls-pair">
                <div className="mode-switch" role="group" aria-label="Destination chain">
                  <button
                    type="button"
                    disabled={machineState.running}
                    className={machineDest === 0 ? "curr-pill curr-pill-active" : "curr-pill"}
                    onClick={() => handleSelectDest(0)}
                  >
                    Ethereum Sepolia (Auto-Mints Back!)
                  </button>
                  <button
                    type="button"
                    disabled={machineState.running}
                    className={machineDest === 6 ? "curr-pill curr-pill-active" : "curr-pill"}
                    onClick={() => handleSelectDest(6)}
                  >
                    Base Sepolia (Domain 6)
                  </button>
                </div>

                <div className="mode-switch" role="group" aria-label="Passkey signing mode">
                  <button
                    type="button"
                    disabled={machineState.running}
                    className={
                      machineMode === "instant-p256" ? "curr-pill curr-pill-active" : "curr-pill"
                    }
                    onClick={() => setMachineMode("instant-p256")}
                  >
                    Instant Passkey (Browser)
                  </button>
                  <button
                    type="button"
                    disabled={machineState.running}
                    className={
                      machineMode === "hardware-passkey" ? "curr-pill curr-pill-active" : "curr-pill"
                    }
                    onClick={() => setMachineMode("hardware-passkey")}
                  >
                    Hardware Passkey (Fingerprint)
                  </button>
                </div>
              </div>

              <div className="machine-controls spaced-top">
                <div className="field">
                  <span>Amount to Return</span>
                  <div className="chip-row">
                    {["1", "2", "5"].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        disabled={machineState.running}
                        className={machineAmount === amt ? "amt-chip amt-chip-active" : "amt-chip"}
                        onClick={() => setMachineAmount(amt)}
                      >
                        {amt}.00 USDC
                      </button>
                    ))}
                  </div>
                </div>

                <label className="field field-wide">
                  <span>EVM Recipient (0x...)</span>
                  <input
                    type="text"
                    disabled={machineState.running}
                    value={machineEvmRecipient}
                    onChange={(e) => setMachineEvmRecipient(e.target.value)}
                    placeholder="0x..."
                  />
                </label>

                <div className="field-action">
                  <button
                    type="button"
                    className="btn btn-cta"
                    disabled={machineState.running}
                    onClick={() => void handleLaunchOutbound()}
                  >
                    {machineState.running
                      ? "Executing on Testnet..."
                      : machineDest === 0
                        ? "Run Passkey Bridge + Auto-Mint Sepolia"
                        : "Run Passkey Bridge → Base Sepolia"}
                  </button>
                </div>
              </div>

              {machineState.error && <div className="alert-error spaced-top">{machineState.error}</div>}

              <div className="pipeline spaced-top" aria-live="polite">
                {machineState.stages.map((stage) => (
                  <div
                    key={stage.id}
                    className={
                      stage.status === "done"
                        ? "stage-row stage-done"
                        : stage.status === "running"
                          ? "stage-row stage-active"
                          : stage.status === "error"
                            ? "stage-row stage-error"
                            : "stage-row"
                    }
                  >
                    <div className="stage-copy">
                      <div className="stage-title">{stage.title}</div>
                      <div className="muted">{stage.detail ?? stage.subtitle}</div>
                      <div className="stage-links">
                        {stage.txHash && (
                          <a
                            className="subtle-link num"
                            href={`https://stellar.expert/explorer/testnet/tx/${stage.txHash}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Tx {shortAddr(stage.txHash)} ↗
                          </a>
                        )}
                        {stage.ledger !== undefined && (
                          <span className="ledger-tag num">Ledger #{stage.ledger}</span>
                        )}
                        {stage.externalUrl && (
                          <a
                            className="subtle-link"
                            href={stage.externalUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Inspect ↗
                          </a>
                        )}
                      </div>
                    </div>
                    <span
                      className={
                        stage.status === "done"
                          ? "pill-ok"
                          : stage.status === "running"
                            ? "pill-gold"
                            : stage.status === "error"
                              ? "pill-danger"
                              : "pill-idle"
                      }
                    >
                      {stage.status === "done"
                        ? "Confirmed"
                        : stage.status === "running"
                          ? "Running"
                          : stage.status === "error"
                            ? "Error"
                            : "Waiting"}
                    </span>
                  </div>
                ))}
              </div>

              {machineState.bridgeOutsAfter !== undefined && machineState.bridgeOutsBefore !== undefined && (
                <div className="diff-grid spaced-top">
                  <div className="diff-card">
                    <span className="muted">total_bridge_outs</span>
                    <strong className="num ok-text">
                      {machineState.bridgeOutsBefore.toString()} →{" "}
                      {machineState.bridgeOutsAfter.toString()}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">C... Daily Spend</span>
                    <strong className="num">
                      {machineState.dailySpentStroops !== undefined
                        ? `${(Number(machineState.dailySpentStroops) / 1e7).toFixed(2)} USDC`
                        : "—"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">7→6 Dec Conversion</span>
                    <strong className="num">
                      {machineState.amountAtomic6 !== undefined
                        ? `${(machineState.amountAtomic6 * 10n).toString()} → ${machineState.amountAtomic6.toString()}`
                        : "—"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Total Run Time</span>
                    <strong className="num">
                      {machineState.elapsedMs !== undefined
                        ? `${(machineState.elapsedMs / 1000).toFixed(1)}s`
                        : "—"}
                    </strong>
                  </div>
                </div>
              )}

              {machineState.irisStatus && (
                <div className="iris-box spaced-top">
                  <div className="inline-row">
                    <span className={machineState.irisStatus === "complete" ? "pill-ok" : "pill-gold"}>
                      Circle IRIS V2: {machineState.irisStatus}
                    </span>
                    {machineState.sepoliaMintUrl && (
                      <a
                        className="subtle-link"
                        href={machineState.sepoliaMintUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Sepolia Mint Tx ↗
                      </a>
                    )}
                    {machineState.irisUrl && (
                      <a className="subtle-link" href={machineState.irisUrl} target="_blank" rel="noreferrer">
                        Raw IRIS JSON ↗
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === "errors" && (
            <div className="tab-body">
              <div className="section-head">
                <div>
                  <h2>Live Soroban VM Security Traces (5 Attacks)</h2>
                  <p className="muted">
                    Every call hits live Stellar Testnet RPC and prints the verbatim Host VM error
                    returned by <code>ClearRailRouter v0.2.0</code>.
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
                    {runningAllAttacks ? "Running Attacks..." : "Run All 5 Attacks"}
                  </button>
                </div>
              </div>

              <div className="callout-row">
                <span>
                  Want to watch a real missing-trustline transfer recover into{" "}
                  <code>ClaimableCredit</code> escrow on-chain?
                </span>
                <button
                  type="button"
                  className="btn btn-glass btn-sm"
                  onClick={() => {
                    setInboundMode("split-failsafe");
                    setActiveTab("inbound");
                  }}
                >
                  Test Missing-Trustline Live →
                </button>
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
                            <pre className="vm-trace">{`call:   ${res.rpcMethod}(${res.rpcInputSummary})
result: ${res.rawVmResponse}`}</pre>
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
            </div>
          )}
        </section>

        {/* INBOUND LANDING CALCULATOR & DEVELOPER TOOLS */}
        <section id="simulator" className="panel">
          <div className="section-head">
            <div>
              <h2>Inbound Landing Calculator &amp; Custom Hook Builder</h2>
              <p className="muted">
                Preview exact splits, relayer caps, and <code>CRV1</code> commitments on-chain for
                any amount.
              </p>
            </div>
          </div>

          <div className="preset-grid">
            {PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={
                  activePreset === preset.id ? "preset-card preset-card-active" : "preset-card"
                }
                onClick={() => handleSelectPreset(preset)}
              >
                <div className="preset-top">
                  <span className="preset-title">{preset.title}</span>
                  <span className="preset-tag">{preset.tag}</span>
                </div>
                <p className="preset-caption">{preset.caption}</p>
              </button>
            ))}
          </div>

          <div className="simple-controls">
            <label className="field">
              <span>From Chain</span>
              <select value={sourceDomain} onChange={(e) => setSourceDomain(Number(e.target.value))}>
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
                {simLoading ? "Checking..." : "Update Preview"}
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
                  <span className="step-sub">from {selectedChainLabel}</span>
                </div>
                <div className="flow-arrow" aria-hidden="true">
                  →
                </div>
                <div className="flow-step">
                  <span className="step-num">2. Gas Sponsored</span>
                  <strong className="flow-val num">-{fmtAmount(preview.relayerFee)}</strong>
                  <span className="step-sub">
                    {config ? `${(config.maxRelayerFeeBps / 100).toFixed(2)}% max cap` : "0.25% cap"}
                  </span>
                </div>
                <div className="flow-arrow" aria-hidden="true">
                  →
                </div>
                <div className="flow-step flow-step-ok">
                  <span className="step-num">3. Delivered</span>
                  <strong className="flow-val flow-val-ok num">{fmtAmount(preview.netAmount)}</strong>
                  <span className="step-sub">
                    {action === "Split"
                      ? `Split ${splitPct}% / ${100 - splitPct}%`
                      : action === "VaultDeposit"
                        ? "Soroban Vault"
                        : "Direct CAP-84"}
                  </span>
                </div>
              </div>
            </div>
          )}

          <details className="dev-drawer">
            <summary>Developer Tools, MetaMask Burn &amp; Manual IRIS Relayer</summary>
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
                  <input type="text" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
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
hookData (36B):    "${preview.hookCommitmentHex}"`}</pre>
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
                      {burnLoading ? "Sending..." : "Burn via MetaMask"}
                    </button>
                    {burnTxHash && <code className="muted">{shortAddr(burnTxHash)}</code>}
                  </div>
                </div>
              )}
              <div className="dev-block">
                <h3>Circle IRIS V2 Attestation Tracker &amp; Zero-XLM Relayer</h3>
                <div className="inline-row">
                  <input
                    className="flex-1"
                    type="text"
                    placeholder="Paste Sepolia/Base burn tx hash (0x...)"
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
                    {irisStatus.status === "complete" && irisStatus.message && irisStatus.attestation && (
                      <div className="inline-row spaced-top">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={landingLoading}
                          onClick={() => void handleExecuteZeroXlmLanding()}
                        >
                          {landingLoading ? "Settling..." : "Execute Zero-XLM Landing"}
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
                      {shortAddr(landingResult.hash)}
                    </a>
                  </div>
                )}
              </div>
              <div className="dev-block">
                <h3>Outbound 7→6 Decimal Dust Guard</h3>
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

        {/* HISTORICAL VERIFIED RECEIPTS */}
        <section id="proofs" className="panel">
          <div className="section-head">
            <div>
              <h2>Historical Settled Cross-Chain Receipts</h2>
              <p className="muted">
                Previously confirmed transfers verified on Circle IRIS V2 Sandbox &amp; Stellar Expert.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={verifyingAllProofs}
              onClick={() => void handleVerifyAllProofs()}
            >
              {verifyingAllProofs ? "Verifying..." : "Verify Live on IRIS & Stellar"}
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
                      On-chain receipt: {formatUsdc7(check.receipt.netAmount)} net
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
