'use strict';
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { Logger } = require('@nestjs/common');
const { createPrismaClient } = require('@gym/database');
const { localPostgres } = require('./local-postgres.cjs');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');
const {
  FaceScanV2Service,
} = require('../dist/modules/checkins/face-scan-v2.service');
const { FACE_ENROLLMENT_LOCK_ORDER } = require('@gym/contracts');
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
test(
  'P7-R5 independent transaction reads preserve freshness and replay binding',
  { timeout: 120000 },
  async (t) => {
    Logger.overrideLogger(false);
    const cluster = await localPostgres();
    assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
    const db = createPrismaClient(cluster.url);
    t.after(async () => {
      await db.$disconnect();
      await cluster.stop();
    });
    const now = new Date();
    const actor = await db.user.create({
      data: { email: 'r5.staff@example.invalid', passwordHash: 'test' },
    });
    const member = await db.memberProfile.create({
      data: {
        fullName: 'QA R5',
        user: {
          create: { email: 'r5.member@example.invalid', passwordHash: 'test' },
        },
      },
    });
    const plan = await db.membershipPlan.create({
      data: { name: 'QA R5', price: 0, durationDays: 30 },
    });
    const gym = await db.serviceType.create({
      data: { code: 'GYM_ACCESS', name: 'Gym' },
    });
    const sub = await db.subscription.create({
      data: {
        memberId: member.id,
        planId: plan.id,
        agreedPrice: 0,
        status: 'ACTIVE',
        paymentStatus: 'PAID',
        startDate: new Date(now.getTime() - 86400000),
        endDate: new Date(now.getTime() + 86400000 * 20),
        quotas: { create: { serviceTypeId: gym.id, allocated: null } },
      },
    });
    const checkins = new CheckinsService({ client: db });
    await t.test(
      'freeze projection equals the previous predicate at exact start/end boundaries and restored/requested/rejected cases',
      async () => {
        for (const [status, startOffset, endOffset, restored, expected] of [
          ['APPROVED', 0, 1000, false, true],
          ['APPROVED', -1000, 0, false, false],
          ['APPROVED', 1, 1000, false, false],
          ['APPROVED', -1000, 1000, true, false],
          ['REQUESTED', -1000, 1000, false, false],
          ['REJECTED', -1000, 1000, false, false],
        ]) {
          const freeze = await db.subscriptionFreeze.create({
            data: {
              subscriptionId: sub.id,
              status,
              startsAt: new Date(now.getTime() + startOffset),
              endsAt: new Date(now.getTime() + endOffset),
              freezeDays: 7,
              restoredAt: restored ? now : null,
            },
          });
          await db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM subscriptions WHERE id=${sub.id}::uuid FOR UPDATE`;
            const snapshot = await checkins.readGymAccessSubscriptionInTx(
              tx,
              sub.id,
              now,
            );
            const previous = await tx.subscriptionFreeze.findFirst({
              where: {
                subscriptionId: sub.id,
                status: 'APPROVED',
                restoredAt: null,
                startsAt: { lte: now },
                endsAt: { gt: now },
              },
            });
            assert.equal(snapshot.hasActiveFreeze, expected);
            assert.equal(snapshot.hasActiveFreeze, Boolean(previous));
          });
          await db.subscriptionFreeze.delete({ where: { id: freeze.id } });
        }
      },
    );
    await t.test(
      'a concurrent freeze committed while the reader waits on the subscription lock is visible',
      async () => {
        const ready = deferred(),
          release = deferred(),
          readerPid = deferred();
        const writer = db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM subscriptions WHERE id=${sub.id}::uuid FOR UPDATE`;
            ready.resolve();
            await release.promise;
            await tx.subscriptionFreeze.create({
              data: {
                subscriptionId: sub.id,
                status: 'APPROVED',
                startsAt: now,
                endsAt: new Date(now.getTime() + 86400000),
                freezeDays: 7,
              },
            });
          },
          { timeout: 10000 },
        );
        await ready.promise;
        const reader = db.$transaction(
          async (tx) => {
            const [{ pid }] =
              await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
            readerPid.resolve(pid);
            await tx.$queryRaw`SELECT id FROM subscriptions WHERE id=${sub.id}::uuid FOR UPDATE`;
            return checkins.readGymAccessSubscriptionInTx(tx, sub.id, now);
          },
          { timeout: 10000 },
        );
        try {
          const pid = await readerPid.promise;
          let waited = false;
          for (let i = 0; i < 200; i++) {
            const [{ blocked }] =
              await db.$queryRaw`SELECT cardinality(pg_blocking_pids(${pid}::integer)) > 0 AS blocked`;
            if (blocked) {
              waited = true;
              break;
            }
            await delay(10);
          }
          assert.equal(waited, true);
        } finally {
          release.resolve();
        }
        const [, snapshot] = await Promise.all([writer, reader]);
        assert.equal(snapshot.hasActiveFreeze, true);
        const result = await checkins.recordCheckin(
          { memberId: member.id, idempotencyKey: randomUUID() },
          actor.id,
        );
        assert.equal(result.status, 'REJECTED');
        assert.match(result.rejectionReason, /bảo lưu/);
      },
    );
    const scan = new FaceScanV2Service(
      { client: db },
      {},
      {},
      { lockAndAssertDualSessionsActiveInTx: async () => {} },
      {},
      { toPhoneScanResponse: (result) => ({ outcome: result.outcome }) },
    );
    const params = () => ({
      operation: FACE_ENROLLMENT_LOCK_ORDER.scanOperationName,
      requestId: 'r5_' + randomUUID(),
      actorId: actor.id,
      deskSessionId: randomUUID(),
      phoneSessionId: randomUUID(),
      stationId: 'qa-r5',
      grantRevision: 1,
      payloadDigest: 'a'.repeat(64),
      now,
      authorizationMemberId: member.id,
      stationCallbacks: { assertPreCommitSync() {} },
    });
    await t.test(
      'new operation reads member ownership and replay in one fresh statement after a separate L1 lock',
      async () => {
        const p = params(),
          queries = [];
        const result = await db.$transaction((tx) =>
          scan.lookupDurableScanReplayInTx(
            new Proxy(tx, {
              get(target, key) {
                const value = Reflect.get(target, key);
                if (key === '$queryRaw')
                  return (...args) => {
                    queries.push(args[0].join('?'));
                    return value.apply(target, args);
                  };
                if (
                  key === 'memberProfile' ||
                  key === 'faceEnrollmentOperationRecord'
                )
                  throw Error('Unexpected separate delegate read');
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
            p,
          ),
        );
        assert.deepEqual(result, { replay: null, memberUserId: member.userId });
        assert.equal(queries.length, 2);
        assert.match(queries[0], /pg_advisory_xact_lock/);
        assert.doesNotMatch(queries[0], /face_enrollment_operation_records/);
        assert.match(queries[1], /scan-replay-authorization-context-v1/);
      },
    );
    await t.test(
      'a waiter sees the durable operation committed by the L1 holder; mismatched payload still fails closed',
      async () => {
        const p = params(),
          ready = deferred(),
          release = deferred(),
          readerPid = deferred();
        const key =
          FACE_ENROLLMENT_LOCK_ORDER.idempotencyLockPrefix +
          p.operation +
          ':' +
          p.requestId;
        const writer = db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
            ready.resolve();
            await release.promise;
            await tx.faceEnrollmentOperationRecord.create({
              data: {
                operation: p.operation,
                requestId: p.requestId,
                actorId: actor.id,
                payloadDigest: p.payloadDigest,
                responseStatus: 200,
                responseBody: {
                  kind: 'UNMATCHED',
                  stationId: p.stationId,
                  outcome: 'UNKNOWN_PERSON',
                  reasonCode: 'UNKNOWN_PERSON',
                  message: 'QA',
                  evaluatedAt: now.toISOString(),
                },
                expiresAt: new Date(now.getTime() + 60000),
              },
            });
          },
          { timeout: 10000 },
        );
        await ready.promise;
        const reader = db.$transaction(
          async (tx) => {
            const [{ pid }] =
              await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
            readerPid.resolve(pid);
            return scan.lookupDurableScanReplayInTx(tx, p);
          },
          { timeout: 10000 },
        );
        try {
          const pid = await readerPid.promise;
          let waited = false;
          for (let i = 0; i < 200; i++) {
            const [{ blocked }] =
              await db.$queryRaw`SELECT cardinality(pg_blocking_pids(${pid}::integer)) > 0 AS blocked`;
            if (blocked) {
              waited = true;
              break;
            }
            await delay(10);
          }
          assert.equal(waited, true);
        } finally {
          release.resolve();
        }
        const [, result] = await Promise.all([writer, reader]);
        assert.equal(result.replay.phoneResponse.outcome, 'UNKNOWN_PERSON');
        assert.equal(result.memberUserId, member.userId);
        await assert.rejects(
          db.$transaction((tx) =>
            scan.lookupDurableScanReplayInTx(tx, {
              ...p,
              payloadDigest: 'different',
            }),
          ),
          (error) => error.getResponse().code === 'REPLAY_PAYLOAD_MISMATCH',
        );
      },
    );
  },
);
