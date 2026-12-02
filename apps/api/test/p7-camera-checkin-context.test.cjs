'use strict';
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout, clearTimeout } = require('node:timers');
const { setTimeout: delay } = require('node:timers/promises');
const { Logger } = require('@nestjs/common');
const { createPrismaClient } = require('@gym/database');
const { FACE_ENROLLMENT_MODEL_SPEC: spec } = require('@gym/contracts');
const { localPostgres } = require('./local-postgres.cjs');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');
const {
  createServerVerifiedFaceCheckinContext: mint,
} = require('../dist/modules/checkins/verified-checkin-context');
const json = (x) => JSON.parse(JSON.stringify(x));
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}
test(
  'P7-R4 camera context batching preserves access rules and fresh lock boundaries',
  { timeout: 120000 },
  async (t) => {
    Logger.overrideLogger(false);
    const cluster = await localPostgres();
    assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
    const url = new URL(cluster.url);
    url.searchParams.set('options', '-c timezone=UTC');
    const db = createPrismaClient(url.href);
    const svc = new CheckinsService({ client: db });
    t.after(async () => {
      await db.$disconnect();
      await cluster.stop();
    });
    const actor = await db.user.create({
      data: { email: 'context.staff@example.invalid', passwordHash: 'test' },
    });
    const gym = await db.serviceType.create({
      data: { code: 'GYM_ACCESS', name: 'Gym' },
    });
    const plan = await db.membershipPlan.create({
      data: { name: 'QA Context', durationDays: 30, price: 0 },
    });
    const now = new Date();
    async function fixture() {
      const member = await db.memberProfile.create({
        data: {
          fullName: 'QA Context',
          facePhotoVersion: 'test',
          user: {
            create: {
              email: randomUUID() + '@example.invalid',
              passwordHash: 'test',
            },
          },
        },
      });
      const sub = await db.subscription.create({
        data: {
          memberId: member.id,
          planId: plan.id,
          status: 'ACTIVE',
          paymentStatus: 'PAID',
          startDate: new Date(now.getTime() - 86400000),
          endDate: new Date(now.getTime() + 86400000 * 20),
          agreedPrice: 0,
          quotas: { create: { serviceTypeId: gym.id, allocated: null } },
        },
      });
      const quota = await db.subscriptionQuota.findFirstOrThrow({
        where: { subscriptionId: sub.id },
      });
      // Referential fixture only: these tests exercise the shared check-in engine,
      // not face inference or enrollment validation. Full P5 tests cover that boundary.
      const enrollment = await db.faceEnrollment.create({
        data: {
          memberId: member.id,
          revision: 1,
          modelPackName: spec.modelPackName,
          modelVersion: spec.modelVersion,
          detectorModelVersion: spec.detectorModelVersion,
          preprocessVersion: spec.preprocessVersion,
          identityEmbedding: [1, ...Array(511).fill(0)],
          consentAcceptedAt: now,
          consentVersion: spec.defaultConsentVersion,
        },
      });
      const ctx = (requestId) =>
        mint({
          memberId: member.id,
          actorId: actor.id,
          stationId: 'qa-context',
          requestId,
          verifiedEnrollmentId: enrollment.id,
          verifiedEnrollmentRevision: 1,
          verifiedModelVersion: spec.modelVersion,
          verifiedPreprocessVersion: spec.preprocessVersion,
          now,
        });
      return { member, sub, quota, ctx };
    }
    async function expected(tx, f, requestId) {
      const member = await tx.memberProfile.findUnique({
        where: { id: f.member.id },
        include: { user: true },
      });
      const previous = requestId
        ? await tx.checkin.findUnique({
            where: { requestId },
            select: {
              id: true,
              memberId: true,
              recordedBy: true,
              gateIdentifier: true,
              verificationSource: true,
            },
          })
        : null;
      const recent = await tx.checkin.findFirst({
        where: {
          memberId: f.member.id,
          status: 'ACCEPTED',
          checkedInAt: { gte: new Date(now.getTime() - 60000) },
        },
        orderBy: { checkedInAt: 'desc' },
        select: { id: true, subscriptionId: true, quotaId: true },
      });
      const candidate =
        (await tx.subscription.findFirst({
          where: {
            memberId: f.member.id,
            status: 'ACTIVE',
            startDate: { lte: now },
            endDate: { gte: now },
          },
          orderBy: { startDate: 'desc' },
          select: { id: true },
        })) ??
        (await tx.subscription.findFirst({
          where: {
            memberId: f.member.id,
            status: 'UPCOMING',
            paymentStatus: 'PAID',
            startDate: { lte: now },
            endDate: { gte: now },
          },
          orderBy: { startDate: 'asc' },
          select: { id: true },
        }));
      const suspended = await tx.subscription.findFirst({
        where: {
          memberId: f.member.id,
          status: 'SUSPENDED',
          startDate: { lte: now },
          endDate: { gte: now },
        },
        select: { id: true },
      });
      return {
        id: member.id,
        facePhotoVersion: member.facePhotoVersion,
        user: { isActive: member.user.isActive },
        previous,
        recent,
        candidate,
        suspended,
      };
    }
    await t.test(
      'one read equals independent queries across status/payment priorities, dates and foreign replay keys',
      async () => {
        const f = await fixture(),
          foreign = await fixture();
        const requestId = 'context_foreign_' + randomUUID();
        await db.checkin.create({
          data: {
            memberId: foreign.member.id,
            recordedBy: actor.id,
            verificationSource: 'MANUAL',
            requestId,
            status: 'REJECTED',
            rejectionReason: 'QA context replay fixture',
          },
        });
        for (const [status, paymentStatus] of [
          ['ACTIVE', 'PAID'],
          ['ACTIVE', 'PENDING'],
          ['UPCOMING', 'PAID'],
          ['UPCOMING', 'PENDING'],
          ['SUSPENDED', 'PAID'],
          ['CANCELLED', 'PAID'],
        ]) {
          await db.subscription.update({
            where: { id: f.sub.id },
            data: { status, paymentStatus },
          });
          await db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM member_profiles WHERE id=${f.member.id}::uuid FOR UPDATE`;
            let calls = 0;
            const proxy = {
              $queryRaw: (...args) => {
                calls++;
                return tx.$queryRaw(...args);
              },
            };
            const actual = await svc.readCameraCheckinContextInTx(
              proxy,
              f.member.id,
              requestId,
              now,
            );
            assert.deepEqual(
              json(actual),
              json(await expected(tx, f, requestId)),
            );
            assert.equal(calls, 1);
          });
        }
        await db.subscription.update({
          where: { id: f.sub.id },
          data: { status: 'ACTIVE', paymentStatus: 'PENDING' },
        });
        const queued = await db.subscription.create({
          data: {
            memberId: f.member.id,
            planId: plan.id,
            status: 'UPCOMING',
            paymentStatus: 'PAID',
            agreedPrice: 0,
            startDate: new Date(now.getTime() - 1000),
            endDate: new Date(now.getTime() + 86400000),
          },
        });
        assert.equal(
          (await svc.readCameraCheckinContextInTx(db, f.member.id, null, now))
            .candidate.id,
          f.sub.id,
          'unpaid ACTIVE must retain priority and be rejected later, not bypassed by paid UPCOMING',
        );
        await db.subscription.update({
          where: { id: f.sub.id },
          data: { endDate: new Date(now.getTime() - 1) },
        });
        assert.equal(
          (await svc.readCameraCheckinContextInTx(db, f.member.id, null, now))
            .candidate.id,
          queued.id,
        );
      },
    );
    await t.test(
      'recent visit boundary and concurrent camera requests coalesce without Gym quota changes',
      async () => {
        const f = await fixture();
        const recent = await db.checkin.create({
          data: {
            memberId: f.member.id,
            subscriptionId: f.sub.id,
            quotaId: f.quota.id,
            recordedBy: actor.id,
            status: 'ACCEPTED',
            checkedInAt: new Date(now.getTime() - 60000),
            verificationSource: 'MANUAL',
          },
        });
        assert.equal(
          (await svc.readCameraCheckinContextInTx(db, f.member.id, null, now))
            .recent.id,
          recent.id,
        );
        await db.checkin.update({
          where: { id: recent.id },
          data: { checkedInAt: new Date(now.getTime() - 60001) },
        });
        assert.equal(
          (await svc.readCameraCheckinContextInTx(db, f.member.id, null, now))
            .recent,
          null,
        );
        const before = json(
          await db.subscriptionQuota.findUnique({ where: { id: f.quota.id } }),
        );
        const results = await Promise.all(
          ['a', 'b'].map((key) =>
            db.$transaction(
              (tx) =>
                svc.recordServerVerifiedFaceCheckinInTx(
                  tx,
                  f.ctx('concurrent_' + key),
                ),
              { timeout: 10000 },
            ),
          ),
        );
        assert.equal(results[0].id, results[1].id);
        assert.equal(results[0].status, 'ACCEPTED');
        assert.equal(
          await db.checkin.count({
            where: { memberId: f.member.id, status: 'ACCEPTED' },
          }),
          2,
        );
        assert.deepEqual(
          json(
            await db.subscriptionQuota.findUnique({
              where: { id: f.quota.id },
            }),
          ),
          before,
        );
      },
    );
    await t.test(
      'waited member lock reads a fresh snapshot and sees a committed recent visit',
      async () => {
        const f = await fixture(),
          ready = deferred(),
          release = deferred(),
          readerPid = deferred();
        const writer = db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM member_profiles WHERE id=${f.member.id}::uuid FOR UPDATE`;
          ready.resolve();
          await release.promise;
          return tx.checkin.create({
            data: {
              memberId: f.member.id,
              subscriptionId: f.sub.id,
              quotaId: f.quota.id,
              status: 'ACCEPTED',
              checkedInAt: now,
              recordedBy: actor.id,
              verificationSource: 'MANUAL',
            },
          });
        });
        await ready.promise;
        const reader = db.$transaction(
          async (tx) => {
            const [{ pid }] =
              await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
            readerPid.resolve(pid);
            return svc.recordServerVerifiedFaceCheckinInTx(
              tx,
              f.ctx('waited_member'),
            );
          },
          { timeout: 10000 },
        );
        let blocked = false;
        try {
          const pid = await readerPid.promise,
            deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const [{ waiting }] =
              await db.$queryRaw`SELECT cardinality(pg_blocking_pids(${pid}::integer)) > 0 AS waiting`;
            if (waiting) {
              blocked = true;
              break;
            }
            await delay(10);
          }
          assert.equal(
            blocked,
            true,
            'Reader must actually wait for member lock',
          );
        } finally {
          release.resolve();
        }
        const [created, result] = await Promise.all([writer, reader]);
        assert.equal(result.id, created.id);
        assert.equal(
          await db.checkin.count({ where: { memberId: f.member.id } }),
          1,
        );
      },
    );
    await t.test(
      'payment changes after context selection still reject using the locked fresh subscription',
      async () => {
        const f = await fixture(),
          reached = deferred(),
          release = deferred();
        let paused = false,
          timer;
        const pending = db.$transaction(
          (tx) =>
            svc.recordServerVerifiedFaceCheckinInTx(
              new Proxy(tx, {
                get(target, key) {
                  const fn = Reflect.get(target, key);
                  if (key !== '$queryRaw')
                    return typeof fn === 'function' ? fn.bind(target) : fn;
                  return async (...args) => {
                    const text = Array.isArray(args[0])
                      ? args[0].join('?')
                      : args[0].sql;
                    if (
                      !paused &&
                      /SELECT id FROM subscriptions WHERE id/.test(text)
                    ) {
                      paused = true;
                      reached.resolve();
                      await release.promise;
                    }
                    return fn.apply(target, args);
                  };
                },
              }),
              f.ctx('changed_payment'),
            ),
          { timeout: 10000 },
        );
        void pending.catch(() => {});
        try {
          await Promise.race([
            reached.promise,
            new Promise(
              (_, reject) =>
                (timer = setTimeout(
                  () => reject(Error('Subscription lock not reached')),
                  4000,
                )),
            ),
          ]);
          await db.subscription.update({
            where: { id: f.sub.id },
            data: { paymentStatus: 'PENDING' },
          });
          release.resolve();
          const result = await pending;
          assert.equal(result.status, 'REJECTED');
          assert.match(result.rejectionReason, /thanh toán/);
        } finally {
          clearTimeout(timer);
          release.resolve();
          await pending.catch(() => {});
        }
      },
    );
    await t.test(
      'account disable, active freeze and absent Gym entitlement still deny access',
      async () => {
        for (const mode of ['disabled', 'frozen', 'no-gym']) {
          const f = await fixture();
          if (mode === 'disabled')
            await db.user.update({
              where: { id: f.member.userId },
              data: { isActive: false },
            });
          if (mode === 'no-gym')
            await db.subscriptionQuota.delete({ where: { id: f.quota.id } });
          if (mode === 'frozen')
            await db.subscriptionFreeze.create({
              data: {
                subscriptionId: f.sub.id,
                status: 'APPROVED',
                reason: 'QA',
                startsAt: new Date(now.getTime() - 1000),
                endsAt: new Date(now.getTime() + 86400000 * 7),
                freezeDays: 7,
                approvedBy: actor.id,
              },
            });
          const result = await db.$transaction((tx) =>
            svc.recordServerVerifiedFaceCheckinInTx(tx, f.ctx('deny_' + mode)),
          );
          assert.equal(result.status, 'REJECTED');
          assert.match(
            result.rejectionReason,
            mode === 'disabled'
              ? /vô hiệu/
              : mode === 'frozen'
                ? /bảo lưu/
                : /quyền/,
          );
        }
      },
    );
  },
);
