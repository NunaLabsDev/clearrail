# ClearRail Agent Guide

Standalone Soroban Protocol 30 ("Bell") Composable Circle CCTP V2 (`Domain 27`) Cross-Chain Landing Router & Zero-XLM Relayer Protocol.

## Boundaries & Workflow
- Standalone repository (`NunaLabsDev/clearrail`); keep all code, assets, and links self-contained (zero `../` links outside this repo).
- Check [docs/INDEX.md](docs/INDEX.md) before reading docs.
- Default to Stellar Testnet; never read, print, or commit `.secrets/` or `.env*`.
- Never commit `CLAUDE.md` or secret keys (`S...`, BIP39).

## Commands
- Rust tests & property fuzzing: `cargo test`
- Lint & format: `cargo fmt --check && cargo clippy --all-targets -- -D warnings`
- Build optimized WASM: `PATH="$HOME/.cargo/bin:$PATH" stellar contract build --optimize`
- Verify live Testnet contract: `./scripts/verify-live.sh`
