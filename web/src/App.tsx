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
  fetchClaimableBalance,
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
  type InboundStageId,
  type LiveInboundRunState,
  type LiveMachineRunState,
  type LiveStageId,
  type SignerMode,
  createInitialInboundState,
  createInitialLiveMachineState,
  fetchDemoWalletsStatus,
  runLiveInboundMachine,
  runLiveTestnetMachine,
} from "./live-machine";

type LabTab = "inbound" | "outbound" | "errors";

const CURRENCIES: DisplayCurrency[] = ["USD", "BRL", "ARS", "EUR", "THB"];
const SOURCE_CHAINS = [
  { label: "Base Sepolia", domain: 6 },
  { label: "Ethereum Sepolia", domain: 0 },
  { label: "Arbitrum Sepolia", domain: 3 },
  { label: "Solana Devnet", domain: 5 },
];

const INBOUND_COPY: Record<InboundStageId, { title: string; subtitle: string }> = {
  "compute-hook": {
    title: "1. Lock Transfer Rules",
    subtitle: "Creates a tamper-proof fingerprint so nobody can change who gets paid.",
  },
  "sepolia-burn": {
    title: "2. Send USDC from Ethereum",
    subtitle: "Burns real test USDC via Circle CCTP V2 on Ethereum Sepolia.",
  },
  "circle-iris": {
    title: "3. Wait for Circle Verification",
    subtitle: "Circle's validators sign the official cross-chain proof (12–30s).",
  },
  "stellar-settle": {
    title: "4. Deliver on Stellar (0 XLM Gas for Receiver)",
    subtitle: "A temporary sponsor submits the proof and ClearRail runs your split or vault rule.",
  },
};

