# Security Policy & Responsible Disclosure

ClearRail is a non-custodial Circle CCTP V2 (`Domain 27`) cross-chain USDC landing router for Stellar Soroban (Protocol 30 "Bell").

## Scope & Network Status

- **Network:** **Stellar Testnet only** (`ClearRailRouter v0.2.0`: `CBHAWPCQ5464HSE33MWMQYPLJ2T7T5L3HEQ4S5IXQFFQ33PIST2LGZRK`, `ClearRailDemoVault`: `CCND5JXZKLNTPBHZQWGHESF2K2NDY2AKCZEXX4BIVS4Z7L6Q7RUN6ZT5`).
- **Audit Status:** Unaudited hackathon/engineering build — **do not deploy or send Mainnet funds** until an external audit, Certora Sunbeam WASM proofs, and multisig admin rotation are completed.

## Verified Security Invariants

- **Zero Key Custody:** The router holds no user private keys and isolates every post-mint leg via `env.try_invoke_contract`, falling back to `ClaimableCredit` escrow protected from `rescue_unallocated` (`balance - claimable_total`).
- **Protocol Hard Guards:** Verifies 36-byte `CRV1 || sha256(hook.to_xdr())` commitments against Circle CCTP V2 `hookData`, enforces hard-capped relayer fees (`<= 0.50%`), blocks `VaultDeposit` targeting protocol contracts, and enforces `amount % 10 == 0` and `max_fee % 10 == 0` outbound dust guards.
- **Automated & Formal Verification:** 14 Rust tests + 768 `proptest` fuzz cases, plus **6 Kani bit-precise harnesses** over `crates/clearrail-math` and **4 unbounded Z3 SMT-LIB2 theorems** (`./scripts/verify-formal.sh`, Z3 enforced in CI).
- **Web Hardening:** Strict CSP on `https://clearrail.pages.dev` (zero `'unsafe-inline'` scripts).

## Reporting a Vulnerability

Do **not** open a public GitHub issue for security vulnerabilities.

1. Email **`security@astronuna.com`** or use **GitHub Private Vulnerability Reporting** (*Security tab → Report a vulnerability*) on this repository.
2. Include reproduction steps, affected contract ID/function/URL, network (`testnet`), and impact assessment.
3. NunaLabs acknowledges valid security reports within 48 hours and coordinates responsible disclosure once patched.
