#![no_std]

//! Pure `#![no_std]` arithmetic and safety core for `ClearRailRouter`.
//!
//! Separated from Soroban SDK bindings so every safety-critical calculation can be
//! verified bit-precisely with the Kani Rust Verifier (`cargo kani`) with zero WASM overhead.

/// Basis points denominator (100% = 10_000 bps).
pub const BPS_DENOM: i128 = 10_000;
/// Maximum atomic split legs permitted per landing.
pub const MAX_SPLIT_LEGS: usize = 5;
/// 7-decimal Stellar USDC stroops -> 6-decimal EVM/Solana USDC base units.
pub const STELLAR_TO_EVM_DECIMAL_STEP: i128 = 10;
/// Hard protocol ceiling for relayer fee reimbursement (50 bps = 0.50%).
pub const HARD_MAX_RELAYER_FEE_BPS: u32 = 50;

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum MathError {
    InvalidAmount,
    DustPrecisionLoss,
    InvalidHookParams,
    InsufficientUnallocatedBalance,
}

/// Validates atomic split BPS legs: non-empty, `<= MAX_SPLIT_LEGS`, strictly positive, sum == 10_000.
pub fn validate_split_bps_pure(bps: &[u32]) -> Result<(), MathError> {
    if bps.is_empty() || bps.len() > MAX_SPLIT_LEGS {
        return Err(MathError::InvalidHookParams);
    }
    let mut total_bps: u32 = 0;
    for &leg_bps in bps {
        if leg_bps == 0 {
            return Err(MathError::InvalidHookParams);
        }
        total_bps = total_bps
            .checked_add(leg_bps)
            .ok_or(MathError::InvalidHookParams)?;
    }
    if total_bps != BPS_DENOM as u32 {
        return Err(MathError::InvalidHookParams);
    }
    Ok(())
}

/// Computes the exact relayer fee capped by `requested_fee`, `sender_max_fee`, and `protocol_max_bps`.
pub fn compute_capped_relayer_fee_pure(
    minted_amount: i128,
    requested_fee: i128,
    sender_max_fee: i128,
    protocol_max_bps: u32,
) -> Result<i128, MathError> {
    if minted_amount <= 0 || requested_fee < 0 || sender_max_fee < 0 {
        return Err(MathError::InvalidAmount);
    }
    let protocol_cap = minted_amount
        .checked_mul(protocol_max_bps as i128)
        .and_then(|v| v.checked_div(BPS_DENOM))
        .ok_or(MathError::InvalidAmount)?;

    let user_and_proto_cap = if sender_max_fee < protocol_cap {
        sender_max_fee
    } else {
        protocol_cap
    };
    let final_fee = if requested_fee < user_and_proto_cap {
        requested_fee
    } else {
        user_and_proto_cap
    };
    if final_fee >= minted_amount {
        return Err(MathError::InvalidAmount);
    }
    Ok(final_fee)
}

/// Computes exact atomic split payouts and remainder without heap allocation.
pub fn compute_split_payouts_pure(
    net_amount: i128,
    leg_bps: &[u32],
) -> Result<([i128; MAX_SPLIT_LEGS], usize, i128), MathError> {
    if net_amount < 0 {
        return Err(MathError::InvalidAmount);
    }
    validate_split_bps_pure(leg_bps)?;
    let mut payouts = [0i128; MAX_SPLIT_LEGS];
    let mut distributed: i128 = 0;
    for (idx, &bps) in leg_bps.iter().enumerate() {
        let share = net_amount
            .checked_mul(bps as i128)
            .and_then(|v| v.checked_div(BPS_DENOM))
            .ok_or(MathError::InvalidAmount)?;
        distributed = distributed
            .checked_add(share)
            .ok_or(MathError::InvalidAmount)?;
        payouts[idx] = share;
    }
    let remainder = net_amount
        .checked_sub(distributed)
        .ok_or(MathError::InvalidAmount)?;
    Ok((payouts, leg_bps.len(), remainder))
}

