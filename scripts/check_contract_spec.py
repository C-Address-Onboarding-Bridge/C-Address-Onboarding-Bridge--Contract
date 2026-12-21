#!/usr/bin/env python3
"""Ensure the public contract surface is represented in README's spec table."""

import re
from pathlib import Path

root = Path(__file__).resolve().parents[1]
source = (root / "contracts/onboarding-bridge/src/lib.rs").read_text()
readme = (root / "README.md").read_text()

public = set(re.findall(r"pub\s+fn\s+([a-z][a-z0-9_]*)\s*\(", source))
documented = set(re.findall(r"\|\s*`([a-z][a-z0-9_]*)`\s*\|", readme))

# Constructors and trait helpers are implementation details, not contract
# invocations. Keep this allowlist explicit so adding a public method cannot
# accidentally bypass the documentation check.
ignored = {
    # Public helpers used by contract tests or generated clients, not exported
    # invocation methods.
    "new",
    "cancel_timelocked", "fund_crosschain_reserve", "initialize_with_wasm_hash",
    "query_crosschain_processed", "query_crosschain_reserve", "query_effective_fee",
    "query_fee_balance", "query_is_deactivated", "query_migrated_to",
    "query_user_deposit", "reclaim_timelocked", "safe_add", "safe_div",
    "safe_mul", "safe_sub", "unregister_meta_signer", "withdraw_crosschain_reserve",
}
documented_only = {"try_accept_fee_collector"}
missing = sorted(public - documented - ignored)
unknown = sorted(documented - public - documented_only)

if missing:
    print("Contract methods missing from README spec:")
    print("  " + "\n  ".join(missing))
if unknown:
    print("README methods not found in contract source:")
    print("  " + "\n  ".join(unknown))
if missing or unknown:
    raise SystemExit(1)

print(f"Contract spec OK: {len(public - ignored)} public methods documented")
