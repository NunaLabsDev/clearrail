#!/usr/bin/env bash
set -euo pipefail

# One-command judge & developer verifier against the live ClearRailRouter v0.2.0 on Stellar Testnet.
# Uses read-only simulation (--send=no) with strict Python assertions; zero secrets required.

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
export STELLAR_NO_UPDATE_CHECK=1

CONTRACT_ID="${CLEARRAIL_CONTRACT_ID:-}"
DEMO_VAULT_ID="${CLEARRAIL_DEMO_VAULT_ID:-}"
SOURCE_ACCOUNT="${STELLAR_SIM_SOURCE:-}"
TREASURY_DEMO="${STELLAR_DEMO_TREASURY:-GDOM2NU6JX2JYZ3PUUOYIKHK3CJEWXJNVZ6ZUWJMSLQWCLBBGRHCRIEH}"

if [[ -f "deployments/testnet.json" ]]; then
  eval "$(python3 - <<'PY'
import json
d = json.load(open("deployments/testnet.json"))
print(f'_C="{d.get("contract_id","")}"')
print(f'_V="{d.get("demo_vault_contract_id","")}"')
print(f'_A="{d.get("admin","")}"')
PY
)"
  CONTRACT_ID="${CONTRACT_ID:-$_C}"
  DEMO_VAULT_ID="${DEMO_VAULT_ID:-$_V}"
  SOURCE_ACCOUNT="${SOURCE_ACCOUNT:-$_A}"
fi

if [[ -z "$CONTRACT_ID" ]]; then
  echo "Set CLEARRAIL_CONTRACT_ID or run ./scripts/deploy-testnet.sh first" >&2
  exit 1
fi
SOURCE_ACCOUNT="${SOURCE_ACCOUNT:-GBGBSLTM342YP3ABDVNT4VZD3CG7XDHY4WTURST2M2ZTHDUCGZEAWNPJ}"

invoke_ro() {
  stellar contract invoke --id "$1" --network testnet --source-account "$SOURCE_ACCOUNT" --send=no -- "${@:2}"
}

echo "=== ClearRail v0.2.0 Live Stellar Testnet Verification ==="
echo "Router ID:      $CONTRACT_ID"
echo "Demo Vault ID:  ${DEMO_VAULT_ID:-<none>}"
echo ""

echo "1) Router Version & Configuration (Circle CCTP V2 Domain 27):"
VER="$(invoke_ro "$CONTRACT_ID" version)"
CFG="$(invoke_ro "$CONTRACT_ID" get_config)"
echo "   version=$VER"
echo "   config=$CFG"
python3 - "$VER" "$CFG" <<'PY'
import json, sys
assert int(sys.argv[1]) == 2, f"expected version 2, got {sys.argv[1]}"
cfg = json.loads(sys.argv[2])
assert int(cfg["local_domain"]) == 27, f"expected domain 27, got {cfg}"
assert cfg["message_transmitter"] == "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY"
assert cfg["token_messenger"] == "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP"
assert cfg["usdc_token"] == "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
PY

echo ""
echo "2) Live Landing Simulation — Atomic 95%/5% Split + Zero-XLM Relayer Cap:"
SPLIT="$(invoke_ro "$CONTRACT_ID" simulate_landing \
  --gross_amount 1000000000 \
  --relayer_fee_requested 4000000 \
  --hook "{\"recipient\":\"$SOURCE_ACCOUNT\",\"action\":{\"Split\":[{\"destination\":\"$SOURCE_ACCOUNT\",\"bps\":9500},{\"destination\":\"$TREASURY_DEMO\",\"bps\":500}]},\"max_relayer_fee\":\"5000000\",\"memo_id\":20261218}")"
echo "   split=$SPLIT"
python3 - "$SPLIT" <<'PY'
import json, sys
s = json.loads(sys.argv[1])
assert int(s["relayer_fee"]) == 2500000, f"expected protocol cap 2500000, got {s}"
assert int(s["net_amount"]) == 997500000
assert s["hook_commitment"].startswith("43525631") and len(s["hook_commitment"]) == 72
PY

if [[ -n "$DEMO_VAULT_ID" ]]; then
  echo ""
  echo "3) Live Landing Simulation — VaultDeposit (ClearRailDemoVault) & CAP-84 W... Muxed Contract:"
  VDEP="$(invoke_ro "$CONTRACT_ID" simulate_landing \
    --gross_amount 500000000 \
    --relayer_fee_requested 500000 \
    --hook "{\"recipient\":\"$SOURCE_ACCOUNT\",\"action\":{\"VaultDeposit\":\"$DEMO_VAULT_ID\"},\"max_relayer_fee\":\"1000000\",\"memo_id\":1}")"
  echo "   vault_deposit=$VDEP"
  python3 - "$VDEP" <<'PY'
import json, sys
v = json.loads(sys.argv[1])
assert v["hook_commitment"].startswith("43525631") and len(v["hook_commitment"]) == 72
assert int(v["net_amount"]) == 499500000
PY

  if [[ -d "web/node_modules/@stellar/stellar-sdk" ]]; then
    W_ADDR="$(node -e '
      const sdk = require("./web/node_modules/@stellar/stellar-sdk");
      const raw = sdk.StrKey.decodeContract(process.argv[1]);
      const buf = new Uint8Array(40);
      buf.set(raw, 0);
      new DataView(buf.buffer).setBigUint64(32, 20261218n, false);
      console.log(sdk.StrKey.encodeMuxedContract(buf));
    ' "$DEMO_VAULT_ID")"
    echo "   CAP-84 W... recipient: $W_ADDR"
    WMUX="$(invoke_ro "$CONTRACT_ID" compute_commitment \
      --hook "{\"recipient\":\"$W_ADDR\",\"action\":\"Direct\",\"max_relayer_fee\":\"1000000\",\"memo_id\":20261218}")"
    WMUX_CLEAN="$(echo "$WMUX" | tr -d '"')"
    echo "   w_mux_commitment=$WMUX_CLEAN"
    python3 - "$WMUX_CLEAN" <<'PY'
import sys
c = sys.argv[1].strip()
assert c.startswith("43525631") and len(c) == 72, f"unexpected commitment: {c}"
PY
  fi

  V_TOT="$(invoke_ro "$DEMO_VAULT_ID" total_deposits)"
  echo "   ClearRailDemoVault.total_deposits=$V_TOT"
fi

echo ""
echo "4) Live 36-Byte CRV1 Commitment, Stats & Claimable Total:"
COMM="$(invoke_ro "$CONTRACT_ID" compute_commitment \
  --hook "{\"recipient\":\"$SOURCE_ACCOUNT\",\"action\":\"Direct\",\"max_relayer_fee\":\"1000000\",\"memo_id\":42}")"
STATS="$(invoke_ro "$CONTRACT_ID" get_stats)"
CLAIM="$(invoke_ro "$CONTRACT_ID" get_claimable_total)"
echo "   commitment=$COMM"
echo "   stats=$STATS"
echo "   claimable_total=$CLAIM"
python3 - "$COMM" "$CLAIM" <<'PY'
import json, sys
c = json.loads(sys.argv[1])
assert c.startswith("43525631") and len(c) == 72, f"invalid CRV1 commitment: {c}"
assert int(json.loads(sys.argv[2])) >= 0
PY

echo ""
echo "All live ClearRail v0.2.0 Stellar Testnet verification assertions PASSED."
