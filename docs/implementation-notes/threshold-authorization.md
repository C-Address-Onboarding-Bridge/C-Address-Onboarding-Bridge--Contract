# Optional high-risk authorization

Default policy is disabled and all existing calls retain their role checks.
Enable with `configure_approvals(true, approvers, threshold, accepting)`.
There may be up to 20 distinct members, with a threshold from 1 to the member
count. The admin and at least threshold new members must authorize configuration.
The `enabled` value is the on-chain configuration flag, not a build feature.

Members separately invoke `approve_high_risk(approver, action, expires_at)`.
Actions name exact arguments for Upgrade, ExecuteUpgrade, Migrate, Withdraw or
Configure. Each member authorizes through Soroban's standard `require_auth`.
Votes must share an expiry, at most 24 hours ahead, and duplicates are rejected.
The original operation still requires its admin or fee collector. It consumes
the approvals atomically; failed operations roll back consumption. Amount,
asset, migration destination, upgrade hash and optional nonce are all bound.

Policy rotation/disable requires current quorum approval of Configure. Enabling
or rotating also requires new-member acceptance. Every configuration change
increments the policy epoch, invalidating prior votes. Votes are also bound to
current admin and fee-collector identities and expire at the exact timestamp.
Temporary vote records have bounded TTL; if ledger TTL expires first, recollect
votes. Temporary records cannot be restored into reusable approvals.

There is no admin bypass. Loss of enough approver keys can prevent recovery.
The existing upgrade timelock and withdrawal caps still apply. Events
HighRiskApproved, HighRiskExecuted and ApprovalPolicyChanged contain actions
and public addresses, never signature material.

This implements ADR-008 with stored, expiring votes instead of an extra selected
approvers argument on each operation. This preserves the existing ABI while
gating every execution path, including scheduled upgrade execution.
