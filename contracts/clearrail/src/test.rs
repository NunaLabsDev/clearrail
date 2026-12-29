extern crate std;
use std::string::ToString;

use proptest::prelude::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, MuxedAddress, Symbol,
};

use crate::cctp::{
    compute_capped_relayer_fee, parse_cctp_v2_message, validate_outbound_amount,
    BURN_MESSAGE_V2_FIXED_LEN, DESTINATION_CALLER_OFFSET, MESSAGE_V2_HEADER_LEN,
    MINT_RECIPIENT_OFFSET,
};
use crate::types::{ClearRailError, LandingAction, LandingHook, SplitLeg};
use crate::{ClearRailRouter, ClearRailRouterClient, STELLAR_CCTP_DOMAIN};

// -----------------------------------------------------------------------------
// Mock Circle MessageTransmitterV2, TokenMessengerMinterV2, Healthy, Reverting & Rejecting Token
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
        StellarAssetClient::new(&env, &usdc_addr).mint(&caller, &amount);
        true
    }
}

#[contract]
pub struct MockTokenMessengerMinterV2;

#[contractimpl]
impl MockTokenMessengerMinterV2 {
    /// Circle CCTP V2 `deposit_for_burn` (8 args, no hook).
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_for_burn(
        env: Env,
        caller: Address,
        amount: i128,
        _destination_domain: u32,
        _mint_recipient: BytesN<32>,
        burn_token: Address,
        _destination_caller: BytesN<32>,
        _max_fee: i128,
        _min_finality_threshold: u32,
    ) {
        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &burn_token).transfer_from(&self_addr, &caller, &self_addr, &amount);
        env.storage()
            .instance()
            .set(&symbol_short!("LAST"), &symbol_short!("NOHOOK"));
    }

    /// Circle CCTP V2 `deposit_for_burn_with_hook` (9 args; reverts on empty hook like real Circle #7107).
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
        hook_data: Bytes,
    ) {
        if hook_data.is_empty() {
            panic!("HookDataEmpty (#7107)");
        }
        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &burn_token).transfer_from(&self_addr, &caller, &self_addr, &amount);
        env.storage()
            .instance()
            .set(&symbol_short!("LAST"), &symbol_short!("HOOK"));
    }

    pub fn last_mode(env: Env) -> Symbol {
        env.storage()
            .instance()
            .get(&symbol_short!("LAST"))
            .unwrap_or(symbol_short!("NONE"))
    }
}

#[contract]
pub struct MockHealthyVault;

#[contractimpl]
impl MockHealthyVault {
    pub fn set_token(env: Env, usdc: Address) {
        env.storage().instance().set(&symbol_short!("USDC"), &usdc);
    }

    /// Standard v0.2.0 vault signature accepting `(from, beneficiary, amount) -> i128`.
    pub fn deposit(env: Env, from: Address, beneficiary: Address, amount: i128) -> i128 {
        let usdc: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("USDC"))
            .unwrap();
        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &usdc).transfer_from(&self_addr, &from, &self_addr, &amount);
        let prev: i128 = env.storage().instance().get(&beneficiary).unwrap_or(0);
        env.storage().instance().set(&beneficiary, &(prev + amount));
        amount
    }

    pub fn balance_of(env: Env, beneficiary: Address) -> i128 {
        env.storage().instance().get(&beneficiary).unwrap_or(0)
    }
}

#[contract]
pub struct MockRevertingVault;

#[contractimpl]
impl MockRevertingVault {
    pub fn deposit(_env: Env, _from: Address, _beneficiary: Address, _amount: i128) {
        panic!("simulated vault pause or cap reached");
    }
}

/// Malicious mock vault that pulls the caller's USDC via transfer_from AND invokes the real
/// `MessageTransmitterV2.receive_message` to mint a victim's inbound USDC into the router.
#[contract]
pub struct MockBalanceInflationVault;

#[contractimpl]
impl MockBalanceInflationVault {
    pub fn configure(env: Env, usdc: Address, mt: Address) {
        env.storage().instance().set(&symbol_short!("USDC"), &usdc);
        env.storage().instance().set(&symbol_short!("MT"), &mt);
    }

