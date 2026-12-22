# Life Quest API Contract (v3)

All JSON endpoints are served under `/api/*`.
All browser state-changing requests (`POST`, `PATCH`, `DELETE`) MUST include header `X-Requested-With: fetch`.
Dates use `Asia/Shanghai` (`YYYY-MM-DD`). Currency amounts are exact non-negative integers (CNY yuan).

## Health & Auth
- `GET /api/health` -> `{ ok: true, time: string }` (always public)
- `GET /api/auth/status` -> `AuthStatusResponse`
- `POST /api/auth/login` / `POST /api/auth/logout` / `POST /api/auth/password`

## State Bootstrap & Export (Player Auth)
- `GET /api/bootstrap` -> `BootstrapResponse` (includes `stats.realOutcomes`, `stats.recovery`, `stats.syncHealth`, `stats.reflectionSummary`)
- `GET /api/export` -> full JSON snapshot (no secrets)

## Monthly Base Budget & Efficiency Rules
- Default `monthlyBaseBudgetCap = 1000` CNY (`MONTHLY_BASE_BUDGET_CAP`). Weekly bonus = `50` CNY (5 active days).
- Completing tasks fast is NEVER penalized. Overflow above monthly base cap accumulates into `overflow_credit` and converts at `1 shard` per `150 CNY`.
- Revenue commission (`revenue`) bypasses the base cap. Refunds reverse commission via `revenue_refund` (capped at available bucket balance, never negative).
- Server runs an unref'd background timer (every 5 minutes) to release mature 48h `escrow_rewards` automatically.

## Player Endpoints
- Daily actions & check-ins: `POST/PATCH/DELETE /api/actions`, `POST /api/actions/:id/checkin`, `DELETE /api/checkins/:id`
- Weight photo weigh-in: `POST /api/goals/:id/weight` (strict JPEG/PNG/WebP structure validation + SHA-256 global dedup + verified log immutability), `GET /api/weight-logs/:id/photo`
- Goals, milestones & focus tasks: `POST/PATCH/DELETE /api/goals`, `POST/PATCH/DELETE /api/milestones`, `POST /api/milestones/:id/complete` (blocked `403 VERIFIER_REQUIRED` in verifier mode), `POST /api/milestones/:id/submit`, `POST /api/focus-tasks/:id/submit`
- Buckets & transfers: `POST/PATCH /api/buckets`, `POST /api/buckets/transfer`
- Wishes:
  - `POST /api/wishes` (supports `wishType?: 'item' | 'experience'`, default `'item'`)
  - `PATCH /api/wishes/:id` (cannot shorten `coolingUntil`)
  - `POST /api/wishes/:id/redeem` (checks cooling, balance, shards, and `redemptionFreezeUntil`)
  - `POST /api/wishes/:id/resist`
  - `POST /api/wishes/:id/reflect` -> `{ rating: 'worth_it' | 'meh' | 'regret', note?: string }` -> records 30-day (or post-redemption) value reflection on redeemed wishes -> `{ wish, bootstrap }`
  - `POST /api/wishes/parse-link` -> `{ textOrUrl: string }` -> extracts first `http(s)://` URL, validates SSRF safety (blocks localhost/private/link-local IPs & DNS rebinding targets), fetches public HTML (`<= 1MB`, 5s timeout) and extracts `{ title, price, imageUrl, productUrl }` (`ParsedWishLinkResponse`)!
  - `DELETE /api/wishes/:id`

## Recovery Mode & Auto Rest Days (Zero Guilt)
- Streak computation automatically grants up to **2 silent rest days per calendar month** (Asia/Shanghai) bridging 1-day gaps without breaking `currentStreakDays`.
- If user has prior activity and `daysSinceLastActivity >= 3`, `stats.recovery.needsRecovery = true` with a quiet 15-minute `suggestedActionTitle`.

## Verifier API (`/api/verifier/*` — Independent Bearer Token Only!)
Requires `Authorization: Bearer <VERIFIER_API_KEY>` (constant-time compare; 503 if unset, 401 if invalid).
- `GET /api/verifier/pending` -> `{ pendingMilestones, pendingWeightLogs, pendingFocusTasks, unreleasedEscrow }`
- `GET /api/verifier/weight-logs/:id/photo`
- `POST /api/verifier/milestones/:id/approve` & `reject`
- `POST /api/verifier/weight-logs/:id/approve` & `reject`
- `POST /api/verifier/focus-tasks/:id/approve` & `reject`
- `POST /api/verifier/revenue` -> `{ externalId?, source, netRevenue, commissionRate? (0.05..0.3, default 0.12), bucketId?, summary?, evidenceHash?, verifiedBy? }`
  - When `externalId` is provided, deduplicated strictly by `(source, external_id)`! Duplicate calls return `200 { ok: true, duplicate: true, awardedAmount: 0, bootstrap }`.
  - Records `netRevenue` into `revenue_events` so `stats.realOutcomes.monthlyGrossRevenue` tracks true net income!
- `POST /api/verifier/revenue/refund` -> `{ externalId, source, refundAmount, reason?, verifiedBy? }`
  - Idempotent by refund `externalId`! Reverses corresponding commission (deducting up to current bucket balance, never negative!) and records `revenue_refund` ledger + audit -> `{ ok: true, duplicate?: boolean, reversedAmount, bootstrap }`
- `POST /api/verifier/sync-projects` -> `{ projects, focusTasks?, replaceFocusTasks?, syncSource? }`
  - Updates `settings.last_sync_at` and `settings.last_sync_source` for `stats.syncHealth`.
- `POST /api/verifier/wishes` -> `{ title?, textOrUrl?, wishType?, price?, bucketId?, shardsRequired?, coolingHours?, imageUrl?, productUrl?, note? }` (if `textOrUrl` provided and `title` missing, auto-parses link metadata!)
- `POST /api/verifier/audit/untracked-spend` -> `{ externalId?, amount, summary, occurredDate?, freezeHours? (default 72) }` (idempotent when `externalId` is supplied!)
- `POST /api/verifier/escrow/release` -> releases mature escrow rewards
