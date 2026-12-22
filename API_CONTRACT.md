# Life Quest API Contract (v2)

All JSON endpoints are served under `/api/*`.
All browser state-changing requests (`POST`, `PATCH`, `DELETE`) MUST include header `X-Requested-With: fetch`.
Dates use `Asia/Shanghai` (`YYYY-MM-DD`). Currency amounts are exact non-negative integers (CNY yuan).

## Health & Auth
- `GET /api/health` -> `{ ok: true, time: string }` (always public)
- `GET /api/auth/status` -> `AuthStatusResponse` (`{ authRequired, authenticated }`)
- `POST /api/auth/login` -> `{ password }` -> sets `HttpOnly; SameSite=Lax` cookie (`lq_session`, 30d), returns `{ ok: true }`. Rate limited (10 failed / 15 min per IP -> 429).
- `POST /api/auth/logout` -> clears cookie & deletes DB session -> `{ ok: true }`
- `POST /api/auth/password` -> `{ currentPassword, newPassword }` (min 8 chars) -> rotates session & revokes others -> `{ ok: true }`

## State Bootstrap & Export (Player Auth)
- `GET /api/bootstrap` -> `BootstrapResponse` (auto-releases mature `escrow_rewards` whose `release_at <= now` before returning)
- `GET /api/export` -> JSON export snapshot of all user data (no secrets)

## Monthly Base Budget & Anti-Inflation Rules (Never Punish Efficiency!)
- Monthly base budget cap defaults to `1000` CNY (`settings.monthly_base_budget_cap`, configurable by verifier/env `MONTHLY_BASE_BUDGET_CAP`).
- Weekly bonus defaults to `50` CNY (`WEEKLY_BONUS_AMOUNT`, 5 active days).
- Base earnings (`checkin`, `milestone`, `weekly_bonus`, `focus_task`) are NEVER reduced for completing work fast.
- If a base reward pushes `monthlyBaseEarned` above `monthlyBaseBudgetCap`:
  - The portion up to the cap is credited as cash balance to the target bucket.
  - Any excess above the cap is NEVER lost: it accumulates into `overflow_credit` and converts into bonus shards at `1 shard` per `150 CNY` overflow (remainder kept for subsequent rewards), logged as `overflow_shard`!
- Revenue commission rewards (`revenue`) are tracked separately and do NOT consume the ¥1,000 base budget cap.

## Daily Actions & Check-ins (Player Auth)
- `POST /api/actions` -> `{ title, rewardAmount, bucketId, goalId?, maxPerDay? }` -> `{ action, bootstrap }` (when `verifierEnabled`, player-created action `rewardAmount` is capped at `30` CNY)
- `PATCH /api/actions/:id` -> `{ title?, rewardAmount?, bucketId?, goalId?, maxPerDay?, archived?, sortOrder? }` -> `{ action, bootstrap }` (when `verifierEnabled`, player cannot raise `rewardAmount` above existing value or `30`)
- `DELETE /api/actions/:id` -> archives action -> `{ ok: true, bootstrap }`
- `POST /api/actions/:id/checkin` -> `{ date?, note? }` -> `CheckinMutationResponse` (today or yesterday; enforces `maxPerDay`; rejects archived/inactive goals; respects monthly budget overflow rule)
- `DELETE /api/checkins/:id` -> undo check-in (today/yesterday; reverses weekly bonus atomically if needed; rejects 409 if balance insufficient) -> `{ ok: true, bootstrap }`

## Weight Logs & Photo Verification (Player Auth)
- `POST /api/goals/:id/weight` -> `{ weightKg: number (25..300), date?: string (past 30d, never future), note?: string, photoBase64?: string }`
  - When `verifierEnabled === true`: `photoBase64` is REQUIRED (`400 PHOTO_REQUIRED`).
  - Image validated as real JPEG/PNG/WebP (`<= 5MB` decoded). Server computes `photo_sha256` and rejects reused photos across any existing weight log (`409 DUPLICATE_PHOTO`).
  - Photo saved to `<DATA_DIR>/uploads/<sha256>.<ext>`.
  - When `verifierEnabled === true`, log starts as `verificationStatus = 'pending'` and does NOT unlock weight milestones until approved by verifier. When `verifierEnabled === false`, log auto-verifies (`verified`) and evaluates 3-day consecutive stabilization immediately.
- `GET /api/weight-logs/:id/photo` -> streams the uploaded scale photo binary (player auth).