const OUTBOUND_COPY: Record<LiveStageId, { title: string; subtitle: string }> = {
  friendbot: {
    title: "1. Create Temporary Gas Sponsor",
    subtitle: "Funds a disposable in-memory Stellar account to pay network fees (never saved).",
  },
  "deploy-smart-account": {
    title: "2. Create Your Seedless Passkey Wallet",
    subtitle: "Deploys a real CAP-46 smart account protected by your Passkey key.",
  },
  "acquire-usdc": {
    title: "3. Buy Real Test USDC on Stellar",
    subtitle: "Swaps test XLM for native Circle USDC on Stellar's built-in exchange.",
  },
  "fund-smart-account": {
    title: "4. Move USDC Into Your Passkey Wallet",
    subtitle: "Deposits USDC into the new smart account and checks its live balance.",
  },
  "bridge-out": {
    title: "5. Approve & Send Back With Your Passkey",
    subtitle: "Your Passkey signature checks daily limits & exact decimals before burning USDC.",
  },
  "circle-iris": {
    title: "6. Wait for Circle Verification",
    subtitle: "Circle validates the Stellar burn and issues the proof for Ethereum.",
  },
  "sepolia-mint": {
    title: "7. Receive USDC Back on Ethereum",
    subtitle: "Mints the USDC right back into the Ethereum demo wallet (+balance visible above).",
  },
};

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
  const [secondaryEscrowStroops, setSecondaryEscrowStroops] = useState<bigint | null>(null);
  const [walletsLoading, setWalletsLoading] = useState(false);
  const [currency, setCurrency] = useState<DisplayCurrency>("USD");
  const [activeTab, setActiveTab] = useState<LabTab>("inbound");

  // Tab 1: Ethereum Sepolia -> Stellar
  const [inboundAmount, setInboundAmount] = useState<"0.10" | "0.25">("0.10");
  const [inboundMode, setInboundMode] = useState<InboundPresetMode>("split-failsafe");
  const [inboundState, setInboundState] = useState<LiveInboundRunState>(() =>
    createInitialInboundState("0.10", "split-failsafe"),
  );

  // Tab 2: Stellar Passkey C... -> Ethereum Sepolia (or optional Base Sepolia)
  const [machineDest, setMachineDest] = useState<0 | 6>(0);
  const [machineMode, setMachineMode] = useState<SignerMode>("instant-p256");
  const [machineAmount, setMachineAmount] = useState("1");
  const [machineEvmRecipient, setMachineEvmRecipient] = useState(env.VITE_DEFAULT_EVM_RECIPIENT);
  const [machineState, setMachineState] = useState<LiveMachineRunState>(() =>
    createInitialLiveMachineState("instant-p256", "1", env.VITE_DEFAULT_EVM_RECIPIENT, 0),
  );

  // Tab 3: Live Errors & VM Proofs
  const [attackResults, setAttackResults] = useState<Partial<Record<AttackTestId, AttackTestResult>>>({});
  const [attackRunning, setAttackRunning] = useState<Partial<Record<AttackTestId, boolean>>>({});
  const [runningAllAttacks, setRunningAllAttacks] = useState(false);

  // Bottom Developer Drawer: Custom Calculator & Historical Proofs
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
  const [devError, setDevError] = useState<string | null>(null);
  const [burnLoading, setBurnLoading] = useState(false);
  const [burnTxHash, setBurnTxHash] = useState<string | null>(null);
  const [irisTxHash, setIrisTxHash] = useState("");
  const [irisStatus, setIrisStatus] = useState<IrisMessageStatus | null>(null);
  const [irisLoading, setIrisLoading] = useState(false);
  const [landingLoading, setLandingLoading] = useState(false);
  const [landingResult, setLandingResult] = useState<{ hash: string; via: string } | null>(null);
  const [bridgeOutInput, setBridgeOutInput] = useState("25.0000000");
  const [proofChecks, setProofChecks] = useState<Record<string, ProofCheckState>>({});
  const [verifyingAllProofs, setVerifyingAllProofs] = useState(false);

  const initialLoadDone = useRef(false);

  const refreshWallets = useCallback(async () => {
    setWalletsLoading(true);
    const data = await fetchDemoWalletsStatus();
    if (data) setWallets(data);
    setWalletsLoading(false);
  }, []);

  const refreshMeta = useCallback(async () => {
    const [cfgRes, stRes, rateRes, walletsRes, escrowRes] = await Promise.allSettled([
      fetchRouterConfig(env),
      fetchRouterStats(env),
      fetchReflectorRates(env),
      fetchDemoWalletsStatus(),
      fetchClaimableBalance(env, env.VITE_DEMO_SECONDARY_RECIPIENT),
    ]);
    if (cfgRes.status === "fulfilled") setConfig(cfgRes.value);
    if (stRes.status === "fulfilled") setStats(stRes.value);
    if (rateRes.status === "fulfilled") setRates(rateRes.value);
    if (walletsRes.status === "fulfilled" && walletsRes.value) setWallets(walletsRes.value);
    if (escrowRes.status === "fulfilled") setSecondaryEscrowStroops(escrowRes.value);
  }, [env]);

  useEffect(() => {
    if (!initialLoadDone.current) {
      initialLoadDone.current = true;
      void refreshMeta();
    }
  }, [refreshMeta]);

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

  async function runDevSimulation() {
    setSimLoading(true);
    setDevError(null);
    try {
      const res = await simulateLandingOnChain(env, {
        grossAmountUsdc: amountUsdc,
        requestedRelayerFeeUsdc: requestedFee,
        maxRelayerFeeUsdc: maxRelayerFee,
        recipient: recipient.trim(),
        action,
        splitTreasury: splitTreasury.trim(),
        splitPrimaryBps: Math.min(9900, Math.max(100, Math.round(splitPct * 100))),
        vaultAddress: vaultAddress.trim(),
        memoId: BigInt(memoId.trim() || "0"),
      });
      setPreview(res);
    } catch (e) {
      setDevError(e instanceof Error ? e.message : "On-chain simulation failed");
    } finally {
      setSimLoading(false);
    }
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
  const fmtAmount = (stroops: bigint) => formatInCurrency(stroops, currency, rates);
  const isFiatAvailable = (c: DisplayCurrency) => c === "USD" || Boolean(rates?.fxUsdPerUnit14[c]);

  const inboundChoices: Array<{ id: InboundPresetMode; label: string; desc: string }> = [
    {
      id: "split-failsafe",
      label: "80/20 Split + Safety Escrow",
      desc: "Sends 80% to the Main Wallet and 20% to the Unprepared Wallet (no USDC enabled). Watch ClearRail protect that 20% in on-chain escrow instead of failing.",
    },
    {
      id: "vault-deposit",
      label: "Auto-Save into Vault",
      desc: "Sends USDC straight from Ethereum into a Stellar savings vault (ClearRailDemoVault) in one single transaction — zero manual deposit step.",
    },
  ];
  if (machineState.smartAccountAddress) {
    inboundChoices.push({
      id: "direct-smart",
      label: `Direct to Your Passkey Wallet (${shortAddr(machineState.smartAccountAddress)})`,
      desc: "Sends Ethereum USDC straight into the seedless C... wallet you created in Tab 2.",
    });
  }

  return (
    <div className="shell">
      <header className="hero">
        <div className="hero-top">
          <span className="status-pill">Live on Ethereum Sepolia ↔ Stellar Testnet</span>
        </div>
        <h1>ClearRail</h1>
        <p className="hero-lead">
          Move real digital dollars (USDC) between Ethereum and Stellar in one click — no gas setup
          for the receiver, automatic splits, protected savings, and seedless Passkey wallets.
        </p>

        <div className="oracle-bar">
          <span>
            Live on-chain rates from <strong>Reflector</strong> · Sponsored Stellar gas{" "}
            <span className="num">{estimateGasUsd(rates?.xlmUsd14 ?? null)}</span> (XLM{" "}
            <span className="num">{formatXlmUsd(rates?.xlmUsd14 ?? null)}</span> · receiver pays{" "}
            <strong>$0 XLM</strong>)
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
        {/* EXPLAINED LIVE TESTNET WALLETS */}
        <section className="wallets-strip" aria-label="Live Testnet demo wallets">
          <article className="wallet-card">
            <div className="wallet-head">
              <span className="preset-tag">Ethereum Test Wallet</span>
              <span className="pill-idle">Encrypted Server-Side</span>
            </div>
            <div className="wallet-bals num">
              <strong>{wallets ? `${wallets.sepolia.usdc} USDC` : "—"}</strong>
              <span className="dot-sep">·</span>
              <span className="muted">{wallets ? `${wallets.sepolia.eth} ETH` : "—"}</span>
            </div>
            <div className="wallet-addr num">
              {wallets ? shortAddr(wallets.sepolia.address) : "0xc51f...5B91"}
            </div>
            <p className="wallet-explain">
              Pre-funded Ethereum Sepolia demo wallet (sender &amp; return receiver). Its private key
              stays encrypted on our server — never sent to your browser.
            </p>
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
                View on Etherscan ↗
              </a>
            </div>
          </article>

          <article className="wallet-card">
            <div className="wallet-head">
              <span className="preset-tag">Stellar Test Wallets</span>
              <button
                type="button"
                className="refresh-btn"
                disabled={walletsLoading}
                onClick={() => void refreshWallets()}
              >
                {walletsLoading ? "Updating..." : "Refresh"}
              </button>
            </div>

            <div className="wallet-row">
              <div>
                <div className="wallet-label">Main Wallet · Ready for USDC</div>
                <div className="wallet-addr num">{shortAddr(env.VITE_SIM_SOURCE)}</div>
              </div>
              <div className="wallet-right num">
                <strong>{wallets ? `${wallets.stellarPrimary.usdc} USDC` : "—"}</strong>
                <span className="muted">{wallets ? `${wallets.stellarPrimary.xlm} XLM` : "—"}</span>
              </div>
            </div>

            <div className="wallet-row">
              <div>
                <div className="wallet-label">Unprepared Wallet · USDC Not Enabled</div>
                <div className="wallet-addr num">{shortAddr(env.VITE_DEMO_SECONDARY_RECIPIENT)}</div>
                <div className="wallet-explain">
                  Intentionally has no USDC trustline — proves ClearRail saves funds in escrow
                  instead of failing.
                  {secondaryEscrowStroops !== null && secondaryEscrowStroops > 0n && (
                    <>
                      {" "}
                      <strong className="gold-text num">
                        Protected escrow: {formatUsdc7(secondaryEscrowStroops)}
                      </strong>
                    </>
                  )}
                </div>
              </div>
              <div className="wallet-right num">
                <span className="pill-danger-sm">
                  {wallets?.stellarSecondary.hasUsdcTrustline ? "Enabled" : "Not Enabled"}
                </span>
                <span className="muted">{wallets ? `${wallets.stellarSecondary.xlm} XLM` : "—"}</span>
              </div>
            </div>

            {machineState.smartAccountAddress && (
              <div className="wallet-row">
                <div>
                  <div className="wallet-label">Your New Passkey Wallet (C...)</div>
                  <div className="wallet-addr num">{shortAddr(machineState.smartAccountAddress)}</div>
                </div>
                <a
                  className="subtle-link"
                  href={`https://lab.stellar.org/r/testnet/contract/${machineState.smartAccountAddress}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Inspect Contract ↗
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
                Main Explorer ↗
              </a>
              <a
                className="subtle-link"
                href={`https://stellar.expert/explorer/testnet/account/${env.VITE_DEMO_SECONDARY_RECIPIENT}`}
                target="_blank"
                rel="noreferrer"
              >
                Unprepared Explorer ↗
              </a>
            </div>
          </article>
        </section>

        {/* SINGLE CORE GUIDED LAB */}
        <section id="live-lab" className="panel panel-highlight">
          <div className="tab-bar" role="tablist" aria-label="Live cross-chain demos">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "inbound"}
              className={activeTab === "inbound" ? "tab-btn tab-btn-active" : "tab-btn"}
              onClick={() => setActiveTab("inbound")}
            >
              1. Ethereum → Stellar
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "outbound"}
              className={activeTab === "outbound" ? "tab-btn tab-btn-active" : "tab-btn"}
              onClick={() => setActiveTab("outbound")}
            >
              2. Stellar Passkey → Ethereum
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "errors"}
              className={activeTab === "errors" ? "tab-btn tab-btn-active" : "tab-btn"}
              onClick={() => setActiveTab("errors")}
            >
              3. Try to Break It (Live Proofs)
            </button>
          </div>

          {activeTab === "inbound" && (
            <div className="tab-body">
              <div className="why-box">
                <strong>Why this matters:</strong> Sending USDC from Ethereum to Stellar normally
                breaks if the receiver has 0 XLM for gas or hasn&apos;t enabled USDC yet. ClearRail
                sponsors the gas and routes every dollar safely in one atomic step.
              </div>

              <div className="preset-grid">
                {inboundChoices.map((m) => (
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

              <div className="machine-controls">
                <div className="field">
                  <span>Amount to Send</span>
                  <div className="chip-row">
                    {(["0.10", "0.25"] as const).map((amt) => (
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
                    via Reflector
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
                      ? "Running Live Transfer..."
                      : "Run Live Transfer: Ethereum → Stellar (~35s)"}
                  </button>
                </div>
              </div>

              {inboundState.error && <div className="alert-error">{inboundState.error}</div>}

              <div className="pipeline" aria-live="polite">
                {inboundState.stages.map((stage) => {
                  const copy = INBOUND_COPY[stage.id];
                  return (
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
                        <div className="stage-title">{copy.title}</div>
                        <div className="muted">{stage.detail ?? copy.subtitle}</div>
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
                              View Proof ↗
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
                          ? "Done"
                          : stage.status === "running"
                            ? "Running"
                            : stage.status === "error"
                              ? "Error"
                              : "Waiting"}
                      </span>
                    </div>
                  );
                })}
              </div>

              {inboundState.landingsAfter !== undefined && inboundState.landingsBefore !== undefined && (
                <div className="diff-grid spaced-top">
                  <div className="diff-card">
                    <span className="muted">Completed Transfers</span>
                    <strong className="num ok-text">
                      {inboundState.landingsBefore.toString()} →{" "}
                      {inboundState.landingsAfter.toString()}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Protected Escrow Balance</span>
                    <strong className="num">
                      {inboundState.claimableBefore !== undefined &&
                      inboundState.claimableAfter !== undefined
                        ? `${formatUsdc7(inboundState.claimableBefore)} → ${formatUsdc7(inboundState.claimableAfter)}`
                        : "—"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Safety Escrow Triggered?</span>
                    <strong className="num">
                      {inboundState.receiptFallbackUsed === undefined
                        ? "—"
                        : inboundState.receiptFallbackUsed
                          ? "Yes — 20% Protected"
                          : "No — 100% Delivered"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Total Time</span>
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
              <div className="why-box">
                <strong>Why this matters:</strong> Most wallets force 12-word seed phrases and lose
                fractional cents when bridging 7-decimal Stellar USDC back to 6-decimal Ethereum.
                Here you create a seedless Passkey Smart Account on Stellar and send real USDC all
                the way back onto Ethereum Sepolia.
              </div>

              <div className="field">
                <span>How would you like to sign?</span>
                <div className="mode-switch" role="group" aria-label="Passkey signing mode">
                  <button
                    type="button"
                    disabled={machineState.running}
                    className={
                      machineMode === "instant-p256" ? "curr-pill curr-pill-active" : "curr-pill"
                    }
                    onClick={() => setMachineMode("instant-p256")}
                  >
                    Instant Passkey (1-Click Browser Key)
                  </button>
                  <button
                    type="button"
                    disabled={machineState.running}
                    className={
                      machineMode === "hardware-passkey" ? "curr-pill curr-pill-active" : "curr-pill"
                    }
                    onClick={() => setMachineMode("hardware-passkey")}
                  >
                    Your Fingerprint / Security Key
                  </button>
                </div>
              </div>

              <p className="muted">
                Sends <strong>{machineAmount}.00 USDC</strong> back to{" "}
                <strong>{machineDest === 0 ? "Ethereum Sepolia" : "Base Sepolia"}</strong> (
                <code>{shortAddr(machineEvmRecipient)}</code>)
                {machineDest === 0
                  ? " and mints it on-chain so the balance above visibly increases."
                  : "."}
              </p>

              <button
                type="button"
                className="btn btn-cta"
                disabled={machineState.running}
                onClick={() => void handleLaunchOutbound()}
              >
                {machineState.running
                  ? "Running Full Return Trip..."
                  : machineDest === 0
                    ? "Run Full Return Trip: Passkey → Ethereum (~30s)"
                    : "Run Return Trip: Passkey → Base Sepolia (~30s)"}
              </button>

              <details className="mini-options">
                <summary>Optional: Change amount, Base Sepolia, or custom 0x... address</summary>
                <div className="mini-options-body">
                  <div className="mode-switch" role="group" aria-label="Destination chain">
                    <button
                      type="button"
                      disabled={machineState.running}
                      className={machineDest === 0 ? "curr-pill curr-pill-active" : "curr-pill"}
                      onClick={() => handleSelectDest(0)}
                    >
                      Ethereum Sepolia (Auto-Mints Back)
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
                  <label className="field">
                    <span>Destination EVM Address (0x...)</span>
                    <input
                      type="text"
                      disabled={machineState.running}
                      value={machineEvmRecipient}
                      onChange={(e) => setMachineEvmRecipient(e.target.value)}
                      placeholder="0x..."
                    />
                  </label>
                </div>
              </details>

              {machineState.error && <div className="alert-error">{machineState.error}</div>}

              <div className="pipeline" aria-live="polite">
                {machineState.stages.map((stage) => {
                  const copy = OUTBOUND_COPY[stage.id];
                  return (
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
                        <div className="stage-title">{copy.title}</div>
                        <div className="muted">{stage.detail ?? copy.subtitle}</div>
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
                              View Proof ↗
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
                          ? "Done"
                          : stage.status === "running"
                            ? "Running"
                            : stage.status === "error"
                              ? "Error"
                              : "Waiting"}
                      </span>
                    </div>
                  );
                })}
              </div>

              {machineState.bridgeOutsAfter !== undefined && machineState.bridgeOutsBefore !== undefined && (
                <div className="diff-grid spaced-top">
                  <div className="diff-card">
                    <span className="muted">Bridges Out</span>
                    <strong className="num ok-text">
                      {machineState.bridgeOutsBefore.toString()} →{" "}
                      {machineState.bridgeOutsAfter.toString()}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Passkey Daily Spend</span>
                    <strong className="num">
                      {machineState.dailySpentStroops !== undefined
                        ? `${(Number(machineState.dailySpentStroops) / 1e7).toFixed(2)} USDC`
                        : "—"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">7→6 Decimal Precision</span>
                    <strong className="num">
                      {machineState.amountAtomic6 !== undefined
                        ? `${(machineState.amountAtomic6 * 10n).toString()} → ${machineState.amountAtomic6.toString()}`
                        : "—"}
                    </strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Total Time</span>
                    <strong className="num">
                      {machineState.elapsedMs !== undefined
                        ? `${(machineState.elapsedMs / 1000).toFixed(1)}s`
                        : "—"}
                    </strong>
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab === "errors" && (
            <div className="tab-body">
              <div className="why-box">
                <strong>Why this matters:</strong> Don&apos;t take our word for safety. Fire 5 real
                attacks at our deployed Stellar contract right now — every test runs on Stellar
                Testnet and shows the exact blockchain rejection.
              </div>

              <div className="callout-row">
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
                    {runningAllAttacks ? "Running Live Attacks..." : "Run All 5 Live Attacks"}
                  </button>
                </div>
                <button
                  type="button"
                  className="btn btn-glass btn-sm"
                  onClick={() => {
                    setInboundMode("split-failsafe");
                    setActiveTab("inbound");
                  }}
                >
                  Watch Missing-Trustline Escrow Live →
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
                          <strong>What the attacker tries:</strong> {spec.attempt}
                        </p>
                        <p className="attack-desc">
                          <strong>How ClearRail stops it:</strong> {spec.defense}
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

        {/* SINGLE COLLAPSIBLE DEVELOPER DRAWER */}
        <details className="dev-drawer">
          <summary>
            For Developers: Custom Split Calculator, MetaMask Burn &amp; Past Verified Receipts
          </summary>
          <div className="dev-body">
            {devError && <div className="alert-error">{devError}</div>}

            <h3>Custom Split &amp; CRV1 Hook Calculator</h3>
            <p className="muted">
              Simulate any amount, split percentage, CAP-84 <code>W...</code> address, or vault
              deposit directly on Stellar Testnet.
            </p>
            <div className="form-grid spaced-top">
              <label>
                From Chain
                <select value={sourceDomain} onChange={(e) => setSourceDomain(Number(e.target.value))}>
                  {SOURCE_CHAINS.map((c) => (
                    <option key={c.domain} value={c.domain}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Action
                <select value={action} onChange={(e) => setAction(e.target.value as ActionKind)}>
                  <option value="Direct">Direct Transfer</option>
                  <option value="Split">Atomic Split</option>
                  <option value="VaultDeposit">Vault Deposit</option>
                </select>
              </label>
              <label>
                Amount (USDC)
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
                    Secondary Split Destination
                    <input
                      type="text"
                      value={splitTreasury}
                      onChange={(e) => setSplitTreasury(e.target.value)}
                    />
                  </label>
                  <label className="span-2">
                    Split Ratio: Primary {splitPct}% / Secondary {100 - splitPct}%
                    <input
                      className="range-input"
                      type="range"
                      min="10"
                      max="95"
                      step="5"
                      value={splitPct}
                      onChange={(e) => setSplitPct(Number(e.target.value))}
                    />
                  </label>
                </>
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
                className="btn btn-primary"
                disabled={simLoading}
                onClick={() => void runDevSimulation()}
              >
                {simLoading ? "Simulating..." : "Simulate & Compute 36B CRV1 Hook"}
              </button>
              <button type="button" className="btn btn-glass" onClick={handleUseMuxedW}>
                Use CAP-84 W... Muxed Contract
              </button>
            </div>

            {preview && (
              <div className="dev-block">
                <div className="diff-grid">
                  <div className="diff-card">
                    <span className="muted">Gross</span>
                    <strong className="num">{fmtAmount(preview.grossAmount)}</strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Relayer Fee (Capped)</span>
                    <strong className="num">{fmtAmount(preview.relayerFee)}</strong>
                  </div>
                  <div className="diff-card">
                    <span className="muted">Net Delivered</span>
                    <strong className="num ok-text">{fmtAmount(preview.netAmount)}</strong>
                  </div>
                </div>
                <pre className="code-block spaced-top">{`destinationDomain: 27 // Stellar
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

            <div className="dev-section-divider">
              <h3>Manual Circle IRIS V2 Tracker &amp; Zero-XLM Relayer</h3>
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

            <div className="dev-section-divider">
              <h3>Outbound 7→6 Decimal Dust Checker</h3>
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

            <div className="dev-section-divider">
              <div className="section-head">
                <div>
                  <h3>Historical Settled Cross-Chain Receipts</h3>
                  <p className="muted">
                    Earlier confirmed transfers checked against Circle IRIS V2 Sandbox &amp; Stellar
                    Expert.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-glass btn-sm"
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
            </div>
          </div>
        </details>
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
            <span className="muted">Max Fee Cap</span>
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
            GitHub ↗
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
          <a href="https://t.me/AstroNunaWalletBot/wallet" target="_blank" rel="noreferrer">
            AstroWallet ↗
          </a>
        </div>
      </footer>
    </div>
  );
}
