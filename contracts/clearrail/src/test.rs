extern crate std;

use proptest::prelude::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation},
    token, vec, Address, Bytes, BytesN, Env, IntoVal, Symbol,
};

use crate::cctp::{
    compute_capped_relayer_fee, parse_cctp_v2_message, validate_outbound_amount,
    BURN_MESSAGE_V2_FIXED_LEN, MESSAGE_V2_HEADER_LEN,
};
use crate::types::{LandingAction, LandingHook, SplitLeg};
use crate::{ClearRailRouter, ClearRailRouterClient, STELLAR_CCTP_DOMAIN};

// -----------------------------------------------------------------------------
// Mock Circle MessageTransmitterV2, TokenMessengerMinterV2, Healthy & Reverting Vaults
// -----------------------------------------------------------------------------

#[contract]
pub struct MockMessageTransmitterV2;

#[contractimpl]
impl MockMessageTransmitterV2 {
    pub fn configure(env: Env, usdc: Address, mint_amount: i128) {
        env.storage().instance().set(&symbol_short!("USDC"), &usdc);
        env.storage()
            .instance()
            .set(&symbol_short!("AMT"), &mint_amount);
    }

    pub fn receive_message(
        env: Env,
        caller: Address,
        _message: Bytes,
        _attestation: Bytes,
    ) -> bool {
        let usdc_addr: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("USDC"))
            .unwrap();
        let amount: i128 = env.storage().instance().get(&symbol_short!("AMT")).unwrap();
        token::StellarAssetClient::new(&env, &usdc_addr).mint(&caller, &amount);
        true
    }
}

#[contract]
pub struct MockTokenMessengerMinterV2;

#[contractimpl]
impl MockTokenMessengerMinterV2 {
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_for_burn_with_hook(
        env: Env,
        caller: Address,
        amount: i128,
        _destination_domain: u32,
        _mint_recipient: BytesN<32>,
        burn_token: Address,
        _destination_caller: BytesN<32>,
        _max_fee: i128,
        _min_finality_threshold: u32,
        _hook_data: Bytes,
    ) {
        let self_addr = env.current_contract_address();
        token::Client::new(&env, &burn_token)
            .transfer_from(&self_addr, &caller, &self_addr, &amount);
    }
}

#[contract]
pub struct MockHealthyVault;

#[contractimpl]
impl MockHealthyVault {
    pub fn set_token(env: Env, usdc: Address) {
        env.storage().instance().set(&symbol_short!("USDC"), &usdc);
    }

    pub fn deposit(env: Env, beneficiary: Address, amount: i128) {
        let usdc: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("USDC"))
            .unwrap();
        let self_addr = env.current_contract_address();
        let router: Address = env.storage().instance().get(&symbol_short!("RTR")).unwrap();
        token::Client::new(&env, &usdc).transfer_from(&self_addr, &router, &self_addr, &amount);
        let prev: i128 = env.storage().instance().get(&beneficiary).unwrap_or(0);
        env.storage().instance().set(&beneficiary, &(prev + amount));
    }

    pub fn set_router(env: Env, router: Address) {
        env.storage().instance().set(&symbol_short!("RTR"), &router);
    }

    pub fn balance_of(env: Env, beneficiary: Address) -> i128 {
        env.storage().instance().get(&beneficiary).unwrap_or(0)
    }
}

#[contract]
pub struct MockRevertingVault;

#[contractimpl]
impl MockRevertingVault {
    pub fn deposit(_env: Env, _beneficiary: Address, _amount: i128) {
        panic!("simulated vault pause or cap reached");
    }
}

/// Builds a wire-exact Circle CCTP V2 `MessageV2` (148B header + 228B BurnMessageV2 + hookData).
fn build_cctp_v2_message(
    env: &Env,
    source_domain: u32,
    destination_domain: u32,
    nonce_byte: u8,
    hook_data: &Bytes,
) -> Bytes {
    let mut buf = [0u8; (MESSAGE_V2_HEADER_LEN + BURN_MESSAGE_V2_FIXED_LEN) as usize];
    buf[0..4].copy_from_slice(&1u32.to_be_bytes());
    buf[4..8].copy_from_slice(&source_domain.to_be_bytes());
    buf[8..12].copy_from_slice(&destination_domain.to_be_bytes());
    buf[12] = nonce_byte;
    let mut msg = Bytes::from_slice(env, &buf);
    msg.append(hook_data);
    msg
}

