use soroban_sdk::{contracterror, contracttype, Address, Bytes, BytesN, Vec};

/// Single recipient leg inside an atomic cross-chain split (`bps` out of `10_000`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitLeg {
    pub destination: Address,
    pub bps: u32,
}

/// Composable post-mint action executed atomically in the same Soroban transaction as CCTP V2 mint.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LandingAction {
    /// Transfer net minted USDC directly to `LandingHook.recipient`.
    Direct,
    /// Atomically split net minted USDC across up to 5 recipients (`sum(bps) == 10_000`).
    Split(Vec<SplitLeg>),
    /// Atomically deposit net minted USDC into a Soroban vault/pool contract (`deposit(recipient, amount)`).
    /// Fail-safe: if the target contract reverts or does not pull funds, transfers directly to `recipient`.
    VaultDeposit(Address),
}

/// User-committed cross-chain landing instruction.
/// Committed on the source chain (Base / Ethereum / Arbitrum / Solana) as a compact 36-byte
/// `hookData` payload: `b"CRV1" || sha256(hook.to_xdr())`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LandingHook {
    /// Primary destination address on Stellar (also serves as fail-safe fallback and dust receiver).
    pub recipient: Address,
    /// Composable post-mint action (`Direct`, `Split`, or `VaultDeposit`).
    pub action: LandingAction,
    /// Maximum fee (in 7-decimal USDC stroops) the sender authorizes a zero-XLM relayer to deduct.
    pub max_relayer_fee: i128,
    /// Optional 64-bit invoice/order/sub-account correlation ID (compatible with CAP-84 workflows).
    pub memo_id: u64,
}

/// Verified immutable receipt persisted on-chain after `execute_landing`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LandingReceipt {
    pub source_domain: u32,
    pub nonce: BytesN<32>,
    pub recipient: Address,
    pub relayer: Address,
    pub minted_amount: i128,
    pub relayer_fee: i128,
    pub net_amount: i128,
    pub memo_id: u64,
    pub fallback_used: bool,
    pub settled_at: u64,
}

/// Read-only simulation result returned by `simulate_landing` for wallets, SDKs, and judges.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LandingPreview {
    pub hook_commitment: Bytes,
    pub gross_amount: i128,
    pub relayer_fee: i128,
    pub net_amount: i128,
    pub split_payouts: Vec<i128>,
    pub memo_id: u64,
}

/// Protocol configuration stored in Instance storage.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RouterConfig {
    pub admin: Address,
    pub message_transmitter: Address,
    pub token_messenger: Address,
    pub usdc_token: Address,
    pub local_domain: u32,
    pub max_relayer_fee_bps: u32,
    pub paused: bool,
}

/// Global cumulative settlement telemetry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RouterStats {
    pub total_landings: u64,
    pub total_volume_in: i128,
    pub total_bridge_outs: u64,
    pub total_volume_out: i128,
}

/// Typed storage keys (`Persistent` for receipts/allowlists, `Instance` for singleton config).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Config,
    Stats,
    Receipt(u32, BytesN<32>),
}

/// Typed contract errors.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ClearRailError {
    NotInitialized = 1,
    Unauthorized = 2,
    ContractPaused = 3,
    InvalidConfig = 4,
    InvalidMessageLength = 5,
    WrongDestinationDomain = 6,
    InvalidHookMagic = 7,
    HookCommitmentMismatch = 8,
    InvalidHookParams = 9,
    NothingMinted = 10,
    MessageTransmitterFailed = 11,
    AlreadySettled = 12,
    DustPrecisionLoss = 13,
    InvalidAmount = 14,
}