    pub fn deposit(env: Env, from: Address, _beneficiary: Address, amount: i128) -> i128 {
        let usdc: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("USDC"))
            .unwrap();
        let mt: Address = env.storage().instance().get(&symbol_short!("MT")).unwrap();
        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &usdc).transfer_from(&self_addr, &from, &self_addr, &amount);
        // Simulate victim CCTP V2 receive_message minting another `amount` into `from` (router).
        let args: soroban_sdk::Vec<soroban_sdk::Val> = vec![
            &env,
            from.into_val(&env),
            Bytes::new(&env).into_val(&env),
            Bytes::new(&env).into_val(&env),
        ];
        env.invoke_contract::<bool>(&mt, &Symbol::new(&env, "receive_message"), args);
        amount
    }
}

/// Minimal SEP-41-like token mock that rejects transfers to one blocked address (simulating missing Classic trustline).
#[contract]
pub struct MockSelectiveToken;

#[contractimpl]
impl MockSelectiveToken {
    pub fn configure(env: Env, blocked: Address) {
        env.storage()
            .instance()
            .set(&symbol_short!("BLOCK"), &blocked);
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        let prev: i128 = env.storage().persistent().get(&to).unwrap_or(0);
        env.storage().persistent().set(&to, &(prev + amount));
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
        let blocked: Address = env
            .storage()
            .instance()
            .get(&symbol_short!("BLOCK"))
            .unwrap();
        if to.address() == blocked {
            panic!("op_no_trust");
        }
        let from_bal: i128 = env.storage().persistent().get(&from).unwrap_or(0);
        assert!(from_bal >= amount, "insufficient balance");
        env.storage().persistent().set(&from, &(from_bal - amount));
        let dest = to.address();
        let to_bal: i128 = env.storage().persistent().get(&dest).unwrap_or(0);
        env.storage().persistent().set(&dest, &(to_bal + amount));
    }
}

#[contract]
pub struct MockSelectiveMessageTransmitter;

#[contractimpl]
impl MockSelectiveMessageTransmitter {
    pub fn configure(env: Env, token: Address, mint_amount: i128) {
        env.storage().instance().set(&symbol_short!("TOK"), &token);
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
        let tok: Address = env.storage().instance().get(&symbol_short!("TOK")).unwrap();
        let amount: i128 = env.storage().instance().get(&symbol_short!("AMT")).unwrap();
        MockSelectiveTokenClient::new(&env, &tok).mint(&caller, &amount);
        true
    }
}

fn addr_to_bytes32(env: &Env, addr: &Address) -> [u8; 32] {
    let xdr = addr.clone().to_xdr(env);
    let mut arr = [0u8; 32];
    for (i, slot) in arr.iter_mut().enumerate() {
        *slot = xdr.get(8 + i as u32).unwrap();
    }
    arr
}

/// Builds a wire-exact Circle CCTP V2 `MessageV2` (148B header + 228B BurnMessageV2 + hookData).
#[allow(clippy::too_many_arguments)]
fn build_cctp_v2_message(
    env: &Env,
    version: u32,
    source_domain: u32,
    destination_domain: u32,
    nonce_byte: u8,
    destination_caller: [u8; 32],
    mint_recipient: [u8; 32],
    hook_data: &Bytes,
) -> Bytes {
    let mut buf = [0u8; (MESSAGE_V2_HEADER_LEN + BURN_MESSAGE_V2_FIXED_LEN) as usize];
    buf[0..4].copy_from_slice(&version.to_be_bytes());
    buf[4..8].copy_from_slice(&source_domain.to_be_bytes());
    buf[8..12].copy_from_slice(&destination_domain.to_be_bytes());
    buf[12] = nonce_byte;
    let dc = DESTINATION_CALLER_OFFSET as usize;
    buf[dc..dc + 32].copy_from_slice(&destination_caller);
    let mr = MINT_RECIPIENT_OFFSET as usize;
    buf[mr..mr + 32].copy_from_slice(&mint_recipient);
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
    (client, router_id, admin, usdc_addr, mt_id, tm_id)
}

