# ADR-008: Optional threshold approval of high-risk actions

Status: Proposed — requires merge before implementation (#1244).

## Context

Upgrade and migration currently require admin authorization. Fee withdrawals
require the fee collector, not the admin. Optional threshold approval must
supplement these existing authorities and preserve default behavior.

## Proposed decision

Store an instance configuration with `enabled`, a bounded set of distinct
approver addresses, and a threshold. Absent configuration means disabled.
Require 1 <= threshold <= distinct approvers <= 20 when enabled.

Approval is Soroban authorization of the exact invocation and arguments,
including the target WASM hash or withdrawal asset and amount. Do not accept
caller-supplied boolean approvals or custom signature verification. A separate
entrypoint for each protected operation accepts selected approvers, rejects
duplicates, checks membership, and calls `require_auth` for each. The original
entrypoints continue unchanged in disabled mode and reject in enabled mode,
preventing a legacy-path bypass.

Protect immediate upgrades, scheduled upgrade execution, emergency migration,
and withdrawals. Keep the existing admin/fee-collector authorization, upgrade
delay, withdrawal caps, and replay prevention. Approval must precede mutations
and external transfers. An approval for one invocation cannot authorize another.

Initial enablement requires the admin and the new threshold of approvers.
Changing or disabling an enabled policy requires the admin and the current
threshold; rotation also requires acceptance from the new threshold. Otherwise
a compromised admin could disable the protection before using it.

Emit configuration changes and protected execution events without signatures.
The guardian pause role grants no approval, configuration, or unpause powers.

## Consequences and coverage

Default deployments retain existing call shapes and single-role behavior.
Enabled deployments require coordinated authorization and updated SDK methods.
Lost approver keys can prevent recovery; operators must select an achievable
threshold and maintain independent key recovery procedures. No unilateral admin
bypass is provided.

Implementation coverage must include threshold met/not met, duplicate and
unregistered approvers, wrong invocation arguments, legacy-path rejection,
policy-disable protection, rotation acceptance, and unchanged disabled mode.
Deploy implementation only after this ADR has been reviewed and merged.
