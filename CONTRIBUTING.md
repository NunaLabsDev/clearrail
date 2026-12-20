# Contributing to ClearRail

Thank you for your interest in ClearRail, a standalone Soroban Protocol 30 ("Bell") composable Circle CCTP V2 (`Domain 27`) landing router.

## Prerequisites

- **Rust** stable with `wasm32v1-none` target
- **Stellar CLI** `>= 30.0.0`
- **Node.js** `>= 22` and **pnpm** `>= 10`
- *(Optional)* **Kani** and **Z3** for running formal verification proofs

## Development & Verification Commands

Run all commands from the repository root unless noted:

```bash
# Format, lint, and run Rust unit + property tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Run formal verification proofs (Kani + Z3 SMT-LIB2)
./scripts/verify-formal.sh

# Build optimized Soroban WASM artifacts
stellar contract build --optimize

# Run read-only verification against live Stellar Testnet
./scripts/verify-live.sh

# Build the web application
cd web && pnpm install && pnpm build
```

## Guidelines

- Keep all code, scripts, and documentation self-contained within this repository.
- Default to **Stellar Testnet**. Never commit `.env*` files (except `.env.example`), `.secrets/`, keystores, or private keys (`S...`, hex keys, BIP39 mnemonics).
- For security reports, see [`SECURITY.md`](SECURITY.md) rather than opening a public issue.
