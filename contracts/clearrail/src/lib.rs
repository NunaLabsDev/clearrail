#![no_std]

pub mod cctp;
pub mod types;

#[cfg(test)]
mod test;

use soroban_sdk::{
    contract, contractevent, contractimpl, contractmeta, token::TokenClient, vec, xdr::ToXdr,
    Address, Bytes, BytesN, ContractExecutable, Env, IntoVal, MuxedAddress, Symbol, Val, Vec,
};

use crate::cctp::{
    compute_capped_relayer_fee, compute_hook_commitment, map_math_err, parse_cctp_v2_message,
    validate_hook, verify_hook_commitment, MESSAGE_V2_VERSION,
};
use crate::types::{
    ClearRailError, DataKey, LandingAction, LandingHook, LandingPreview, LandingReceipt,
    RouterConfig, RouterStats,
};
use clearrail_math::{
    compute_split_payouts_pure, validate_outbound_amount_and_fee_pure,
    validate_unallocated_rescue_pure, MAX_SPLIT_LEGS,
};

contractmeta!(key = "version", val = "0.2.0");
contractmeta!(
    key = "source_repo",
    val = "https://github.com/NunaLabsDev/clearrail"
);
contractmeta!(key = "protocol", val = "Circle CCTP V2 Domain 27");

/// Hard protocol ceiling for relayer fee reimbursement (50 bps = 0.50%).
pub const HARD_MAX_RELAYER_FEE_BPS: u32 = clearrail_math::HARD_MAX_RELAYER_FEE_BPS;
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
    pub muxed_id: Option<u64>,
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
pub struct CreditEscrowed {
    #[topic]
    pub recipient: Address,
    pub amount: i128,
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
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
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

fn read_claimable_total(env: &Env) -> i128 {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage()
        .instance()
        .get(&DataKey::ClaimableTotal)
        .unwrap_or(0)
}

/// Extracts the raw 32-byte contract hash from a Soroban `Address` XDR (`SCV_ADDRESS` = 4B tag + 4B addr tag + 32B hash).
fn contract_bytes32(env: &Env, addr: &Address) -> Result<BytesN<32>, ClearRailError> {
    let xdr = addr.clone().to_xdr(env);
    if xdr.len() != 40 {
        return Err(ClearRailError::WrongMintRecipient);
    }
    let mut arr = [0u8; 32];
    for (i, slot) in arr.iter_mut().enumerate() {
        *slot = xdr
            .get(8 + i as u32)
            .ok_or(ClearRailError::WrongMintRecipient)?;
    }
    Ok(BytesN::from_array(env, &arr))
}

/// Transfers `amount` USDC to `target` (preserving CAP-84 `W...`/`M...` muxed IDs in SAC events).
/// If the transfer fails (e.g. Classic `G...` missing a USDC trustline or frozen), escrows `amount`
/// under `ClaimableCredit(target.address())` so no cross-chain burn is ever bricked.
/// Returns `true` when fallback escrow was used.
fn try_transfer_or_credit(
    env: &Env,
    usdc_token: &Address,
    self_addr: &Address,
    target: &MuxedAddress,
    amount: i128,
) -> bool {
    if amount <= 0 {
        return false;
    }
    let args: Vec<Val> = vec![
        env,
        self_addr.clone().into_val(env),
        target.clone().into_val(env),
        amount.into_val(env),
    ];
    let res = env.try_invoke_contract::<(), soroban_sdk::InvokeError>(
        usdc_token,
        &Symbol::new(env, "transfer"),
        args,
    );
    if matches!(res, Ok(Ok(()))) {
        return false;
    }

    let owner = target.address();
    let key = DataKey::ClaimableCredit(owner.clone());
    let prev: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    let next = prev.saturating_add(amount);
    env.storage().persistent().set(&key, &next);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

    let total = read_claimable_total(env).saturating_add(amount);
    env.storage()
        .instance()
        .set(&DataKey::ClaimableTotal, &total);

    CreditEscrowed {
        recipient: owner,
        amount,
    }
    .publish(env);
    true
}

fn compute_split_payouts(
    env: &Env,
    net_amount: i128,
    legs: &Vec<crate::types::SplitLeg>,
) -> Result<(Vec<i128>, i128), ClearRailError> {
    let len = legs.len() as usize;
    if len == 0 || len > MAX_SPLIT_LEGS {
        return Err(ClearRailError::InvalidHookParams);
    }
    let mut bps_buf = [0u32; MAX_SPLIT_LEGS];
    for (idx, leg) in legs.iter().enumerate() {
        bps_buf[idx] = leg.bps;
    }
    let (raw_payouts, count, remainder) =
        compute_split_payouts_pure(net_amount, &bps_buf[..len]).map_err(map_math_err)?;
    let mut payouts: Vec<i128> = Vec::new(env);
    for share in raw_payouts.iter().take(count) {
        payouts.push_back(*share);
    }
    Ok((payouts, remainder))
}

fn is_approved_vault_internal(env: &Env, vault: &Address) -> bool {
    let key = DataKey::ApprovedVault(vault.clone());
    let approved: bool = env.storage().persistent().get(&key).unwrap_or(false);
    if approved {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    approved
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
            .set(&DataKey::ClaimableTotal, &0i128);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    pub fn version(_env: Env) -> u32 {
        2
    }

    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), ClearRailError> {
        require_admin(&env)?;
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(new_wasm_hash));
        Ok(())
    }

