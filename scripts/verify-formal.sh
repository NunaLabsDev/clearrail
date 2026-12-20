#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:$PATH"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "=== [1/2] Kani Rust Verifier (crates/clearrail-math) ==="
cargo kani --manifest-path crates/clearrail-math/Cargo.toml

echo "=== [2/2] Z3 Unbounded SMT-LIB2 Proofs (formal/invariants.smt2) ==="
OUT="$(z3 formal/invariants.smt2)"
echo "$OUT"
LINES="$(printf '%s\n' "$OUT" | sed '/^$/d')"
NON_UNSAT="$(printf '%s\n' "$LINES" | grep -v '^unsat$' || true)"
if [ -n "$NON_UNSAT" ]; then
  echo "Z3 verification FAILED (non-unsat output detected):" >&2
  echo "$NON_UNSAT" >&2
  exit 1
fi
COUNT="$(printf '%s\n' "$LINES" | wc -l | tr -d ' ')"
echo "ClearRail formal verification PASSED: Kani (6 harnesses) + Z3 ($COUNT unsat theorems)."
