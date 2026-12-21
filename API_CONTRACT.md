# Life Quest API Contract

All JSON endpoints are served under `/api/*`.
All state-changing requests (`POST`, `PATCH`, `DELETE`) MUST include header `X-Requested-With: fetch` and `Content-Type: application/json` (when sending a body).
Dates use `Asia/Shanghai` (`YYYY-MM-DD`). Currency amounts are exact non-negative integers (CNY yuan).

## Health & Auth
- `GET /api/health` -> `{ ok: true, time: string }` (always public, no auth required)
- `GET /api/auth/status` -> `AuthStatusResponse` (`{ authRequired, authenticated }`)
- `POST /api/auth/login` -> body `{ password: string }` -> sets `HttpOnly; SameSite=Lax` cookie (`lq_session`, 30d), returns `{ ok: true }`. Rate limited (10 failed attempts / 15 min per IP -> 429).
- `POST /api/auth/logout` -> clears cookie & deletes DB session -> `{ ok: true }`
- `POST /api/auth/password` -> body `{ currentPassword: string, newPassword: string }` (min 8 chars) -> updates salted scrypt hash in DB, revokes all other sessions, rotates current session -> `{ ok: true }`

All endpoints below require an active session when `authRequired === true` (returns `401 { error: "UNAUTHORIZED" }`).

## State Bootstrap & Export
- `GET /api/bootstrap` -> `BootstrapResponse`
- `GET /api/export` -> JSON export snapshot of all user data (`buckets`, `goals`, `milestones`, `actions`, `checkins`, `weightLogs`, `wishes`, `ledger`, `stats`)

## Daily Actions & Check-ins
- `POST /api/actions` -> `{ title, rewardAmount, bucketId, goalId?, maxPerDay? }` -> `{ action, bootstrap }`
- `PATCH /api/actions/:id` -> `{ title?, rewardAmount?, bucketId?, goalId?, maxPerDay?, archived?, sortOrder? }` -> `{ action, bootstrap }`
- `DELETE /api/actions/:id` -> soft-archive or delete -> `{ ok: true, bootstrap }`
- `POST /api/actions/:id/checkin` -> `{ date?, note? }` (date defaults to today in `Asia/Shanghai`; only today or yesterday allowed; enforces `todayCount < maxPerDay`; auto-awards weekly consistency bonus of +100 CNY once per ISO week upon reaching 5 active days in that week) -> `CheckinMutationResponse`
- `DELETE /api/checkins/:id` -> undo check-in (only today or yesterday; rejects 409 if credited bucket balance < `checkin.rewardAmount`) -> `{ ok: true, bootstrap }`

## Weight Logs
- `POST /api/goals/:id/weight` -> `{ weightKg: number (25..300), date?: string (today or past 30 days, never future), note?: string }` -> upserts `(goalId, logDate)`, updates `currentWeight`, evaluates uncompleted weight milestones (if the latest `stabilizeDaysRequired` distinct-date weight logs up to latest date are all `<= milestone.targetValue`, completes milestone & awards shards + rewardAmount), returns `WeightLogMutationResponse`

## Goals & Milestones
- `POST /api/goals` -> `{ title, description?, category, color?, startWeight?, targetWeight?, stabilizeDaysRequired?, milestones?: Array<{ title, targetValue?, rewardShards, rewardAmount, rewardBucketId?, isMajor? }> }` -> `{ goal, bootstrap }`
- `PATCH /api/goals/:id` -> `{ title?, description?, status?, color?, stabilizeDaysRequired? }` -> `{ goal, bootstrap }`
- `DELETE /api/goals/:id` -> archives or deletes goal -> `{ ok: true, bootstrap }`
- `POST /api/goals/:id/milestones` -> `{ title, targetValue?, rewardShards, rewardAmount, rewardBucketId?, isMajor? }` -> `{ milestone, bootstrap }`
- `PATCH /api/milestones/:id` -> `{ title?, targetValue?, rewardShards?, rewardAmount?, rewardBucketId?, isMajor? }` -> `{ milestone, bootstrap }`
- `DELETE /api/milestones/:id` -> deletes uncompleted milestone -> `{ ok: true, bootstrap }`
- `POST /api/milestones/:id/complete` -> marks non-weight milestone completed (idempotent guard: returns 409 if already completed; rejects weight milestones because those unlock strictly via weight stabilization) -> `MilestoneCompleteResponse`

## Buckets & Transfers
- `POST /api/buckets` -> `{ name, icon?, color? }` -> `{ bucket, bootstrap }`
- `PATCH /api/buckets/:id` -> `{ name?, icon?, color?, archived? }` -> `{ bucket, bootstrap }`
- `POST /api/buckets/transfer` -> `{ fromBucketId, toBucketId, amount }` (only allowed from default `'general'` bucket to another active bucket, positive integer <= balance) -> `{ ok: true, bootstrap }`

## Wishlist (Desire Buffer & Redemption)
- `POST /api/wishes` -> `{ title, price, bucketId, shardsRequired?, coolingHours?, imageUrl?, productUrl?, note? }` (default coolingHours: 72 for price < 500, 168 for price >= 500; URLs validated to http/https only) -> `{ wish, bootstrap }`
- `PATCH /api/wishes/:id` -> edit pending wish fields (NOTE: cannot shorten `coolingUntil` below original to prevent cooling-lock bypass!) -> `{ wish, bootstrap }`
- `POST /api/wishes/:id/redeem` -> atomic redemption: requires `status === 'pending'`, `now >= coolingUntil`, `bucket.balance >= price`, `shardsBalance >= shardsRequired` -> `{ wish, bootstrap }`
- `POST /api/wishes/:id/resist` -> marks pending wish as `'resisted'` ("忍住了，不买了"), adds price to resisted savings stats -> `{ wish, bootstrap }`
- `DELETE /api/wishes/:id` -> deletes pending wish -> `{ ok: true, bootstrap }`

## Error Format
All errors return JSON `{ error: string, message: string }` with appropriate HTTP status (`400`, `401`, `403`, `404`, `409`, `429`, `500`).