/// Ensures outbound 7-decimal Stellar USDC amount is positive and aligned to 6-decimal EVM units.
pub fn validate_outbound_amount_pure(amount: i128) -> Result<(), MathError> {
    if amount <= 0 {
        return Err(MathError::InvalidAmount);
    }
    if amount % STELLAR_TO_EVM_DECIMAL_STEP != 0 {
        return Err(MathError::DustPrecisionLoss);
    }
    Ok(())
}

/// Validates both outbound burn amount and relayer/CCTP `max_fee` for 7->6 decimal alignment.
pub fn validate_outbound_amount_and_fee_pure(amount: i128, max_fee: i128) -> Result<(), MathError> {
    validate_outbound_amount_pure(amount)?;
    if max_fee < 0 || max_fee >= amount || max_fee % STELLAR_TO_EVM_DECIMAL_STEP != 0 {
        return Err(MathError::InvalidAmount);
    }
    Ok(())
}

/// Bounds admin `rescue_unallocated` strictly to `balance - claimable_total`.
pub fn validate_unallocated_rescue_pure(
    balance: i128,
    claimable_total: i128,
    rescue_amount: i128,
) -> Result<i128, MathError> {
    if rescue_amount <= 0 {
        return Err(MathError::InvalidAmount);
    }
    if balance < 0 || claimable_total < 0 || balance < claimable_total {
        return Err(MathError::InsufficientUnallocatedBalance);
    }
    let unallocated = balance - claimable_total;
    if rescue_amount > unallocated {
        return Err(MathError::InsufficientUnallocatedBalance);
    }
    Ok(balance - rescue_amount)
}

#[cfg(kani)]
mod proofs {
    use super::*;

    #[kani::proof]
    fn proof_relayer_fee_never_exceeds_caps_or_minted() {
        // Full unbounded i128 panic/overflow-freedom and cap dominance in Kani;
        // Z3 Theorem 1 in formal/invariants.smt2 proves exact protocol_cap = div(minted * bps, 10_000) over all Z.
        let minted_amount: i128 = kani::any();
        let requested_fee: i128 = kani::any();
        let sender_max_fee: i128 = kani::any();
        let protocol_max_bps: u32 = kani::any();
        kani::assume(protocol_max_bps <= HARD_MAX_RELAYER_FEE_BPS);

        if let Ok(fee) = compute_capped_relayer_fee_pure(
            minted_amount,
            requested_fee,
            sender_max_fee,
            protocol_max_bps,
        ) {
            assert!(fee >= 0);
            assert!(fee < minted_amount);
            assert!(fee <= requested_fee);
            assert!(fee <= sender_max_fee);
        }

        // Explicit boundary checks for protocol_cap division & i128::MAX overflow guard:
        assert_eq!(
            compute_capped_relayer_fee_pure(49_995_000, i128::MAX, i128::MAX, 25),
            Ok(124_987)
        );
        assert_eq!(
            compute_capped_relayer_fee_pure(10_000, i128::MAX, i128::MAX, 50),
            Ok(50)
        );
        assert!(
            compute_capped_relayer_fee_pure(i128::MAX, 100, 100, HARD_MAX_RELAYER_FEE_BPS).is_err()
        );
    }