    /// Admin-only allowlist management for composable `LandingAction::VaultDeposit` targets.
    pub fn set_approved_vault(
        env: Env,
        vault: Address,
        approved: bool,
    ) -> Result<(), ClearRailError> {
        require_admin(&env)?;
        let key = DataKey::ApprovedVault(vault);
        if approved {
            env.storage().persistent().set(&key, &true);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        } else {
            env.storage().persistent().remove(&key);
        }
        Ok(())
    }

    pub fn is_approved_vault(env: Env, vault: Address) -> bool {
        is_approved_vault_internal(&env, &vault)
    }

    // -------------------------------------------------------------------------
    // Core Cross-Chain Inbound Settlement (Circle CCTP V2 -> Atomic Stellar Hook)
    // -------------------------------------------------------------------------

    /// Settles an inbound Circle CCTP V2 Fast/Standard Transfer atomically on Stellar:
    /// 1. Parses the CCTP V2 wire message and checks `version == 1`, `destination_domain == 27`,
    ///    `mint_recipient == self`, and `destination_caller == self` (never `0`).
    /// 2. Verifies the 36-byte `CRV1 || sha256(hook)` commitment embedded in `hookData`.
    /// 3. Invokes `MessageTransmitterV2.receive_message(self, message, attestation)` and measures
    ///    exact newly minted USDC stroops.
    /// 4. Pays the gas-sponsoring relayer up to `min(relayer_fee_requested, hook.max_relayer_fee, protocol_cap)`.
    /// 5. Executes `hook.action` (`Direct`, `Split`, or fail-safe `VaultDeposit`) atomically with
    ///    CAP-84 `MuxedAddress` (`W...`/`M...`) and `ClaimableCredit` escrow fallback.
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

        let self_addr = env.current_contract_address();
        let self_bytes32 = contract_bytes32(&env, &self_addr)?;

        // Step 1: Parse CCTP V2 message & verify version, domain, recipient, caller & replay status
        let parsed = parse_cctp_v2_message(&env, &message)?;
        if parsed.version != MESSAGE_V2_VERSION {
            return Err(ClearRailError::InvalidMessageVersion);
        }
        if parsed.destination_domain != cfg.local_domain {
            return Err(ClearRailError::WrongDestinationDomain);
        }
        if parsed.mint_recipient != self_bytes32 {
            return Err(ClearRailError::WrongMintRecipient);
        }
        if parsed.destination_caller != self_bytes32 {
            return Err(ClearRailError::WrongDestinationCaller);
        }
        let receipt_key = DataKey::Receipt(parsed.source_domain, parsed.nonce.clone());
        if env.storage().persistent().has(&receipt_key) {
            return Err(ClearRailError::AlreadySettled);
        }

        // Step 2: Cryptographically verify that `hook` matches the source-chain `hookData` commitment
        verify_hook_commitment(&env, &parsed.hook_data, &hook)?;

