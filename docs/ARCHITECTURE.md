# ClearRail — Architecture Specification (v0.2.0)

## 1. Cross-Chain Onboarding on Stellar (`Domain 27`)

Circle CCTP V2 enables native 1:1 USDC transfers into Stellar (`Domain 27`) without wrapped-token risk, yet three production gaps remain:

1. **Zero-XLM Friction:** Users arriving from Base, Ethereum, Arbitrum, or Solana hold USDC on the source chain but `0 XLM` on Stellar to submit `receive_message`. *(True 0-XLM arrival works natively for Soroban Smart Accounts `C...`/`W...` or existing Classic `G...` accounts with a USDC trustline; failed transfers to trustline-less `G...` accounts escrow safely in `ClaimableCredit`.)*
2. **Non-Composable Landing:** Circle's built-in `CctpForwarder` forwards to a single `MuxedAddress` without atomic multi-recipient splits, non-custodial relayer reimbursement, fail-safe vault deposits, or `ClaimableCredit` recovery.
3. **7-Decimal ↔ 6-Decimal Outbound Dust Loss:** Stellar USDC uses `7` decimals (`10^7` stroops) while EVM/Solana USDC uses `6` decimals (`10^6`).

## 2. Solution: 36-Byte `CRV1` Hook Commitment + CAP-84 + `ClaimableCredit`

```text
[Source Chain: Base / Ethereum / Arbitrum / Solana]
   │ 1. Build LandingHook { recipient: MuxedAddress, action, max_relayer_fee, memo_id }
   │ 2. Compute 36B commitment: hookData = "CRV1" || sha256(hook.to_xdr())
   │ 3. Call Circle TokenMessengerV2.depositForBurnWithHook(
   │      destinationDomain = 27,
   │      mintRecipient     = CLEARRAIL_ROUTER,
   │      destinationCaller = CLEARRAIL_ROUTER,
   │      hookData          = 36B CRV1 commitment
   │    )
   ▼
[Circle IRIS V2 Fast Transfer Attestation (~8–20s)]
   ▼
[Permissionless Zero-XLM Relayer (/api/relay or Testnet Friendbot ephemeral key)]
   │ 4. Calls ClearRailRouter.execute_landing(message, attestation, relayer, fee, hook)
   ▼
[ClearRailRouter v0.2.0 (Soroban Protocol 30 — Zero Custody)]
   ├── Parses MessageV2 (148B header) + BurnMessageV2 (228B body -> hookData @ offset 376)
   ├── Checks version == 1, destination_domain == 27, mint_recipient == self,
   │   destination_caller ∈ {0, self}, and replay receipt key (source_domain, nonce)
   ├── Verifies hookData == "CRV1" || sha256(hook.to_xdr())
   ├── Invokes MessageTransmitterV2.receive_message(self, message, attestation)
   ├── Reimburses relayer <= min(requested, hook.max_relayer_fee, 0.50% hard cap)
   ├── Executes atomic action with try_transfer_or_credit():
   │     · Direct       -> TokenClient::transfer to G.../C.../M.../W... (or ClaimableCredit)
   │     · Split(legs)  -> up to 5 bps legs (sum=10_000); failed leg -> ClaimableCredit
   │     · VaultDeposit -> approve + try_invoke deposit(from=self, beneficiary, net)
   │                       accepts () or i128 return, clears allowance to 0, falls back cleanly
   └── Persists LandingReceipt { recipient: Address, muxed_id: Option<u64>, ... } + events
```

## 3. Outbound `bridge_out` & Security Controls

- **Empty-Hook Branching:** Empty `hook_data` routes to `TokenMessengerMinterV2.deposit_for_burn` (8 args), preventing Circle's `HookDataEmpty (#7107)` revert; non-empty `hook_data` routes to `deposit_for_burn_with_hook` (9 args).
- **Dust Guard:** Rejects any `amount` where `amount % 10 != 0`.
- **Safe Rescue Accounting:** `rescue_unallocated(to, amount)` is admin-gated and strictly bounded by `usdc.balance(self) - ClaimableTotal`, allowing recovery of accidental frontrun mints without ever touching escrowed user credits.
- **Upgradeable + SEP-46:** `upgrade(new_wasm_hash)` uses `ContractExecutable::Wasm`; `contractmeta!` embeds `version`, `source_repo`, and `protocol`.

## 4. Verified Testnet Contracts (`Domain 27`)

| Contract | Stellar Testnet ID |
| :--- | :--- |
| **ClearRailRouter v0.2.0** | `CBHAWPCQ5464HSE33MWMQYPLJ2T7T5L3HEQ4S5IXQFFQ33PIST2LGZRK` |
| **ClearRailDemoVault** | `CCND5JXZKLNTPBHZQWGHESF2K2NDY2AKCZEXX4BIVS4Z7L6Q7RUN6ZT5` |
| **Circle MessageTransmitterV2** | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` |
| **Circle TokenMessengerMinterV2** | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| **Native Testnet USDC SAC** | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