    #[kani::proof]
    #[kani::unwind(6)]
    fn proof_split_conservation_exact() {
        // Full symbolic net_amount: i128 over 2-leg split verifies panic/overflow-freedom and exact
        // conservation in Kani; `proof_invalid_bps_rejected` verifies arbitrary len <= 6 BPS validation;
        // Z3 Theorem 2 in formal/invariants.smt2 proves exact conservation & 0 <= rem <= 4 for all 1..=5-leg splits over unbounded Z.
        let net_amount: i128 = kani::any();
        if net_amount < 0 {
            assert!(compute_split_payouts_pure(net_amount, &[9_500, 500]).is_err());
            return;
        }

        if let Ok((payouts, count, remainder)) =
            compute_split_payouts_pure(net_amount, &[9_500, 500])
        {
            assert_eq!(count, 2);
            // compute_split_payouts_pure already guards intermediate additions/subtractions with checked_add/checked_sub;
            // wrapping_add avoids forcing CBMC to invert 128-bit / 10_000 circuits for redundant harness overflow checks.
            assert_eq!(
                payouts[0].wrapping_add(payouts[1]).wrapping_add(remainder),
                net_amount
            );
        }

        // Explicit 3-leg & 5-leg remainder + i128::MAX overflow-guard boundary checks:
        let (p3, c3, r3) = compute_split_payouts_pure(100, &[3_333, 3_333, 3_334]).unwrap();
        assert_eq!(c3, 3);
        assert_eq!(p3[0] + p3[1] + p3[2] + r3, 100);
        assert!(r3 >= 0 && r3 < 3);

        let (p5, c5, r5) =
            compute_split_payouts_pure(10_003, &[2_000, 2_000, 2_000, 2_000, 2_000]).unwrap();
        assert_eq!(c5, 5);
        assert_eq!(p5[0] + p5[1] + p5[2] + p5[3] + p5[4] + r5, 10_003);
        assert!(r5 >= 0 && r5 < 5);

        assert!(compute_split_payouts_pure(i128::MAX, &[5_000, 5_000]).is_err());
    }

    #[kani::proof]
    fn proof_outbound_dust_and_fee_guard() {
        let amount: i128 = kani::any();
        let max_fee: i128 = kani::any();
        if validate_outbound_amount_and_fee_pure(amount, max_fee).is_ok() {
            assert!(amount > 0);
            assert!(amount % STELLAR_TO_EVM_DECIMAL_STEP == 0);
            assert!(max_fee >= 0);
            assert!(max_fee < amount);
            assert!(max_fee % STELLAR_TO_EVM_DECIMAL_STEP == 0);
        }
    }

    #[kani::proof]
    fn proof_rescue_never_touches_claimable_escrow() {
        let balance: i128 = kani::any();
        let claimable_total: i128 = kani::any();
        let rescue_amount: i128 = kani::any();
        kani::assume(balance >= 0 && claimable_total >= 0);

        if let Ok(post_balance) =
            validate_unallocated_rescue_pure(balance, claimable_total, rescue_amount)
        {
            assert!(post_balance >= claimable_total);
            assert_eq!(post_balance + rescue_amount, balance);
        }
    }

    #[kani::proof]
    #[kani::unwind(7)]
    fn proof_invalid_bps_rejected() {
        let len: usize = kani::any();
        kani::assume(len <= 6);
        let bps: [u32; 6] = kani::any();
        let slice = &bps[..len];
        if len == 0 || len > MAX_SPLIT_LEGS {
            assert!(validate_split_bps_pure(slice).is_err());
        } else {
            let mut sum: u64 = 0;
            let mut has_zero = false;
            let mut i = 0;
            while i < len {
                if slice[i] == 0 {
                    has_zero = true;
                }
                sum += slice[i] as u64;
                i += 1;
            }
            if has_zero || sum != BPS_DENOM as u64 {
                assert!(validate_split_bps_pure(slice).is_err());
            } else {
                assert!(validate_split_bps_pure(slice).is_ok());
            }
        }
    }

    #[kani::proof]
    fn proof_non_positive_or_negative_fee_rejected() {
        let minted_amount: i128 = kani::any();
        let requested_fee: i128 = kani::any();
        let sender_max_fee: i128 = kani::any();
        let protocol_max_bps: u32 = kani::any();
        kani::assume(minted_amount <= 0 || requested_fee < 0 || sender_max_fee < 0);

        assert!(compute_capped_relayer_fee_pure(
            minted_amount,
            requested_fee,
            sender_max_fee,
            protocol_max_bps
        )
        .is_err());
    }
}
