use clearrail_math::{
    compute_capped_relayer_fee_pure, validate_outbound_amount_pure, validate_split_bps_pure,
    MathError,
};
use soroban_sdk::{xdr::ToXdr, Bytes, BytesN, Env};

use crate::types::{ClearRailError, LandingAction, LandingHook};

/// Circle CCTP V2 wire-format constants (verified against Circle `MessageV2` & `BurnMessageV2`).
pub const MESSAGE_V2_VERSION: u32 = 1;
pub const MESSAGE_V2_HEADER_LEN: u32 = 148;
pub const BURN_MESSAGE_V2_FIXED_LEN: u32 = 228;
pub const HOOK_DATA_OFFSET: u32 = MESSAGE_V2_HEADER_LEN + BURN_MESSAGE_V2_FIXED_LEN; // 376

pub const SOURCE_DOMAIN_OFFSET: u32 = 4;
pub const DESTINATION_DOMAIN_OFFSET: u32 = 8;
pub const NONCE_OFFSET: u32 = 12;
pub const DESTINATION_CALLER_OFFSET: u32 = 108;
pub const MINT_RECIPIENT_OFFSET: u32 = 184;

/// ClearRail v1 compact hookData format: 4-byte ASCII magic `"CRV1"` + 32-byte SHA-256 commitment.
pub const HOOK_MAGIC: [u8; 4] = *b"CRV1";
pub const HOOK_COMMITMENT_LEN: u32 = 36;

/// Protocol safety bounds (re-exported from formally verified `clearrail-math`).
pub const BPS_DENOM: i128 = clearrail_math::BPS_DENOM;
pub const MAX_SPLIT_LEGS: u32 = clearrail_math::MAX_SPLIT_LEGS as u32;
pub const STELLAR_TO_EVM_DECIMAL_STEP: i128 = clearrail_math::STELLAR_TO_EVM_DECIMAL_STEP;

pub(crate) fn map_math_err(err: MathError) -> ClearRailError {
    match err {
        MathError::InvalidAmount => ClearRailError::InvalidAmount,
        MathError::DustPrecisionLoss => ClearRailError::DustPrecisionLoss,
        MathError::InvalidHookParams => ClearRailError::InvalidHookParams,
        MathError::InsufficientUnallocatedBalance => ClearRailError::InsufficientUnallocatedBalance,
    }
}

/// Parsed routing header and hook payload extracted from a raw Circle CCTP V2 `MessageV2`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParsedCctpV2Message {
    pub version: u32,
    pub source_domain: u32,
    pub destination_domain: u32,
    pub nonce: BytesN<32>,
    pub destination_caller: BytesN<32>,
    pub mint_recipient: BytesN<32>,
    pub hook_data: Bytes,
}

fn read_be_u32(bytes: &Bytes, offset: u32) -> Result<u32, ClearRailError> {
    if bytes.len() < offset.saturating_add(4) {
        return Err(ClearRailError::InvalidMessageLength);
    }
    let b0 = bytes
        .get(offset)
        .ok_or(ClearRailError::InvalidMessageLength)?;
    let b1 = bytes
        .get(offset + 1)
        .ok_or(ClearRailError::InvalidMessageLength)?;
    let b2 = bytes
        .get(offset + 2)
        .ok_or(ClearRailError::InvalidMessageLength)?;
    let b3 = bytes
        .get(offset + 3)
        .ok_or(ClearRailError::InvalidMessageLength)?;
    Ok(u32::from_be_bytes([b0, b1, b2, b3]))
}

fn read_bytes32(env: &Env, bytes: &Bytes, offset: u32) -> Result<BytesN<32>, ClearRailError> {
    if bytes.len() < offset.saturating_add(32) {
        return Err(ClearRailError::InvalidMessageLength);
    }
    let mut arr = [0u8; 32];
    for (i, slot) in arr.iter_mut().enumerate() {
        *slot = bytes
            .get(offset + i as u32)
            .ok_or(ClearRailError::InvalidMessageLength)?;
    }
    Ok(BytesN::from_array(env, &arr))
}

