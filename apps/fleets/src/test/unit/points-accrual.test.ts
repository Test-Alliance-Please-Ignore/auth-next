import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
	buildFleetPointsDm,
	buildIdempotencyKey,
	owedPoints,
	runFleetPointsAccrual,
} from '../../points-accrual'

/**
 * Unit tests for the fleet points accrual pass (apps/fleets/src/points-accrual.ts).
 *
 * The accrual runs two Drizzle queries (fleet DB) and two DO RPCs (Core owner resolution,
 * PredictionMarkets credit) per (session, character). Following lifecycle.test.ts's
 * harness, @repo/db-utils / @repo/do-utils / @repo/hono-helpers are mocked and results
 * are queued per query type; the cross-DB credit RPC and Core owner lookups are stubs
 * registered per namespace + id.
 */

const harness = vi.hoisted(() => ({
	currentDb: null as unknown,
	stubs: new Map<string, unknown>(),
	namespaceIds: new WeakMap<object, string>(),
	namespaceSeq: 0,
}))

vi.mock('@repo/db-utils', async () => {
	const sql = Object.assign(
		vi.fn(() => ({})),
		{
			join: vi.fn(() => ({})),
		}
	)

	return {
		and: vi.fn(() => ({})),
		asc: vi.fn(() => ({})),
		desc: vi.fn(() => ({})),
		eq: vi.fn(() => ({})),
		gt: vi.fn(() => ({})),
		gte: vi.fn(() => ({})),
		inArray: vi.fn(() => ({})),
		isNull: vi.fn(() => ({})),
		isNotNull: vi.fn(() => ({})),
		lt: vi.fn(() => ({})),
		lte: vi.fn(() => ({})),
		or: vi.fn(() => ({})),
		sql,
		createDbClient: vi.fn(() => harness.currentDb),
		createDbClientWs: vi.fn(() => harness.currentDb),
	}
})

vi.mock('@repo/do-utils', () => ({
	getStub: vi.fn((namespace: object, id: string) => {
		let nsKey = harness.namespaceIds.get(namespace)
		if (!nsKey) {
			nsKey = `ns-${++harness.namespaceSeq}`
			harness.namespaceIds.set(namespace, nsKey)
		}
		return harness.stubs.get(`${nsKey}:${id}`) ?? {}
	}),
	withRpcResult: vi.fn(async <T, R>(rpcPromise: Promise<T>, map: (value: T) => R) => {
		const value = await rpcPromise
		return map(value)
	}),
}))

vi.mock('@repo/hono-helpers', () => ({
	logger: {
		debug: vi.fn(),
		error: vi.fn(),
		info: vi.fn(),
		log: vi.fn(),
		warn: vi.fn(),
	},
	withNotFound: vi.fn(() => vi.fn()),
	withOnError: vi.fn(() => vi.fn()),
	withWorkersLogger: vi.fn(() => vi.fn((_c: unknown, next: () => Promise<void>) => next())),
}))

function getNamespaceKey(namespace: object): string {
	const existing = harness.namespaceIds.get(namespace)
	if (existing) return existing
	const key = `ns-${++harness.namespaceSeq}`
	harness.namespaceIds.set(namespace, key)
	return key
}

function registerStub(namespace: object, id: string, stub: unknown): void {
	harness.stubs.set(`${getNamespaceKey(namespace)}:${id}`, stub)
}

function createDbMock() {
	const queues: {
		select: unknown[]
		insert: unknown[]
		update: unknown[]
		execute: unknown[]
	} = {
		select: [],
		insert: [],
		update: [],
		execute: [],
	}
	const makeChain = (queue: unknown[]): any => {
		const chain: any = {
			from: () => chain,
			leftJoin: () => chain,
			where: () => chain,
			orderBy: () => chain,
			limit: () => chain,
			values: () => chain,
			set: () => chain,
			onConflictDoUpdate: () => Promise.resolve(queue.shift()),
			onConflictDoNothing: () => Promise.resolve(queue.shift()),
			returning: () => Promise.resolve(queue.shift()),
			then: (
				onFulfilled?: ((value: unknown) => unknown) | null,
				onRejected?: ((reason: unknown) => unknown) | null
			) => Promise.resolve(queue.shift()).then(onFulfilled, onRejected),
		}
		return chain
	}
	return {
		select: vi.fn(() => makeChain(queues.select)),
		insert: vi.fn(() => makeChain(queues.insert)),
		update: vi.fn(() => makeChain(queues.update)),
		execute: vi.fn(async (query: unknown) => {
			void query
			return { rows: queues.execute.shift() ?? [] }
		}),
		queues,
	}
}

