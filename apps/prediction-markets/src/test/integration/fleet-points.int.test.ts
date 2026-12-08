/**
 * Prediction-markets fleet-points INTEGRATION tests.
 *
 * Drives `awardFleetPoints` (the system-issued grant credited by the fleets worker's
 * accrual job, apps/fleets/src/points-accrual.ts) against a real Postgres — the same
 * ephemeral Neon-branch harness as money-flow.int.test.ts, whose globalSetup provisions
 * TEST_DATABASE_URL. Covers the behaviors the fleets job's crash-safety design relies on:
 *   - wallet lazily created and credited, ledger booked as `grant` with fleet audit metadata
 *   - same-key replay dedupes (`deduped: true`, balance unchanged, exactly one ledger line)
 *   - a reused key with a mismatched payload conflicts (never silently drops a real credit)
 *   - the house/system wallet is never a fleet-points target (its balance stays meaningful)
 *   - sequential ordinals accumulate like repeated accrual ticks
 *
 * Skips cleanly when globalSetup found no Neon creds (TEST_DATABASE_URL unset).
 */

import { neonConfig, Pool } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-serverless'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { and, eq, sql } from '@repo/db-utils'

import { schema } from '../../db'
import { pmLedger } from '../../db/schema'
import { SYSTEM_WALLET_USER_ID } from '@repo/prediction-markets'
import * as reads from '../../services/read-service'
import * as wallet from '../../services/wallet-service'

import type { PmDeps } from '../../services/context'

// Neon's serverless driver needs a WebSocket constructor in Node (globally available on Node ≥ 22).
// The global type is structurally stricter than neon's WebSocketConstructor; the runtime shape is
// compatible, so cast.
neonConfig.webSocketConstructor = WebSocket as unknown as typeof neonConfig.webSocketConstructor

const HAS_DB = Boolean(process.env.TEST_DATABASE_URL)
const suite = HAS_DB ? describe : describe.skip

const uuid = (n: number) => `00000000-0000-0000-0000-0000000000${n.toString(16).padStart(2, '0')}`
const SESSION = '00000000-0000-0000-0000-0000000000f1'

let pool: Pool
let deps: PmDeps

beforeAll(() => {
	if (!HAS_DB) return
	pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL })
	deps = { db: drizzle(pool, { schema }) }
})

afterAll(async () => {
	await pool?.end()
})

// Isolate every test: wipe all pm_* rows so balances/ledger start clean.
beforeEach(async () => {
	if (!HAS_DB) return
	await deps.db.execute(sql`
		truncate pm_ledger, pm_bets, pm_market_outcomes, pm_resolution_proposals,
		         pm_market_history, pm_markets, pm_wallets, pm_config, pm_rate_limits restart identity cascade
	`)
})

// --- helpers ---------------------------------------------------------------
const balance = async (userId: string) => (await reads.getWalletBalance(deps, userId)).balance

function fleetInput(over: {
	targetUserId: string
	amount: string
	idempotencyKey: string
}): Parameters<typeof wallet.awardFleetPoints>[1] {
	return {
		trackingSessionId: SESSION,
		fleetId: '4242',
		characterId: '99342',
		...over,
	}
}

