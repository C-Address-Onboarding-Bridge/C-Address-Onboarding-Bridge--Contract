# Fee holiday

Admin configures one window using `set_fee_holiday(start, end, discount_bps)`.
Timestamps are Unix seconds from the ledger; start is inclusive, end exclusive.
Discount is a relative reduction: 5,000 halves the effective basis-point rate,
10,000 waives it. Integer division floors the discounted rate. Asset caps and
volume tiers are applied first. At end the configured normal rate resumes
automatically, without a transaction. `query_fee_bps` still reports that base
rate; `query_calculate_fee` and `query_effective_fee` include the holiday.

Only one pending/active window is allowed, so overlaps are rejected. Explicit
`clear_fee_holiday()` is required to replace a pending/active window. Setting
and clearing emit `FeeHolidaySet` and `FeeHolidayCleared`. Expiry is timestamp
evaluation, so it emits no transaction event. `query_fee_holiday` retains the
stored window after expiry for inspection.
