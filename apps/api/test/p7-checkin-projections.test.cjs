'use strict';
require('reflect-metadata');
const { test } = require('node:test');
const { setTimeout, clearTimeout } = require('node:timers');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Logger } = require('@nestjs/common');
const { createPrismaClient } = require('@gym/database');
const { localPostgres } = require('./local-postgres.cjs');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');
const json = (value) => JSON.parse(JSON.stringify(value));
const detailInclude = {
  member: true,
  subscription: { include: { plan: true } },
  recorder: { include: { employeeProfile: true } },
};
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}
test(
  'P7-R2 check-in JOIN projections preserve DTOs, entitlement absence and post-lock freshness',
  { timeout: 120000 },
  async (t) => {
    Logger.overrideLogger(false);
    const cluster = await localPostgres();
    assert.equal(new URL(cluster.url).hostname, '127.0.0.1');
    const client = createPrismaClient(cluster.url);
    t.after(async () => {
      await client.$disconnect();
      await cluster.stop();
    });
    const svc = new CheckinsService({ client });
    const gym = await client.serviceType.create({
      data: { code: 'GYM_ACCESS', name: 'Gym' },
    });
    const cls = await client.serviceType.create({
      data: { code: 'CLASS', name: 'Class' },
    });
    const actor = await client.user.create({
      data: {
        email: 'projection.staff@example.invalid',
        passwordHash: 'local-test-only',
        employeeProfile: { create: { fullName: 'Nhân viên QA' } },
      },
    });
    const plainActor = await client.user.create({
      data: {
        email: 'projection.plain@example.invalid',
        passwordHash: 'local-test-only',
      },
    });
    const plan = await client.membershipPlan.create({
      data: { name: 'Projection plan', durationDays: 30, price: 100 },
    });
    async function fixture(label, withGym = true) {
      const member = await client.memberProfile.create({
        data: {
          fullName: 'Hội viên ' + label,
          gender: 'MALE',
          idPhotoUrl: 'https://example.invalid/photo.jpg',
          facePhotoVersion: 'version-' + label,
          user: {
            create: {
              email: label + '@example.invalid',
              passwordHash: 'local-test-only',
            },
          },
        },
      });
      const sub = await client.subscription.create({
        data: {
          memberId: member.id,
          planId: plan.id,
          status: 'ACTIVE',
          paymentStatus: 'PAID',
          agreedPrice: 100,
          startDate: new Date(Date.now() - 86400000),
          endDate: new Date(Date.now() + 86400000 * 20),
          quotas: {
            create: [
              { serviceTypeId: cls.id, allocated: 8, used: 2, reserved: 1 },
              ...(withGym
                ? [
                    {
                      serviceTypeId: gym.id,
                      allocated: null,
                      used: 0,
                      reserved: 0,
                    },
                  ]
                : []),
            ],
          },
        },
      });
      return { member, sub };
    }
    const first = await fixture('projection.first');
    await t.test(
      'one joined detail statement equals the previous nested DTO for staff profile, email and nullable relations',
      async () => {
        const quota = await client.subscriptionQuota.findFirstOrThrow({
          where: { subscriptionId: first.sub.id, serviceTypeId: gym.id },
        });
        for (const mode of ['profile', 'email', 'null']) {
          const row = await client.checkin.create({
            data: {
              memberId: first.member.id,
              subscriptionId: mode === 'profile' ? first.sub.id : null,
              quotaId: mode === 'profile' ? quota.id : null,
              status: mode === 'profile' ? 'ACCEPTED' : 'REJECTED',
              rejectionReason: mode === 'profile' ? null : 'QA rejection',
              recordedBy:
                mode === 'profile'
                  ? actor.id
                  : mode === 'email'
                    ? plainActor.id
                    : null,
              verificationSource: 'MANUAL',
              requestId: 'projection_' + randomUUID(),
              gateIdentifier: 'qa-desk',
            },
          });
          await client.$transaction(async (tx) => {
            const original = await tx.checkin.findUniqueOrThrow({
              where: { id: row.id },
              include: detailInclude,
            });
            let reads = 0,
              nested = 0;
            const proxy = new Proxy(tx, {
              get(target, key) {
                const value = Reflect.get(target, key);
                if (key === '$queryRaw')
                  return (...args) => {
                    reads++;
                    return value.apply(target, args);
                  };
                if (key === 'checkin')
                  return new Proxy(value, {
                    get(delegate, name) {
                      const fn = delegate[name];
                      if (name === 'findUniqueOrThrow')
                        return (...args) => {
                          nested++;
                          return fn.apply(delegate, args);
                        };
                      return typeof fn === 'function' ? fn.bind(delegate) : fn;
                    },
                  });
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
            const result = await svc.findCheckinDetailInTx(proxy, row.id);
            assert.deepEqual(
              json(result),
              json(svc.mapCheckinDetail(original)),
            );
            assert.equal(reads, 1);
            assert.equal(nested, 0);
          });
        }
        await assert.rejects(
          client.$transaction((tx) =>
            svc.findCheckinDetailInTx(tx, randomUUID()),
          ),
          (e) => e.code === 'P2025',
        );
      },
    );
    await t.test(
      'locked subscription snapshot preserves dates/status/payment and does not turn missing Gym quota into access',
      async () => {
        for (const [status, paymentStatus] of [
          ['ACTIVE', 'PAID'],
          ['UPCOMING', 'PAID'],
          ['SUSPENDED', 'PENDING'],
          ['CANCELLED', 'PENDING'],
        ]) {
          await client.subscription.update({
            where: { id: first.sub.id },
            data: { status, paymentStatus },
          });
          await client.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM subscriptions WHERE id=${first.sub.id}::uuid FOR UPDATE`;
            const old = await tx.subscription.findUniqueOrThrow({
              where: { id: first.sub.id },
              include: {
                quotas: { include: { serviceType: true } },
                plan: true,
              },
            });
            const actual = await svc.readGymAccessSubscriptionInTx(
              tx,
              first.sub.id,
              new Date(),
            );
            assert.deepEqual(
              json(actual),
              json({
                id: old.id,
                status: old.status,
                paymentStatus: old.paymentStatus,
                startDate: old.startDate,
                endDate: old.endDate,
                gymQuotaId:
                  old.quotas.find((q) => q.serviceType.code === 'GYM_ACCESS')
                    ?.id ?? null,
                hasActiveFreeze: false,
              }),
            );
          });
        }
        const noGym = await fixture('projection.classonly', false);
        const before = await client.subscriptionQuota.findMany({
          where: { subscriptionId: noGym.sub.id },
        });
        const record = await svc.recordCheckin(
          {
            memberId: noGym.member.id,
            idempotencyKey: 'no-gym-' + randomUUID(),
          },
          actor.id,
        );
        assert.equal(record.status, 'REJECTED');
        assert.match(record.rejectionReason, /không có quyền/);
        assert.equal(record.subscriptionId, noGym.sub.id);
        assert.deepEqual(
          json(
            await client.subscriptionQuota.findMany({
              where: { subscriptionId: noGym.sub.id },
            }),
          ),
          json(before),
        );
      },
    );
    await t.test(
      'camera member snapshot matches live boolean account state and photo version',
      async () => {
        for (const isActive of [true, false]) {
          await client.user.update({
            where: { id: first.member.userId },
            data: { isActive },
          });
          const row = await svc.readCameraCheckinContextInTx(
            client,
            first.member.id,
            null,
            new Date(),
          );
          assert.deepEqual(
            json({
              id: row.id,
              facePhotoVersion: row.facePhotoVersion,
              user: row.user,
            }),
            {
              id: first.member.id,
              facePhotoVersion: first.member.facePhotoVersion,
              user: { isActive },
            },
          );
        }
        assert.equal(
          await svc.readCameraCheckinContextInTx(
            client,
            randomUUID(),
            null,
            new Date(),
          ),
          null,
        );
      },
    );
    await t.test(
      'payment change after candidate selection is re-read under subscription lock and denies admission',
      async () => {
        const item = await fixture('projection.race');
        const reached = deferred(),
          release = deferred();
        let held = false;
        const proxied = {
          client: new Proxy(client, {
            get(target, key) {
              const value = Reflect.get(target, key);
              if (key !== '$transaction')
                return typeof value === 'function' ? value.bind(target) : value;
              return (work, options) =>
                target.$transaction(
                  (tx) =>
                    work(
                      new Proxy(tx, {
                        get(inner, name) {
                          const fn = Reflect.get(inner, name);
                          if (name !== '$queryRaw')
                            return typeof fn === 'function'
                              ? fn.bind(inner)
                              : fn;
                          return async (...args) => {
                            const text = Array.isArray(args[0])
                              ? args[0].join('?')
                              : String(args[0]?.sql ?? '');
                            if (
                              !held &&
                              /SELECT id FROM subscriptions WHERE id/.test(text)
                            ) {
                              held = true;
                              reached.resolve();
                              await release.promise;
                            }
                            return fn.apply(inner, args);
                          };
                        },
                      }),
                    ),
                  options,
                );
            },
          }),
        };
        const guarded = new CheckinsService(proxied);
        const pending = guarded.recordCheckin(
          {
            memberId: item.member.id,
            idempotencyKey: 'projection-race-' + randomUUID(),
          },
          actor.id,
        );
        void pending.catch(() => undefined);
        let timer;
        try {
          await Promise.race([
            reached.promise,
            new Promise(
              (_, reject) =>
                (timer = setTimeout(
                  () => reject(Error('Lock boundary not reached')),
                  5000,
                )),
            ),
          ]);
          clearTimeout(timer);
          await client.subscription.update({
            where: { id: item.sub.id },
            data: { paymentStatus: 'PENDING' },
          });
          release.resolve();
          const record = await pending;
          assert.equal(record.status, 'REJECTED');
          assert.match(record.rejectionReason, /chưa thanh toán/);
          assert.equal(
            await client.checkin.count({
              where: { memberId: item.member.id, status: 'ACCEPTED' },
            }),
            0,
          );
        } finally {
          clearTimeout(timer);
          release.resolve();
          await pending.catch(() => undefined);
        }
      },
    );
  },
);
