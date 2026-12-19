#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contractmeta, contracttype,
    token::TokenClient, Address, Env, MuxedAddress,
};

contractmeta!(key = "version", val = "0.2.0");
contractmeta!(
    key = "source_repo",
    val = "https://github.com/NunaLabsDev/clearrail"
);

const TTL_THRESHOLD: u32 = 241_920;
const TTL_EXTEND_TO: u32 = 518_400;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Token,
    TotalDeposits,
    Balance(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    NotInitialized = 1,
    InvalidAmount = 2,
    InsufficientBalance = 3,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultDeposited {
    #[topic]
    pub beneficiary: Address,
    pub from: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultWithdrawn {
    #[topic]
    pub beneficiary: Address,
    pub amount: i128,
}

#[contract]
pub struct ClearRailDemoVault;

fn read_token(env: &Env) -> Result<Address, VaultError> {
    let token: Address = env
        .storage()
        .instance()
        .get(&DataKey::Token)
        .ok_or(VaultError::NotInitialized)?;
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    Ok(token)
}

#[contractimpl]
impl ClearRailDemoVault {
    pub fn __constructor(env: Env, usdc_token: Address) {
        env.storage().instance().set(&DataKey::Token, &usdc_token);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits, &0i128);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Pulls `amount` of USDC from an approving caller (`from`, e.g. `ClearRailRouter`)
    /// and credits `beneficiary` 1:1 shares.
    pub fn deposit(
        env: Env,
        from: Address,
        beneficiary: Address,
        amount: i128,
    ) -> Result<i128, VaultError> {
        from.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        let usdc = read_token(&env)?;
        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &usdc).transfer_from(&self_addr, &from, &self_addr, &amount);

        let key = DataKey::Balance(beneficiary.clone());
        let prev: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&key, &prev.saturating_add(amount));
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalDeposits)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits, &total.saturating_add(amount));

        VaultDeposited {
            beneficiary,
            from,
            amount,
        }
        .publish(&env);

        Ok(amount)
    }

    pub fn withdraw(env: Env, beneficiary: Address, amount: i128) -> Result<(), VaultError> {
        beneficiary.require_auth();
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        let usdc = read_token(&env)?;
        let key = DataKey::Balance(beneficiary.clone());
        let prev: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if amount > prev {
            return Err(VaultError::InsufficientBalance);
        }
        let next_bal = prev - amount;
        if next_bal == 0 {
            env.storage().persistent().remove(&key);
        } else {
            env.storage().persistent().set(&key, &next_bal);
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }

        let total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalDeposits)
            .unwrap_or(0);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits, &total.saturating_sub(amount));

        let self_addr = env.current_contract_address();
        TokenClient::new(&env, &usdc).transfer(
            &self_addr,
            MuxedAddress::from(beneficiary.clone()),
            &amount,
        );

        VaultWithdrawn {
            beneficiary,
            amount,
        }
        .publish(&env);
        Ok(())
    }

    pub fn balance_of(env: Env, beneficiary: Address) -> i128 {
        let key = DataKey::Balance(beneficiary);
        let bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if bal > 0 {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        }
        bal
    }

    pub fn total_deposits(env: Env) -> i128 {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage()
            .instance()
            .get(&DataKey::TotalDeposits)
            .unwrap_or(0)
    }

    pub fn token(env: Env) -> Result<Address, VaultError> {
        read_token(&env)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, token::StellarAssetClient};

    #[test]
    fn deposit_and_withdraw_round_trip() {
        let env = Env::default();
        env.mock_all_auths();

        let issuer = Address::generate(&env);
        let usdc_sac = env.register_stellar_asset_contract_v2(issuer);
        let usdc_addr = usdc_sac.address();
        let vault_id = env.register(ClearRailDemoVault, (&usdc_addr,));
        let vault = ClearRailDemoVaultClient::new(&env, &vault_id);

        let router = Address::generate(&env);
        let user = Address::generate(&env);
        StellarAssetClient::new(&env, &usdc_addr).mint(&router, &500_000_000);
        TokenClient::new(&env, &usdc_addr).approve(&router, &vault_id, &500_000_000, &100);

        let shares = vault.deposit(&router, &user, &300_000_000);
        assert_eq!(shares, 300_000_000);
        assert_eq!(vault.balance_of(&user), 300_000_000);
        assert_eq!(vault.total_deposits(), 300_000_000);
        assert_eq!(vault.token(), usdc_addr);

        assert!(vault.try_withdraw(&user, &400_000_000).is_err());

        vault.withdraw(&user, &100_000_000);
        assert_eq!(vault.balance_of(&user), 200_000_000);
        assert_eq!(vault.total_deposits(), 200_000_000);
        assert_eq!(
            TokenClient::new(&env, &usdc_addr).balance(&user),
            100_000_000
        );
    }

    #[test]
    fn deposit_requires_from_auth_and_full_withdraw_cleans_storage() {
        let env = Env::default();
        let issuer = Address::generate(&env);
        let usdc_sac = env.register_stellar_asset_contract_v2(issuer);
        let usdc_addr = usdc_sac.address();
        let vault_id = env.register(ClearRailDemoVault, (&usdc_addr,));
        let vault = ClearRailDemoVaultClient::new(&env, &vault_id);

        let router = Address::generate(&env);
        let user = Address::generate(&env);
        env.mock_all_auths();
        StellarAssetClient::new(&env, &usdc_addr).mint(&router, &100_000_000);
        TokenClient::new(&env, &usdc_addr).approve(&router, &vault_id, &100_000_000, &100);

        // Unauthorized third-party deposit must fail without `from` auth.
        env.mock_auths(&[]);
        assert!(vault.try_deposit(&router, &user, &50_000_000).is_err());

        // Authorized deposit followed by full withdrawal removes the persistent balance entry.
        env.mock_all_auths();
        vault.deposit(&router, &user, &100_000_000);
        vault.withdraw(&user, &100_000_000);
        assert_eq!(vault.balance_of(&user), 0);
        assert_eq!(vault.total_deposits(), 0);
        let key = DataKey::Balance(user);
        env.as_contract(&vault_id, || {
            assert!(!env.storage().persistent().has(&key));
        });
    }
}
