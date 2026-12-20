# ClearRail

**Composable Circle CCTP V2 (`Domain 27`) Cross-Chain USDC Landing Router & Zero-XLM Relayer Protocol for Stellar Soroban (Protocol 30 "Bell").**

> Enables native 1:1 USDC transfers from **Base, Ethereum, Arbitrum, and Solana** to land atomically on **Stellar** with **CAP-84 `MuxedAddress` (`W...`/`M...`)**, cryptographic 36-byte `CRV1` hook commitments, atomic payment splits, fail-safe **`ClaimableCredit`** escrow, Soroban vault deposits, and outbound 7-decimal ↔ 6-decimal dust protection.

---

## Why ClearRail Exists

Circle CCTP V2 is live on Stellar (`Domain 27`), eliminating wrapped-token bridge risk. Yet three real production gaps remain for wallets, merchants, and DeFi apps onboarding external USDC into Stellar:

1. **Zero-XLM Arrival Friction:** Users arriving from Base or Ethereum have USDC on the source chain but **0 XLM** on Stellar to execute `MessageTransmitterV2.receive_message`. *(Honest Stellar protocol boundary: true 0-XLM arrival works natively for Soroban Smart Accounts `C...`/`W...` or existing Classic `G...` accounts that already have a USDC trustline; a brand-new `G...` cannot hold 0 XLM due to Stellar base/subentry reserves, so ClearRail safely escrows failed transfers under `ClaimableCredit` so funds are never bricked.)*
2. **Non-Composable Landing:** Circle's built-in `CctpForwarder` forwards minted USDC to a single `MuxedAddress`; it cannot execute atomic multi-recipient splits, non-custodial relayer reimbursements, fail-safe DeFi vault deposits, or `ClaimableCredit` recovery for unreceivable split legs.
3. **7-Decimal ↔ 6-Decimal Outbound Dust Loss:** Stellar USDC uses `7` decimals (`10^7` stroops) while EVM/Solana USDC uses `6` decimals (`10^6`). Burning an unaligned Stellar amount silently loses stroop dust unless guarded (`amount % 10 == 0`).

### How ClearRail v0.2.0 Solves All Three (Zero Custody)

- **36-Byte `CRV1` Cryptographic Commitment (`b"CRV1" || sha256(hook.to_xdr())`):** Fixed 36-byte SHA-256 commitment embedded in Circle CCTP V2 `hookData` (exact offset `376 = 148B MessageV2 + 228B BurnMessageV2`). Validates `version == 1`, `destination_domain == 27`, `mint_recipient == self`, and `destination_caller` (`0` or `self`).
- **Native Protocol 30 CAP-84 `MuxedAddress` (`G...`, `C...`, `M...`, `W...`):** Passes `MuxedAddress` directly to `TokenClient::transfer`, preserving `to_muxed_id` in native USDC SAC `Transfer` events while persisting canonical `recipient: Address` + `muxed_id: Option<u64>` in `LandingReceipt`.
- **Unbrickable `ClaimableCredit` Escrow:** Every `Direct`/`Split` leg uses `env.try_invoke_contract`. If a single leg fails (e.g. Classic `G...` missing a USDC trustline), the other legs settle immediately and the failed leg escrows to `ClaimableCredit(owner)` for `claim_credit` recovery — protected from `rescue_unallocated` (bounded by `balance - claimable_total`).
- **Protocol-Capped Zero-XLM Relayer Fee:** At most `min(requested_fee, hook.max_relayer_fee, minted * max_relayer_fee_bps / 10_000)` (hard-capped on-chain at `0.50%`; `0.25%` on Testnet).
- **Composable Atomic Post-Mint Actions (`LandingAction`):**
  - `Direct` — delivers net USDC straight to `G...`/`C...`/`M...`/`W...`.
  - `Split(Vec<SplitLeg>)` — splits net USDC across up to 5 destinations (`sum(bps) == 10_000`, remainder to `recipient`).
  - `VaultDeposit(Address)` — calls `vault.deposit(from=self, beneficiary, amount)` accepting `()` or `i128` share returns, clears allowance to `0`, and falls back to `try_transfer_or_credit` if the vault reverts or under-pulls.
