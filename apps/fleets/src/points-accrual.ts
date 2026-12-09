import { and, eq, gte, isNotNull, isNull, or, sql } from '@repo/db-utils'
import { getStub, withRpcResult } from '@repo/do-utils'
import { logger } from '@repo/hono-helpers'

import { createDb } from './db'
import { fleetPointCredits, fleetTrackingSessions } from './db/schema'

import type { Core } from '@repo/core'
import type { Discord } from '@repo/discord'
import type { PredictionMarkets } from '@repo/prediction-markets'
import type { Env } from './context'
import type { FleetPointCredit } from './db/schema'

/**
 * Fleet participation points accrual.
 *
 * Periodically converts tracked in-fleet time (from `fleet_member_ship_events`) into
 * prediction-market points, credited directly into each member's live wallet via the
 * PredictionMarkets DO RPC (`awardFleetPoints`). Run from the worker's scheduled handler
 * on `FLEET_POINTS_TICK_CRON` (a 15-minute accrual tick while sessions are active, plus
 * a reconciliation sweep for recently ended sessions). Mid-session credits are silent;
 * each fully reconciled ('settled') member gets ONE session-total DM via the Discord DO,
 * retried within the sweep until delivered (`notifiedAt`).
 *
 * Cross-database crash safety (fleets Neon -> prediction-markets Neon, which cannot
 * share a transaction) follows a claim-credit-settle outbox: the pending payload
 * (amount + idempotency key) is persisted in `fleet_point_credits` BEFORE the cross-DB
 * RPC, and a crashed tick is recovered by re-sending the exact stored key — which the
 * PM ledger's unique `idempotencyKey` turns into a no-op if the money already moved.
 */

// --- Parameters (fleet points feature decisions) ---------------------------------

/** Points granted per accrued unit. CONFIGURABLE. */
export const FLEET_POINTS_PER_UNIT = 20
/** Length of the accrued unit, in seconds (one hour). CONFIGURABLE. */
export const FLEET_POINT_UNIT_SECONDS = 3600
/** Cron schedule driving {@link runFleetPointsAccrual}; mirrored in wrangler.jsonc. */
export const FLEET_POINTS_TICK_CRON = '*/15 * * * *'
/** How long after a session ends we still sweep it to reconcile the un-credited tail. */
export const FLEET_POINTS_RECONCILE_LOOKBACK_HOURS = 48
/** Per-tick cap on credit attempts (bounds runtime and cross-DB RPC fan-out). */
export const FLEET_POINTS_MAX_CREDITS_PER_TICK = 500
/**
 * Session-end DMs (DEFAULT OFF): when enabled, every fully reconciled ('settled') member
 * gets ONE DM summarizing their session-total points — mid-session tick credits stay
 * silent (the settled row's cumulative total is the exact final number, so there is no
 * per-tick drip). Flip to true (or override per call via the accrual options) to turn on.
 */
export const FLEET_POINTS_DMS_ENABLED = false
/** Per-tick cap on session-end DMs (bounds Discord DM-open rate-limit exposure). */
export const FLEET_POINTS_MAX_DMS_PER_TICK = 200

// --- Public surface ------------------------------------------------------------------

export interface FleetPointsAccrualResult {
	/** Credits that actually moved this tick (fresh awards + recovery replays that settled). */
	credited: number
	/** Credits completed from a previously-crashed pending claim. */
	recovered: number
	/** Rows marked terminal ('settled') because their session ended with nothing left. */
	settled: number
	/** Session-end DMs delivered (and marked notified this tick). */
	notified: number
	/** Session-end DMs attempted but not delivered (discriminated inboxes, throws); retried next tick. */
	dmFailed: number
	/** Skipped: owner unresolved (no core account) or another pass currently holds the claim. */
	skipped: number
	/** Rows that threw (infra errors, failed RPC); retried next tick. */
	failed: number
}

