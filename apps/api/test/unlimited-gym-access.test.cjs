const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Logger } = require('@nestjs/common');
const { createPrismaClient } = require('@gym/database');
const {
  GYM_ACCESS_ENTITLEMENT,
  resolveServiceAllocation,
} = require('@gym/contracts');
const { localPostgres } = require('./local-postgres.cjs');
const {
  MembershipPlansService,
} = require('../dist/modules/membership-plans/membership-plans.service');
const {
  SubscriptionsService,
} = require('../dist/modules/subscriptions/subscriptions.service');
const {
  CheckinsService,
} = require('../dist/modules/checkins/checkins.service');

test(
  'Unlimited Gym policy: catalog, purchase/renewal, legacy admission and non-destructive migration',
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
    const db = { client };
    const plans = new MembershipPlansService(db);
    const subscriptions = new SubscriptionsService(db);
    const checkins = new CheckinsService(db);
    const gym = await client.serviceType.create({
      data: { code: 'GYM_ACCESS', name: 'Gym' },
    });
    const cls = await client.serviceType.create({
      data: { code: 'CLASS', name: 'Classes' },
    });
    const actor = await client.user.create({
      data: {
        email: 'gym.qa@example.invalid',
        passwordHash: 'local-test-only',
      },
    });
    const member = await client.memberProfile.create({
      data: {
        fullName: 'Gym Policy QA',
        user: {
          create: {
            email: 'gym.member@example.invalid',
            passwordHash: 'local-test-only',
          },
        },
      },
    });
    let plan;
    let purchased;
    await t.test(
      'Legacy finite catalog input becomes unlimited while CLASS remains finite',
      async () => {
        assert.equal(resolveServiceAllocation('GYM_ACCESS', 5), null);
        assert.equal(resolveServiceAllocation('CLASS', 8), 8);
        assert.equal(GYM_ACCESS_ENTITLEMENT.limitType, 'UNLIMITED');
        plan = await plans.create({
          name: 'Policy QA',
          durationDays: 7,
          price: 100,
          entitlements: [
            { service: 'GYM_ACCESS', limitType: 'COUNT', limitValue: 5 },
            { service: 'CLASS', limitType: 'COUNT', limitValue: 8 },
          ],
        });
        assert.equal(
          plan.entitlements.find((e) => e.service === 'GYM_ACCESS').limitType,
          'UNLIMITED',
        );
        assert.equal(
          plan.entitlements.find((e) => e.service === 'CLASS').limitValue,
          8,
        );
        const rows = await client.planEntitlement.findMany({
          where: { planId: plan.id },
          include: { serviceType: true },
        });
        assert.equal(
          rows.find((e) => e.serviceType.code === 'GYM_ACCESS').allocated,
          null,
        );
      },
    );
    await t.test(
      'Purchase and renewal normalize a legacy Gym catalog without changing Class snapshots',
      async () => {
        await client.planEntitlement.updateMany({
          where: { planId: plan.id, serviceTypeId: gym.id },
          data: { allocated: 2 },
        });
        purchased = await subscriptions.create(
          {
            memberId: member.id,
            planId: plan.id,
            paymentStatus: 'PAID',
            idempotencyKey: randomUUID(),
          },
          actor.id,
        );
        assert.equal(
          purchased.quotas.find((q) => q.service === 'GYM_ACCESS').allocated,
          null,
        );
        assert.equal(
          purchased.quotas.find((q) => q.service === 'CLASS').allocated,
          8,
        );
        const renewed = await subscriptions.renew(
          purchased.id,
          {
            planId: plan.id,
            paymentStatus: 'PAID',
            idempotencyKey: randomUUID(),
          },
          actor.id,
        );
        assert.equal(
          renewed.quotas.find((q) => q.service === 'GYM_ACCESS').allocated,
          null,
        );
        assert.equal(
          renewed.quotas.find((q) => q.service === 'CLASS').allocated,
          8,
        );
      },
    );
    await t.test(
      'Legacy exhausted Gym counters do not block entry or create a debit ledger',
      async () => {
        const gymQuota = purchased.quotas.find(
          (q) => q.service === 'GYM_ACCESS',
        );
        await client.subscriptionQuota.update({
          where: { id: gymQuota.id },
          data: { allocated: 2, used: 2 },
        });
        const result = await checkins.recordCheckin(
          { memberId: member.id, idempotencyKey: randomUUID() },
          actor.id,
        );
        assert.equal(result.status, 'ACCEPTED');
        assert.equal(
          (
            await client.subscriptionQuota.findUnique({
              where: { id: gymQuota.id },
            })
          ).used,
          2,
        );
        assert.equal(
          await client.quotaTransaction.count({
            where: { quotaId: gymQuota.id },
          }),
          0,
        );
      },
    );
    await t.test(
      'Forward migration changes only Gym allocation, retaining counters, prices, payments, visits, Class and ledger history',
      async () => {
        const gymQuota = purchased.quotas.find(
          (q) => q.service === 'GYM_ACCESS',
        );
        const classQuota = purchased.quotas.find((q) => q.service === 'CLASS');
        await client.subscriptionQuota.update({
          where: { id: classQuota.id },
          data: { used: 3, reserved: 1 },
        });
        await client.quotaTransaction.create({
          data: {
            quotaId: classQuota.id,
            subscriptionId: purchased.id,
            type: 'USE',
            usedDelta: 3,
            idempotencyKey: randomUUID(),
            createdBy: actor.id,
            reason: 'Historical class usage',
          },
        });
        const before = {
          classQuota: await client.subscriptionQuota.findUnique({
            where: { id: classQuota.id },
          }),
          payments: await client.paymentRecord.findMany(),
          visits: await client.checkin.findMany(),
          ledger: await client.quotaTransaction.findMany(),
          prices: (await client.subscription.findMany()).map((s) => [
            s.id,
            s.agreedPrice.toString(),
          ]),
        };
        const sql = fs.readFileSync(
          path.join(
            __dirname,
            '../../../packages/database/prisma/migrations/20261129000000_unlimited_gym_access/migration.sql',
          ),
          'utf8',
        );
        const statements = sql
          .replace(/--[^\n]*/g, '')
          .split(';')
          .map((x) => x.trim())
          .filter((x) => x && !['BEGIN', 'COMMIT'].includes(x));
        for (let attempt = 0; attempt < 2; attempt += 1)
          await client.$transaction(async (tx) => {
            for (const statement of statements)
              await tx.$executeRawUnsafe(statement);
          });
        const after = {
          classQuota: await client.subscriptionQuota.findUnique({
            where: { id: classQuota.id },
          }),
          payments: await client.paymentRecord.findMany(),
          visits: await client.checkin.findMany(),
          ledger: await client.quotaTransaction.findMany(),
          prices: (await client.subscription.findMany()).map((s) => [
            s.id,
            s.agreedPrice.toString(),
          ]),
        };
        assert.deepEqual(after, before);
        const gymAfter = await client.subscriptionQuota.findUnique({
          where: { id: gymQuota.id },
        });
        assert.equal(gymAfter.allocated, null);
        assert.equal(gymAfter.used, 2);
        assert.equal(
          (
            await client.planEntitlement.findFirst({
              where: { planId: plan.id, serviceTypeId: gym.id },
            })
          ).allocated,
          null,
        );
        assert.equal(
          (
            await client.planEntitlement.findFirst({
              where: { planId: plan.id, serviceTypeId: cls.id },
            })
          ).allocated,
          8,
        );
      },
    );
  },
);