fn setup_router(
    env: &Env,
    mint_amount: i128,
) -> (
    ClearRailRouterClient<'_>,
    Address,
    Address,
    Address,
    Address,
) {
    let admin = Address::generate(env);
    let mt_id = env.register(MockMessageTransmitterV2, ());
    let usdc_sac = env.register_stellar_asset_contract_v2(mt_id.clone());
    let usdc_addr = usdc_sac.address();
    MockMessageTransmitterV2Client::new(env, &mt_id).configure(&usdc_addr, &mint_amount);

    let tm_id = env.register(MockTokenMessengerMinterV2, ());

    let router_id = env.register(
        ClearRailRouter,
        (
            &admin,
            &mt_id,
            &tm_id,
            &usdc_addr,
            STELLAR_CCTP_DOMAIN,
            25u32, // 0.25% max relayer fee
        ),
    );
    let client = ClearRailRouterClient::new(env, &router_id);
    (client, router_id, admin, usdc_addr, mt_id)
}

#[test]
fn inbound_cctp_v2_atomic_split_with_zero_xlm_relayer_fee() {
    let env = Env::default();
    let gross = 1_000_000_000i128; // 100.0000000 USDC (7 decimals)
    let (client, router_id, _admin, usdc_addr, _mt) = setup_router(&env, gross);

    let merchant = Address::generate(&env);
    let treasury = Address::generate(&env);
    let relayer = Address::generate(&env);

    let hook = LandingHook {
        recipient: merchant.clone(),
        action: LandingAction::Split(vec![
            &env,
            SplitLeg {
                destination: merchant.clone(),
                bps: 9_500, // 95%
            },
            SplitLeg {
                destination: treasury.clone(),
                bps: 500, // 5%
            },
        ]),
        max_relayer_fee: 5_000_000, // user allows up to 0.50 USDC, protocol caps at 0.25% = 0.25 USDC!
        memo_id: 20261218,
    };

    let commitment = client.compute_commitment(&hook);
    assert_eq!(commitment.len(), 36);

    // Base Sepolia (domain 6) -> Stellar Testnet (domain 27)
    let msg = build_cctp_v2_message(&env, 6, STELLAR_CCTP_DOMAIN, 7, &commitment);
    let att = Bytes::from_slice(&env, &[0xAA; 65]);

    env.mock_all_auths();
    let receipt = client.execute_landing(&msg, &att, &relayer, &4_000_000i128, &hook);

    // Verify relayer auth was checked
    assert_eq!(
        env.auths()[0],
        (
            relayer.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    router_id.clone(),
                    Symbol::new(&env, "execute_landing"),
                    (msg, att, relayer.clone(), 4_000_000i128, hook).into_val(&env),
                )),
                sub_invocations: std::vec![],
            }
        )
    );

    // Protocol cap is 0.25% of 100 USDC = 0.25 USDC (2_500_000 stroops)
    assert_eq!(receipt.source_domain, 6);
    assert_eq!(receipt.minted_amount, gross);
    assert_eq!(receipt.relayer_fee, 2_500_000);
    assert_eq!(receipt.net_amount, 997_500_000);
    assert!(!receipt.fallback_used);
    assert_eq!(receipt.memo_id, 20261218);

    let usdc = token::Client::new(&env, &usdc_addr);
    assert_eq!(usdc.balance(&relayer), 2_500_000);
    assert_eq!(usdc.balance(&merchant), 947_625_000); // 95% of 99.75 USDC
    assert_eq!(usdc.balance(&treasury), 49_875_000); // 5% of 99.75 USDC
    assert_eq!(usdc.balance(&router_id), 0); // zero funds left stranded!
}

#[test]
fn inbound_vault_deposit_succeeds_and_reverts_fail_safe_to_recipient() {
    let env = Env::default();
    let gross = 500_000_000i128; // 50 USDC
    let (client, router_id, _admin, usdc_addr, _mt) = setup_router(&env, gross);

    let user = Address::generate(&env);
    let relayer = Address::generate(&env);

    // Case A: Healthy Soroban vault receives atomic cross-chain deposit
    let vault_id = env.register(MockHealthyVault, ());
    let vault = MockHealthyVaultClient::new(&env, &vault_id);
    vault.set_token(&usdc_addr);
    vault.set_router(&router_id);

    let hook_ok = LandingHook {
        recipient: user.clone(),
        action: LandingAction::VaultDeposit(vault_id.clone()),
        max_relayer_fee: 1_000_000,
        memo_id: 1,
    };
    let comm_ok = client.compute_commitment(&hook_ok);
    let msg_ok = build_cctp_v2_message(&env, 0, STELLAR_CCTP_DOMAIN, 1, &comm_ok);

    env.mock_all_auths();
    let r_ok = client.execute_landing(
        &msg_ok,
        &Bytes::from_slice(&env, &[1u8; 65]),
        &relayer,
        &500_000i128,
        &hook_ok,
    );
    assert!(!r_ok.fallback_used);
    assert_eq!(vault.balance_of(&user), 499_500_000);

    // Case B: Reverting/paused vault triggers automatic fail-safe delivery straight to `user`!
    let bad_vault = env.register(MockRevertingVault, ());
    let hook_fb = LandingHook {
        recipient: user.clone(),
        action: LandingAction::VaultDeposit(bad_vault),
        max_relayer_fee: 1_000_000,
        memo_id: 2,
    };
    let comm_fb = client.compute_commitment(&hook_fb);
    let msg_fb = build_cctp_v2_message(&env, 0, STELLAR_CCTP_DOMAIN, 2, &comm_fb);

    let r_fb = client.execute_landing(
        &msg_fb,
        &Bytes::from_slice(&env, &[2u8; 65]),
        &relayer,
        &500_000i128,
        &hook_fb,
    );
    assert!(r_fb.fallback_used);
    assert_eq!(
        token::Client::new(&env, &usdc_addr).balance(&user),
        499_500_000
    );
    assert_eq!(token::Client::new(&env, &usdc_addr).balance(&router_id), 0);
}

