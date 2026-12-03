require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createPrismaClient } = require('@gym/database');
const { Logger } = require('@nestjs/common');
const {
  ClassBookingsService,
} = require('../dist/modules/class-bookings/class-bookings.service');
const { localPostgres } = require('./local-postgres.cjs');

test(
  'class booking tolerates remote latency and rolls back deadline failures atomically',
  { timeout: 180000 },
  async (t) => {
    Logger.overrideLogger(false);
    const cluster = await localPostgres();
    const client = createPrismaClient(cluster.url);
    t.after(async () => {
      await client.$disconnect();
      await cluster.stop();
    });
    const trainerUser = await client.user.create({
      data: {
        email: randomUUID() + '@example.test',
        passwordHash: 'test-only',
      },
    });
    const trainer = await client.employeeProfile.create({
      data: {
        userId: trainerUser.id,
        fullName: 'Instructor',
        canTeachClasses: true,
      },
    });
    const subject = await client.gymClass.create({
      data: { name: 'Latency test class' },
    });
    await client.employeeClassQualification.create({
      data: { employeeId: trainer.id, classId: subject.id },
    });
    const startsAt = new Date(Date.now() + 86400000);
    const schedule = await client.classSchedule.create({
      data: {
        classId: subject.id,
        trainerId: trainer.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3600000),
        capacity: 12,
      },
    });
    const serviceType = await client.serviceType.create({
      data: { code: 'CLASS', name: 'Class' },
    });
    const plan = await client.membershipPlan.create({
      data: { name: 'Test', durationDays: 30, price: 590000 },
    });
    async function member() {
      const user = await client.user.create({
        data: {
          email: randomUUID() + '@example.test',
          passwordHash: 'test-only',
        },
      });
      const profile = await client.memberProfile.create({
        data: { userId: user.id, fullName: 'Test Member' },
      });
      const subscription = await client.subscription.create({
        data: {
          memberId: profile.id,
          planId: plan.id,
          startDate: new Date(Date.now() - 86400000),
          endDate: new Date(Date.now() + 30 * 86400000),
          status: 'ACTIVE',
          paymentStatus: 'PAID',
          agreedPrice: 590000,
          quotas: { create: { serviceTypeId: serviceType.id, allocated: 8 } },
        },
        include: { quotas: true },
      });
      return {
        user: { id: user.id, roles: ['MEMBER'] },
        profile,
        subscription,
        quota: subscription.quotas[0],
      };
    }
    function delayedClient(seconds, timeout, afterWork = false) {
      return new Proxy(client, {
        get(target, key) {
          if (key === '$transaction')
            return (work, options) =>
              client.$transaction(
                async (tx) => {
                  const result = afterWork ? await work(tx) : undefined;
                  await tx.$queryRaw`SELECT 1 AS waited FROM pg_sleep(${seconds})`;
                  return afterWork ? result : work(tx);
                },
                { ...options, ...(timeout ? { timeout } : {}) },
              );
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    await t.test(
      'a booking delayed beyond five seconds commits its seat, quota, event and audit exactly once',
      async () => {
        const f = await member();
        const slow = new ClassBookingsService({ client: delayedClient(6) });
        const result = await slow.createBooking(
          { scheduleId: schedule.id },
          f.user,
        );
        assert.equal(result.status, 'BOOKED');
        assert.equal(
          (
            await client.subscriptionQuota.findUnique({
              where: { id: f.quota.id },
            })
          ).reserved,
          1,
        );
        assert.equal(
          await client.classBooking.count({
            where: { memberId: f.profile.id },
          }),
          1,
        );
        assert.equal(
          await client.classBookingEvent.count({
            where: { bookingId: result.id },
          }),
          1,
        );
        assert.equal(
          await client.auditLog.count({ where: { entityId: result.id } }),
          1,
        );
        await assert.rejects(
          new ClassBookingsService({ client }).createBooking(
            { scheduleId: schedule.id },
            f.user,
          ),
          (e) => e.getStatus() === 409,
        );
        assert.equal(
          (
            await client.subscriptionQuota.findUnique({
              where: { id: f.quota.id },
            })
          ).reserved,
          1,
        );
      },
    );
    await t.test(
      'a genuine transaction deadline returns 503 and creates no booking, quota debit, event or audit',
      async () => {
        const f = await member(),
          auditBefore = await client.auditLog.count();
        const timedOut = new ClassBookingsService({
          client: delayedClient(1, 500, true),
        });
        await assert.rejects(
          timedOut.createBooking({ scheduleId: schedule.id }, f.user),
          (e) =>
            e.getStatus() === 503 &&
            /Kết nối dữ liệu đang chậm/.test(e.message),
        );
        assert.equal(
          await client.classBooking.count({
            where: { memberId: f.profile.id },
          }),
          0,
        );
        assert.equal(
          await client.classBookingEvent.count({
            where: { memberId: f.profile.id },
          }),
          0,
        );
        assert.equal(
          await client.quotaTransaction.count({
            where: { quotaId: f.quota.id },
          }),
          0,
        );
        assert.equal(await client.auditLog.count(), auditBefore);
        const quota = await client.subscriptionQuota.findUnique({
          where: { id: f.quota.id },
        });
        assert.equal(quota.reserved, 0);
        assert.equal(quota.used, 0);
      },
    );
  },
);