        // Step 3: Call Circle MessageTransmitterV2.receive_message and measure exact minted USDC delta
        let usdc = TokenClient::new(&env, &cfg.usdc_token);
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
            usdc.transfer(
                &self_addr,
                MuxedAddress::from(relayer.clone()),
                &relayer_fee,
            );
        }

        // Step 5: Execute composable post-mint action atomically (non-custodial & fail-safe)
        let recipient_addr = hook.recipient.address();
        let muxed_id = hook.recipient.id();
        let settled_at = env.ledger().timestamp();
        let mut fallback_used = false;
        match &hook.action {
            LandingAction::Direct => {
                fallback_used = try_transfer_or_credit(
                    &env,
                    &cfg.usdc_token,
                    &self_addr,
                    &hook.recipient,
                    net_amount,
                );
            }
            LandingAction::Split(legs) => {
                let (payouts, remainder) = compute_split_payouts(&env, net_amount, legs)?;
                for i in 0..legs.len() {
                    let leg = legs.get(i).unwrap();
                    let share = payouts.get(i).unwrap();
                    if share > 0 {
                        let used = try_transfer_or_credit(
                            &env,
                            &cfg.usdc_token,
                            &self_addr,
                            &leg.destination,
                            share,
                        );
                        fallback_used |= used;
                    }
                }
                if remainder > 0 {
                    let used = try_transfer_or_credit(
                        &env,
                        &cfg.usdc_token,
                        &self_addr,
                        &hook.recipient,
                        remainder,
                    );
                    fallback_used |= used;
                }
            }
            LandingAction::VaultDeposit(vault_addr) => {
                if vault_addr == &self_addr
                    || vault_addr == &cfg.usdc_token
                    || vault_addr == &cfg.message_transmitter
                    || vault_addr == &cfg.token_messenger
                {
                    return Err(ClearRailError::InvalidHookParams);
                }
                if !is_approved_vault_internal(&env, vault_addr) {
                    return Err(ClearRailError::VaultNotApproved);
                }

                // CEI: persist receipt marker before invoking external vault contract.
                let pending_receipt = LandingReceipt {
                    source_domain: parsed.source_domain,
                    nonce: parsed.nonce.clone(),
                    recipient: recipient_addr.clone(),
                    muxed_id,
                    relayer: relayer.clone(),
                    minted_amount,
                    relayer_fee,
                    net_amount,
                    memo_id: hook.memo_id,
                    fallback_used: false,
                    settled_at,
                };
                env.storage()
                    .persistent()
                    .set(&receipt_key, &pending_receipt);
                env.storage()
                    .persistent()
                    .extend_ttl(&receipt_key, TTL_THRESHOLD, TTL_EXTEND_TO);

                let pre_vault_bal = usdc.balance(&self_addr);
                let live_until = env.ledger().sequence().saturating_add(10);
                usdc.approve(&self_addr, vault_addr, &net_amount, &live_until);

                // Pass (from=self_addr, beneficiary=recipient_addr, amount) and accept () or i128 returns
                let dep_args: Vec<Val> = vec![
                    &env,
                    self_addr.clone().into_val(&env),
                    recipient_addr.clone().into_val(&env),
                    net_amount.into_val(&env),
                ];
                let vault_res = env.try_invoke_contract::<Val, soroban_sdk::InvokeError>(
                    vault_addr,
                    &Symbol::new(&env, "deposit"),
                    dep_args,
                );

                // Measure actual allowance spent before clearing residual approval back to 0.
                let remaining_allowance = usdc.allowance(&self_addr, vault_addr);
                let allowance_spent = net_amount.saturating_sub(remaining_allowance);
                usdc.approve(&self_addr, vault_addr, &0i128, &live_until);

                let post_vault_bal = usdc.balance(&self_addr);
                if post_vault_bal > pre_vault_bal {
                    return Err(ClearRailError::InvalidVaultBalanceDelta);
                }
                let bal_pulled = pre_vault_bal.saturating_sub(post_vault_bal);
                let pulled = core::cmp::max(bal_pulled, allowance_spent).min(net_amount);
                if vault_res.is_err() || pulled < net_amount {
                    let remaining = net_amount.saturating_sub(pulled);
                    if remaining > 0 {
                        let _ = try_transfer_or_credit(
                            &env,
                            &cfg.usdc_token,
                            &self_addr,
                            &hook.recipient,
                            remaining,
                        );
                    }
                    fallback_used = true;
                }
            }
        }

        // Step 6: Persist immutable receipt + update stats + emit event
        let receipt = LandingReceipt {
            source_domain: parsed.source_domain,
            nonce: parsed.nonce.clone(),
            recipient: recipient_addr.clone(),
            muxed_id,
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
            recipient: recipient_addr,
            muxed_id,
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
    // Fail-Safe Credit Claims & Unallocated Stranded-Mint Rescue
    // -------------------------------------------------------------------------

    /// Allows a recipient whose direct/split transfer failed (e.g. missing Classic USDC trustline)
    /// to claim their escrowed USDC to any CAP-84 destination once ready.
    pub fn claim_credit(
        env: Env,
        recipient: Address,
        to: MuxedAddress,
    ) -> Result<i128, ClearRailError> {
        let cfg = read_config(&env)?;
        recipient.require_auth();

        let key = DataKey::ClaimableCredit(recipient);
        let amount: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if amount <= 0 {
            return Err(ClearRailError::NothingToClaim);
        }

        env.storage().persistent().remove(&key);
        let next_total = read_claimable_total(&env).saturating_sub(amount);
        env.storage()
            .instance()
            .set(&DataKey::ClaimableTotal, &next_total);

        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &cfg.usdc_token).transfer(&self_addr, &to, &amount);
        Ok(amount)
    }

    pub fn get_claimable_credit(env: Env, recipient: Address) -> i128 {
        let key = DataKey::ClaimableCredit(recipient);
        let val: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if val > 0 {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        val
    }

    pub fn get_claimable_total(env: Env) -> i128 {
        read_claimable_total(&env)
    }

    /// Admin recovery for accidental unallocated USDC (e.g. frontrun `receive_message` when an EVM sender
    /// left `destinationCaller == 0`). Strictly bounded by `balance - claimable_total` so escrowed user
    /// credits can never be touched.
    pub fn rescue_unallocated(env: Env, to: Address, amount: i128) -> Result<(), ClearRailError> {
        let cfg = require_admin(&env)?;
        let self_addr = env.current_contract_address();
        let usdc = TokenClient::new(&env, &cfg.usdc_token);
        validate_unallocated_rescue_pure(
            usdc.balance(&self_addr),
            read_claimable_total(&env),
            amount,
        )
        .map_err(map_math_err)?;
        usdc.transfer(&self_addr, MuxedAddress::from(to), &amount);
        Ok(())
    }

    // -------------------------------------------------------------------------
    // Outbound Stellar -> EVM / Solana Burn with 7->6 Decimal Dust Guard
    // -------------------------------------------------------------------------

    /// Bridges native Stellar USDC out via Circle `TokenMessengerMinterV2`.
    /// Branches between `deposit_for_burn` (empty hook) and `deposit_for_burn_with_hook` (non-empty hook)
    /// to prevent Circle's `HookDataEmpty (#7107)` revert, while enforcing `amount % 10 == 0`.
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
        validate_outbound_amount_and_fee_pure(amount, max_fee).map_err(map_math_err)?;
        if destination_domain == cfg.local_domain {
            return Err(ClearRailError::InvalidAmount);
        }

        let self_addr = env.current_contract_address();
        let usdc = TokenClient::new(&env, &cfg.usdc_token);
        usdc.transfer(&caller, MuxedAddress::from(self_addr.clone()), &amount);

        let live_until = env.ledger().sequence().saturating_add(10);
        usdc.approve(&self_addr, &cfg.token_messenger, &amount, &live_until);

        if hook_data.is_empty() {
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
            ];
            env.invoke_contract::<()>(
                &cfg.token_messenger,
                &Symbol::new(&env, "deposit_for_burn"),
                burn_args,
            );
        } else {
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
        }

        // Immediately clear any residual allowance granted to TokenMessengerMinterV2.
        usdc.approve(&self_addr, &cfg.token_messenger, &0i128, &live_until);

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