/**
 * Run one accrual pass over everything that can still earn more points: every `active`
 * session (accrual while the fleet runs), every `ended` session inside the
 * reconciliation lookback window (the final tail credit), and every credit row stuck in
 * `pending` regardless of session age (crash recovery). Never throws: failures are
 * counted per row so one bad member can't abort the whole pass.
 */
export async function runFleetPointsAccrual(
	env: Env,
	options?: {
		/** Overrides {@link FLEET_POINTS_DMS_ENABLED} for this pass (defaults to the module constant). */
		dmsEnabled?: boolean
	}
): Promise<FleetPointsAccrualResult> {
	const db = createDb(env.DATABASE_URL)
	const now = new Date()
	const lookbackCutoff = new Date(
		now.getTime() - FLEET_POINTS_RECONCILE_LOOKBACK_HOURS * 60 * 60 * 1000
	)

	const sessions = await db
		.select({
			id: fleetTrackingSessions.id,
			fleetId: fleetTrackingSessions.fleetId,
			status: fleetTrackingSessions.status,
		})
		.from(fleetTrackingSessions)
		.where(
			or(
				eq(fleetTrackingSessions.status, 'active'),
				and(
					eq(fleetTrackingSessions.status, 'ended'),
					isNotNull(fleetTrackingSessions.endedAt),
					gte(fleetTrackingSessions.endedAt, lookbackCutoff)
				)
			)
		)
	const sessionsById = new Map(sessions.map((session) => [session.id, session]))

	// Stuck pending rows (a tick crashed after claim) are recovered first, whatever
	// session they belong to — the pending payload is only valid state, not a new award.
	const pendingRows = await db
		.select()
		.from(fleetPointCredits)
		.where(eq(fleetPointCredits.status, 'pending'))

	const results: FleetPointsAccrualResult = {
		credited: 0,
		recovered: 0,
		settled: 0,
		notified: 0,
		dmFailed: 0,
		skipped: 0,
		failed: 0,
	}
	let budget = FLEET_POINTS_MAX_CREDITS_PER_TICK

	for (const pendingRow of pendingRows) {
		if (budget <= 0) break
		budget -= 1
		// A pending row's session may have aged out of the work list; fall back to an
		// ended-session view of it so a completed recovery settles the row terminally.
		const session = sessionsById.get(pendingRow.trackingSessionId) ?? {
			id: pendingRow.trackingSessionId,
			fleetId: null,
			status: 'ended',
		}
		// The stored payload is replayed verbatim; no fresh time math happens in recovery.
		const outcome = await safeProcessMembershipCredit(
			env,
			db,
			session,
			pendingRow.characterId,
			pendingRow.pendingElapsedSeconds ?? 0,
			now
		)
		applyOutcome(results, outcome)
	}

	for (const session of sessions) {
		if (budget <= 0) break

		// Cumulative in-fleet seconds per character for this session (single as-of clock).
		const elapsedRows = await safeComputeElapsed(db, session.id, now)
		if (elapsedRows === null) {
			results.failed += 1
			continue
		}

		for (const elapsedRow of elapsedRows) {
			if (budget <= 0) break
			budget -= 1
			const outcome = await safeProcessMembershipCredit(
				env,
				db,
				session,
				elapsedRow.character_id,
				elapsedRow.elapsed_seconds,
				now
			)
			applyOutcome(results, outcome)
		}
	}

	// Session-end DMs (silent mid-session, one DM per member per fleet): a 'settled' row
	// is a fully reconciled fleet session, so its cumulative `pointsCredited` is the exact
	// session total. DMs are best-effort — an undelivered DM must never affect a credit;
	// the row stays `notifiedAt IS NULL`, which keeps it in this sweep's work-list until
	// delivered (the tick re-runs it; the 48h session sweep already bounds the work-list,
	// so no separate reconcile cron is needed — the same house pattern as pmLedger dedupe).
	const dmsEnabled = options?.dmsEnabled ?? FLEET_POINTS_DMS_ENABLED
	if (dmsEnabled) {
		const dmBudget = Math.min(Math.max(budget, 0), FLEET_POINTS_MAX_DMS_PER_TICK)
		const unnotified =
			dmBudget > 0
				? await db
						.select()
						.from(fleetPointCredits)
						.where(
							and(eq(fleetPointCredits.status, 'settled'), isNull(fleetPointCredits.notifiedAt))
						)
						.limit(dmBudget)
				: []
		for (const row of unnotified) {
			if (!row.userId) continue // settled rows always have an owner; defensive no-op
			try {
				const delivered = await notifySettledMember(env, db, row)
				if (delivered) {
					results.notified += 1
				} else {
					results.dmFailed += 1
				}
			} catch (error) {
				results.dmFailed += 1
				logger.warn('[Fleets:Points] Session-end DM threw', {
					trackingSessionId: row.trackingSessionId,
					characterId: row.characterId,
					error: error instanceof Error ? error.message : String(error),
				})
			}
		}
	}

	return results
}