- **Bidirectional Outbound Dust Guard (`bridge_out`):** Enforces `amount % 10 == 0` and branches cleanly between `deposit_for_burn` (empty hook — avoiding Circle's `HookDataEmpty #7107` revert) and `deposit_for_burn_with_hook` (non-empty hook).
- **Upgradeable + SEP-46 Metadata:** Admin-gated `upgrade(new_wasm_hash)` via `ContractExecutable::Wasm`, `version() -> 2`, and `contractmeta!`.

---

## Live Two-Way Testnet Lab (Zero Wallet, Zero Exposed Secrets)

Open **[`https://clearrail.pages.dev`](https://clearrail.pages.dev)** — both demo wallets (`Ethereum Sepolia 0xc51f...5B91` and `Stellar Testnet GBGB...WNPJ` + no-trustline `GDOM...RIEH`) show live balances with **private keys secured strictly server-side in Cloudflare Pages encrypted secrets**:

1. **Tab 1 — `Sepolia → Stellar (Inbound)`:** Burn real USDC (`$0.10`–`$0.50`) via `/api/demo-inbound`, poll Circle IRIS V2 live, and settle atomically on Stellar with **0 XLM** paid by the recipient (*80/20 Split + live `ClaimableCredit` escrow*, *Auto-Deposit to Vault*, or *Direct*).
   - Verified live **`Split + ClaimableCredit` escrow** run (`35.7s`): Sepolia burn [`0x02995d49...e117`](https://sepolia.etherscan.io/tx/0x02995d496260ec2b1355248912777a56a84158b2cc972d615c739b5eac71e117) → Stellar landing [`8b2ada5b...e97d`](https://stellar.expert/explorer/testnet/tx/8b2ada5bb089e7537e1d4ed90e27dcd50bf7fa2b03170ae686a8fb7e6aace97d) (`total_landings: 1 → 2`, `claimable_total: 0 → 199980`, `fallback_used: true`).
2. **Tab 2 — `Stellar Passkey C... → EVM (Return)`:** Deploy a real CAP-46 `AstroSmartAccount (C...)` (Instant Browser `secp256r1` or real Hardware Fingerprint/Security Key), swap XLM → native Circle USDC on SDEX, sign `ClearRailRouter v0.2.0::bridge_out` inside `__check_auth`, poll Circle IRIS V2, and **auto-mint USDC back onto Ethereum Sepolia** via `/api/demo-receive-sepolia`.
   - Verified live **full round-trip mint** (`30.4s`): Smart Account `CAC32GQQ...CQWC` [`ff3fc46a...06d5`](https://stellar.expert/explorer/testnet/tx/ff3fc46a6a7f25011dc4495e35fffaf6d3a20c8abd855abd57552d1484fe06d5) (`total_bridge_outs: 3 → 4`) → Sepolia `receiveMessage` mint [`0xe095dd06...1224`](https://sepolia.etherscan.io/tx/0xe095dd066dbecb4e488c4c3f6d7cdac076519b3831296a5694a7b6c5c0da1224).
3. **Tab 3 — `Live Errors & VM Traces`:** Fire all 5 real RPC attacks against `ClearRailRouter v0.2.0` and inspect verbatim Soroban Host VM traces (`0.25%` fee cap, `Error #8`, `Error #12`, `Error #9`, `Error #13`).
4. **Inbound Calculator & Developer Drawer:** Preview splits in live **Reflector FX** currencies (`USD`, `BRL`, `ARS`, `EUR`, `THB`), compute raw 36-byte `CRV1` hooks, or run MetaMask burns manually.

### Ecosystem Tool Integrations (Live on Stellar Testnet)

- **Reflector On-Chain Oracles (SEP-40):**
  - Reflector FX (`CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`) — live local-currency equivalents (`BRL`, `ARS`, `EUR`, `THB`).
  - Reflector External (`CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`) — live `XLM`/`USDC` gas-sponsorship telemetry.
- **Passkey Smart Wallets (`secp256r1` `C...`):** Verified live `bridge_out` tx [`1112ba43...120dd`](https://stellar.expert/explorer/testnet/tx/1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd) (`ledger 6352297`) from WebAuthn Smart Account `CBIG24XIF4AFPYI4BCRJLINLVL422L3XUHOKUKTT6NKRYJ2EWWRHPXEP` to Base Sepolia.

---

## Live Stellar Testnet Deployment (v0.2.0 — Verified On-Chain)

| Artifact | Value |
| :--- | :--- |
| **Network** | Stellar Testnet (`Test SDF Network ; September 2015`, Protocol 30 "Bell") |
| **ClearRailRouter v0.2.0** | `CBHAWPCQ5464HSE33MWMQYPLJ2T7T5L3HEQ4S5IXQFFQ33PIST2LGZRK` |
| **Router WASM SHA-256** | `3402d744ab4b37deb68eae52160f2c5eae5b642cee1e9994820df834a928264b` (`27,152 B`, `soroban-sdk 30.0.0`, upgraded in-place [`a1645dc3...f37`](https://stellar.expert/explorer/testnet/tx/a1645dc38b7683e563c858a20869e03c050dbc743e634219ba0b76e45ba89f37)) |
| **ClearRailDemoVault** | `CCND5JXZKLNTPBHZQWGHESF2K2NDY2AKCZEXX4BIVS4Z7L6Q7RUN6ZT5` |
| **Demo Vault WASM SHA-256** | `ee81176045ac9dcf64888035ed2627c2cbaf91874e0a3830077734db302ffe2e` (`4,501 B`) |
| **Circle MessageTransmitterV2** | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` |
| **Circle TokenMessengerMinterV2** | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| **Native Testnet USDC SAC** | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| **Local CCTP Domain** | `27` (Stellar) · Max Relayer Cap: `25 bps` (`0.25%`) |
| **Live Web App & Two-Way Lab** | `https://clearrail.pages.dev` *(strict CSP, zero `'unsafe-inline'`, server-side Sepolia demo signer, Reflector FX/gas oracles, Passkey `C...` return mint, live VM security traces & CAP-84 `W...` builder)* |
| **Verified Live `execute_landing` Tx (Domain 0 → 27)** | [`7d2c5520...51ec`](https://stellar.expert/explorer/testnet/tx/7d2c55204b2e4ce04a1f272a9578e86a194f94d245f8a3de7478de91bb0451ec) · Eth Sepolia burn [`0xe052c381...410d`](https://sepolia.etherscan.io/tx/0xe052c38161764a2b767640822dd92f3a0ac519a3cae8605b0f1efcb4f3d3410d) · Fast Transfer (`1000`) · `VaultDeposit` **`4.9945000 USDC`** (`49945000` in `ClearRailDemoVault`, `fallback_used: false`) · [IRIS V2 Sandbox: `complete`](https://iris-api-sandbox.circle.com/v2/messages/0?transactionHash=0xe052c38161764a2b767640822dd92f3a0ac519a3cae8605b0f1efcb4f3d3410d) |
| **Verified Live `bridge_out` Tx (Domain 27 → 6)** | [`6833ef81...e41a`](https://stellar.expert/explorer/testnet/tx/6833ef818504f7254899a0dc9c01354fb8a8b1e9d7a5e79997211d87cc5ae41a) · **1.0000000 USDC** → `1000000` (6-dec) · [IRIS V2 Sandbox: `status: complete`](https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=6833ef818504f7254899a0dc9c01354fb8a8b1e9d7a5e79997211d87cc5ae41a) (`eventNonce: 0x3caef017...ffbb`) |
| **Verified Live Passkey `C...` `bridge_out` (Domain 27 → 6)** | [`1112ba43...120dd`](https://stellar.expert/explorer/testnet/tx/1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd) (`ledger 6352297`) · Smart Account `CBIG24XI...PXEP` (`secp256r1` WebAuthn Passkey) · **1.0000000 USDC** → `1000000` (6-dec) · [IRIS V2 Sandbox: `status: complete`](https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd) (`eventNonce: 0xea62f95c...2193`) |
| **Stellar Lab Explorer** | `https://lab.stellar.org/r/testnet/contract/CBHAWPCQ5464HSE33MWMQYPLJ2T7T5L3HEQ4S5IXQFFQ33PIST2LGZRK` |

*(Legacy v0.1.0 contract `CASVBBG4FSQXM6QO3OMYODIU2CNNKNEQNYMIQGURLUCPSPU46WSYTL2F` remains on Testnet; [`deployments/testnet.json`](deployments/testnet.json) tracks v0.2.0.)*

---

## Verification & Local Development

### 1. Run All Rust Tests + Property Fuzzing (768 randomized cases) & Build WASMs
```bash
git clone https://github.com/NunaLabsDev/clearrail.git
cd clearrail
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
stellar contract build --optimize
```

### 2. Run Machine-Checked Formal Verification (Kani + Z3 SMT)
```bash
./scripts/verify-formal.sh
```
Proves **6 bit-precise Kani harnesses** over `crates/clearrail-math` (relayer fee caps, exact 5-leg split conservation, 7→6 decimal dust/fee guard, `rescue_unallocated` escrow isolation, invalid BPS & negative fee rejection) plus **4 unbounded Z3 SMT-LIB2 theorems** over $\mathbb{Z}$ (`formal/invariants.smt2`, also enforced in CI). *(Certora Sunbeam Soroban WASM verification is planned once a `CERTORAKEY` is provisioned for pre-Mainnet audit.)*

### 3. Verify Live ClearRailRouter v0.2.0 on Stellar Testnet (Zero Keys Needed)
```bash
./scripts/verify-live.sh
```
Asserts `version == 2`, official Circle Domain 27 `get_config`, live `simulate_landing` for `Split` (95%/5% + 25 bps cap) and `VaultDeposit` (targeting `ClearRailDemoVault`), CAP-84 `W...` muxed contract commitment generation, `get_stats`, and `get_claimable_total`.

### 4. Run the Web App Locally
```bash
cd web
cp .env.example .env
pnpm install
pnpm dev
```

---

## Honest Scope & Status

- **Working end-to-end:**
  - `#![no_std]` Soroban Protocol 30 workspace (`clearrail` + `clearrail-demo-vault`, `soroban-sdk = "=30.0.0"`, `overflow-checks = true`, `Persistent` TTL extensions).
  - Unit tests covering CAP-84 `W...` muxed contract delivery, `Split` `ClaimableCredit` escrow + `claim_credit` + `rescue_unallocated`, `deposit_for_burn` vs `deposit_for_burn_with_hook` branching, version/recipient/caller checks, healthy & reverting vaults, tampered-hook rejection, dust guard, plus **768 `proptest` cases**.
  - React/Vite two-way Testnet lab (`https://clearrail.pages.dev`) with Cloudflare Pages Functions (`/api/demo-wallets`, `/api/demo-inbound`, `/api/demo-receive-sepolia`, `/api/relay`), exact `BigInt` parsing, live Reflector SEP-40 FX/gas reads, Instant Browser & Hardware WebAuthn Passkey `C...` return bridging, CAP-84 `W...` generator, MetaMask burn helper, and outbound `bridge_out` dust-guard checker.
  - **Live Cross-Chain Proofs (Testnet):**
    - Inbound **Ethereum Sepolia → Stellar Testnet (`Domain 0 → 27`, Fast Transfer `1000`):** Burn [`0xe052c381...410d`](https://sepolia.etherscan.io/tx/0xe052c38161764a2b767640822dd92f3a0ac519a3cae8605b0f1efcb4f3d3410d) (`5.00 USDC`, `CRV1` commitment) → [IRIS V2 `complete`](https://iris-api-sandbox.circle.com/v2/messages/0?transactionHash=0xe052c38161764a2b767640822dd92f3a0ac519a3cae8605b0f1efcb4f3d3410d) → atomic `ClearRailRouter.execute_landing` [`7d2c5520...51ec`](https://stellar.expert/explorer/testnet/tx/7d2c55204b2e4ce04a1f272a9578e86a194f94d245f8a3de7478de91bb0451ec) (`relayer_fee: 50000`, `ClearRailDemoVault.balance_of: 49945000`, allowance reset to `0`, `fallback_used: false`).
    - Outbound **Stellar Testnet → Base Sepolia (`Domain 27 → 6`):** Classic `G...` `ClearRailRouter.bridge_out` [`6833ef81...e41a`](https://stellar.expert/explorer/testnet/tx/6833ef818504f7254899a0dc9c01354fb8a8b1e9d7a5e79997211d87cc5ae41a) (`1.0000000 USDC` → `1000000` 6-dec) → [IRIS V2 `complete`](https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=6833ef818504f7254899a0dc9c01354fb8a8b1e9d7a5e79997211d87cc5ae41a).
    - Outbound **Smart Account `C...` (Passkey `secp256r1`) → Base Sepolia (`Domain 27 → 6`):** `CBIG24XI...PXEP` calling `ClearRailRouter.bridge_out` [`1112ba43...120dd`](https://stellar.expert/explorer/testnet/tx/1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd) (`1.0000000 USDC` → `1000000` 6-dec) → [IRIS V2 `complete`](https://iris-api-sandbox.circle.com/v2/messages/27?transactionHash=1112ba43516f3e3b2fdd8d4256cea59bed489291097cb1c11f669be82ca120dd) (`eventNonce: 0xea62f95c...2193`).
- **Roadmap:**
  - Hosted standalone Cloudflare Worker relayer, LayerZero V2 (`USDT0`) adapter, external audit & Mainnet deployment.

## License

MIT — see [`LICENSE`](LICENSE).