function createEnv(
	db: ReturnType<typeof createDbMock>,
	over?: { dmResult?: { success: boolean; error?: string } }
) {
	harness.currentDb = db
	const PREDICTION_MARKETS = {} as DurableObjectNamespace
	const CORE = {} as DurableObjectNamespace
	const DISCORD = {} as DurableObjectNamespace
	registerStub(PREDICTION_MARKETS, 'default', {
		awardFleetPoints: vi.fn(async () => ({ balance: '20', deduped: false })),
	})
	registerStub(CORE, 'default', {
		getCharacterOwner: vi.fn(async () => null),
	})
	registerStub(DISCORD, 'default', {
		sendDirectMessage: vi.fn(async () => over?.dmResult ?? { success: true, messageId: 'm1' }),
	})
	return {
		DATABASE_URL: 'postgres://example',
		PREDICTION_MARKETS,
		CORE,
		DISCORD,
	} as never
}

/** The PredictionMarkets stub registered by createEnv, for call assertions. */
function pmStub(env: never) {
	const key = `${getNamespaceKey((env as { PREDICTION_MARKETS: object }).PREDICTION_MARKETS)}:default`
	return harness.stubs.get(key) as { awardFleetPoints: ReturnType<typeof vi.fn> }
}

/** The Core stub registered by createEnv, for call assertions + owner override. */
function coreStub(env: never) {
	const key = `${getNamespaceKey((env as { CORE: object }).CORE)}:default`
	return harness.stubs.get(key) as { getCharacterOwner: ReturnType<typeof vi.fn> }
}

/** The Discord stub registered by createEnv, for session-end DM assertions. */
function discordStub(env: never) {
	const key = `${getNamespaceKey((env as { DISCORD: object }).DISCORD)}:default`
	return harness.stubs.get(key) as { sendDirectMessage: ReturnType<typeof vi.fn> }
}

beforeEach(() => {
	harness.stubs.clear()
	harness.namespaceSeq = 0
})

// ---------------------------------------------------------------------------
// Pure math
// ---------------------------------------------------------------------------

describe('owedPoints', () => {
	it('is exactly floor(elapsed × 20 / 3600)', () => {
		expect(owedPoints(0)).toBe(0n)
		// 45 min @ 20/h = 15, exact
		expect(owedPoints(2700)).toBe(15n)
		// one second below the unit boundary keeps its remainder un-credited
		expect(owedPoints(3599)).toBe(19n)
		// at the boundary the floor grants it
		expect(owedPoints(3600)).toBe(20n)
		// 65 min = 21 full units + carried remainder
		expect(owedPoints(3900)).toBe(21n)
		expect(owedPoints(7200)).toBe(40n)
	})

	it('is non-negative, monotone, and never re-charges below the previous watermark', () => {
		expect(owedPoints(-5)).toBe(0n)
		let previous = owedPoints(0)
		for (let elapsed = 0; elapsed <= 7200; elapsed += 37) {
			const owed = owedPoints(elapsed)
			expect(owed).toBeGreaterThanOrEqual(previous)
			previous = owed
		}
	})
})

describe('buildIdempotencyKey', () => {
	it('formats as fleet:{session}:{character}:{ordinal} without colliding across ordinals', () => {
		expect(buildIdempotencyKey('s1', '9312', 1)).toBe('fleet:s1:9312:1')
		expect(buildIdempotencyKey('s1', '9312', 2)).not.toBe(buildIdempotencyKey('s1', '9312', 1))
		// Distinct namespaces cannot collide (shares the ledger with onboard:{userId} keys).
		expect(buildIdempotencyKey('s1', '9312', 1)).not.toBe(`onboard:9312`)
		expect(buildIdempotencyKey('s1', '9312', 1)).not.toBe(
			buildIdempotencyKey('s1', '9312x', undefined as never)
		)
	})
})

describe('buildFleetPointsDm', () => {
	it('states the total points and the floor of accrued minutes', () => {
		expect(buildFleetPointsDm(40n, 7200)).toBe(
			'You earned **40 points** for 120 min of fleet participation — spend them in prediction markets.'
		)
		// Partial minute floors, never claims credit it did not pay out.
		expect(buildFleetPointsDm('5', 2999)).toBe(
			'You earned **5 points** for 49 min of fleet participation — spend them in prediction markets.'
		)
		expect(buildFleetPointsDm(0n, 0)).toContain('for 0 min')
	})
})

// ---------------------------------------------------------------------------
// Pass behavior (queued fake DB + DO stubs)
// ---------------------------------------------------------------------------

