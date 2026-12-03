const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const { ReportsService } = require('../dist/modules/reports/reports.service');
const {
  reportPeriod,
  vietnamDate,
} = require('../dist/modules/reports/report-period');
const { Workbook } = require('exceljs');
test('B3/B4 lookup identity, Vietnam cash flow, popularity and export', async (t) => {
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');
  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());
  const db = app.get(DatabaseService).client;
  const reports = app.get(ReportsService);
  const base = await app.getUrl();
  const login = async (email, password) => {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(res.status, 200);
    return (await res.json()).tokens.accessToken;
  };
  const admin = await login('admin@gym.com', 'Admin@123456'),
    staff = await login('staff@gym.com', 'Staff@123456');
  const request = (url, token = admin) =>
    fetch(base + '/api/' + url, {
      headers: { Authorization: 'Bearer ' + token },
    });
  const tag = randomUUID();
  const member = await db.memberProfile.create({
    data: {
      fullName: 'Đặng Nguyễn Minh ' + tag,
      phone: '+84 913 246 879',
      isTestData: true,
      user: {
        create: {
          email: tag + '@example.invalid',
          passwordHash: 'unusable-fixture',
        },
      },
    },
  });
  await t.test(
    'accent-free tokens, +84 phone, generated updates, bounded minimal payload and RBAC',
    async () => {
      for (const search of [
        'dang',
        'Đặng',
        'nguyen minh',
        '0913 246 879',
        '+84 913246879',
      ]) {
        const res = await request(
          'members/lookup?search=' + encodeURIComponent(search),
          staff,
        );
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.ok(body.data.length <= 15);
        const row = body.data.find((item) => item.id === member.id);
        assert.ok(row, search);
        assert.deepEqual(Object.keys(row).sort(), ['fullName', 'id', 'phone']);
      }
      await db.memberProfile.update({
        where: { id: member.id },
        data: { fullName: 'Đỗ Linh ' + tag, phone: '0901234987' },
      });
      const updated = await request(
        'members/lookup?search=' + encodeURIComponent('do linh'),
      );
      assert.ok(
        (await updated.json()).data.some((row) => row.id === member.id),
      );
      const invalid = await request(
        'members/lookup?search=' + encodeURIComponent('x'.repeat(101)),
      );
      assert.equal(invalid.status, 400);
      const wild = await request(
        'members/lookup?search=' + encodeURIComponent('%_'),
      );
      assert.equal(wild.status, 200);
      assert.equal((await wild.json()).data.length, 0);
      assert.equal(
        (await fetch(base + '/api/members/lookup?search=dang')).status,
        401,
      );
    },
  );
  await t.test(
    'valid calendar dates and half-open Vietnamese midnight boundaries',
    () => {
      const period = reportPeriod('2028-02-29', '2028-02-29');
      assert.equal(period.from.toISOString(), '2028-02-28T17:00:00.000Z');
      assert.equal(period.to.toISOString(), '2028-02-29T17:00:00.000Z');
      assert.throws(() => reportPeriod('2027-02-29', '2027-03-01'));
      assert.throws(() => reportPeriod('2027-04-01', '2027-03-01'));
      assert.throws(() => reportPeriod('2027-01-01', '2028-01-02'));
      assert.equal(vietnamDate(new Date('2027-01-31T17:00:00Z')), '2027-02-01');
    },
  );
  const plan = await db.membershipPlan.create({
    data: { name: '=SUM(1,2) ' + tag, durationDays: 30, price: 300 },
  });
  const subscription = await db.subscription.create({
    data: {
      memberId: member.id,
      planId: plan.id,
      startDate: new Date('2027-01-01'),
      endDate: new Date('2027-04-01'),
      status: 'CANCELLED',
      paymentStatus: 'REFUNDED',
      agreedPrice: 300,
    },
  });
  const payment = await db.paymentRecord.create({
    data: {
      subscriptionId: subscription.id,
      amount: 300,
      status: 'REFUNDED',
      method: 'CASH',
      confirmedAt: new Date('2027-01-31T16:59:59.999Z'),
    },
  });
  await db.auditLog.create({
    data: {
      action: 'REFUND_PAYMENT',
      entityType: 'PAYMENT_RECORD',
      entityId: payment.id,
      metadata: {
        refundedAt: '2027-01-31T17:00:00.000Z',
        receiptAmount: 300,
        amount: 300,
      },
    },
  });
  await t.test(
    'refund in a later period preserves gross receipt and can make net negative; XLSX matches API',
    async () => {
      const january = await reports.getRevenueReport({
        from: '2027-01-31',
        to: '2027-01-31',
        groupBy: 'DAY',
      });
      const february = await reports.getRevenueReport({
        from: '2027-02-01',
        to: '2027-02-01',
        groupBy: 'DAY',
      });
      assert.equal(january.totalRevenue, 300);
      assert.equal(january.refundedAmount, 0);
      assert.equal(january.netRevenue, 300);
      assert.equal(february.totalRevenue, 0);
      assert.equal(february.refundedAmount, 300);
      assert.equal(february.netRevenue, -300);
      assert.equal(february.items[0].timeBucket, '2027-02-01');
      assert.equal(february.items[0].netRevenue, -300);
      const response = await request(
        'reports/export?from=2027-02-01&to=2027-02-01',
      );
      assert.equal(response.status, 200);
      assert.match(response.headers.get('Content-Type'), /spreadsheetml/);
      const book = new Workbook();
      await book.xlsx.load(Buffer.from(await response.arrayBuffer()));
      assert.equal(book.worksheets.length, 4);
      assert.equal(book.getWorksheet('Tổng hợp').getCell('B6').value, -300);
      assert.equal(book.getWorksheet('Doanh thu').getCell('D4').value, -300);
      const staffExport = await request(
        'reports/export?from=2027-02-01&to=2027-02-01',
        staff,
      );
      assert.equal(staffExport.status, 403);
      assert.equal(
        (await request('reports/revenue?from=2027-02-31&to=2027-03-01')).status,
        400,
      );
    },
  );
  await t.test(
    'unique paid subscriptions determine popularity, not receipt count/order; ties/test/refund excluded',
    async () => {
      const regular = await db.memberProfile.create({
        data: {
          fullName: 'Popularity ' + tag,
          user: {
            create: {
              email: 'popular-' + tag + '@example.invalid',
              passwordHash: 'unusable-fixture',
            },
          },
        },
      });
      await db.memberProfile.updateMany({
        where: { id: { not: regular.id } },
        data: { isTestData: true },
      });
      const other = await db.membershipPlan.create({
        data: { name: 'Other ' + tag, durationDays: 30, price: 300 },
      });
      const buy = async (planId, memberId = regular.id) => {
        const sub = await db.subscription.create({
          data: {
            memberId,
            planId,
            startDate: new Date(),
            endDate: new Date(Date.now() + 30 * 86400000),
            status: 'ACTIVE',
            paymentStatus: 'PAID',
            agreedPrice: 300,
          },
        });
        await db.paymentRecord.createMany({
          data: [
            {
              subscriptionId: sub.id,
              amount: 100,
              status: 'PAID',
              method: 'CASH',
              confirmedAt: new Date(),
            },
            {
              subscriptionId: sub.id,
              amount: 200,
              status: 'PAID',
              method: 'CASH',
              confirmedAt: new Date(),
            },
          ],
        });
        return sub;
      };
      for (let i = 0; i < 6; i++) await buy(plan.id);
      for (let i = 0; i < 5; i++) await buy(other.id);
      const getPlans = async () => {
        const response = await request('membership-plans/public');
        assert.equal(response.status, 200);
        return response.json();
      };
      let rows = await getPlans();
      assert.equal(
        rows.find((row) => row.id === plan.id).paidRegistrations90Days,
        6,
      );
      assert.equal(rows.find((row) => row.id === plan.id).isPopular, true);
      await buy(other.id);
      rows = await getPlans();
      assert.equal(rows.filter((row) => row.isPopular).length, 0);
      await buy(plan.id, member.id);
      rows = await getPlans();
      assert.equal(rows.filter((row) => row.isPopular).length, 0);
    },
  );
});
