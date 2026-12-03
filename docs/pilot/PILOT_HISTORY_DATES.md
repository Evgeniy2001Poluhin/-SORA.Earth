# Saved evaluation history: date filters

`GET /api/v1/history` filters the canonical `saved_at_utc` field. Calendar values
`YYYY-MM-DD` cover the entire UTC day: the lower bound is midnight and the upper
bound includes the last microsecond. Both bounds are inclusive. Explicit ISO
timestamps remain inclusive instants; offsets are converted to UTC and a
missing offset means UTC. Invalid dates and inverted ranges answer 422 with
private, no-store headers.

Legacy rows without a known UTC save time remain readable without date filters.
They are excluded when either date bound is present. Their timezone is not
inferred and stored rows are not rewritten. Future saves write the legacy
`created_at` field as UTC without an offset, alongside the canonical aware field.

Ownership, administrator read auditing, pagination and other filters retain
their existing rules. CSV export still includes every evaluation the account
may read, independently of these page filters.

This describes source behavior. Installation and release acceptance are recorded
in the operational journal; this document does not assert deployment.
