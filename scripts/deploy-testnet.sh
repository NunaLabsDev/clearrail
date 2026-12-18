#!/usr/bin/env bash
set -euo pipefail

# Deploys ClearRailRouter v0.2.0 and ClearRailDemoVault to Stellar Testnet wired to official
# Circle CCTP V2 (Domain 27) contracts and writes complete metadata to deployments/testnet.json.

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
export STELLAR_NO_UPDATE_CHECK=1

KEY_NAME="${STELLAR_DEPLOY_KEY:-clearrail-testnet-deployer}"
ROUTER_WASM="target/wasm32v1-none/release/clearrail.wasm"
VAULT_WASM="target/wasm32v1-none/release/clearrail_demo_vault.wasm"

echo "Building optimized WASMs..."
stellar contract build --optimize

if [[ ! -f "$ROUTER_WASM" || ! -f "$VAULT_WASM" ]]; then
  echo "Expected WASMs missing after build: $ROUTER_WASM / $VAULT_WASM" >&2
  exit 1
fi

if ! stellar keys address "$KEY_NAME" >/dev/null 2>&1; then
  echo "Generating and funding Testnet deployer key ($KEY_NAME)..."
  stellar keys generate "$KEY_NAME" --network testnet --fund
fi

ADMIN_ADDR="$(stellar keys address "$KEY_NAME")"
echo "Deployer/Admin Testnet Address: $ADMIN_ADDR"

# Verified Circle CCTP V2 Official Stellar Testnet Contracts (Domain 27)
MESSAGE_TRANSMITTER="CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY"
TOKEN_MESSENGER="CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP"
USDC_SAC="CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"

echo "Deploying ClearRailRouter v0.2.0 to Stellar Testnet..."
ROUTER_OUT="$(stellar contract deploy \
  --wasm "$ROUTER_WASM" \
  --source-account "$KEY_NAME" \
  --network testnet \
  -- \
  --admin "$ADMIN_ADDR" \
  --message_transmitter "$MESSAGE_TRANSMITTER" \
  --token_messenger "$TOKEN_MESSENGER" \
  --usdc_token "$USDC_SAC" \
  --local_domain 27 \
  --max_relayer_fee_bps 25 2>&1)"
CONTRACT_ID="$(echo "$ROUTER_OUT" | tail -n 1 | tr -d '[:space:]')"
if [[ ! "$CONTRACT_ID" =~ ^C[A-Z2-7]{55}$ ]]; then
  echo "Router deploy failed:" >&2
  echo "$ROUTER_OUT" >&2
  exit 1
fi
echo "Deployed ClearRailRouter v0.2.0: $CONTRACT_ID"

echo "Deploying ClearRailDemoVault to Stellar Testnet..."
VAULT_OUT="$(stellar contract deploy \
  --wasm "$VAULT_WASM" \
  --source-account "$KEY_NAME" \
  --network testnet \
  -- \
  --usdc_token "$USDC_SAC" 2>&1)"
DEMO_VAULT_ID="$(echo "$VAULT_OUT" | tail -n 1 | tr -d '[:space:]')"
if [[ ! "$DEMO_VAULT_ID" =~ ^C[A-Z2-7]{55}$ ]]; then
  echo "Demo vault deploy failed:" >&2
  echo "$VAULT_OUT" >&2
  exit 1
fi
echo "Deployed ClearRailDemoVault: $DEMO_VAULT_ID"

WASM_SHA="$(shasum -a 256 "$ROUTER_WASM" | awk '{print $1}')"
VAULT_SHA="$(shasum -a 256 "$VAULT_WASM" | awk '{print $1}')"

mkdir -p deployments
cat > deployments/testnet.json <<EOF
{
  "network": "testnet",
  "version": "0.2.0",
  "network_passphrase": "Test SDF Network ; September 2015",
  "rpc_url": "https://soroban-testnet.stellar.org",
  "contract_id": "$CONTRACT_ID",
  "demo_vault_contract_id": "$DEMO_VAULT_ID",
  "live_dashboard_url": "https://clearrail.pages.dev",
  "wasm_sha256": "$WASM_SHA",
  "demo_vault_wasm_sha256": "$VAULT_SHA",
  "admin": "$ADMIN_ADDR",
  "local_domain": 27,
  "max_relayer_fee_bps": 25,
  "cctp_v2_contracts": {
    "message_transmitter": "$MESSAGE_TRANSMITTER",
    "token_messenger_minter": "$TOKEN_MESSENGER",
    "usdc_sac": "$USDC_SAC",
    "iris_sandbox_api": "https://iris-api-sandbox.circle.com/v2/messages"
  }
}
EOF

echo "Saved deployments/testnet.json"
