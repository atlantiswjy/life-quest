# Life Quest API Contract (v4)

All JSON endpoints are served under `/api/*`.
All browser state-changing requests (`POST`, `PATCH`, `DELETE`) MUST include header `X-Requested-With: fetch`.
Dates use `Asia/Shanghai` (`YYYY-MM-DD`). Currency amounts are exact non-negative integers (CNY yuan).

## Health & Auth
- `GET /api/health` -> `{ ok: true, time: string }` (always public)
- `GET /api/auth/status` -> `AuthStatusResponse`
- `POST /api/auth/login` / `POST /api/auth/logout` / `POST /api/auth/password`

## State Bootstrap & Export (Player Auth)
- `GET /api/bootstrap` -> `BootstrapResponse` (includes `stats.realOutcomes`, `stats.recovery`, `stats.syncHealth`, `stats.reflectionSummary`, `stats.pendingReviewSummary`, `stats.weeklyRecap`)
- `GET /api/export` -> full JSON snapshot (no secrets)

## Unified `TaskSpec` (Actions, Focus Tasks, Milestones)
Every executable card carries a compact `spec: TaskSpec` JSON object:
- `instruction?`: 1-sentence concrete instruction
- `steps?`: 1–3 atomic executable steps
- `doneCriteria?`: explicit definition of done
- `estimateMinutes?`: integer minutes or null
- `proofHint?`: short hint on required proof/note
- `contextTag?`: `'desk' | 'life' | 'any'`
- `sourceRef?`: external issue reference (e.g. `GERE-44`)
- `sourceUrl?`: clickable link
- `blockedReason?`: explicit waiting/blocked reason when `readiness === 'waiting'`

## Monthly Base Budget & Efficiency Rules
- Default `monthlyBaseBudgetCap = 1000` CNY (`MONTHLY_BASE_BUDGET_CAP`). Weekly bonus = `50` CNY (5 active days).
- Completing tasks fast is NEVER penalized. Overflow above monthly base cap accumulates into `overflow_credit` and converts at `1 shard` per `150 CNY`.
- Revenue commission (`revenue`) bypasses the base cap. Refunds reverse commission via `revenue_refund` (capped at unreversed awarded commission & bucket balance, never negative).
- Server runs an unref'd background timer (every 5 minutes) to release mature 48h `escrow_rewards` automatically.

## Strict Player vs Referee Isolation (when `verifierEnabled === true`)
When `VERIFIER_API_KEY` is configured (`verifierEnabled === true`), the following player routes MUST return HTTP `403 { error: 'VERIFIER_REQUIRED', message: string }` (enforced at both route middleware and `game.ts` business layer):
- `POST /api/actions`, `PATCH /api/actions/:id`, `DELETE /api/actions/:id`
- `POST /api/goals`, `PATCH /api/goals/:id`, `DELETE /api/goals/:id`
- `POST /api/goals/:id/milestones`, `PATCH /api/milestones/:id`, `DELETE /api/milestones/:id`, `POST /api/milestones/:id/complete`
- `PATCH /api/wishes/:id` when attempting to lower `price`, shorten `coolingUntil`/`coolingHours`, or lower `shardsRequired` on a `pending` wish
- `DELETE /api/wishes/:id` on a `pending` wish (player must use `resist` or ask referee to cancel)

Additionally (in all modes):
- `PATCH /api/buckets/:id` with `{ archived: true }` MUST return HTTP `409 { error: 'BUCKET_HAS_BALANCE' }` when `bucket.balance > 0`.

