# ClearRail

**Composable Circle CCTP V2 (`Domain 27`) Cross-Chain USDC Landing Router & Zero-XLM Relayer Protocol for Stellar Soroban (Protocol 30 "Bell").**

> Enables native 1:1 USDC transfers from **Base, Ethereum, Arbitrum, and Solana** to land atomically on **Stellar** with **zero XLM required on arrival**, cryptographic 36-byte `CRV1` hook commitments, atomic payment splits, fail-safe Soroban vault deposits, and outbound 7-decimal ↔ 6-decimal dust protection.

---

## Why ClearRail Exists

Circle CCTP V2 is live on Stellar (`Domain 27`), eliminating wrapped-token bridge risk. Yet three real production gaps remain for wallets, merchants, and DeFi apps onboarding external USDC into Stellar:

1. **Zero-XLM Arrival Friction:** Users arriving from Base or Ethereum have USDC on the source chain but **0 XLM** on Stellar to execute `MessageTransmitterV2.receive_message`.
2. **Non-Composable Landing:** Circle's built-in `CctpForwarder` forwards minted USDC to a single `MuxedAddress`; it cannot execute atomic multi-recipient splits, non-custodial relayer reimbursements, or fail-safe DeFi vault deposits in the same transaction.
3. **7-Decimal ↔ 6-Decimal Outbound Dust Loss:** Stellar USDC uses `7` decimals (`10^7` stroops) while EVM/Solana USDC uses `6` decimals (`10^6`). Burning an unaligned Stellar amount silently loses stroop dust unless guarded (`amount % 10 == 0`).

### How ClearRail Solves All Three (Zero Custody)

- **36-Byte `CRV1` Cryptographic Commitment (`b"CRV1" || sha256(hook.to_xdr())`):** Instead of burning expensive EVM calldata for complex Stellar addresses/splits, the sender embeds a fixed 36-byte SHA-256 commitment into Circle CCTP V2 `hookData` (exact byte offset `376 = 148B MessageV2 + 228B BurnMessageV2`). Any gas-sponsoring relayer can submit `execute_landing`, **but cannot tamper with recipient, split bps, vault address, or max relayer fee by a single bit**.
- **Protocol-Capped Zero-XLM Relayer Reimbursement:** Deducts at most `min(requested_fee, hook.max_relayer_fee, minted * max_relayer_fee_bps / 10_000)` (hard-capped on-chain at `0.50%` max; `0.25%` on Testnet).
- **Composable Atomic Post-Mint Actions (`LandingAction`):**
  - `Direct` — delivers net USDC straight to any Stellar `G...` or `C...` account.
  - `Split(Vec<SplitLeg>)` — splits net USDC across up to 5 destinations (`sum(bps) == 10_000`, remainder dust sent to primary `recipient` so zero stroops are stranded).
  - `VaultDeposit(Address)` — approves target Soroban vault, calls `deposit(recipient, net)` via `env.try_invoke_contract`, resets allowance to `0`, and **automatically falls back to transferring net USDC directly to `recipient` if the vault reverts or pauses** (`fallback_used = true`).
- **Bidirectional Outbound Dust Guard (`bridge_out`):** Enforces `amount % 10 == 0` before calling Circle `TokenMessengerMinterV2.deposit_for_burn_with_hook`.

---

## Live Stellar Testnet Deployment (Verified On-Chain)

| Artifact | Value |
| :--- | :--- |
| **Network** | Stellar Testnet (`Test SDF Network ; September 2015`, Protocol 30 "Bell") |
| **ClearRailRouter Contract ID** | `CASVBBG4FSQXM6QO3OMYODIU2CNNKNEQNYMIQGURLUCPSPU46WSYTL2F` |
| **WASM SHA-256** | `3d99c7ad4851a80c2be66e89b7cb6588fe1dade5df9e7b588e9406da18467909` (`21,915 B`, `soroban-sdk 30.0.0`) |
| **Circle MessageTransmitterV2** | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` |
| **Circle TokenMessengerMinterV2** | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| **Native Testnet USDC SAC** | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| **Local CCTP Domain** | `27` (Stellar) · Max Relayer Cap: `25 bps` (`0.25%`) |
| **Live Web App & IRIS Tracker** | `https://clearrail.pages.dev` *(zero-backend, live Stellar Testnet RPC + Circle IRIS V2 Sandbox lookup)* |
| **Stellar Lab Explorer** | `https://lab.stellar.org/r/testnet/contract/CASVBBG4FSQXM6QO3OMYODIU2CNNKNEQNYMIQGURLUCPSPU46WSYTL2F` |

---

## How to Run (1-Command Judge Verification)

### Prerequisites
- Rust stable with `wasm32v1-none` target (`rustup target add wasm32v1-none`)
- Stellar CLI `30.x` (`stellar --version`)
- Node.js `>=22` & `pnpm` (only for the optional web UI)

### 1. Run All Unit + Property/Fuzzing Tests (768 randomized cases) & Build WASM
```bash
git clone https://github.com/NunaLabsDev/clearrail.git
cd clearrail
cargo test
cargo clippy --all-targets -- -D warnings
stellar contract build --optimize
```

### 2. Verify Live ClearRailRouter on Stellar Testnet (Zero Keys Needed)
```bash
./scripts/verify-live.sh
```
Queries live `get_config`, executes `simulate_landing` on-chain (demonstrating a 100 USDC Base → Stellar atomic 95%/5% split with protocol relayer fee cap + exact 36-byte `CRV1` commitment), verifies `compute_commitment`, and reads `get_stats`.

### 3. Run the Web App & Hook Builder Locally
```bash
cd web
cp .env.example .env
# Set VITE_CONTRACT_ID=CASVBBG4FSQXM6QO3OMYODIU2CNNKNEQNYMIQGURLUCPSPU46WSYTL2F in web/.env
pnpm install
pnpm dev
```

---

## Honest Scope & Status

- **Working end-to-end:**
  - `#![no_std]` Soroban Protocol 30 contract (`soroban-sdk = "=30.0.0"`, `overflow-checks = true`, `Persistent` receipt storage with `extend_ttl`, strict `require_auth`).
  - Deployed live on Stellar Testnet (`CASVBBG4...YTL2F`) wired to official Circle CCTP V2 (`Domain 27`) contracts.
  - Full unit test suite covering atomic splits, healthy vault deposits, reverting vault fail-safe fallback, tampered-hook SHA-256 rejection, outbound 7→6 decimal dust guard, plus **768 `proptest` fuzzing cases** over arbitrary CCTP V2 byte streams and fee caps.
  - Zero-backend React/Vite live hook builder, EVM `bytes32` parameter generator, and Circle IRIS V2 Sandbox attestation checker.
- **Not yet automated / Post-Hackathon Roadmap:**
  - Automated live EVM-side burn transaction requires an externally funded Base/Ethereum Sepolia wallet with Circle Testnet USDC; the Stellar contract and Circle IRIS V2 tracker are live and ready to settle any attested burn targeting `CASVBBG4...YTL2F`.
  - Hosted permissionless Cloudflare Worker relayer daemon and LayerZero V2 (`USDT0`) adapter (Phase 2).
  - External security audit & Mainnet deployment.

---

## Code Originality

100% original code created from scratch on **December 18, 2026** for **Stellar Hacks: Full Orbit**.

## License

MIT — see [`LICENSE`](LICENSE).