describe('runFleetPointsAccrual', () => {
	it('recovers a crashed pending claim by replaying the stored key, then credits the fresh delta', async () => {
		const sessionRow = { id: 'sess-1', fleetId: '42', status: 'active' }
		const pendingRow = {
			id: 'cred-1',
			trackingSessionId: 'sess-1',
			characterId: '99342',
			userId: 'user-1',
			status: 'pending',
			creditedSeconds: 3600,
			pointsCredited: '5',
			creditOrdinal: 0,
			pendingOrdinal: 1,
			pendingAmount: '7',
			pendingElapsedSeconds: 3600,
			pendingIdempotencyKey: 'fleet:sess-1:99342:1',
		}
		const afterRecovery = {
			...pendingRow,
			status: 'active',
			creditOrdinal: 1,
			pointsCredited: '12',
		}
		const pendingPassSettle = { ...afterRecovery, creditOrdinal: 2, pointsCredited: '20' }

		const db = createDbMock()
		// Row state per pass: pending → recovered (pointsCredited 12, owed(3600)=20 ⇒ fresh claim
		// of 8 in the SAME recovery pass) → freshly settled (20 ⇒ delta 0 in the sessions pass).
		db.queues.select = [[sessionRow], [pendingRow], [pendingRow], [pendingPassSettle], []]
		// recovery settle → fresh claim → fresh settle
		db.queues.update = [[afterRecovery], [{ id: 'cred-1' }], [pendingPassSettle]]
		db.queues.execute = [[{ character_id: '99342', elapsed_seconds: 3600 }]]

		const env = createEnv(db)
		const results = await runFleetPointsAccrual(env)

		expect(results).toMatchObject({ credited: 1, recovered: 1, settled: 0, skipped: 0, failed: 0 })

		const pm = pmStub(env)
		// Recovery replay uses the EXACT stored key + amount (dedupe no-op on the PM side).
		expect(pm.awardFleetPoints).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				targetUserId: 'user-1',
				amount: '7',
				idempotencyKey: 'fleet:sess-1:99342:1',
				trackingSessionId: 'sess-1',
			})
		)
		// The fresh award uses the advanced ordinal.
		expect(pm.awardFleetPoints).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				targetUserId: 'user-1',
				amount: '8',
				idempotencyKey: 'fleet:sess-1:99342:2',
			})
		)
		// Owner already resolved on the pending row ⇒ Core is never consulted.
		expect(coreStub(env).getCharacterOwner).not.toHaveBeenCalled()
	})

	it('skips a member another pass currently holds the claim on (CAS loser skips, no RPC)', async () => {
		const sessionRow = { id: 'sess-2', fleetId: '42', status: 'active' }
		const row = {
			id: 'cred-2',
			trackingSessionId: 'sess-2',
			characterId: '99342',
			userId: 'user-1',
			status: 'active',
			creditedSeconds: 0,
			pointsCredited: '0',
			creditOrdinal: 0,
			pendingOrdinal: null,
			pendingAmount: null,
			pendingElapsedSeconds: null,
			pendingIdempotencyKey: null,
		}

		const db = createDbMock()
		db.queues.select = [[sessionRow], [], [row], []]
		db.queues.execute = [[{ character_id: '99342', elapsed_seconds: 3600 }]]
		// The claim CAS returns 0 rows: a concurrent pass already claimed this member.
		db.queues.update = [[]]

		const env = createEnv(db)
		const results = await runFleetPointsAccrual(env)

		expect(results).toMatchObject({ credited: 0, skipped: 1, failed: 0 })
		expect(pmStub(env).awardFleetPoints).not.toHaveBeenCalled()
	})

	it('skips a pilot with no core account without touching PM or advancing anything', async () => {
		const sessionRow = { id: 'sess-3', fleetId: '42', status: 'active' }
		const row = {
			id: 'cred-3',
			trackingSessionId: 'sess-3',
			characterId: '99346',
			userId: null,
			status: 'active',
			creditedSeconds: 0,
			pointsCredited: '0',
			creditOrdinal: 0,
			pendingOrdinal: null,
			pendingAmount: null,
			pendingElapsedSeconds: null,
			pendingIdempotencyKey: null,
		}

		const db = createDbMock()
		db.queues.select = [[sessionRow], [], [row], []]
		db.queues.execute = [[{ character_id: '99346', elapsed_seconds: 7200 }]]

		const env = createEnv(db)
		coreStub(env).getCharacterOwner = vi.fn(async () => null)

		const results = await runFleetPointsAccrual(env)

		// Watermark NOT advanced — a late registration would earn from zero.
		expect(results).toMatchObject({ credited: 0, skipped: 1, failed: 0 })
		expect(pmStub(env).awardFleetPoints).not.toHaveBeenCalled()
	})

	it('settles a fully-credited row terminally when its session has ended', async () => {
		const sessionRow = { id: 'sess-4', fleetId: '42', status: 'ended' }
		const row = {
			id: 'cred-4',
			trackingSessionId: 'sess-4',
			characterId: '99347',
			userId: 'user-1',
			status: 'active',
			creditedSeconds: 7200,
			pointsCredited: '40',
			creditOrdinal: 2,
			pendingOrdinal: null,
			pendingAmount: null,
			pendingElapsedSeconds: null,
			pendingIdempotencyKey: null,
		}

		// What the pass-3 notify sweep reads back after the terminal settle: the row as stored,
		// settled + unnotified.
		const settledRow = { ...row, status: 'settled' }

		const db = createDbMock()
		db.queues.select = [[sessionRow], [], [row], [settledRow]]
		// Two hours elapsed → owed 40, already credited 40 ⇒ delta 0 ⇒ terminal settle.
		db.queues.execute = [[{ character_id: '99347', elapsed_seconds: 7200 }]]
		db.queues.update = [[{ id: 'cred-4' }]]

		const env = createEnv(db)
		const results = await runFleetPointsAccrual(env, { dmsEnabled: true })

		expect(results).toMatchObject({ credited: 0, settled: 1, notified: 1, dmFailed: 0, failed: 0 })
		expect(pmStub(env).awardFleetPoints).not.toHaveBeenCalled()
		// The terminal settle triggers exactly one session-total DM.
		expect(discordStub(env).sendDirectMessage).toHaveBeenCalledTimes(1)
		expect(discordStub(env).sendDirectMessage).toHaveBeenCalledWith('user-1', {
			content: expect.stringContaining('**40 points**'),
			allowEveryone: false,
		})
		expect(discordStub(env).sendDirectMessage).toHaveBeenCalledWith(
			'user-1',
			expect.objectContaining({ content: expect.stringContaining('120 min') })
		)
	})

	it('re-DMs an already-settled row whose notify crashed (notifiedAt retry work-list)', async () => {
		const settledRow = {
			id: 'cred-5',
			trackingSessionId: 'sess-5',
			characterId: '99348',
			userId: 'user-9',
			status: 'settled',
			notifiedAt: null,
			creditedSeconds: 5400, // 90 min @ 20/h = 30 points
			pointsCredited: '30',
			creditOrdinal: 1,
		}

		const db = createDbMock()
		// No active/lookback sessions, no pending rows — only the notify sweep has work.
		db.queues.select = [[], [], [settledRow]]

		const env = createEnv(db)
		const results = await runFleetPointsAccrual(env, { dmsEnabled: true })

		expect(results).toMatchObject({ credited: 0, settled: 0, notified: 1, dmFailed: 0, failed: 0 })
		expect(pmStub(env).awardFleetPoints).not.toHaveBeenCalled()
		expect(discordStub(env).sendDirectMessage).toHaveBeenCalledWith(
			'user-9',
			expect.objectContaining({ content: expect.stringContaining('**30 points**') })
		)
		// notifiedAt is persisted via update (awaited chain, shifting an empty queue is fine).
		expect(db.update).toHaveBeenCalledTimes(1)
	})

	it('counts a failed DM as dmFailed and leaves notifiedAt null for the next-tick retry', async () => {
		const settledRow = {
			id: 'cred-6',
			trackingSessionId: 'sess-6',
			characterId: '99349',
			userId: 'user-2',
			status: 'settled',
			notifiedAt: null,
			creditedSeconds: 7200,
			pointsCredited: '40',
			creditOrdinal: 2,
		}

		const db = createDbMock()
		db.queues.select = [[], [], [settledRow]]

		const env = createEnv(db, { dmResult: { success: false, error: 'closed inbox' } })
		const results = await runFleetPointsAccrual(env, { dmsEnabled: true })

		expect(results).toMatchObject({ notified: 0, dmFailed: 1, failed: 0 })
		expect(discordStub(env).sendDirectMessage).toHaveBeenCalledTimes(1)
		// No notifiedAt write: db.update must NOT have been called.
		expect(db.update).not.toHaveBeenCalled()
	})

	it('sends no DMs by default (FLEET_POINTS_DMS_ENABLED is false at rest)', async () => {
		const settledRow = {
			id: 'cred-7',
			trackingSessionId: 'sess-7',
			characterId: '99350',
			userId: 'user-3',
			status: 'settled',
			notifiedAt: null,
			creditedSeconds: 7200,
			pointsCredited: '40',
			creditOrdinal: 2,
		}

		const db = createDbMock()
		db.queues.select = [[], [], [settledRow]]

		const env = createEnv(db)
		const results = await runFleetPointsAccrual(env) // no options — module default (OFF)

		expect(results).toMatchObject({ notified: 0, dmFailed: 0, failed: 0 })
		expect(discordStub(env).sendDirectMessage).not.toHaveBeenCalled()
		// And settled rows keep accumulating notify backpressure-free: the row stays
		// unnotified, so flipping the flag later back-fills the DMs for old sessions.
		expect(db.update).not.toHaveBeenCalled()
	})
})