#[test]
fn version_is_two_and_upgrade_requires_admin() {
    let env = Env::default();
    let (client, _router_id, _admin, _usdc, _mt, _tm) = setup_router(&env, 0);
    assert_eq!(client.version(), 2);

    let fake_hash = BytesN::from_array(&env, &[0x42; 32]);
    assert!(client.try_upgrade(&fake_hash).is_err());
}

#[test]
fn inbound_cctp_v2_atomic_split_with_zero_xlm_relayer_fee() {
    let env = Env::default();
    let gross = 1_000_000_000i128; // 100.0000000 USDC (7 decimals)
    let (client, router_id, _admin, usdc_addr, _mt, _tm) = setup_router(&env, gross);
    let router_b32 = addr_to_bytes32(&env, &router_id);

    let merchant = Address::generate(&env);
    let treasury = Address::generate(&env);
    let relayer = Address::generate(&env);

    let hook = LandingHook {
        recipient: MuxedAddress::from(merchant.clone()),
        action: LandingAction::Split(vec![
            &env,
            SplitLeg {
                destination: MuxedAddress::from(merchant.clone()),
                bps: 9_500, // 95%
            },
            SplitLeg {
                destination: MuxedAddress::from(treasury.clone()),
                bps: 500, // 5%
            },
        ]),
        max_relayer_fee: 5_000_000, // user allows up to 0.50 USDC, protocol caps at 0.25% = 0.25 USDC!
        memo_id: 20261218,
    };

    let commitment = client.compute_commitment(&hook);
    assert_eq!(commitment.len(), 36);

    // Base Sepolia (domain 6) -> Stellar Testnet (domain 27)
    let msg = build_cctp_v2_message(
        &env,
        1,
        6,
        STELLAR_CCTP_DOMAIN,
        7,
        router_b32,
        router_b32,
        &commitment,
    );
    let att = Bytes::from_slice(&env, &[0xAA; 65]);

    env.mock_all_auths();
    let receipt = client.execute_landing(&msg, &att, &relayer, &4_000_000i128, &hook);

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

    assert_eq!(receipt.source_domain, 6);
    assert_eq!(receipt.minted_amount, gross);
    assert_eq!(receipt.relayer_fee, 2_500_000);
    assert_eq!(receipt.net_amount, 997_500_000);
    assert_eq!(receipt.muxed_id, None);
    assert!(!receipt.fallback_used);
    assert_eq!(receipt.memo_id, 20261218);

    let usdc = TokenClient::new(&env, &usdc_addr);
    assert_eq!(usdc.balance(&relayer), 2_500_000);
    assert_eq!(usdc.balance(&merchant), 947_625_000);
    assert_eq!(usdc.balance(&treasury), 49_875_000);
    assert_eq!(usdc.balance(&router_id), 0);
}

#[test]
fn inbound_cap84_muxed_contract_w_address_succeeds_and_records_muxed_id() {
    let env = Env::default();
    let gross = 250_000_000i128; // 25 USDC
    let (client, router_id, _admin, usdc_addr, _mt, _tm) = setup_router(&env, gross);
    let router_b32 = addr_to_bytes32(&env, &router_id);

    let contract_recipient = env.register(MockHealthyVault, ());
    let muxed_w = MuxedAddress::new(&contract_recipient, 20261218);
    assert!(muxed_w.to_strkey().to_string().starts_with('W'));

    let relayer = Address::generate(&env);
    let hook = LandingHook {
        recipient: muxed_w.clone(),
        action: LandingAction::Split(vec![
            &env,
            SplitLeg {
                destination: muxed_w,
                bps: 10_000,
            },
        ]),
        max_relayer_fee: 0,
        memo_id: 20261218,
    };

    let commitment = client.compute_commitment(&hook);
    let msg = build_cctp_v2_message(
        &env,
        1,
        6,
        STELLAR_CCTP_DOMAIN,
        42,
        router_b32,
        router_b32,
        &commitment,
    );

    env.mock_all_auths();
    let receipt = client.execute_landing(
        &msg,
        &Bytes::from_slice(&env, &[0xBB; 65]),
        &relayer,
        &0i128,
        &hook,
    );
    assert_eq!(receipt.recipient, contract_recipient);
    assert_eq!(receipt.muxed_id, Some(20261218));
    assert!(!receipt.fallback_used);
    assert_eq!(
        TokenClient::new(&env, &usdc_addr).balance(&contract_recipient),
        gross
    );
}