// ---------------------------------------------------------------------------
suite('awardFleetPoints', () => {
	it('lazily creates the wallet, credits it, and books a grant ledger line with fleet metadata', async () => {
		const user = uuid(1)
		const before = BigInt(await balance(user)) // wallet upserted with balance 0

		const result = await wallet.awardFleetPoints(
			deps,
			fleetInput({ targetUserId: user, amount: '5', idempotencyKey: `fleet:${SESSION}:char:1` })
		)

		expect(result.deduped).toBe(false)
		expect(result.balance).toBe(String(before + 5n))
		expect(await balance(user)).toBe('5')

		const [line] = await deps.db
			.select()
			.from(pmLedger)
			.where(eq(pmLedger.idempotencyKey, `fleet:${SESSION}:char:1`))
		expect(line).toBeDefined()
		expect(line.type).toBe('grant')
		expect(line.userId).toBe(user)
		expect(line.amount).toBe('5')
		expect(line.balanceAfter).toBe('5')
		expect(line.metadata).toMatchObject({
			source: 'fleet',
			trackingSessionId: SESSION,
			fleetId: '4242',
			characterId: '99342',
		})
	})

	it('a repeated call with the same key dedupes (nothing moves, one ledger line)', async () => {
		const user = uuid(2)
		const key = `fleet:${SESSION}:char:2`
		const first = await wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '7', idempotencyKey: key }))
		expect(first.deduped).toBe(false)

		const second = await wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '7', idempotencyKey: key }))
		// The crash-recovery contract: both "already credited" and "credit landing now" are success.
		expect(second.deduped).toBe(true)
		expect(second.balance).toBe('7')
		expect(await balance(user)).toBe('7') // credited once, not twice

		const [{ n }] = await deps.db
			.select({ n: sql<number>`count(*)::int` })
			.from(pmLedger)
			.where(and(eq(pmLedger.idempotencyKey, key), eq(pmLedger.type, 'grant')))
		expect(n).toBe(1)
	})

	it('a reused key with a mismatched payload throws IDEMPOTENCY_KEY_CONFLICT', async () => {
		const [user, other] = [uuid(3), uuid(4)]
		const key = `fleet:${SESSION}:char:3`
		await wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '5', idempotencyKey: key }))

		// Different amount under the same key: a forged/stale key must never silently drop
		// a real credit — it has to error instead.
		await expect(
			wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '9', idempotencyKey: key }))
		).rejects.toThrow('IDEMPOTENCY_KEY_CONFLICT')
		// Same amount for a different user under the same key: also a conflict.
		await expect(
			wallet.awardFleetPoints(deps, fleetInput({ targetUserId: other, amount: '5', idempotencyKey: key }))
		).rejects.toThrow('IDEMPOTENCY_KEY_CONFLICT')

		expect(await balance(user)).toBe('5')
		expect(await balance(other)).toBe('0')
		const [{ n }] = await deps.db
			.select({ n: sql<number>`count(*)::int` })
			.from(pmLedger)
			.where(eq(pmLedger.idempotencyKey, key))
		expect(n).toBe(1)
	})

	it('refuses to credit the house/system wallet (its balance stays a rake/dust accumulator)', async () => {
		await expect(
			wallet.awardFleetPoints(
				deps,
				fleetInput({ targetUserId: SYSTEM_WALLET_USER_ID, amount: '5', idempotencyKey: 'fleet:s:sys:1' })
			)
		).rejects.toThrow('SYSTEM_TARGET_FORBIDDEN')
		const [{ n }] = await deps.db.select({ n: sql<number>`count(*)::int` }).from(pmLedger)
		expect(n).toBe(0)
	})

	it('rejects non-positive or non-integer amounts', async () => {
		const user = uuid(5)
		for (const amount of ['0', 'abc', '5.5', '']) {
			await expect(
				wallet.awardFleetPoints(
					deps,
					fleetInput({ targetUserId: user, amount, idempotencyKey: `fleet:s:bad:${amount}` })
				)
			).rejects.toThrow('INVALID_AMOUNT')
		}
		expect(await balance(user)).toBe('0')
	})

	it('sequential ordinals accumulate like repeated accrual ticks with fresh keys', async () => {
		const user = uuid(6)
		await wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '5', idempotencyKey: `fleet:${SESSION}:char:6:1` }))
		await wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '5', idempotencyKey: `fleet:${SESSION}:char:6:2` }))
		await wallet.awardFleetPoints(deps, fleetInput({ targetUserId: user, amount: '10', idempotencyKey: `fleet:${SESSION}:char:6:3` }))

		expect(await balance(user)).toBe('20')
		const [conserved] = await deps.db
			.select({ v: sql<string>`coalesce(sum(${pmLedger.amount}), 0)::text` })
			.from(pmLedger)
		// Fleet points are minted (type 'grant'), so the ledger sum grows with each credit —
		// the supply-increase path, not a conserved transfer like awardRandomBonus.
		expect(BigInt(conserved.v)).toBe(20n)
	})
})