#[test]
fn tampered_hook_rejected_by_sha256_commitment() {
    let env = Env::default();
    let (client, _router_id, _admin, _usdc_addr, _mt) = setup_router(&env, 100_000_000);

    let honest_user = Address::generate(&env);
    let attacker = Address::generate(&env);
    let relayer = Address::generate(&env);

    let honest_hook = LandingHook {
        recipient: honest_user,
        action: LandingAction::Direct,
        max_relayer_fee: 0,
        memo_id: 99,
    };
    let comm = client.compute_commitment(&honest_hook);
    let msg = build_cctp_v2_message(&env, 6, STELLAR_CCTP_DOMAIN, 9, &comm);

    let tampered_hook = LandingHook {
        recipient: attacker,
        action: LandingAction::Direct,
        max_relayer_fee: 0,
        memo_id: 99,
    };

    env.mock_all_auths();
    let res = client.try_execute_landing(
        &msg,
        &Bytes::from_slice(&env, &[3u8; 65]),
        &relayer,
        &0i128,
        &tampered_hook,
    );
    assert!(res.is_err());
}

#[test]
fn outbound_bridge_enforces_7_to_6_decimal_dust_guard() {
    let env = Env::default();
    let (client, _router_id, _admin, usdc_addr, _mt) = setup_router(&env, 0);

    let caller = Address::generate(&env);
    env.mock_all_auths();
    token::StellarAssetClient::new(&env, &usdc_addr).mint(&caller, &200_000_000);

    // 100_000_005 stroops fails dust guard (loses 5 stroops on 6-decimal EVM chain!)
    let bad = client.try_bridge_out(
        &caller,
        &100_000_005i128,
        &6u32,
        &BytesN::from_array(&env, &[0x11; 32]),
        &BytesN::from_array(&env, &[0x00; 32]),
        &100_000i128,
        &1000u32,
        &Bytes::new(&env),
    );
    assert!(bad.is_err());

    // Clean multiple of 10 stroops succeeds cleanly
    client.bridge_out(
        &caller,
        &100_000_000i128,
        &6u32,
        &BytesN::from_array(&env, &[0x11; 32]),
        &BytesN::from_array(&env, &[0x00; 32]),
        &100_000i128,
        &1000u32,
        &Bytes::new(&env),
    );
    assert_eq!(client.get_stats().total_bridge_outs, 1);
    assert_eq!(client.get_stats().total_volume_out, 100_000_000);
}

// -----------------------------------------------------------------------------
// Property / Fuzzing Tests (proptest) — Wire Parsing & Fee Safety
// -----------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn fuzz_cctp_v2_parser_never_panics_on_arbitrary_bytes(raw in prop::collection::vec(any::<u8>(), 0..512)) {
        let env = Env::default();
        let b = Bytes::from_slice(&env, &raw);
        let parsed = parse_cctp_v2_message(&env, &b);
        if raw.len() < (MESSAGE_V2_HEADER_LEN + BURN_MESSAGE_V2_FIXED_LEN) as usize {
            prop_assert!(parsed.is_err());
        } else {
            let p = parsed.unwrap();
            prop_assert_eq!(p.hook_data.len() as usize, raw.len() - 376);
        }
    }

    #[test]
    fn fuzz_relayer_fee_always_respects_user_and_protocol_caps(
        minted in 1_000i128..=1_000_000_000_000i128,
        req_fee in 0i128..=1_000_000_000_000i128,
        user_max in 0i128..=1_000_000_000_000i128,
        proto_bps in 0u32..=50u32,
    ) {
        let fee = compute_capped_relayer_fee(minted, req_fee, user_max, proto_bps).unwrap();
        let proto_cap = (minted * proto_bps as i128) / 10_000;
        prop_assert!(fee >= 0);
        prop_assert!(fee <= req_fee);
        prop_assert!(fee <= user_max);
        prop_assert!(fee <= proto_cap);
        prop_assert!(fee < minted);
    }

    #[test]
    fn fuzz_outbound_dust_guard(amount in -100i128..=10_000_000i128) {
        let ok = validate_outbound_amount(amount).is_ok();
        prop_assert_eq!(ok, amount > 0 && amount % 10 == 0);
    }
}