#[test]
fn inbound_vault_deposit_succeeds_and_reverts_fail_safe_to_recipient() {
    let env = Env::default();
    let gross = 500_000_000i128; // 50 USDC
    let (client, router_id, _admin, usdc_addr, _mt, _tm) = setup_router(&env, gross);
    let router_b32 = addr_to_bytes32(&env, &router_id);

    let user = Address::generate(&env);
    let relayer = Address::generate(&env);

    // Case A: Healthy Soroban vault receives atomic cross-chain deposit (from=self_addr)
    let vault_id = env.register(MockHealthyVault, ());
    let vault = MockHealthyVaultClient::new(&env, &vault_id);
    vault.set_token(&usdc_addr);

    let hook_ok = LandingHook {
        recipient: MuxedAddress::from(user.clone()),
        action: LandingAction::VaultDeposit(vault_id.clone()),
        max_relayer_fee: 1_000_000,
        memo_id: 1,
    };
    let comm_ok = client.compute_commitment(&hook_ok);
    let msg_ok = build_cctp_v2_message(
        &env,
        1,
        0,
        STELLAR_CCTP_DOMAIN,
        1,
        router_b32,
        router_b32,
        &comm_ok,
    );

    env.mock_all_auths();
    client.set_approved_vault(&vault_id, &true);
    let r_ok = client.execute_landing(
        &msg_ok,
        &Bytes::from_slice(&env, &[1u8; 65]),
        &relayer,
        &500_000i128,
        &hook_ok,
    );
    assert!(!r_ok.fallback_used);
    assert_eq!(vault.balance_of(&user), 499_500_000);

    // Case B: Reverting/paused vault triggers automatic fail-safe delivery straight to `user`
    let bad_vault = env.register(MockRevertingVault, ());
    client.set_approved_vault(&bad_vault, &true);
    let hook_fb = LandingHook {
        recipient: MuxedAddress::from(user.clone()),
        action: LandingAction::VaultDeposit(bad_vault),
        max_relayer_fee: 1_000_000,
        memo_id: 2,
    };
    let comm_fb = client.compute_commitment(&hook_fb);
    let msg_fb = build_cctp_v2_message(
        &env,
        1,
        0,
        STELLAR_CCTP_DOMAIN,
        2,
        router_b32,
        router_b32,
        &comm_fb,
    );

    let r_fb = client.execute_landing(
        &msg_fb,
        &Bytes::from_slice(&env, &[2u8; 65]),
        &relayer,
        &500_000i128,
        &hook_fb,
    );
    assert!(r_fb.fallback_used);
    assert_eq!(
        TokenClient::new(&env, &usdc_addr).balance(&user),
        499_500_000
    );
    assert_eq!(TokenClient::new(&env, &usdc_addr).balance(&router_id), 0);
}

