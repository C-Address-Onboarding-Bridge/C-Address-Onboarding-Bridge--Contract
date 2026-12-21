# ADR-008: Optional threshold approval of high-risk actions

Status: Proposed (#1244). Implementation review: PR #1376.

## Context

Upgrade and migration currently require admin authorization. Fee withdrawals
require the fee collector, not the admin. Optional threshold approval must
supplement these existing authorities and preserve default behavior.

## Proposed decision

Store an instance configuration with `enabled`, a bounded set of distinct
approver addresses, and a threshold. Absent configuration means disabled.
Require 1 <= threshold <= distinct approvers <= 20 when enabled.

Members authorize `approve_high_risk(approver, action, expires_at)` using
Soroban `require_auth`. The typed action binds the operation and exact
arguments, including target WASM hash, withdrawal asset/amount and optional
nonce. Store distinct votes in temporary storage for at most 24 hours.
Duplicate votes and nonmembers are rejected. The existing protected entrypoints
check and consume the matching quorum before mutations when the policy is
enabled; disabled mode preserves their existing behavior and signatures.
No caller-supplied boolean approval or custom signature verifier is accepted.

Configuration changes increment an epoch so old policy votes cannot be reused.
Votes record the admin and fee-collector identities and require them to match
at execution. Expiry is exclusive; ledger TTL expiring sooner fails closed.
All votes for an action share an expiry. Failed execution rolls back vote
consumption with the rest of the transaction. A later execution needs fresh votes.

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
unregistered approvers, wrong invocation arguments, expiry and vote reuse,
policy-disable protection, rotation acceptance, and unchanged disabled mode.
The requester authorized implementation review before ADR merge. Deployment
still requires design review; neither PR deploys a contract.