## Goals, Milestones & Focus Tasks (Player Auth)
- `POST /api/goals` / `PATCH /api/goals/:id` / `DELETE /api/goals/:id`
- `POST /api/goals/:id/milestones` / `PATCH /api/milestones/:id` / `DELETE /api/milestones/:id` (when `verifierEnabled`, player cannot raise `rewardAmount`/`rewardShards` of existing milestones; completed milestones are immutable `409`)
- `POST /api/milestones/:id/complete` -> completes non-weight milestone directly ONLY when `verifierEnabled === false`. When `verifierEnabled === true`, returns `403 VERIFIER_REQUIRED`!
- `POST /api/milestones/:id/submit` -> `{ note?, evidenceUrl? }` -> submits non-weight uncompleted milestone for verifier review (`reviewStatus = 'pending_review'`) -> `{ milestone, bootstrap }`
- `POST /api/focus-tasks/:id/submit` -> `{ note?, evidenceUrl? }` -> submits an active focus task for verifier review (`status = 'pending_review'`) -> `{ focusTask, bootstrap }`

## Buckets, Transfers & Wishlist (Player Auth)
- `POST /api/buckets` / `PATCH /api/buckets/:id` / `POST /api/buckets/transfer`
- `POST /api/wishes` / `PATCH /api/wishes/:id` / `DELETE /api/wishes/:id` / `POST /api/wishes/:id/resist`
- `POST /api/wishes/:id/redeem` -> atomic redemption; additionally rejects `409 REDEMPTION_FROZEN` if `now < stats.redemptionFreezeUntil`!

## Verifier API (`/api/verifier/*` — Independent Verifier Bearer Token Only!)
All `/api/verifier/*` endpoints require `Authorization: Bearer <VERIFIER_API_KEY>` (constant-time compare; 503 if `VERIFIER_API_KEY` not configured, 401 if invalid). Exempt from browser CSRF.
- `GET /api/verifier/pending` -> `{ pendingMilestones, pendingWeightLogs, pendingFocusTasks, unreleasedEscrow }`
- `GET /api/verifier/weight-logs/:id/photo` -> streams scale photo for verifier visual inspection
- `POST /api/verifier/milestones/:id/approve` -> `{ evidenceType, evidenceSummary, evidenceHash?, splitRelease?: boolean (default true when rewardAmount >= 100 -> 70% immediate + 30% escrow 48h), verifiedBy? }` -> `{ milestone, escrow, bootstrap }`
- `POST /api/verifier/milestones/:id/reject` -> `{ reason, verifiedBy? }` -> `{ milestone, bootstrap }`
- `POST /api/verifier/weight-logs/:id/approve` -> `{ verifiedWeightKg?, verifiedBy?, note? }` -> marks weight log `verified`, updates `goals.current_weight`, runs consecutive 3-day verified stabilization check -> `{ weightLog, unlockedMilestones, bootstrap }`
- `POST /api/verifier/weight-logs/:id/reject` -> `{ reason, verifiedBy? }` -> marks weight log `rejected` -> `{ weightLog, bootstrap }`
- `POST /api/verifier/focus-tasks/:id/approve` -> `{ evidenceType, evidenceSummary, evidenceHash?, includeStarterBonus?: boolean, splitRelease?: boolean, verifiedBy? }` -> `{ focusTask, escrow, bootstrap }`
- `POST /api/verifier/focus-tasks/:id/reject` -> `{ reason, verifiedBy? }` -> `{ focusTask, bootstrap }`
- `POST /api/verifier/revenue` -> `{ source, netRevenue, commissionRate? (0.05..0.3, default 0.12), bucketId?, summary?, evidenceHash?, verifiedBy? }` -> credits `Math.round(netRevenue * commissionRate)` bypassing base monthly cap -> `{ awardedAmount, bootstrap }`
- `POST /api/verifier/sync-projects` -> `{ projects: Array<{ externalId, title, category, status, heartbeatDays, lastActivityAt, summary?, nextAction?, sourceUrl? }>, focusTasks?: Array<{ externalId, projectExternalId?, projectTitle?, title, priorityScore, isUrgent?, dueAt?, baseRewardAmount, starterBonusAmount?, rewardShards?, bucketId?, source?, reason? }> }` -> silently upserts project radar & top focus tasks (archives stale synced focus tasks not in payload if `replaceFocusTasks: true`) -> `{ ok: true, syncedProjects, syncedFocusTasks, bootstrap }`
- `POST /api/verifier/wishes` -> `{ title, price, bucketId?, shardsRequired?, coolingHours?, imageUrl?, productUrl?, note? }` -> creates wish with automatic price-tier cooling & shards if omitted -> `{ wish, bootstrap }`
- `POST /api/verifier/audit/untracked-spend` -> `{ amount, summary, occurredDate?, freezeHours? (default 72) }` -> logs untracked spend (NO negative balance!) and sets `redemption_freeze_until` -> `{ record, bootstrap }`
- `POST /api/verifier/escrow/release` -> releases all mature escrow rewards -> `{ releasedCount, releasedAmount, bootstrap }`