/**
 * The session-end DM copy for a fully reconciled fleet session. One message, plain text,
 * no mentions (`allowEveryone: false`) — the recipient's wallet ledger holds the line items.
 */
export function buildFleetPointsDm(points: bigint | string, creditedSeconds: number): string {
	const minutes = Math.max(0, Math.floor(creditedSeconds / 60))
	return `You earned **${points.toString()} points** for ${minutes} min of fleet participation — spend them in prediction markets.`
}

/**
 * DM one settled member their session total and, once delivered, mark the row notified.
 * A closed inbox / Discord failure returns false and leaves `notifiedAt` NULL so the
 * sweep retries next tick — delivery, not the credit, is the retry unit.
 */
async function notifySettledMember(
	env: Env,
	db: ReturnType<typeof createDb>,
	row: FleetPointCredit
): Promise<boolean> {
	// Every credited row has a resolved owner; the caller also guards. Defensive no-op.
	if (!row.userId) {
		return false
	}
	const discord = getStub<Discord>(env.DISCORD, 'default')
	const result = await discord.sendDirectMessage(row.userId, {
		content: buildFleetPointsDm(row.pointsCredited, row.creditedSeconds),
		allowEveryone: false,
	})
	if (!result.success) {
		logger.warn('[Fleets:Points] Session-end DM failed', {
			trackingSessionId: row.trackingSessionId,
			characterId: row.characterId,
			userId: row.userId,
			error: result.error,
			retryable: result.retryable,
		})
		return false
	}
	await db
		.update(fleetPointCredits)
		.set({ notifiedAt: new Date() })
		.where(eq(fleetPointCredits.id, row.id))
	return true
}

// --- Per-(session, character) credit ---------------------------------------------------

interface MembershipOutcome {
	kind: 'credited' | 'settled' | 'unresolved' | 'skipped' | 'failed' | 'nothing'
	/** True when this credit completed a previously-crashed pending claim. */
	recovered?: boolean
}

function applyOutcome(results: FleetPointsAccrualResult, outcome: MembershipOutcome): void {
	switch (outcome.kind) {
		case 'credited':
			results.credited += 1
			if (outcome.recovered) results.recovered += 1
			break
		case 'settled':
			results.settled += 1
			break
		case 'unresolved':
		case 'skipped':
			results.skipped += 1
			break
		case 'failed':
			results.failed += 1
			break
		case 'nothing':
			break
	}
}

/** Wrap a single member's processing: a throw here (e.g. an infra hiccup) counts as one failed row. */
async function safeProcessMembershipCredit(
	env: Env,
	db: ReturnType<typeof createDb>,
	session: { id: string; fleetId: string | null; status: string },
	characterId: string,
	elapsedSeconds: number,
	now: Date
): Promise<MembershipOutcome> {
	try {
		return await processMembershipCredit(env, db, session, characterId, elapsedSeconds, now)
	} catch (error) {
		logger.error('[Fleets:Points] Failed to process fleet point credit', {
			trackingSessionId: session.id,
			characterId,
			error: error instanceof Error ? error.message : String(error),
		})
		return { kind: 'failed' }
	}
}

