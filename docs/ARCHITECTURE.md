# ClearRail — Architecture Specification

## 1. The Cross-Chain Onboarding Bottleneck on Stellar

Circle CCTP V2 is live on Stellar (`Domain 27`), enabling native 1:1 USDC transfers without wrapped-token bridge risk. However, Circle's base `CctpForwarder` only delivers USDC to a single `MuxedAddress` and leaves three production gaps:

1. **Zero-XLM Friction:** Fresh users arriving from Base, Ethereum, Arbitrum, or Solana hold USDC on the source chain but **0 XLM** on Stellar to submit `receive_message`.
2. **Non-Composable Landing:** Receiving USDC and then splitting a merchant/treasury payment or depositing into a Soroban DeFi vault requires extra transactions, manual UX steps, and gas.
3. **7-Decimal ↔ 6-Decimal Outbound Dust Loss:** Stellar USDC uses `7` decimals (`10^7` stroops) while EVM/Solana USDC uses `6` decimals (`10^6`). Burning an unaligned Stellar stroop amount silently truncates dust.

## 2. Solution: 36-Byte `CRV1` Cryptographic Hook Commitment + Non-Custodial Fail-Safe Router

```text
[Source Chain: Base / Ethereum / Arbitrum / Solana]
   │ 1. Build LandingHook { recipient, action, max_relayer_fee, memo_id }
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
[Permissionless Zero-XLM Relayer (Cloudflare Worker / Wallet / User)]
   │ 4. Calls ClearRailRouter.execute_landing(message, attestation, relayer, fee, hook)
   ▼
[ClearRailRouter (Soroban Protocol 30 — Zero Custody)]
   ├── Parses MessageV2 (148B header) + BurnMessageV2 (228B body -> hookData @ offset 376)
   ├── Checks destination_domain == 27 & replay receipt key (source_domain, nonce)
   ├── Verifies hookData == "CRV1" || sha256(hook.to_xdr())  (relayer CANNOT tamper!)
   ├── Invokes MessageTransmitterV2.receive_message(self, message, attestation)
   ├── Measures exact net minted USDC delta (balance_after - balance_before)
   ├── Reimburses relayer <= min(requested, hook.max_relayer_fee, 0.50% protocol cap)
   ├── Executes atomic action:
   │     · Direct       -> transfer net USDC to recipient
   │     · Split(legs)  -> split by bps (sum=10_000) + dust to recipient (0 stranded stroops)
   │     · VaultDeposit -> approve + try_invoke deposit(recipient, net) + reset allowance to 0
   │                       FAIL-SAFE: if vault reverts/pauses, transfers directly to recipient!
   └── Persists LandingReceipt in Persistent storage (extend_ttl) & emits LandingExecuted
```

## 3. Verified Circle CCTP V2 Stellar Testnet Integration

| Contract | Stellar Testnet ID |
| :--- | :--- |
| **MessageTransmitterV2** | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` |
| **TokenMessengerMinterV2** | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` |
| **Native Testnet USDC SAC** | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| **Local CCTP Domain** | `27` (Stellar) |