/// Parses a raw Circle CCTP V2 `MessageV2` wrapping a `BurnMessageV2` and extracts
/// `(version, source_domain, destination_domain, nonce, destination_caller, mint_recipient, hook_data)`.
pub fn parse_cctp_v2_message(
    env: &Env,
    message: &Bytes,
) -> Result<ParsedCctpV2Message, ClearRailError> {
    if message.len() < HOOK_DATA_OFFSET {
        return Err(ClearRailError::InvalidMessageLength);
    }
    let version = read_be_u32(message, 0)?;
    let source_domain = read_be_u32(message, SOURCE_DOMAIN_OFFSET)?;
    let destination_domain = read_be_u32(message, DESTINATION_DOMAIN_OFFSET)?;
    let nonce = read_bytes32(env, message, NONCE_OFFSET)?;
    let destination_caller = read_bytes32(env, message, DESTINATION_CALLER_OFFSET)?;
    let mint_recipient = read_bytes32(env, message, MINT_RECIPIENT_OFFSET)?;
    let hook_data = message.slice(HOOK_DATA_OFFSET..message.len());

    Ok(ParsedCctpV2Message {
        version,
        source_domain,
        destination_domain,
        nonce,
        destination_caller,
        mint_recipient,
        hook_data,
    })
}

/// Computes the canonical 36-byte `CRV1 || sha256(hook.to_xdr())` commitment embedded in CCTP V2 `hookData`.
pub fn compute_hook_commitment(env: &Env, hook: &LandingHook) -> Bytes {
    let encoded = hook.clone().to_xdr(env);
    let hash: BytesN<32> = env.crypto().sha256(&encoded).into();
    let mut out = Bytes::from_slice(env, &HOOK_MAGIC);
    out.append(&Bytes::from_slice(env, &hash.to_array()));
    out
}

/// Verifies that the CCTP V2 `hook_data` bytes match `CRV1 || sha256(hook)` exactly.
pub fn verify_hook_commitment(
    env: &Env,
    hook_data: &Bytes,
    hook: &LandingHook,
) -> Result<(), ClearRailError> {
    if hook_data.len() != HOOK_COMMITMENT_LEN {
        return Err(ClearRailError::InvalidHookMagic);
    }
    for (i, expected_byte) in HOOK_MAGIC.iter().enumerate() {
        let actual = hook_data
            .get(i as u32)
            .ok_or(ClearRailError::InvalidHookMagic)?;
        if actual != *expected_byte {
            return Err(ClearRailError::InvalidHookMagic);
        }
    }
    let expected = compute_hook_commitment(env, hook);
    if *hook_data != expected {
        return Err(ClearRailError::HookCommitmentMismatch);
    }
    Ok(())
}

/// Validates structural invariants of a `LandingHook` before settlement or commitment generation.
pub fn validate_hook(hook: &LandingHook) -> Result<(), ClearRailError> {
    if hook.max_relayer_fee < 0 {
        return Err(ClearRailError::InvalidHookParams);
    }
    if let LandingAction::Split(legs) = &hook.action {
        let len = legs.len() as usize;
        if len == 0 || len > clearrail_math::MAX_SPLIT_LEGS {
            return Err(ClearRailError::InvalidHookParams);
        }
        let mut bps_buf = [0u32; clearrail_math::MAX_SPLIT_LEGS];
        for (idx, leg) in legs.iter().enumerate() {
            bps_buf[idx] = leg.bps;
        }
        validate_split_bps_pure(&bps_buf[..len]).map_err(map_math_err)?;
    }
    Ok(())
}

/// Computes the exact relayer fee capped by both the sender's signed `max_relayer_fee`
/// and the protocol-wide ceiling `max_relayer_fee_bps`.
pub fn compute_capped_relayer_fee(
    minted_amount: i128,
    requested_fee: i128,
    sender_max_fee: i128,
    protocol_max_bps: u32,
) -> Result<i128, ClearRailError> {
    compute_capped_relayer_fee_pure(
        minted_amount,
        requested_fee,
        sender_max_fee,
        protocol_max_bps,
    )
    .map_err(map_math_err)
}

/// Ensures outbound Stellar (7-decimal) USDC burns do not lose stroop dust when bridged to
/// 6-decimal EVM/Solana USDC domains.
pub fn validate_outbound_amount(amount: i128) -> Result<(), ClearRailError> {
    validate_outbound_amount_pure(amount).map_err(map_math_err)
}