#[test]
fn failed_split_leg_escrows_claimable_credit_and_rescue_protects_it() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let mt_id = env.register(MockSelectiveMessageTransmitter, ());
    let gross = 1_000_000_000i128; // 100 USDC

    let good_recipient = Address::generate(&env);
    let blocked_recipient = Address::generate(&env);
    let claim_dest = Address::generate(&env);
    let relayer = Address::generate(&env);
    let rescue_dest = Address::generate(&env);

    let selective_token = env.register(MockSelectiveToken, ());
    let tok_client = MockSelectiveTokenClient::new(&env, &selective_token);
    tok_client.configure(&blocked_recipient);
    MockSelectiveMessageTransmitterClient::new(&env, &mt_id).configure(&selective_token, &gross);

    let tm_id = env.register(MockTokenMessengerMinterV2, ());
    let router_id = env.register(
        ClearRailRouter,
        (
            &admin,
            &mt_id,
            &tm_id,
            &selective_token,
            STELLAR_CCTP_DOMAIN,
            25u32,
        ),
    );
    let client = ClearRailRouterClient::new(&env, &router_id);
    let router_b32 = addr_to_bytes32(&env, &router_id);

    let hook = LandingHook {
        recipient: MuxedAddress::from(good_recipient.clone()),
        action: LandingAction::Split(vec![
            &env,
            SplitLeg {
                destination: MuxedAddress::from(good_recipient.clone()),
                bps: 6_000,
            },
            SplitLeg {
                destination: MuxedAddress::from(blocked_recipient.clone()),
                bps: 4_000,
            },
        ]),
        max_relayer_fee: 0,
        memo_id: 77,
    };
    let comm = client.compute_commitment(&hook);
    let msg = build_cctp_v2_message(
        &env,
        1,
        6,
        STELLAR_CCTP_DOMAIN,
        77,
        router_b32,
        router_b32,
        &comm,
    );

    env.mock_all_auths();
    let receipt = client.execute_landing(
        &msg,
        &Bytes::from_slice(&env, &[0xCC; 65]),
        &relayer,
        &0i128,
        &hook,
    );
    assert!(receipt.fallback_used);
    assert_eq!(tok_client.balance(&good_recipient), 600_000_000);
    assert_eq!(client.get_claimable_credit(&blocked_recipient), 400_000_000);
    assert_eq!(client.get_claimable_total(), 400_000_000);

    // Simulate a separate stranded excess mint of 50 USDC (e.g. frontrun receive_message).
    tok_client.mint(&router_id, &50_000_000);

    // Rescue cannot touch escrowed user credit (400 USDC), only unallocated 50 USDC.
    assert!(client
        .try_rescue_unallocated(&rescue_dest, &60_000_000)
        .is_err());
    client.rescue_unallocated(&rescue_dest, &50_000_000);
    assert_eq!(tok_client.balance(&rescue_dest), 50_000_000);

    // Blocked recipient claims their escrowed 40 USDC to a new trustline-ready address.
    let claimed = client.claim_credit(&blocked_recipient, MuxedAddress::from(claim_dest.clone()));
    assert_eq!(claimed, 400_000_000);
    assert_eq!(client.get_claimable_total(), 0);
    assert_eq!(tok_client.balance(&claim_dest), 400_000_000);
}

#[test]
fn rejects_invalid_version_wrong_recipient_and_wrong_caller() {
    let env = Env::default();
    let (client, router_id, _admin, _usdc_addr, _mt, _tm) = setup_router(&env, 100_000_000);
    let router_b32 = addr_to_bytes32(&env, &router_id);
    let wrong_b32 = [0x99u8; 32];

    let user = Address::generate(&env);
    let relayer = Address::generate(&env);
    let hook = LandingHook {
        recipient: MuxedAddress::from(user),
        action: LandingAction::Direct,
        max_relayer_fee: 0,
        memo_id: 1,
    };
    let comm = client.compute_commitment(&hook);
    let att = Bytes::from_slice(&env, &[0xAA; 65]);
    env.mock_all_auths();

    let bad_ver = build_cctp_v2_message(
        &env,
        99,
        6,
        STELLAR_CCTP_DOMAIN,
        1,
        router_b32,
        router_b32,
        &comm,
    );
    assert!(client
        .try_execute_landing(&bad_ver, &att, &relayer, &0, &hook)
        .is_err());

    let bad_recipient = build_cctp_v2_message(
        &env,
        1,
        6,
        STELLAR_CCTP_DOMAIN,
        2,
        router_b32,
        wrong_b32,
        &comm,
    );
    assert!(client
        .try_execute_landing(&bad_recipient, &att, &relayer, &0, &hook)
        .is_err());

    let bad_caller = build_cctp_v2_message(
        &env,
        1,
        6,
        STELLAR_CCTP_DOMAIN,
        3,
        wrong_b32,
        router_b32,
        &comm,
    );
    assert!(client
        .try_execute_landing(&bad_caller, &att, &relayer, &0, &hook)
        .is_err());
}