async function safeComputeElapsed(
	db: ReturnType<typeof createDb>,
	sessionId: string,
	now: Date
): Promise<Array<{ character_id: string; elapsed_seconds: number }> | null> {
	try {
		return await computeElapsedSecondsPerCharacter(db, sessionId, now)
	} catch (error) {
		logger.error('[Fleets:Points] Failed to compute fleet time for session', {
			trackingSessionId: sessionId,
			error: error instanceof Error ? error.message : String(error),
		})
		return null
	}
}

/**
 * Cumulative in-fleet seconds per character for one session, computed directly in
 * Postgres with the same clamp as `FleetsDO.getStatsForCharacters`
 * (apps/fleets/src/durable-object.ts):
 *
 *   end      = least(coalesce(segmentEnd, summaryEnd, sessionEnd, asOf), sessionStart + 24h, asOf)
 *   interval = end - greatest(segmentStart, sessionStart)
 */
export async function computeElapsedSecondsPerCharacter(
	db: ReturnType<typeof createDb>,
	sessionId: string,
	asOf: Date
): Promise<Array<{ character_id: string; elapsed_seconds: number }>> {
	const asOfIso = asOf.toISOString()
	const result = await db.execute<{ character_id: string; elapsed_seconds: number }>(sql`
		select
			se.character_id,
			least(sum(greatest(0, extract(epoch from
				least(
					coalesce(se.ended_at, ${asOfIso}::timestamp),
					coalesce(fs.ended_at, s.ended_at, ${asOfIso}::timestamp),
					${asOfIso}::timestamp,
					s.started_at + interval '24 hours'
				) - greatest(se.started_at, s.started_at)
			))), 86400)::int as elapsed_seconds
		from fleet_member_ship_events se
		inner join fleet_tracking_sessions s on s.id = se.tracking_session_id
		left join fleet_summaries fs on fs.tracking_session_id = se.tracking_session_id
		where se.tracking_session_id = ${sessionId}::uuid
			and se.started_at < ${asOfIso}::timestamp
		group by se.character_id
	`)
	return result.rows
}

/**
 * Build the deterministic per-credit idempotency key. Shared constant shape with the
 * PredictionMarkets ledger (its unique index is the crash-safety backstop); the
 * `fleet:` namespace cannot collide with `onboard:{userId}` or manual grant keys.
 */
export function buildIdempotencyKey(
	trackingSessionId: string,
	characterId: string,
	ordinal: number
): string {
	return `fleet:${trackingSessionId}:${characterId}:${ordinal}`
}

function parsePoints(value: string | null): bigint {
	return BigInt(value ?? '0')
}

/**
 * Owed points for cumulative in-fleet time: `floor(elapsed × perUnit / unitSeconds)`.
 * floor() of a monotone cumulative function carries the fractional remainder implicitly
 * and exactly — the tail (remainder included) is paid by the final reconciliation pass
 * and nothing is ever re-credited across ticks.
 */
export function owedPoints(elapsedSeconds: number): bigint {
	return (
		(BigInt(Math.max(0, elapsedSeconds ?? 0)) * BigInt(FLEET_POINTS_PER_UNIT)) /
		BigInt(FLEET_POINT_UNIT_SECONDS)
	)
}

/**
 * Process one (trackingSession, character) pair: resolve the wallet owner once, recover
 * a crashed pending claim if any, advance the cumulative watermark with newly earned
 * points, and settle the row terminally when the session is over. Idempotent and
 * crash-safe per the module docstring.
 */
