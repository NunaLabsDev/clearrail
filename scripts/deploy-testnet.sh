#!/usr/bin/env bash
set -euo pipefail

# Deploys ClearRailRouter to Stellar Testnet wired to official Circle CCTP V2 (Domain 27)
# contracts and writes public metadata to deployments/testnet.json.

export PATH="$HOME/.cargo/bin:$PATH"

KEY_NAME="${STELLAR_DEPLOY_KEY:-clearrail-testnet-deployer}"
WASM_PATH="target/wasm32v1-none/release/clearrail.wasm"

if [[ ! -f "$WASM_PATH" ]]; then
  echo "Building optimized WASM..."
  stellar contract build --optimize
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

echo "Deploying ClearRailRouter to Stellar Testnet..."
CONTRACT_ID="$(stellar contract deploy \
  --wasm "$WASM_PATH" \
  --source-account "$KEY_NAME" \
  --network testnet \
  -- \
  --admin "$ADMIN_ADDR" \
  --message_transmitter "$MESSAGE_TRANSMITTER" \
  --token_messenger "$TOKEN_MESSENGER" \
  --usdc_token "$USDC_SAC" \
  --local_domain 27 \
  --max_relayer_fee_bps 25 2>/dev/null | tail -n 1 | tr -d '[:space:]')"

echo "Deployed ClearRailRouter Contract ID: $CONTRACT_ID"

mkdir -p deployments
cat > deployments/testnet.json <<EOF
{
  "network": "testnet",
  "network_passphrase": "Test SDF Network ; September 2015",
  "rpc_url": "https://soroban-testnet.stellar.org",
  "contract_id": "$CONTRACT_ID",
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
