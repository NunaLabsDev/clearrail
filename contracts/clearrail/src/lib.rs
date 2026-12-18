#![no_std]

pub mod cctp;
pub mod types;

#[cfg(test)]
mod test;

use soroban_sdk::{
    contract, contractevent, contractimpl, token, vec, Address, Bytes, BytesN, Env, IntoVal,
    Symbol, Val, Vec,
};

use crate::cctp::{
    compute_capped_relayer_fee, compute_hook_commitment, parse_cctp_v2_message, validate_hook,
    validate_outbound_amount, verify_hook_commitment, BPS_DENOM,
};
use crate::types::{
    ClearRailError, DataKey, LandingAction, LandingHook, LandingPreview, LandingReceipt,
    RouterConfig, RouterStats,
};

/// Hard protocol ceiling for relayer fee reimbursement (50 bps = 0.50%).
pub const HARD_MAX_RELAYER_FEE_BPS: u32 = 50;
/// Circle CCTP V2 Stellar domain ID.
pub const STELLAR_CCTP_DOMAIN: u32 = 27;
/// Persistent & Instance storage TTL thresholds (~14 days threshold, ~30 days extension).
const TTL_THRESHOLD: u32 = 241_920;
const TTL_EXTEND_TO: u32 = 518_400;

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LandingExecuted {
    #[topic]
    pub source_domain: u32,
    #[topic]
    pub recipient: Address,
    pub nonce: BytesN<32>,
    pub relayer: Address,
    pub minted_amount: i128,
    pub relayer_fee: i128,
    pub net_amount: i128,
    pub memo_id: u64,
    pub fallback_used: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BridgeOutInitiated {
    #[topic]
    pub caller: Address,
    #[topic]
    pub destination_domain: u32,
    pub amount: i128,
    pub mint_recipient: BytesN<32>,
}

#[contract]
pub struct ClearRailRouter;

fn read_config(env: &Env) -> Result<RouterConfig, ClearRailError> {
    let cfg: RouterConfig = env
        .storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(ClearRailError::NotInitialized)?;
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    Ok(cfg)
}

fn require_admin(env: &Env) -> Result<RouterConfig, ClearRailError> {
    let cfg = read_config(env)?;
    cfg.admin.require_auth();
    Ok(cfg)
}

fn read_stats(env: &Env) -> RouterStats {
    env.storage()
        .instance()
        .get(&DataKey::Stats)
        .unwrap_or(RouterStats {
            total_landings: 0,
            total_volume_in: 0,
            total_bridge_outs: 0,
            total_volume_out: 0,
        })
}

fn compute_split_payouts(
    env: &Env,
    net_amount: i128,
    legs: &Vec<crate::types::SplitLeg>,
) -> Result<(Vec<i128>, i128), ClearRailError> {
    let mut payouts: Vec<i128> = Vec::new(env);
    let mut distributed: i128 = 0;
    for leg in legs.iter() {
        let share = net_amount
            .checked_mul(leg.bps as i128)
            .and_then(|v| v.checked_div(BPS_DENOM))
            .ok_or(ClearRailError::InvalidAmount)?;
        distributed = distributed
            .checked_add(share)
            .ok_or(ClearRailError::InvalidAmount)?;
        payouts.push_back(share);
    }
    let remainder = net_amount
        .checked_sub(distributed)
        .ok_or(ClearRailError::InvalidAmount)?;
    Ok((payouts, remainder))
}

#[contractimpl]
impl ClearRailRouter {
    /// Initializes ClearRailRouter atomically with official Circle CCTP V2 Stellar contracts.
    pub fn __constructor(
        env: Env,
        admin: Address,
        message_transmitter: Address,
        token_messenger: Address,
        usdc_token: Address,
        local_domain: u32,
        max_relayer_fee_bps: u32,
    ) -> Result<(), ClearRailError> {
        if max_relayer_fee_bps > HARD_MAX_RELAYER_FEE_BPS {
            return Err(ClearRailError::InvalidConfig);
        }
        let cfg = RouterConfig {
            admin,
            message_transmitter,
            token_messenger,
            usdc_token,
            local_domain,
            max_relayer_fee_bps,
            paused: false,
        };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(
            &DataKey::Stats,
            &RouterStats {
                total_landings: 0,
                total_volume_in: 0,
                total_bridge_outs: 0,
                total_volume_out: 0,
            },
        );
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Core Cross-Chain Inbound Settlement (Circle CCTP V2 -> Atomic Stellar Hook)
    // -------------------------------------------------------------------------

    /// Settles an inbound Circle CCTP V2 Fast/Standard Transfer atomically on Stellar:
    /// 1. Parses the CCTP V2 wire message and checks `destination_domain == local_domain` (27).
    /// 2. Verifies the 36-byte `CRV1 || sha256(hook)` commitment embedded in `hookData`.
    /// 3. Invokes `MessageTransmitterV2.receive_message(self, message, attestation)` and measures
    ///    exact newly minted USDC stroops.
    /// 4. Pays the gas-sponsoring relayer up to `min(relayer_fee_requested, hook.max_relayer_fee, protocol_cap)`.
    /// 5. Executes `hook.action` (`Direct`, `Split`, or fail-safe `VaultDeposit`) atomically.
    pub fn execute_landing(
        env: Env,
        message: Bytes,
        attestation: Bytes,
        relayer: Address,
        relayer_fee_requested: i128,
        hook: LandingHook,
    ) -> Result<LandingReceipt, ClearRailError> {
        let cfg = read_config(&env)?;
        if cfg.paused {
            return Err(ClearRailError::ContractPaused);
        }
        relayer.require_auth();
        validate_hook(&hook)?;

        // Step 1: Parse CCTP V2 message & verify destination domain + replay status
        let parsed = parse_cctp_v2_message(&env, &message)?;
        if parsed.destination_domain != cfg.local_domain {
            return Err(ClearRailError::WrongDestinationDomain);
        }
        let receipt_key = DataKey::Receipt(parsed.source_domain, parsed.nonce.clone());
        if env.storage().persistent().has(&receipt_key) {
            return Err(ClearRailError::AlreadySettled);
        }

        // Step 2: Cryptographically verify that `hook` matches the source-chain `hookData` commitment
        verify_hook_commitment(&env, &parsed.hook_data, &hook)?;

        // Step 3: Call Circle MessageTransmitterV2.receive_message and measure exact minted USDC delta
        let self_addr = env.current_contract_address();
        let usdc = token::Client::new(&env, &cfg.usdc_token);
        let balance_before = usdc.balance(&self_addr);

        let rx_args: Vec<Val> = vec![
            &env,
            self_addr.clone().into_val(&env),
            message.into_val(&env),
            attestation.into_val(&env),
        ];
        let rx_call = env.try_invoke_contract::<bool, soroban_sdk::InvokeError>(
            &cfg.message_transmitter,
            &Symbol::new(&env, "receive_message"),
            rx_args,
        );
        match rx_call {
            Ok(Ok(true)) => {}
            _ => return Err(ClearRailError::MessageTransmitterFailed),
        }

        let balance_after = usdc.balance(&self_addr);
        let minted_amount = balance_after
            .checked_sub(balance_before)
            .ok_or(ClearRailError::NothingMinted)?;
        if minted_amount <= 0 {
            return Err(ClearRailError::NothingMinted);
        }

        // Step 4: Reimburse zero-XLM relayer within user-committed + protocol-hard-capped ceiling
        let relayer_fee = compute_capped_relayer_fee(
            minted_amount,
            relayer_fee_requested,
            hook.max_relayer_fee,
            cfg.max_relayer_fee_bps,
        )?;
        let net_amount = minted_amount
            .checked_sub(relayer_fee)
            .ok_or(ClearRailError::InvalidAmount)?;

        if relayer_fee > 0 {
            usdc.transfer(&self_addr, &relayer, &relayer_fee);
        }

        // Step 5: Execute composable post-mint action atomically (non-custodial & fail-safe)
        let mut fallback_used = false;
        match &hook.action {
            LandingAction::Direct => {
                usdc.transfer(&self_addr, &hook.recipient, &net_amount);
            }
            LandingAction::Split(legs) => {
                let (payouts, remainder) = compute_split_payouts(&env, net_amount, legs)?;
                for i in 0..legs.len() {
                    let leg = legs.get(i).unwrap();
                    let share = payouts.get(i).unwrap();
                    if share > 0 {
                        usdc.transfer(&self_addr, &leg.destination, &share);
                    }
                }
                if remainder > 0 {
                    usdc.transfer(&self_addr, &hook.recipient, &remainder);
                }
            }
            LandingAction::VaultDeposit(vault_addr) => {
                let pre_vault_bal = usdc.balance(&self_addr);
                let live_until = env.ledger().sequence().saturating_add(10);
                usdc.approve(&self_addr, vault_addr, &net_amount, &live_until);

                let dep_args: Vec<Val> = vec![
                    &env,
                    hook.recipient.clone().into_val(&env),
                    net_amount.into_val(&env),
                ];
                let vault_res = env.try_invoke_contract::<(), soroban_sdk::InvokeError>(
                    vault_addr,
                    &Symbol::new(&env, "deposit"),
                    dep_args,
                );

                // Always clear residual approval back to 0 immediately.
                usdc.approve(&self_addr, vault_addr, &0i128, &live_until);

                let post_vault_bal = usdc.balance(&self_addr);
                let pulled = pre_vault_bal.saturating_sub(post_vault_bal);
                if vault_res.is_err() || pulled < net_amount {
                    let remaining = net_amount.saturating_sub(pulled);
                    if remaining > 0 {
                        usdc.transfer(&self_addr, &hook.recipient, &remaining);
                    }
                    fallback_used = true;
                }
            }
        }

        // Step 6: Persist immutable receipt + update stats + emit event
        let settled_at = env.ledger().timestamp();
        let receipt = LandingReceipt {
            source_domain: parsed.source_domain,
            nonce: parsed.nonce.clone(),
            recipient: hook.recipient.clone(),
            relayer: relayer.clone(),
            minted_amount,
            relayer_fee,
            net_amount,
            memo_id: hook.memo_id,
            fallback_used,
            settled_at,
        };
        env.storage().persistent().set(&receipt_key, &receipt);
        env.storage()
            .persistent()
            .extend_ttl(&receipt_key, TTL_THRESHOLD, TTL_EXTEND_TO);

        let mut stats = read_stats(&env);
        stats.total_landings = stats.total_landings.saturating_add(1);
        stats.total_volume_in = stats.total_volume_in.saturating_add(minted_amount);
        env.storage().instance().set(&DataKey::Stats, &stats);

        LandingExecuted {
            source_domain: parsed.source_domain,
            recipient: hook.recipient,
            nonce: parsed.nonce,
            relayer,
            minted_amount,
            relayer_fee,
            net_amount,
            memo_id: hook.memo_id,
            fallback_used,
        }
        .publish(&env);

        Ok(receipt)
    }

    // -------------------------------------------------------------------------
    // Outbound Stellar -> EVM / Solana Burn with 7->6 Decimal Dust Guard
    // -------------------------------------------------------------------------

    /// Bridges native Stellar USDC out via Circle `TokenMessengerMinterV2.deposit_for_burn_with_hook`,
    /// enforcing the 7-decimal (Stellar) -> 6-decimal (EVM/Solana) dust-loss guard (`amount % 10 == 0`).
    #[allow(clippy::too_many_arguments)]
    pub fn bridge_out(
        env: Env,
        caller: Address,
        amount: i128,
        destination_domain: u32,
        mint_recipient: BytesN<32>,
        destination_caller: BytesN<32>,
        max_fee: i128,
        min_finality_threshold: u32,
        hook_data: Bytes,
    ) -> Result<(), ClearRailError> {
        let cfg = read_config(&env)?;
        if cfg.paused {
            return Err(ClearRailError::ContractPaused);
        }
        caller.require_auth();
        validate_outbound_amount(amount)?;
        if max_fee < 0 || max_fee >= amount || destination_domain == cfg.local_domain {
            return Err(ClearRailError::InvalidAmount);
        }

        let self_addr = env.current_contract_address();
        let usdc = token::Client::new(&env, &cfg.usdc_token);
        usdc.transfer(&caller, &self_addr, &amount);

        let live_until = env.ledger().sequence().saturating_add(10);
        usdc.approve(&self_addr, &cfg.token_messenger, &amount, &live_until);

        let burn_args: Vec<Val> = vec![
            &env,
            self_addr.clone().into_val(&env),
            amount.into_val(&env),
            destination_domain.into_val(&env),
            mint_recipient.clone().into_val(&env),
            cfg.usdc_token.clone().into_val(&env),
            destination_caller.into_val(&env),
            max_fee.into_val(&env),
            min_finality_threshold.into_val(&env),
            hook_data.into_val(&env),
        ];
        env.invoke_contract::<()>(
            &cfg.token_messenger,
            &Symbol::new(&env, "deposit_for_burn_with_hook"),
            burn_args,
        );

        let mut stats = read_stats(&env);
        stats.total_bridge_outs = stats.total_bridge_outs.saturating_add(1);
        stats.total_volume_out = stats.total_volume_out.saturating_add(amount);
        env.storage().instance().set(&DataKey::Stats, &stats);

        BridgeOutInitiated {
            caller,
            destination_domain,
            amount,
            mint_recipient,
        }
        .publish(&env);

        Ok(())
    }

    // -------------------------------------------------------------------------
    // Read-Only SDK Helpers & On-Chain Simulator
    // -------------------------------------------------------------------------

    /// Computes the exact 36-byte `CRV1 || sha256(hook)` payload to pass as `hookData`
    /// inside Circle CCTP V2 `depositForBurnWithHook` on Base / Ethereum / Arbitrum / Solana.
    pub fn compute_commitment(env: Env, hook: LandingHook) -> Result<Bytes, ClearRailError> {
        validate_hook(&hook)?;
        Ok(compute_hook_commitment(&env, &hook))
    }

    /// Pure read-only preview of a cross-chain landing: computes the exact 36-byte `hookData`
    /// commitment, capped relayer fee, net amount, and per-leg split payouts on-chain.
    pub fn simulate_landing(
        env: Env,
        gross_amount: i128,
        relayer_fee_requested: i128,
        hook: LandingHook,
    ) -> Result<LandingPreview, ClearRailError> {
        let cfg = read_config(&env)?;
        validate_hook(&hook)?;
        let relayer_fee = compute_capped_relayer_fee(
            gross_amount,
            relayer_fee_requested,
            hook.max_relayer_fee,
            cfg.max_relayer_fee_bps,
        )?;
        let net_amount = gross_amount
            .checked_sub(relayer_fee)
            .ok_or(ClearRailError::InvalidAmount)?;
        let commitment = compute_hook_commitment(&env, &hook);

        let split_payouts = match &hook.action {
            LandingAction::Split(legs) => {
                let (mut payouts, remainder) = compute_split_payouts(&env, net_amount, legs)?;
                if remainder > 0 {
                    payouts.push_back(remainder);
                }
                payouts
            }
            _ => {
                let mut v = Vec::new(&env);
                v.push_back(net_amount);
                v
            }
        };

        Ok(LandingPreview {
            hook_commitment: commitment,
            gross_amount,
            relayer_fee,
            net_amount,
            split_payouts,
            memo_id: hook.memo_id,
        })
    }

    pub fn get_receipt(env: Env, source_domain: u32, nonce: BytesN<32>) -> Option<LandingReceipt> {
        let key = DataKey::Receipt(source_domain, nonce);
        let r: Option<LandingReceipt> = env.storage().persistent().get(&key);
        if r.is_some() {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        r
    }

    pub fn get_config(env: Env) -> Result<RouterConfig, ClearRailError> {
        read_config(&env)
    }

    pub fn get_stats(env: Env) -> RouterStats {
        read_stats(&env)
    }

    // -------------------------------------------------------------------------
    // Admin Governance
    // -------------------------------------------------------------------------

    pub fn set_paused(env: Env, paused: bool) -> Result<(), ClearRailError> {
        let mut cfg = require_admin(&env)?;
        cfg.paused = paused;
        env.storage().instance().set(&DataKey::Config, &cfg);
        Ok(())
    }

    pub fn set_max_relayer_fee_bps(env: Env, max_bps: u32) -> Result<(), ClearRailError> {
        let mut cfg = require_admin(&env)?;
        if max_bps > HARD_MAX_RELAYER_FEE_BPS {
            return Err(ClearRailError::InvalidConfig);
        }
        cfg.max_relayer_fee_bps = max_bps;
        env.storage().instance().set(&DataKey::Config, &cfg);
        Ok(())
    }

    pub fn transfer_admin(env: Env, new_admin: Address) -> Result<(), ClearRailError> {
        let mut cfg = require_admin(&env)?;
        cfg.admin = new_admin;
        env.storage().instance().set(&DataKey::Config, &cfg);
        Ok(())
    }
}