async function processMembershipCredit(
	env: Env,
	db: ReturnType<typeof createDb>,
	session: { id: string; fleetId: string | null; status: string },
	characterId: string,
	elapsedSeconds: number,
	asOf: Date // reserved for the notification hook; the caller's math already used its as-of
): Promise<MembershipOutcome> {
	void asOf
	const sessionEnded = session.status !== 'active'

	// Get or create the credit row (idempotent on the (session, character) unique index).
	await db
		.insert(fleetPointCredits)
		.values({ trackingSessionId: session.id, characterId })
		.onConflictDoNothing()
	const [row] = await db
		.select()
		.from(fleetPointCredits)
		.where(
			and(
				eq(fleetPointCredits.trackingSessionId, session.id),
				eq(fleetPointCredits.characterId, characterId)
			)
		)
		.limit(1)
	if (!row) {
		throw new Error('fleet_point_credits row missing after upsert')
	}

	// 1. Resolve the wallet owner once (fleet members are EVE character ids; wallets are
	//    keyed by core user id). A pilot with no core account is skipped WITHOUT advancing
	//    the watermark, so a late registration earns from zero — never charged for time
	//    before it had a wallet.
	let userId = row.userId
	if (!userId) {
		const core = getStub<Core>(env.CORE, 'default')
		const owner = await withRpcResult(core.getCharacterOwner(characterId), (result) =>
			result ? { ...result } : result
		)
		if (!owner) {
			return { kind: 'unresolved' }
		}
		userId = owner.userId
		await db
			.update(fleetPointCredits)
			.set({ userId, updatedAt: new Date() })
			.where(eq(fleetPointCredits.id, row.id))
		row.userId = userId
	}

	// 2. Recovery: a previous pass claimed a credit but crashed before settling. Replay
	//    the EXACT stored payload — the PM ledger's unique idempotency key makes this a
	//    no-op (`deduped: true`) when the money already moved. Both outcomes settle.
	let recoveredCount = 0
	if (row.status === 'pending') {
		const completedRecovery = await recoverPendingCredit(env, db, row, session)
		if (completedRecovery) {
			recoveredCount = 1
		}
	}

	// 3. Fresh accrual. delta is everything not yet credited; zero-or-negative delta means
	//    the watermark already covers this tick (or recovery just settled it).
	const owed = owedPoints(elapsedSeconds)
	const delta = owed - parsePoints(row.pointsCredited)

	if (delta <= 0n) {
		if (recoveredCount > 0) {
			return { kind: 'credited', recovered: true }
		}
		// Fully credited. On an ended session the now-idle row is settled terminally.
		if (sessionEnded && row.status !== 'settled') {
			const updated = await db
				.update(fleetPointCredits)
				.set({ status: 'settled', updatedAt: new Date() })
				.where(and(eq(fleetPointCredits.id, row.id), eq(fleetPointCredits.status, row.status)))
				.returning({ id: fleetPointCredits.id })
			if (updated.length > 0) {
				return { kind: 'settled' }
			}
		}
		return { kind: 'nothing' }
	}

	// 4. CAS claim — the cross-DB credit must not begin while another pass holds the
	//    claim, and no row lock is ever held across the cross-DB RPC. 0 rows updated
	//    means a concurrent pass claimed first; skip and let it proceed.
	const pendingOrdinal = row.creditOrdinal + 1
	const claimed = await db
		.update(fleetPointCredits)
		.set({
			status: 'pending',
			pendingOrdinal,
			pendingAmount: delta.toString(),
			pendingElapsedSeconds: elapsedSeconds,
			pendingIdempotencyKey: buildIdempotencyKey(session.id, characterId, pendingOrdinal),
			updatedAt: new Date(),
		})
		.where(and(eq(fleetPointCredits.id, row.id), eq(fleetPointCredits.status, row.status)))
		.returning({ id: fleetPointCredits.id })
	if (claimed.length === 0) {
		// Only 'pending' status (a concurrent claim) can lose this race for an active row.
		return { kind: 'skipped' }
	}

	// 5. Credit via the PredictionMarkets DO (cross-DB, deliberately outside any tx).
	const credits = getStub<PredictionMarkets>(env.PREDICTION_MARKETS, 'default')
	const freshCredit = await credits.awardFleetPoints({
		targetUserId: userId,
		amount: delta.toString(),
		idempotencyKey: buildIdempotencyKey(session.id, characterId, pendingOrdinal),
		trackingSessionId: session.id,
		fleetId: session.fleetId ?? session.id,
		characterId,
	})

	// 6. CAS settle — advance the watermark. A crash between steps 4 and 6 is recovered
	//    at step 2; a crash after the PM credit but before settle is exactly that case.
	const [settledRow] = await db
		.update(fleetPointCredits)
		.set({
			status: sessionEnded ? 'settled' : 'active',
			creditOrdinal: pendingOrdinal,
			pointsCredited: (parsePoints(row.pointsCredited) + delta).toString(),
			creditedSeconds: elapsedSeconds,
			updatedAt: new Date(),
		})
		.where(
			and(
				eq(fleetPointCredits.id, row.id),
				eq(fleetPointCredits.status, 'pending'),
				eq(fleetPointCredits.pendingOrdinal, pendingOrdinal)
			)
		)
		.returning()
	if (!settledRow) {
		// Settlement lost the race to a recovering tick, which advanced the same watermark
		// we computed against. Recompute next tick; the unique key prevents any double
		// award in our own retry.
		logger.warn('[Fleets:Points] Credit settle lost a race; deferring', {
			trackingSessionId: session.id,
			characterId,
			deduped: freshCredit.deduped,
		})
		return { kind: 'skipped' }
	}
	Object.assign(row, settledRow)

	return recoveredCount > 0 ? { kind: 'credited', recovered: true } : { kind: 'credited' }
}

