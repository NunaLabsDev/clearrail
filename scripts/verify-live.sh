#!/usr/bin/env bash
set -euo pipefail

# One-command judge & developer verifier against the live ClearRailRouter on Stellar Testnet.
# Uses read-only simulation (--send=no); no secrets or funded keys required.

CONTRACT_ID="${CLEARRAIL_CONTRACT_ID:-}"
if [[ -z "$CONTRACT_ID" && -f "deployments/testnet.json" ]]; then
  CONTRACT_ID="$(python3 -c 'import json; print(json.load(open("deployments/testnet.json"))["contract_id"])')"
fi

if [[ -z "$CONTRACT_ID" ]]; then
  echo "Set CLEARRAIL_CONTRACT_ID or run ./scripts/deploy-testnet.sh first" >&2
  exit 1
fi

SOURCE_ACCOUNT="${STELLAR_SIM_SOURCE:-GB3JITCSGW4QXKCYVSKCTTYHWBWH7HZ4G3H3LFHRPE6TVPO4Z74UGXKU}"
TREASURY_DEMO="${STELLAR_DEMO_TREASURY:-GDOM2NU6JX2JYZ3PUUOYIKHK3CJEWXJNVZ6ZUWJMSLQWCLBBGRHCRIEH}"

echo "=== ClearRail Live Stellar Testnet Verification ==="
echo "Contract ID: $CONTRACT_ID"
echo ""

echo "1) Live Router Configuration (wired to official Circle CCTP V2 Domain 27):"
stellar contract invoke --id "$CONTRACT_ID" --network testnet --source-account "$SOURCE_ACCOUNT" --send=no -- get_config

echo ""
echo "2) Live On-Chain Landing Preview — 100 USDC Base -> Stellar Atomic 95%/5% Split + Zero-XLM Relayer Cap:"
stellar contract invoke --id "$CONTRACT_ID" --network testnet --source-account "$SOURCE_ACCOUNT" --send=no -- \
  simulate_landing \
  --gross_amount 1000000000 \
  --relayer_fee_requested 4000000 \
  --hook "{\"recipient\":\"$SOURCE_ACCOUNT\",\"action\":{\"Split\":[{\"destination\":\"$SOURCE_ACCOUNT\",\"bps\":9500},{\"destination\":\"$TREASURY_DEMO\",\"bps\":500}]},\"max_relayer_fee\":\"5000000\",\"memo_id\":20261218}"

echo ""
echo "3) Live On-Chain 36-Byte CRV1 Hook Commitment (for EVM depositForBurnWithHook hookData):"
stellar contract invoke --id "$CONTRACT_ID" --network testnet --source-account "$SOURCE_ACCOUNT" --send=no -- \
  compute_commitment \
  --hook "{\"recipient\":\"$SOURCE_ACCOUNT\",\"action\":\"Direct\",\"max_relayer_fee\":\"1000000\",\"memo_id\":42}"

echo ""
echo "4) Live Router Telemetry Stats:"
stellar contract invoke --id "$CONTRACT_ID" --network testnet --source-account "$SOURCE_ACCOUNT" --send=no -- get_stats

echo ""
echo "All live Stellar Testnet verification checks completed."