## Player Endpoints
- Daily actions:
  - `POST /api/actions/:id/checkin` -> `{ date?, note? }` (when `checkinPolicy === 'note'` or `'evidence'`, requires non-empty trimmed `note` >= 2 chars; returns `400 NOTE_REQUIRED` otherwise)
  - `POST /api/actions/:id/steps` -> `{ completedStepIndexes: number[] }` (persists today's checklist progress) -> `{ action, bootstrap }`
  - `DELETE /api/checkins/:id`
  - (In self-serve mode only: `POST/PATCH/DELETE /api/actions`)
- Focus tasks:
  - `POST /api/focus-tasks/:id/submit` -> `{ note?, evidenceUrl?, photoBase64? }` (optional validated PNG/JPEG/WebP screenshot, globally deduped against reuse on different tasks)
  - `GET /api/focus-tasks/:id/photo` (player auth) / `GET /api/verifier/focus-tasks/:id/photo` (verifier Bearer auth)
  - `POST /api/focus-tasks/:id/withdraw` -> moves `'pending_review'` back to `'active'` (clears `submittedAt`, keeps draft `submissionNote`) -> `{ focusTask, bootstrap }`
  - `POST /api/focus-tasks/:id/dismiss` -> `{ reason?: string }` -> marks `'active'` or `'pending_review'` task as `'dismissed'` (¥0, tombstoned against future syncs, queued for Multica sync-back) -> `{ focusTask, bootstrap }`
  - `POST /api/focus-tasks/:id/restore` -> restores `'dismissed'` task to `'active'` -> `{ focusTask, bootstrap }`
  - `POST /api/focus-tasks/:id/steps` -> `{ completedStepIndexes: number[] }` -> `{ focusTask, bootstrap }`
  - `POST /api/focus-tasks/:id/snooze` -> `{ hours?: number (1..72, default 24), reason?: string }` -> `{ focusTask, bootstrap }`
  - `POST /api/focus-tasks/:id/unsnooze` -> `{ focusTask, bootstrap }`
- Radar projects:
  - `POST /api/radar-projects/:id/dismiss` -> `{ reason?: string }` -> marks project `playerDismissed = true` (tombstoned against syncs, dismisses its active/pending focus tasks, queued for Multica sync-back) -> `{ radarProject, bootstrap }`
  - `POST /api/radar-projects/:id/restore` -> restores project `playerDismissed = false` -> `{ radarProject, bootstrap }`
- Weight photo weigh-in: `POST /api/goals/:id/weight`, `GET /api/weight-logs/:id/photo`
- Milestones: `POST /api/milestones/:id/submit` (`{ note?, evidenceUrl?, photoBase64? }`), `GET /api/milestones/:id/photo` / `GET /api/verifier/milestones/:id/photo` (in self-serve mode only: CRUD & `complete`)
- Buckets & transfers: `POST/PATCH /api/buckets`, `POST /api/buckets/transfer`
- Wishes: `POST /api/wishes`, `POST /api/wishes/parse-link`, `PATCH /api/wishes/:id`, `POST /api/wishes/:id/redeem`, `POST /api/wishes/:id/resist`, `POST /api/wishes/:id/reflect`, `DELETE /api/wishes/:id`

## Verifier API (`/api/verifier/*` — Independent Bearer Token Only!)
Requires `Authorization: Bearer <VERIFIER_API_KEY>` (constant-time compare; 503 if unset, 401 if invalid).
- `GET /api/verifier/pending` -> `{ pendingMilestones, pendingWeightLogs, pendingFocusTasks, unreleasedEscrow }`
- `GET /api/verifier/weight-logs/:id/photo`
- Referee CRUD (always allowed with valid Bearer key):
  - `POST /api/verifier/actions` / `PATCH /api/verifier/actions/:id` / `DELETE /api/verifier/actions/:id`
  - `POST /api/verifier/goals` / `PATCH /api/verifier/goals/:id` / `DELETE /api/verifier/goals/:id`
  - `POST /api/verifier/goals/:id/milestones` / `PATCH /api/verifier/milestones/:id` / `DELETE /api/verifier/milestones/:id`
  - `PATCH /api/verifier/wishes/:id` / `DELETE /api/verifier/wishes/:id`
- Review & settlement:
  - `POST /api/verifier/milestones/:id/approve` & `reject` (requires `pending_review`; accepts optional `expectedSubmittedAt` optimistic lock -> 409 `STALE_SUBMISSION`)
  - `POST /api/verifier/weight-logs/:id/approve` & `reject` (requires `pending`; accepts optional `expectedCreatedAt` optimistic lock -> 409 `STALE_SUBMISSION`)
  - `POST /api/verifier/focus-tasks/:id/approve` & `reject` (requires `pending_review`; accepts optional `expectedSubmittedAt` optimistic lock -> 409 `STALE_SUBMISSION`)
  - `POST /api/verifier/revenue` & `POST /api/verifier/revenue/refund`
  - `POST /api/verifier/sync-projects` -> `{ projects, focusTasks?, replaceFocusTasks?, syncSource? }` (preserves `pending_review`/`completed`/`dismissed` focus tasks, `playerDismissed` radar projects, and active snooze/checklist state)
  - `GET /api/verifier/dismissals` -> returns unsynced player-dismissed `focusTasks` and `radarProjects` (`dismiss_synced_at IS NULL`) for two-way sync back to Multica
  - `POST /api/verifier/dismissals/ack` -> `{ focusTaskIds?: string[], radarProjectIds?: string[] }` -> marks dismissals as synced back
  - `POST /api/verifier/wishes`
  - `POST /api/verifier/audit/untracked-spend`
  - `POST /api/verifier/escrow/release`