/**
 * Finish a claimed-but-unsettled credit: replay the stored idempotency key + amount to
 * the PredictionMarkets DO (idempotent), then settle the row. Returns whether the
 * recovery completed; a throw (RPC down) leaves the row pending for the next tick.
 */
async function recoverPendingCredit(
	env: Env,
	db: ReturnType<typeof createDb>,
	row: FleetPointCredit,
	session: { id: string; fleetId: string | null; status: string }
): Promise<boolean> {
	if (
		row.userId === null ||
		row.pendingIdempotencyKey === null ||
		row.pendingAmount === null ||
		row.pendingOrdinal === null ||
		row.pendingElapsedSeconds === null
	) {
		// A pending row without a complete claim payload came from a manual edit, not from
		// the accrual logic (claims are written as one atomic UPDATE). Reset it to active
		// so accrual resumes from the last committed watermark; no partial state is trusted.
		logger.warn('[Fleets:Points] Incomplete pending claim; resetting to active', {
			trackingSessionId: row.trackingSessionId,
			characterId: row.characterId,
		})
		await db
			.update(fleetPointCredits)
			.set({ status: 'active', updatedAt: new Date() })
			.where(eq(fleetPointCredits.id, row.id))
		return false
	}

	const credits = getStub<PredictionMarkets>(env.PREDICTION_MARKETS, 'default')
	// deduped (credit had already landed) or fresh — both mean this exact credit exists
	// in the ledger, which is the only correctness promise the recovery needs.
	await credits.awardFleetPoints({
		targetUserId: row.userId,
		amount: row.pendingAmount,
		idempotencyKey: row.pendingIdempotencyKey,
		trackingSessionId: row.trackingSessionId,
		fleetId: session.fleetId ?? row.trackingSessionId,
		characterId: row.characterId,
	})

	const sessionEnded = session.status !== 'active'
	const settled = await db
		.update(fleetPointCredits)
		.set({
			status: sessionEnded ? 'settled' : 'active',
			creditOrdinal: row.pendingOrdinal,
			pointsCredited: (parsePoints(row.pointsCredited) + parsePoints(row.pendingAmount)).toString(),
			creditedSeconds: row.pendingElapsedSeconds,
			updatedAt: new Date(),
		})
		.where(
			and(
				eq(fleetPointCredits.id, row.id),
				eq(fleetPointCredits.status, 'pending'),
				eq(fleetPointCredits.pendingOrdinal, row.pendingOrdinal)
			)
		)
		.returning()
	if (settled.length === 0) {
		throw new Error('failed to settle recovered pending credit')
	}
	Object.assign(row, settled[0])
	return true
}