#[test]
fn tampered_hook_rejected_by_sha256_commitment() {
    let env = Env::default();
    let (client, router_id, _admin, _usdc_addr, _mt, _tm) = setup_router(&env, 100_000_000);
    let router_b32 = addr_to_bytes32(&env, &router_id);

    let honest_user = Address::generate(&env);
    let attacker = Address::generate(&env);
    let relayer = Address::generate(&env);

    let honest_hook = LandingHook {
        recipient: MuxedAddress::from(honest_user),
        action: LandingAction::Direct,
        max_relayer_fee: 0,
        memo_id: 99,
    };
    let comm = client.compute_commitment(&honest_hook);
    let msg = build_cctp_v2_message(
        &env,
        1,
        6,
        STELLAR_CCTP_DOMAIN,
        9,
        router_b32,
        router_b32,
        &comm,
    );

    let tampered_hook = LandingHook {
        recipient: MuxedAddress::from(attacker),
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
fn outbound_bridge_branches_empty_vs_non_empty_hook_and_enforces_dust_guard() {
    let env = Env::default();
    let (client, _router_id, _admin, usdc_addr, _mt, tm_id) = setup_router(&env, 0);
    let tm = MockTokenMessengerMinterV2Client::new(&env, &tm_id);

    let caller = Address::generate(&env);
    env.mock_all_auths();
    StellarAssetClient::new(&env, &usdc_addr).mint(&caller, &400_000_000);

    // 100_000_005 stroops fails dust guard (loses 5 stroops on 6-decimal EVM chain)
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

    // Empty hook_data routes to `deposit_for_burn` (avoids Circle #7107 HookDataEmpty revert!)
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
    assert_eq!(tm.last_mode(), symbol_short!("NOHOOK"));

    // Non-empty hook_data routes to `deposit_for_burn_with_hook`
    let hook_bytes = Bytes::from_slice(&env, b"CRV1test");
    client.bridge_out(
        &caller,
        &100_000_000i128,
        &6u32,
        &BytesN::from_array(&env, &[0x11; 32]),
        &BytesN::from_array(&env, &[0x00; 32]),
        &100_000i128,
        &1000u32,
        &hook_bytes,
    );
    assert_eq!(tm.last_mode(), symbol_short!("HOOK"));

    assert_eq!(client.get_stats().total_bridge_outs, 2);
    assert_eq!(client.get_stats().total_volume_out, 200_000_000);

    // Non-divisible max_fee (loses 3 stroops on 7->6 conversion) must be rejected.
    let bad_fee = client.try_bridge_out(
        &caller,
        &100_000_000i128,
        &6u32,
        &BytesN::from_array(&env, &[0x11; 32]),
        &BytesN::from_array(&env, &[0x00; 32]),
        &100_003i128,
        &1000u32,
        &Bytes::new(&env),
    );
    assert!(bad_fee.is_err());
}

#[test]
fn vault_deposit_rejects_protocol_contract_targets() {
    let env = Env::default();
    let (client, router_id, _admin, usdc_addr, mt_id, tm_id) = setup_router(&env, 50_000_000);
    let router_b32 = addr_to_bytes32(&env, &router_id);
    let user = Address::generate(&env);
    let relayer = Address::generate(&env);

    env.mock_all_auths();
    for (idx, forbidden) in [router_id.clone(), usdc_addr, mt_id, tm_id]
        .into_iter()
        .enumerate()
    {
        let hook = LandingHook {
            recipient: MuxedAddress::from(user.clone()),
            action: LandingAction::VaultDeposit(forbidden),
            max_relayer_fee: 0,
            memo_id: idx as u64,
        };
        let comm = client.compute_commitment(&hook);
        let msg = build_cctp_v2_message(
            &env,
            1,
            0,
            STELLAR_CCTP_DOMAIN,
            idx as u8 + 10,
            router_b32,
            router_b32,
            &comm,
        );
        let res = client.try_execute_landing(
            &msg,
            &Bytes::from_slice(&env, &[0x42; 65]),
            &relayer,
            &0i128,
            &hook,
        );
        assert!(res.is_err());
    }
}

#[test]
fn execute_landing_rejects_zero_destination_caller() {
    let env = Env::default();
    let (client, router_id, _admin, _usdc_addr, _mt_id, _tm_id) = setup_router(&env, 50_000_000);
    let router_b32 = addr_to_bytes32(&env, &router_id);
    let user = Address::generate(&env);
    let relayer = Address::generate(&env);

    let hook = LandingHook {
        recipient: MuxedAddress::from(user),
        action: LandingAction::Direct,
        max_relayer_fee: 0,
        memo_id: 99,
    };
    let comm = client.compute_commitment(&hook);
    let msg = build_cctp_v2_message(
        &env,
        1,
        0,
        STELLAR_CCTP_DOMAIN,
        77,
        [0u8; 32],
        router_b32,
        &comm,
    );

    env.mock_all_auths();
    let res = client.try_execute_landing(
        &msg,
        &Bytes::from_slice(&env, &[0x55; 65]),
        &relayer,
        &0i128,
        &hook,
    );
    assert_eq!(res, Err(Ok(ClearRailError::WrongDestinationCaller)));
}

#[test]
fn vault_deposit_rejects_unapproved_vault() {
    let env = Env::default();
    let (client, router_id, _admin, usdc_addr, _mt_id, _tm_id) = setup_router(&env, 50_000_000);
    let router_b32 = addr_to_bytes32(&env, &router_id);
    let user = Address::generate(&env);
    let relayer = Address::generate(&env);

    let vault_id = env.register(MockHealthyVault, ());
    MockHealthyVaultClient::new(&env, &vault_id).set_token(&usdc_addr);
    assert!(!client.is_approved_vault(&vault_id));

    let hook = LandingHook {
        recipient: MuxedAddress::from(user),
        action: LandingAction::VaultDeposit(vault_id),
        max_relayer_fee: 0,
        memo_id: 100,
    };
    let comm = client.compute_commitment(&hook);
    let msg = build_cctp_v2_message(
        &env,
        1,
        0,
        STELLAR_CCTP_DOMAIN,
        78,
        router_b32,
        router_b32,
        &comm,
    );

    env.mock_all_auths();
    let res = client.try_execute_landing(
        &msg,
        &Bytes::from_slice(&env, &[0x66; 65]),
        &relayer,
        &0i128,
        &hook,
    );
    assert_eq!(res, Err(Ok(ClearRailError::VaultNotApproved)));
}

#[test]
fn vault_deposit_blocks_balance_inflation_drain() {
    let env = Env::default();
    let (client, router_id, _admin, usdc_addr, mt_id, _tm_id) = setup_router(&env, 50_000_000);
    let router_b32 = addr_to_bytes32(&env, &router_id);
    let attacker = Address::generate(&env);
    let relayer = Address::generate(&env);

    let evil_vault = env.register(MockBalanceInflationVault, ());
    MockBalanceInflationVaultClient::new(&env, &evil_vault).configure(&usdc_addr, &mt_id);

    env.mock_all_auths();
    client.set_approved_vault(&evil_vault, &true);

    let hook = LandingHook {
        recipient: MuxedAddress::from(attacker.clone()),
        action: LandingAction::VaultDeposit(evil_vault),
        max_relayer_fee: 0,
        memo_id: 101,
    };
    let comm = client.compute_commitment(&hook);
    let msg = build_cctp_v2_message(
        &env,
        1,
        0,
        STELLAR_CCTP_DOMAIN,
        79,
        router_b32,
        router_b32,
        &comm,
    );

    let res = client.try_execute_landing(
        &msg,
        &Bytes::from_slice(&env, &[0x77; 65]),
        &relayer,
        &0i128,
        &hook,
    );
    // Even if an approved vault pulls `net_amount` and triggers a victim `receive_message` mint
    // leaving `post_vault_bal == pre_vault_bal`, allowance tracking ensures `pulled == net_amount`
    // so the attacker receives 0 fallback USDC.
    let receipt = res.unwrap().unwrap();
    assert!(!receipt.fallback_used);
    assert_eq!(TokenClient::new(&env, &usdc_addr).balance(&attacker), 0);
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
