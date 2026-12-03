const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { URLSearchParams } = require('node:url');
require('reflect-metadata');

const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/app.module');
const { setupApp } = require('../dist/config/setup-app');
const { DatabaseService } = require('../dist/modules/database/database.module');
const { MembersService } = require('../dist/modules/members/members.service');
const {
  ClassSchedulesService,
} = require('../dist/modules/class-schedules/class-schedules.service');
const {
  ClassBookingsService,
} = require('../dist/modules/class-bookings/class-bookings.service');
const { JobsService } = require('../dist/modules/jobs/jobs.service');

test('B2 Audit Governance, Class Cancellation/History, Notifications & Desk Walk-In', async (t) => {
  assert.equal(new URL(process.env.DATABASE_URL).hostname, '127.0.0.1');

  const app = await NestFactory.create(AppModule, {
    logger: false,
    abortOnError: false,
  });
  setupApp(app);
  await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const db = app.get(DatabaseService).client;
  const membersService = app.get(MembersService);
  const schedulesService = app.get(ClassSchedulesService);
  const bookingsService = app.get(ClassBookingsService);
  const jobsService = app.get(JobsService);
  const base = await app.getUrl();

  const request = (path, { method = 'GET', token, body, headers } = {}) =>
    fetch(`${base}/api/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const login = async (email, password) => {
    const res = await request('auth/login', {
      method: 'POST',
      body: { email, password },
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    return payload.tokens.accessToken;
  };

  const adminToken = await login('admin@gym.com', 'Admin@123456');
  const staffToken = await login('staff@gym.com', 'Staff@123456');

  const adminMeRes = await request('auth/me', { token: adminToken });
  assert.equal(adminMeRes.status, 200);
  const adminUser = await adminMeRes.json();

  const staffMeRes = await request('auth/me', { token: staffToken });
  assert.equal(staffMeRes.status, 200);
  const staffUser = await staffMeRes.json();

  let phoneSeq = 1000000;
  const nextPhone = (prefix = '091') => `${prefix}${phoneSeq++}`;

  const createMemberWithAccount = async (label) => {
    const email = `b2.${label}.${randomUUID()}@gym.local`;
    const password = 'MemberPassword@123';
    const res = await request('members', {
      method: 'POST',
      token: staffToken,
      body: {
        email,
        password,
        fullName: `HV ${label}`,
        phone: nextPhone('093'),
      },
    });
    assert.equal(res.status, 201);
    const profile = await res.json();
    const token = await login(email, password);
    return { profile, token, email };
  };

  // Setup subjects
  const uniqueTag = randomUUID().slice(0, 8);
  const classARes = await request('classes', {
    method: 'POST',
    token: adminToken,
    body: {
      name: `B2 Boxing ${uniqueTag}`,
      description: 'Lớp Boxing cường độ cao',
    },
  });
  assert.equal(classARes.status, 201);
  const gymClassA = await classARes.json();

  const classBRes = await request('classes', {
    method: 'POST',
    token: adminToken,
    body: {
      name: `B2 Pilates ${uniqueTag}`,
      description: 'Lớp Pilates cơ bản',
    },
  });
  assert.equal(classBRes.status, 201);
  const gymClassB = await classBRes.json();

  // Setup Staff 2 and Trainers A & B
  const staff2Email = `b2.staff2.${randomUUID()}@gym.local`;
  const staff2CreateRes = await request('employees', {
    method: 'POST',
    token: adminToken,
    body: {
      email: staff2Email,
      password: 'StaffPassword@123',
      fullName: `Lễ tân Quầy 2 ${uniqueTag}`,
      role: 'STAFF',
      phone: nextPhone('094'),
    },
  });
  assert.equal(staff2CreateRes.status, 201);
  const staff2Profile = await staff2CreateRes.json();
  const staff2Token = await login(staff2Email, 'StaffPassword@123');

  const coachAEmail = `b2.coacha.${randomUUID()}@gym.local`;
  const coachACreateRes = await request('employees', {
    method: 'POST',
    token: adminToken,
    body: {
      email: coachAEmail,
      password: 'CoachPassword@123',
      fullName: `HLV Minh ${uniqueTag}`,
      role: 'TRAINER',
      phone: nextPhone('095'),
      canTeachClasses: true,
      canCoachPt: false,
      classIds: [gymClassA.id],
    },
  });
  assert.equal(coachACreateRes.status, 201);
  const coachA = await coachACreateRes.json();
  const coachAToken = await login(coachAEmail, 'CoachPassword@123');

  const coachBEmail = `b2.coachb.${randomUUID()}@gym.local`;
  const coachBCreateRes = await request('employees', {
    method: 'POST',
    token: adminToken,
    body: {
      email: coachBEmail,
      password: 'CoachPassword@123',
      fullName: `HLV Lan ${uniqueTag}`,
      role: 'TRAINER',
      phone: nextPhone('096'),
      canTeachClasses: true,
      canCoachPt: false,
      classIds: [gymClassB.id],
    },
  });
  assert.equal(coachBCreateRes.status, 201);
  const coachB = await coachBCreateRes.json();
  const coachBToken = await login(coachBEmail, 'CoachPassword@123');

  // Qualify coachB for gymClassA as well via PATCH so qualification audit is exercised
  const coachBPatchRes = await request(`employees/${coachB.id}`, {
    method: 'PATCH',
    token: adminToken,
    body: { classIds: [gymClassA.id, gymClassB.id] },
  });
  assert.equal(coachBPatchRes.status, 200);

  // Setup Plans (Finite CLASS=3, Unlimited CLASS, Gym-only)
  const finitePlanRes = await request('membership-plans', {
    method: 'POST',
    token: adminToken,
    body: {
      name: `B2 Class 3 Buổi ${uniqueTag}`,
      durationDays: 30,
      price: 500000,
      isActive: true,
      entitlements: [{ service: 'CLASS', limitType: 'COUNT', limitValue: 3 }],
    },
  });
  assert.equal(finitePlanRes.status, 201);
  const finiteClassPlan = await finitePlanRes.json();

  const unlimitedPlanRes = await request('membership-plans', {
    method: 'POST',
    token: adminToken,
    body: {
      name: `B2 Class Không Giới Hạn ${uniqueTag}`,
      durationDays: 30,
      price: 1200000,
      isActive: true,
      entitlements: [{ service: 'CLASS', limitType: 'UNLIMITED' }],
    },
  });
  assert.equal(unlimitedPlanRes.status, 201);
  const unlimitedClassPlan = await unlimitedPlanRes.json();

  const gymOnlyPlanRes = await request('membership-plans', {
    method: 'POST',
    token: adminToken,
    body: {
      name: `B2 Chỉ Tập Gym ${uniqueTag}`,
      durationDays: 30,
      price: 400000,
      isActive: true,
      entitlements: [{ service: 'GYM_ACCESS', limitType: 'UNLIMITED' }],
    },
  });
  assert.equal(gymOnlyPlanRes.status, 201);
  const gymOnlyPlan = await gymOnlyPlanRes.json();

  const subscribeMember = async (
    memberId,
    planId,
    paymentStatus = 'PAID',
    extra = {},
  ) => {
    const res = await request('subscriptions', {
      method: 'POST',
      token: staffToken,
      body: {
        memberId,
        planId,
        paymentStatus,
        paymentMethod: 'CASH',
        ...extra,
      },
    });
    assert.equal(res.status, 201, await res.clone().text());
    const result = await res.json();
    await db.subscription.update({
      where: { id: result.id },
      data: { startDate: new Date(Date.now() - 86400000) },
    });
    return result;
  };

  // Core test members
  const memberFinite = await createMemberWithAccount(`Finite-${uniqueTag}`);
  const memberUnlimited = await createMemberWithAccount(
    `Unlimited-${uniqueTag}`,
  );
  const memberAttended = await createMemberWithAccount(`Attended-${uniqueTag}`);
  const memberUnrelated = await createMemberWithAccount(
    `Unrelated-${uniqueTag}`,
  );

  const subFinite = await subscribeMember(
    memberFinite.profile.id,
    finiteClassPlan.id,
  );
  await subscribeMember(memberUnlimited.profile.id, unlimitedClassPlan.id);
  const subAttended = await subscribeMember(
    memberAttended.profile.id,
    finiteClassPlan.id,
  );
  await subscribeMember(memberUnrelated.profile.id, finiteClassPlan.id);

  // =========================================================================
  // 1. B2-01: Audit Producers, Sanitization, Rollback & Server-Side Search
  // =========================================================================
  await t.test(
    'B2-01: Sensitive writes record real actorId & sanitized metadata, roll back on failure, and support Admin server-side search',
    async () => {
      // Member created without photo has CREATE_MEMBER audit with exact staffUser.id and NO_PHOTO
      const memberAudit = await db.auditLog.findFirst({
        where: {
          action: 'CREATE_MEMBER',
          entityType: 'MemberProfile',
          entityId: memberFinite.profile.id,
        },
      });
      assert.ok(memberAudit);
      assert.equal(memberAudit.actorId, staffUser.id);
      assert.equal(memberAudit.metadata.registrationMode, 'NO_PHOTO');
      const serializedMemberMeta = JSON.stringify(memberAudit.metadata);
      assert.doesNotMatch(
        serializedMemberMeta,
        /password|token|MemberPassword|data:image/i,
      );

      // Staff & Trainer creation and qualification update audits have exact adminUser.id
      const staffCreateAudit = await db.auditLog.findFirst({
        where: {
          action: 'CREATE_EMPLOYEE',
          entityType: 'EmployeeProfile',
          entityId: staff2Profile.id,
        },
      });
      assert.ok(staffCreateAudit);
      assert.equal(staffCreateAudit.actorId, adminUser.id);
      assert.doesNotMatch(
        JSON.stringify(staffCreateAudit.metadata),
        /password|StaffPassword|\$2[aby]\$/i,
      );

      const coachQualAudit = await db.auditLog.findFirst({
        where: {
          action: 'UPDATE_EMPLOYEE_QUALIFICATIONS',
          entityType: 'EmployeeProfile',
          entityId: coachB.id,
        },
      });
      assert.ok(coachQualAudit);
      assert.equal(coachQualAudit.actorId, adminUser.id);

      const classCreateAudit = await db.auditLog.findFirst({
        where: {
          action: 'CREATE_GYM_CLASS',
          entityType: 'GymClass',
          entityId: gymClassA.id,
        },
      });
      assert.ok(classCreateAudit);
      assert.equal(classCreateAudit.actorId, adminUser.id);

      // Mid-transaction failure during member creation rolls back User, MemberProfile, and AuditLog
      const rollbackEmail = `b2.rollback.${randomUUID()}@gym.local`;
      const rollbackIdemKey = randomUUID();
      const expectedOpKey = `create-member:${staffUser.id}:${rollbackIdemKey}`;
      await assert.rejects(
        () =>
          membersService.create(
            {
              email: rollbackEmail,
              password: 'RollbackPassword@123',
              fullName: 'HV Rollback Atomic',
              phone: nextPhone('097'),
              idempotencyKey: rollbackIdemKey,
            },
            staffUser.id,
            { id: staffUser.id, roles: ['STAFF'] },
            {
              beforeCommitHook: async (tx) => {
                assert.equal(
                  await tx.auditLog.count({
                    where: { operationKey: expectedOpKey },
                  }),
                  1,
                );
                throw new Error('Simulated mid-transaction failure');
              },
            },
          ),
        /Simulated mid-transaction failure/,
      );
      assert.equal(await db.user.count({ where: { email: rollbackEmail } }), 0);
      assert.equal(
        await db.auditLog.count({
          where: { operationKey: expectedOpKey },
        }),
        0,
      );

      // RBAC: non-Admin roles cannot access /api/audit-logs
      for (const forbiddenToken of [
        staffToken,
        coachAToken,
        memberFinite.token,
      ]) {
        const res = await request('audit-logs', { token: forbiddenToken });
        assert.equal(res.status, 403);
      }

      // Admin server-side search finds earlier gymClassA record even with limit=2 (beyond page 1 without search)
      const searchByMetadata = await request(
        `audit-logs?${new URLSearchParams({
          search: gymClassA.name,
          limit: '2',
          page: '1',
        })}`,
        { token: adminToken },
      );
      assert.equal(searchByMetadata.status, 200);
      const searchBody = await searchByMetadata.json();
      assert.ok(searchBody.meta.total >= 1);
      assert.ok(searchBody.data.some((row) => row.entityId === gymClassA.id));

      // Vietnamese action label search works on server
      const searchByViLabel = await request(
        `audit-logs?${new URLSearchParams({
          search: 'Tạo bộ môn lớp nhóm',
          limit: '5',
        })}`,
        { token: adminToken },
      );
      assert.equal(searchByViLabel.status, 200);
      const viLabelBody = await searchByViLabel.json();
      assert.ok(
        viLabelBody.data.some((row) => row.action === 'CREATE_GYM_CLASS'),
      );

      // Vietnam day boundary filter (+07:00) includes today's records and excludes far-past range
      const vnToday = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Ho_Chi_Minh',
      }).format(new Date());
      const todayRes = await request(
        `audit-logs?${new URLSearchParams({
          from: vnToday,
          to: vnToday,
          search: gymClassA.name,
        })}`,
        { token: adminToken },
      );
      assert.equal(todayRes.status, 200);
      assert.ok((await todayRes.json()).meta.total >= 1);

      const pastRes = await request(
        `audit-logs?${new URLSearchParams({
          from: '2020-01-01',
          to: '2020-01-02',
          search: gymClassA.name,
        })}`,
        { token: adminToken },
      );
      assert.equal(pastRes.status, 200);
      assert.equal((await pastRes.json()).meta.total, 0);
    },
  );

  // Helper to schedule future non-overlapping classes
  let futureSlotOffsetHours = 48;
  const createFutureSchedule = async (trainerId = coachA.id, capacity = 5) => {
    const start = new Date(Date.now() + futureSlotOffsetHours * 60 * 60 * 1000);
    start.setMinutes(0, 0, 0);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    futureSlotOffsetHours += 3;

    const res = await request('class-schedules', {
      method: 'POST',
      token: staffToken,
      body: {
        classId: gymClassA.id,
        trainerId,
        startsAt: start.toISOString(),
        endsAt: end.toISOString(),
        capacity: Math.max(5, capacity),
      },
    });
    assert.equal(res.status, 201, await res.clone().text());
    const schedule = await res.json();
    if (capacity < 5)
      await db.classSchedule.update({
        where: { id: schedule.id },
        data: { capacity },
      });
    return { ...schedule, capacity };
  };

  // =========================================================================
  // 2. B2-02: Class Cancellation (0, 1, many), Rollback, Idempotency & Race
  // =========================================================================
  await t.test(
    'B2-02: Class cancellation handles 0/1/many bookings atomically, preserves truthful unlimited & completed semantics, replays operationKey, and serializes races',
    async () => {
      // --- Case A: 0 bookings ---
      const schedZero = await createFutureSchedule(coachA.id, 6);
      const schedCreateAudit = await db.auditLog.findFirst({
        where: {
          action: 'CREATE_CLASS_SCHEDULE',
          entityId: schedZero.id,
        },
      });
      assert.ok(schedCreateAudit);
      assert.equal(schedCreateAudit.actorId, staffUser.id);

      const cancelZeroRes = await request(
        `class-schedules/${schedZero.id}/cancel`,
        {
          method: 'POST',
          token: staffToken,
          body: {
            reason: 'Bảo trì hệ thống điều hòa',
            operationKey: randomUUID(),
          },
        },
      );
      assert.equal(cancelZeroRes.status, 200);
      const cancelledZero = await cancelZeroRes.json();
      assert.equal(cancelledZero.status, 'CANCELLED');
      assert.equal(cancelledZero.cancelReason, 'Bảo trì hệ thống điều hòa');
      assert.equal(cancelledZero.cancelledById, staffUser.id);
      assert.ok(cancelledZero.cancelledAt);

      assert.equal(
        await db.notification.count({
          where: {
            userId: memberUnrelated.profile.userId,
            eventKey: {
              startsWith: `class-schedule-cancelled:${schedZero.id}:`,
            },
          },
        }),
        0,
      );
      assert.equal(
        await db.notification.count({
          where: {
            userId: coachA.userId,
            eventKey: `class-schedule-cancelled:${schedZero.id}:trainer:${coachA.id}`,
          },
        }),
        1,
      );

      // --- Case B: 1 finite booking + idempotent retry ---
      const schedOne = await createFutureSchedule(coachA.id, 6);
      const bookOneRes = await request('class-bookings', {
        method: 'POST',
        token: memberFinite.token,
        body: { scheduleId: schedOne.id },
      });
      assert.equal(bookOneRes.status, 201);
      const bookingOne = await bookOneRes.json();

      const finiteQuotaId = subFinite.quotas.find(
        (q) => q.service === 'CLASS',
      ).id;
      assert.equal(
        (
          await db.subscriptionQuota.findUnique({
            where: { id: finiteQuotaId },
          })
        ).reserved,
        1,
      );

      const cancelOpOne = randomUUID();
      const cancelOneRes = await request(
        `class-schedules/${schedOne.id}/cancel`,
        {
          method: 'POST',
          token: adminToken,
          body: { reason: 'HLV nghỉ ốm đột xuất', operationKey: cancelOpOne },
        },
      );
      assert.equal(cancelOneRes.status, 200);

      const quotaAfterOne = await db.subscriptionQuota.findUnique({
        where: { id: finiteQuotaId },
      });
      assert.equal(quotaAfterOne.reserved, 0);
      assert.equal(quotaAfterOne.used, 0);

      // Retry with SAME operationKey -> 200 idempotent replay, zero extra quota/audit/notification
      const replayCancelRes = await request(
        `class-schedules/${schedOne.id}/cancel`,
        {
          method: 'POST',
          token: adminToken,
          body: { reason: 'HLV nghỉ ốm đột xuất', operationKey: cancelOpOne },
        },
      );
      assert.equal(replayCancelRes.status, 200);
      assert.equal(
        await db.quotaTransaction.count({
          where: {
            quotaId: finiteQuotaId,
            type: 'REFUND',
            referenceId: bookingOne.id,
          },
        }),
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: 'CANCEL_CLASS_SCHEDULE',
            entityId: schedOne.id,
          },
        }),
        1,
      );

      // Repeat WITHOUT operationKey -> 409 Conflict
      const nonKeyedRepeatRes = await request(
        `class-schedules/${schedOne.id}/cancel`,
        {
          method: 'POST',
          token: adminToken,
          body: { reason: 'Hủy lần 2 không key' },
        },
      );
      assert.equal(nonKeyedRepeatRes.status, 409);

      // --- Case C: Many bookings (finite + unlimited + completed) + mid-tx rollback ---
      const schedMany = await createFutureSchedule(coachA.id, 6);

      const bFiniteManyRes = await request('class-bookings', {
        method: 'POST',
        token: memberFinite.token,
        body: { scheduleId: schedMany.id },
      });
      assert.equal(bFiniteManyRes.status, 201);
      const bFiniteMany = await bFiniteManyRes.json();

      const bUnlimitedManyRes = await request('class-bookings', {
        method: 'POST',
        token: memberUnlimited.token,
        body: { scheduleId: schedMany.id },
      });
      assert.equal(bUnlimitedManyRes.status, 201);
      const bUnlimitedMany = await bUnlimitedManyRes.json();

      const bAttendedManyRes = await request('class-bookings', {
        method: 'POST',
        token: memberAttended.token,
        body: { scheduleId: schedMany.id },
      });
      assert.equal(bAttendedManyRes.status, 201);
      const bAttendedMany = await bAttendedManyRes.json();
      const attendedQuotaId = subAttended.quotas.find(
        (q) => q.service === 'CLASS',
      ).id;

      // Simulate an already-consumed COMPLETED booking so cancellation must NOT refund it
      await db.$transaction([
        db.classBooking.update({
          where: { id: bAttendedMany.id },
          data: {
            status: 'COMPLETED',
            attendance: 'PRESENT',
            attendedAt: new Date(),
          },
        }),
        db.subscriptionQuota.update({
          where: { id: attendedQuotaId },
          data: { reserved: 0, used: 1 },
        }),
      ]);

      // Mid-transaction failure rolls back schedule status, quota release, events, audit, and notifications
      await assert.rejects(
        () =>
          schedulesService.cancelSchedule(
            schedMany.id,
            { reason: 'Lỗi giữa chừng', operationKey: randomUUID() },
            { id: adminUser.id, roles: ['ADMIN'] },
            {
              beforeCommitHook: async () => {
                throw new Error('Simulated cancelSchedule crash');
              },
            },
          ),
        /Simulated cancelSchedule crash/,
      );
      assert.equal(
        (await db.classSchedule.findUnique({ where: { id: schedMany.id } }))
          .status,
        'SCHEDULED',
      );
      assert.equal(
        (
          await db.subscriptionQuota.findUnique({
            where: { id: finiteQuotaId },
          })
        ).reserved,
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: { action: 'CANCEL_CLASS_SCHEDULE', entityId: schedMany.id },
        }),
        0,
      );

      // Real cancellation succeeds atomically
      const cancelManyRes = await request(
        `class-schedules/${schedMany.id}/cancel`,
        {
          method: 'POST',
          token: adminToken,
          body: { reason: 'Sự cố mất điện khu vực' },
        },
      );
      assert.equal(cancelManyRes.status, 200);

      const updatedFiniteBooking = await db.classBooking.findUnique({
        where: { id: bFiniteMany.id },
      });
      assert.equal(updatedFiniteBooking.status, 'CANCELLED');
      assert.equal(updatedFiniteBooking.lastQuotaEffect, 'RELEASED_ONE');
      assert.equal(
        (
          await db.subscriptionQuota.findUnique({
            where: { id: finiteQuotaId },
          })
        ).reserved,
        0,
      );

      const updatedUnlimitedBooking = await db.classBooking.findUnique({
        where: { id: bUnlimitedMany.id },
      });
      assert.equal(updatedUnlimitedBooking.status, 'CANCELLED');
      assert.equal(
        updatedUnlimitedBooking.lastQuotaEffect,
        'UNLIMITED_NO_DEDUCTION',
      );
      const unlimitedCancelEvent = await db.classBookingEvent.findFirst({
        where: {
          bookingId: bUnlimitedMany.id,
          eventType: 'CANCELLED_BY_GYM',
        },
      });
      assert.ok(unlimitedCancelEvent);
      assert.equal(unlimitedCancelEvent.unlimitedQuota, true);

      const unlimitedNotif = await db.notification.findFirst({
        where: {
          userId: memberUnlimited.profile.userId,
          eventKey: `class-schedule-cancelled:${schedMany.id}:member:${memberUnlimited.profile.id}`,
        },
      });
      assert.ok(unlimitedNotif);
      assert.match(unlimitedNotif.body, /không giới hạn lượt lớp/);
      assert.doesNotMatch(unlimitedNotif.body, /Đã trả 1 lượt/);

      // Already-completed booking was NOT refunded or overwritten
      const untouchedCompleted = await db.classBooking.findUnique({
        where: { id: bAttendedMany.id },
      });
      assert.equal(untouchedCompleted.status, 'COMPLETED');
      const attendedQuotaAfter = await db.subscriptionQuota.findUnique({
        where: { id: attendedQuotaId },
      });
      assert.equal(attendedQuotaAfter.used, 1);
      assert.equal(attendedQuotaAfter.reserved, 0);

      // Unrelated member got zero notifications for schedMany
      assert.equal(
        await db.notification.count({
          where: {
            userId: memberUnrelated.profile.userId,
            eventKey: {
              startsWith: `class-schedule-cancelled:${schedMany.id}:`,
            },
          },
        }),
        0,
      );

      // --- Case D: Concurrent cancelSchedule vs createBooking serialization ---
      const schedRace = await createFutureSchedule(coachA.id, 5);
      const [raceCancelRes, raceBookRes] = await Promise.all([
        request(`class-schedules/${schedRace.id}/cancel`, {
          method: 'POST',
          token: staffToken,
          body: { reason: 'Đóng phòng khẩn cấp' },
        }),
        request('class-bookings', {
          method: 'POST',
          token: memberFinite.token,
          body: { scheduleId: schedRace.id },
        }),
      ]);
      assert.equal(raceCancelRes.status, 200);
      assert.ok([201, 409].includes(raceBookRes.status));
      assert.equal(
        (await db.classSchedule.findUnique({ where: { id: schedRace.id } }))
          .status,
        'CANCELLED',
      );
      assert.equal(
        await db.classBooking.count({
          where: { scheduleId: schedRace.id, status: 'BOOKED' },
        }),
        0,
      );
      assert.equal(
        (
          await db.subscriptionQuota.findUnique({
            where: { id: finiteQuotaId },
          })
        ).reserved,
        0,
      );
    },
  );

  // =========================================================================
  // 3. B2-03: Append-Only History (Book -> Cancel -> Rebook) & Legacy Nulls
  // =========================================================================
  await t.test(
    'B2-03: Book -> cancel -> rebook preserves prior cancellation event in history and legacy rows never invent missing metadata',
    async () => {
      const schedRebook = await createFutureSchedule(coachA.id, 6);

      const firstBookRes = await request('class-bookings', {
        method: 'POST',
        token: memberFinite.token,
        body: { scheduleId: schedRebook.id },
      });
      assert.equal(firstBookRes.status, 201);
      const firstBook = await firstBookRes.json();

      const memberCancelOp = randomUUID();
      const cancelBookRes = await request(
        `class-bookings/${firstBook.id}/cancel`,
        {
          method: 'POST',
          token: memberFinite.token,
          body: { reason: 'Bận lịch công tác', operationKey: memberCancelOp },
        },
      );
      assert.equal(cancelBookRes.status, 200);

      // Idempotent retry of member booking cancellation
      const replayMemberCancel = await request(
        `class-bookings/${firstBook.id}/cancel`,
        {
          method: 'POST',
          token: memberFinite.token,
          body: { reason: 'Bận lịch công tác', operationKey: memberCancelOp },
        },
      );
      assert.equal(replayMemberCancel.status, 200);

      const rebookRes = await request('class-bookings', {
        method: 'POST',
        token: memberFinite.token,
        body: { scheduleId: schedRebook.id },
      });
      assert.equal(rebookRes.status, 201);
      const rebooked = await rebookRes.json();
      assert.equal(rebooked.id, firstBook.id);
      assert.equal(rebooked.status, 'BOOKED');

      const myBookingsRes = await request('class-bookings/my?limit=20', {
        token: memberFinite.token,
      });
      assert.equal(myBookingsRes.status, 200);
      const myBookingsBody = await myBookingsRes.json();
      const targetRow = myBookingsBody.data.find((b) => b.id === firstBook.id);
      assert.ok(targetRow);
      assert.deepEqual(
        targetRow.events.map((e) => e.eventType),
        ['REBOOKED', 'CANCELLED_BY_MEMBER', 'BOOKED'],
      );
      assert.equal(targetRow.events[1].reason, 'Bận lịch công tác');
      assert.equal(targetRow.events[1].quotaEffect, 'RELEASED_ONE');

      // Clean up reservation on schedRebook so memberFinite quota stays clean
      const finalCancelRes = await request(
        `class-bookings/${firstBook.id}/cancel`,
        {
          method: 'POST',
          token: memberFinite.token,
          body: { reason: 'Hoàn tất kiểm thử' },
        },
      );
      assert.equal(finalCancelRes.status, 200);

      // Legacy pre-B2 cancelled row with NULL metadata and zero events
      const schedLegacy = await createFutureSchedule(coachA.id, 6);
      const finiteQuotaId = subFinite.quotas.find(
        (q) => q.service === 'CLASS',
      ).id;
      const legacyBooking = await db.classBooking.create({
        data: {
          scheduleId: schedLegacy.id,
          memberId: memberFinite.profile.id,
          subscriptionId: subFinite.id,
          quotaId: finiteQuotaId,
          status: 'CANCELLED',
          attendance: 'ABSENT',
          cancelledAt: new Date(Date.now() - 86400000),
          cancelReason: null,
          cancelledById: null,
          cancellationSource: null,
          lastQuotaEffect: null,
        },
      });

      const legacyHistoryRes = await request('class-bookings/my?limit=20', {
        token: memberFinite.token,
      });
      assert.equal(legacyHistoryRes.status, 200);
      const legacyRow = (await legacyHistoryRes.json()).data.find(
        (b) => b.id === legacyBooking.id,
      );
      assert.ok(legacyRow);
      assert.equal(legacyRow.cancelReason, null);
      assert.equal(legacyRow.cancelledByName, null);
      assert.equal(legacyRow.cancellationSource, null);
      assert.deepEqual(legacyRow.events, []);
    },
  );

  // =========================================================================
  // 4. B2-04: Bounded Notifications, Ownership & Cron Expiry Deduplication
  // =========================================================================
  await t.test(
    'B2-04: /notifications/my enforces <=20 bound, verifies read ownership, and JobsService deduplicates 7d/1d expiry milestones',
    async () => {
      // Limit > 20 rejected
      const overLimitRes = await request('notifications/my?limit=21', {
        token: coachAToken,
      });
      assert.equal(overLimitRes.status, 400);

      // Paginated page 1 with limit=2
      const page1Res = await request('notifications/my?page=1&limit=2', {
        token: coachAToken,
      });
      assert.equal(page1Res.status, 200);
      const page1 = await page1Res.json();
      assert.ok(page1.unreadCount >= 2);
      assert.equal(page1.data.length, 2);
      assert.equal(page1.meta.limit, 2);
      assert.equal(page1.meta.hasMore, true);

      const coachNotifId = page1.data[0].id;

      // Another user attempting to mark coachA's notification as read -> 403
      const crossUserReadRes = await request(
        `notifications/${coachNotifId}/read`,
        {
          method: 'PATCH',
          token: memberFinite.token,
        },
      );
      assert.equal(crossUserReadRes.status, 403);

      // Owner marks single notification read -> 200
      const ownerReadRes = await request(`notifications/${coachNotifId}/read`, {
        method: 'PATCH',
        token: coachAToken,
      });
      assert.equal(ownerReadRes.status, 200);
      assert.equal((await ownerReadRes.json()).isRead, true);

      // Owner marks all read -> unreadCount becomes 0 without touching memberFinite's unreadCount
      const memberBeforeAll = await (
        await request('notifications/my', { token: memberFinite.token })
      ).json();
      assert.ok(memberBeforeAll.unreadCount >= 1);

      const readAllRes = await request('notifications/read-all', {
        method: 'PATCH',
        token: coachAToken,
      });
      assert.equal(readAllRes.status, 200);

      const coachAfterAll = await (
        await request('notifications/my', { token: coachAToken })
      ).json();
      assert.equal(coachAfterAll.unreadCount, 0);

      const memberAfterAll = await (
        await request('notifications/my', { token: memberFinite.token })
      ).json();
      assert.equal(memberAfterAll.unreadCount, memberBeforeAll.unreadCount);

      // Cron deduplication at 7-day and 1-day milestones
      const expiryMember = await createMemberWithAccount(`Expiry-${uniqueTag}`);
      const expirySub = await subscribeMember(
        expiryMember.profile.id,
        finiteClassPlan.id,
      );
      const fixedEndDate = new Date('2027-06-20T12:00:00.000Z');
      await db.subscription.update({
        where: { id: expirySub.id },
        data: { endDate: fixedEndDate },
      });

      const scanAt6Days = new Date('2027-06-14T12:00:00.000Z');
      await jobsService.runExpiryScan(scanAt6Days);
      assert.equal(
        await db.notification.count({
          where: {
            userId: expiryMember.profile.userId,
            eventKey: { startsWith: `expiry-reminder:${expirySub.id}:` },
          },
        }),
        1,
      );

      // Repeat scan at 6 days -> deduplicated, still 1 notification
      await jobsService.runExpiryScan(scanAt6Days);
      assert.equal(
        await db.notification.count({
          where: {
            userId: expiryMember.profile.userId,
            eventKey: { startsWith: `expiry-reminder:${expirySub.id}:` },
          },
        }),
        1,
      );

      // Advance to 1-day milestone -> emits 1d reminder once, then deduplicates
      const scanAt1Day = new Date('2027-06-19T14:00:00.000Z');
      await jobsService.runExpiryScan(scanAt1Day);
      assert.equal(
        await db.notification.count({
          where: {
            userId: expiryMember.profile.userId,
            eventKey: { startsWith: `expiry-reminder:${expirySub.id}:` },
          },
        }),
        2,
      );
      await jobsService.runExpiryScan(scanAt1Day);
      assert.equal(
        await db.notification.count({
          where: {
            userId: expiryMember.profile.userId,
            eventKey: { startsWith: `expiry-reminder:${expirySub.id}:` },
          },
        }),
        2,
      );
    },
  );

  // =========================================================================
  // 5. B2-06: Staff Walk-In API, Timing Boundaries, Rollback & Last-Seat Race
  // =========================================================================
  await t.test(
    'B2-06: Staff walk-in enforces RBAC, exact +10m/<endsAt boundaries, eligibility, two-phase quota, retry safety, and last-seat race serialization',
    async () => {
      // Create an active schedule that started 2 minutes ago (coachA)
      const activeStart = new Date(Date.now() - 2 * 60 * 1000);
      const activeEnd = new Date(activeStart.getTime() + 60 * 60 * 1000);
      // Seed an already-started class; the public creation API correctly rejects past starts.
      const activeSched = await db.classSchedule.create({
        data: {
          classId: gymClassA.id,
          trainerId: coachA.id,
          startsAt: activeStart,
          endsAt: activeEnd,
          capacity: 4,
        },
      });

      // Role restrictions: MEMBER and TRAINER cannot call /class-bookings/walk-in
      for (const forbiddenToken of [memberFinite.token, coachAToken]) {
        const res = await request('class-bookings/walk-in', {
          method: 'POST',
          token: forbiddenToken,
          body: {
            scheduleId: activeSched.id,
            memberId: memberFinite.profile.id,
          },
        });
        assert.equal(res.status, 403);
      }

      // Walk-in before startsAt over HTTP is rejected (400), while normal booking works (201)
      const futureSched = await createFutureSchedule(coachA.id, 4);
      const earlyWalkInHttp = await request('class-bookings/walk-in', {
        method: 'POST',
        token: staffToken,
        body: {
          scheduleId: futureSched.id,
          memberId: memberFinite.profile.id,
        },
      });
      assert.equal(earlyWalkInHttp.status, 400);

      const normalPreBookHttp = await request('class-bookings', {
        method: 'POST',
        token: staffToken,
        body: {
          scheduleId: futureSched.id,
          memberId: memberFinite.profile.id,
        },
      });
      assert.equal(normalPreBookHttp.status, 201);
      const preBookedRow = await normalPreBookHttp.json();

      // Exact millisecond boundary checks via deskWalkIn serverNowOverride on [T0, T0 + 60m]
      const boundarySched = await createFutureSchedule(coachA.id, 6);
      const t0 = new Date(boundarySched.startsAt).getTime();
      const tEnd = new Date(boundarySched.endsAt).getTime();
      const staffActor = { id: staffUser.id, roles: ['STAFF'] };

      const boundaryMember1 = await createMemberWithAccount(
        `Bound1-${uniqueTag}`,
      );
      const boundaryMember2 = await createMemberWithAccount(
        `Bound2-${uniqueTag}`,
      );
      const boundaryMember3 = await createMemberWithAccount(
        `Bound3-${uniqueTag}`,
      );
      for (const bm of [boundaryMember1, boundaryMember2, boundaryMember3]) {
        await subscribeMember(bm.profile.id, finiteClassPlan.id);
        // Ensure subscription startDate covers future boundarySched as well
        await db.subscription.updateMany({
          where: { memberId: bm.profile.id },
          data: {
            startDate: new Date(Date.now() - 86400000),
            endDate: new Date(tEnd + 7 * 86400000),
          },
        });
      }

      // 1ms before start -> rejected
      await assert.rejects(
        () =>
          bookingsService.deskWalkIn(
            {
              scheduleId: boundarySched.id,
              memberId: boundaryMember1.profile.id,
            },
            staffActor,
            { serverNowOverride: new Date(t0 - 1) },
          ),
        (err) => err.status === 400,
      );

      // Exact start (T0) -> allowed
      const atStartResult = await bookingsService.deskWalkIn(
        {
          scheduleId: boundarySched.id,
          memberId: boundaryMember1.profile.id,
        },
        staffActor,
        { serverNowOverride: new Date(t0) },
      );
      assert.equal(atStartResult.status, 'COMPLETED');

      // +9m59s -> allowed
      const at9m59sResult = await bookingsService.deskWalkIn(
        {
          scheduleId: boundarySched.id,
          memberId: boundaryMember2.profile.id,
        },
        staffActor,
        { serverNowOverride: new Date(t0 + 9 * 60 * 1000 + 59 * 1000) },
      );
      assert.equal(at9m59sResult.status, 'COMPLETED');

      // Exact +10m00s (< endsAt) -> allowed
      const at10m00sResult = await bookingsService.deskWalkIn(
        {
          scheduleId: boundarySched.id,
          memberId: boundaryMember3.profile.id,
        },
        staffActor,
        { serverNowOverride: new Date(t0 + 10 * 60 * 1000) },
      );
      assert.equal(at10m00sResult.status, 'COMPLETED');

      // +10m00.001s and >= endsAt -> rejected
      const boundaryMemberLate = await createMemberWithAccount(
        `BoundLate-${uniqueTag}`,
      );
      await subscribeMember(boundaryMemberLate.profile.id, finiteClassPlan.id);
      await db.subscription.updateMany({
        where: { memberId: boundaryMemberLate.profile.id },
        data: {
          startDate: new Date(Date.now() - 86400000),
          endDate: new Date(tEnd + 7 * 86400000),
        },
      });
      await assert.rejects(
        () =>
          bookingsService.deskWalkIn(
            {
              scheduleId: boundarySched.id,
              memberId: boundaryMemberLate.profile.id,
            },
            staffActor,
            { serverNowOverride: new Date(t0 + 10 * 60 * 1000 + 1) },
          ),
        (err) => err.status === 400,
      );
      await assert.rejects(
        () =>
          bookingsService.deskWalkIn(
            {
              scheduleId: boundarySched.id,
              memberId: boundaryMemberLate.profile.id,
            },
            staffActor,
            { serverNowOverride: new Date(tEnd) },
          ),
        (err) => err.status === 400,
      );

      // Eligibility rejections: Gym-only plan (400), Unpaid subscription (400), Frozen subscription (409)
      const gymOnlyMember = await createMemberWithAccount(
        `GymOnly-${uniqueTag}`,
      );
      await subscribeMember(gymOnlyMember.profile.id, gymOnlyPlan.id);
      assert.equal(
        (
          await request('class-bookings/walk-in', {
            method: 'POST',
            token: staffToken,
            body: {
              scheduleId: activeSched.id,
              memberId: gymOnlyMember.profile.id,
            },
          })
        ).status,
        400,
      );

      const unpaidMember = await createMemberWithAccount(`Unpaid-${uniqueTag}`);
      await subscribeMember(
        unpaidMember.profile.id,
        finiteClassPlan.id,
        'PENDING',
      );
      assert.equal(
        (
          await request('class-bookings/walk-in', {
            method: 'POST',
            token: staffToken,
            body: {
              scheduleId: activeSched.id,
              memberId: unpaidMember.profile.id,
            },
          })
        ).status,
        400,
      );

      const frozenMember = await createMemberWithAccount(`Frozen-${uniqueTag}`);
      const frozenSub = await subscribeMember(
        frozenMember.profile.id,
        finiteClassPlan.id,
      );
      await db.subscriptionFreeze.create({
        data: {
          subscriptionId: frozenSub.id,
          startsAt: new Date(Date.now() - 3600000),
          endsAt: new Date(Date.now() + 7 * 86400000),
          freezeDays: 7,
          status: 'APPROVED',
          reason: 'Nghỉ phép',
        },
      });
      assert.equal(
        (
          await request('class-bookings/walk-in', {
            method: 'POST',
            token: staffToken,
            body: {
              scheduleId: activeSched.id,
              memberId: frozenMember.profile.id,
            },
          })
        ).status,
        409,
      );

      // Pre-booked member on activeSched must use attendance (walk-in rejected 409; wrong trainer 403; assigned trainer 200)
      const preBookedActiveMember = await createMemberWithAccount(
        `PreBookedActive-${uniqueTag}`,
      );
      const preBookedSub = await subscribeMember(
        preBookedActiveMember.profile.id,
        finiteClassPlan.id,
      );
      const preBookedQuotaId = preBookedSub.quotas.find(
        (q) => q.service === 'CLASS',
      ).id;
      await db.subscriptionQuota.update({
        where: { id: preBookedQuotaId },
        data: { reserved: 1 },
      });
      const existingActiveBooking = await db.classBooking.create({
        data: {
          scheduleId: activeSched.id,
          memberId: preBookedActiveMember.profile.id,
          subscriptionId: preBookedSub.id,
          quotaId: preBookedQuotaId,
          status: 'BOOKED',
          attendance: 'PENDING',
        },
      });

      const dupWalkInRes = await request('class-bookings/walk-in', {
        method: 'POST',
        token: staffToken,
        body: {
          scheduleId: activeSched.id,
          memberId: preBookedActiveMember.profile.id,
        },
      });
      assert.equal(dupWalkInRes.status, 409);

      // Unassigned trainer (coachB) cannot mark attendance on coachA's class -> 403
      const wrongTrainerAttend = await request(
        `class-bookings/${existingActiveBooking.id}/attendance`,
        {
          method: 'POST',
          token: coachBToken,
          body: { attendance: 'PRESENT' },
        },
      );
      assert.equal(wrongTrainerAttend.status, 403);

      // Assigned trainer (coachA) marks attendance -> 200
      const rightTrainerAttend = await request(
        `class-bookings/${existingActiveBooking.id}/attendance`,
        {
          method: 'POST',
          token: coachAToken,
          body: { attendance: 'PRESENT' },
        },
      );
      assert.equal(rightTrainerAttend.status, 200);

      // Mid-transaction failure on deskWalkIn rolls back booking, quota RESERVE/USE, event, and audit
      const walkInMember = await createMemberWithAccount(`WalkIn-${uniqueTag}`);
      const walkInSub = await subscribeMember(
        walkInMember.profile.id,
        finiteClassPlan.id,
      );
      const walkInQuotaId = walkInSub.quotas.find(
        (q) => q.service === 'CLASS',
      ).id;

      await assert.rejects(
        () =>
          bookingsService.deskWalkIn(
            {
              scheduleId: activeSched.id,
              memberId: walkInMember.profile.id,
              operationKey: randomUUID(),
            },
            { id: staffUser.id, roles: ['STAFF'] },
            {
              beforeCommitHook: async () => {
                throw new Error('Simulated walk-in crash');
              },
            },
          ),
        /Simulated walk-in crash/,
      );
      assert.equal(
        await db.classBooking.count({
          where: {
            scheduleId: activeSched.id,
            memberId: walkInMember.profile.id,
          },
        }),
        0,
      );
      const quotaAfterCrash = await db.subscriptionQuota.findUnique({
        where: { id: walkInQuotaId },
      });
      assert.equal(quotaAfterCrash.reserved, 0);
      assert.equal(quotaAfterCrash.used, 0);

      // Valid HTTP walk-in + two-phase quota ledger + idempotent retry + mismatched operationKey rejection
      const walkOpKey = randomUUID();
      const walkInRes = await request('class-bookings/walk-in', {
        method: 'POST',
        token: staffToken,
        body: {
          scheduleId: activeSched.id,
          memberId: walkInMember.profile.id,
          operationKey: walkOpKey,
        },
      });
      assert.equal(walkInRes.status, 200);
      const walkInBooking = await walkInRes.json();
      assert.equal(walkInBooking.status, 'COMPLETED');
      assert.equal(walkInBooking.attendance, 'PRESENT');
      assert.equal(walkInBooking.bookingSource, 'DESK_WALK_IN');
      assert.equal(walkInBooking.quotaEffect, 'RESERVED_AND_CONSUMED_ONE');
      assert.ok(walkInBooking.attendedAt);

      const quotaAfterWalkIn = await db.subscriptionQuota.findUnique({
        where: { id: walkInQuotaId },
      });
      assert.equal(quotaAfterWalkIn.reserved, 0);
      assert.equal(quotaAfterWalkIn.used, 1);

      const ledgerRows = await db.quotaTransaction.findMany({
        where: { quotaId: walkInQuotaId, referenceId: activeSched.id },
        orderBy: { createdAt: 'asc' },
      });
      assert.deepEqual(
        ledgerRows.map((r) => [r.type, r.reservedDelta, r.usedDelta]),
        [
          ['RESERVE', 1, 0],
          ['USE', -1, 1],
        ],
      );

      // Retry with same operationKey -> 200 identical booking, used stays 1
      const walkInReplayRes = await request('class-bookings/walk-in', {
        method: 'POST',
        token: staffToken,
        body: {
          scheduleId: activeSched.id,
          memberId: walkInMember.profile.id,
          operationKey: walkOpKey,
        },
      });
      assert.equal(walkInReplayRes.status, 200);
      assert.equal((await walkInReplayRes.json()).id, walkInBooking.id);
      assert.equal(
        (
          await db.subscriptionQuota.findUnique({
            where: { id: walkInQuotaId },
          })
        ).used,
        1,
      );

      // Reusing same operationKey for a DIFFERENT member -> 409 Conflict
      const walkInMismatchRes = await request('class-bookings/walk-in', {
        method: 'POST',
        token: staffToken,
        body: {
          scheduleId: activeSched.id,
          memberId: memberFinite.profile.id,
          operationKey: walkOpKey,
        },
      });
      assert.equal(walkInMismatchRes.status, 409);

      // Clean up preBookedRow created earlier on futureSched
      await request(`class-bookings/${preBookedRow.id}/cancel`, {
        method: 'POST',
        token: staffToken,
        body: { reason: 'Dọn dữ liệu kiểm thử' },
      });

      // --- Adversarial Last-Seat Race (2 desks competing for capacity = 1) ---
      const lastSeatStart = new Date(Date.now() - 2 * 60 * 1000);
      const lastSeatEnd = new Date(lastSeatStart.getTime() + 60 * 60 * 1000);
      const lastSeatSched = await db.classSchedule.create({
        data: {
          classId: gymClassA.id,
          trainerId: coachB.id,
          startsAt: lastSeatStart,
          endsAt: lastSeatEnd,
          capacity: 1,
        },
      });

      const contenderA = await createMemberWithAccount(
        `ContenderA-${uniqueTag}`,
      );
      const contenderB = await createMemberWithAccount(
        `ContenderB-${uniqueTag}`,
      );
      const contenderSubA = await subscribeMember(
        contenderA.profile.id,
        finiteClassPlan.id,
      );
      const contenderSubB = await subscribeMember(
        contenderB.profile.id,
        finiteClassPlan.id,
      );

      const [desk1Res, desk2Res] = await Promise.all([
        request('class-bookings/walk-in', {
          method: 'POST',
          token: staffToken,
          body: {
            scheduleId: lastSeatSched.id,
            memberId: contenderA.profile.id,
            operationKey: randomUUID(),
          },
        }),
        request('class-bookings/walk-in', {
          method: 'POST',
          token: staff2Token,
          body: {
            scheduleId: lastSeatSched.id,
            memberId: contenderB.profile.id,
            operationKey: randomUUID(),
          },
        }),
      ]);

      const raceStatuses = [desk1Res.status, desk2Res.status].sort(
        (a, b) => a - b,
      );
      assert.deepEqual(raceStatuses, [200, 409]);
      assert.equal(
        await db.classBooking.count({
          where: { scheduleId: lastSeatSched.id },
        }),
        1,
      );

      const qA = await db.subscriptionQuota.findUnique({
        where: {
          id: contenderSubA.quotas.find((q) => q.service === 'CLASS').id,
        },
      });
      const qB = await db.subscriptionQuota.findUnique({
        where: {
          id: contenderSubB.quotas.find((q) => q.service === 'CLASS').id,
        },
      });
      assert.equal(qA.used + qB.used, 1);
      assert.equal(qA.reserved + qB.reserved, 0);
    },
  );

  // =========================================================================
  // 6. B1 Preservation Sanity inside B2-modified modules
  // =========================================================================
  await t.test(
    'B1 Preservation: explicit class qualifications and self-profile allowlists remain enforced',
    async () => {
      // coachA is qualified ONLY for gymClassA, not gymClassB
      const start = new Date(
        Date.now() + futureSlotOffsetHours * 60 * 60 * 1000,
      );
      const end = new Date(start.getTime() + 60 * 60 * 1000);
      const wrongSubjectRes = await request('class-schedules', {
        method: 'POST',
        token: staffToken,
        body: {
          classId: gymClassB.id,
          trainerId: coachA.id,
          startsAt: start.toISOString(),
          endsAt: end.toISOString(),
          capacity: 8,
        },
      });
      assert.equal(wrongSubjectRes.status, 400);

      // Member self-profile rejects fullName, allows phone + gender
      assert.equal(
        (
          await request('members/me', {
            method: 'PATCH',
            token: memberFinite.token,
            body: { fullName: 'Không được tự đổi tên' },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request('members/me', {
            method: 'PATCH',
            token: memberFinite.token,
            body: { phone: '0908112233', gender: 'FEMALE' },
          })
        ).status,
        200,
      );

      // Trainer self-profile rejects classIds, allows phone
      assert.equal(
        (
          await request('employees/me', {
            method: 'PATCH',
            token: coachAToken,
            body: { classIds: [gymClassB.id] },
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await request('employees/me', {
            method: 'PATCH',
            token: coachAToken,
            body: { phone: '0908445566' },
          })
        ).status,
        200,
      );
    },
  );
});
