const { test } = require('node:test');
const assert = require('node:assert/strict');
const contracts = require('../dist/index.js');

test('evaluateClassWalkInWindow enforces exact [startsAt, min(startsAt + 10m, endsAt)) boundaries', () => {
  const startsAt = '2026-12-10T03:00:00.000Z';
  const endsAt = '2026-12-10T04:00:00.000Z';

  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(endsAt, startsAt, startsAt),
    { allowed: false, reason: 'INVALID_TIMING' },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow('invalid', endsAt, startsAt),
    { allowed: false, reason: 'INVALID_TIMING' },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      endsAt,
      '2026-12-10T02:59:59.999Z',
    ),
    { allowed: false, reason: 'BEFORE_START' },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      endsAt,
      '2026-12-10T03:00:00.000Z',
    ),
    { allowed: true },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      endsAt,
      '2026-12-10T03:09:59.000Z',
    ),
    { allowed: true },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      endsAt,
      '2026-12-10T03:10:00.000Z',
    ),
    { allowed: true },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      endsAt,
      '2026-12-10T03:10:00.001Z',
    ),
    { allowed: false, reason: 'AFTER_GRACE_WINDOW' },
  );
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      endsAt,
      '2026-12-10T04:00:00.000Z',
    ),
    { allowed: false, reason: 'AT_OR_AFTER_END' },
  );

  // If endsAt is at or before startsAt + 10m, AT_OR_AFTER_END wins at endsAt
  const shortEndsAt = '2026-12-10T03:08:00.000Z';
  assert.deepEqual(
    contracts.evaluateClassWalkInWindow(
      startsAt,
      shortEndsAt,
      '2026-12-10T03:08:00.000Z',
    ),
    { allowed: false, reason: 'AT_OR_AFTER_END' },
  );
});

test('formatClassBookingEventSummaryVi and describeClassQuotaEffectVi render truthful finite vs unlimited and legacy history', () => {
  const finiteSummary = contracts.formatClassBookingEventSummaryVi({
    className: 'Power Yoga',
    startsAt: '2026-12-10T03:00:00.000Z', // 10:00 Asia/Ho_Chi_Minh
    eventType: contracts.ClassBookingEventType.CANCELLED_BY_GYM,
    cancellationSource:
      contracts.ClassCancellationSource.GYM_SCHEDULE_CANCELLED,
    quotaEffect: contracts.ClassQuotaEffect.RELEASED_ONE,
    unlimitedQuota: false,
    reason: 'Bảo trì phòng tập',
  });
  assert.match(finiteSummary, /Phòng tập hủy lớp Power Yoga/);
  assert.match(finiteSummary, /10\/12\/2026 lúc 10:00/);
  assert.match(finiteSummary, /Bảo trì phòng tập/);
  assert.match(finiteSummary, /Đã trả 1 lượt lớp/);

  const unlimitedSummary = contracts.formatClassBookingEventSummaryVi({
    className: 'Power Yoga',
    startsAt: '2026-12-10T03:00:00.000Z',
    eventType: contracts.ClassBookingEventType.CANCELLED_BY_GYM,
    cancellationSource:
      contracts.ClassCancellationSource.GYM_SCHEDULE_CANCELLED,
    quotaEffect: contracts.ClassQuotaEffect.UNLIMITED_NO_DEDUCTION,
    unlimitedQuota: true,
    reason: 'HLV bận đột xuất',
  });
  assert.match(
    unlimitedSummary,
    /Gói không giới hạn lượt lớp \(không trừ lượt\)/,
  );
  assert.doesNotMatch(unlimitedSummary, /Đã trả 1 lượt/);

  // Historical event without reason or quota effect does not invent reasons or quota deltas
  const minimalLegacy = contracts.formatClassBookingEventSummaryVi({
    className: 'Pilates',
    startsAt: '2026-12-10T03:00:00.000Z',
    eventType: contracts.ClassBookingEventType.CANCELLED_BY_MEMBER,
    cancellationSource: null,
    quotaEffect: null,
    unlimitedQuota: false,
    reason: null,
  });
  assert.equal(
    minimalLegacy,
    'Bạn đã hủy chỗ lớp Pilates ngày 10/12/2026 lúc 10:00',
  );
});

test('sanitizeAuditMetadata strips passwords, tokens, signed URLs, data URIs, storage keys, and biometric vectors while keeping safe fields', () => {
  const embedding = Array.from({ length: 128 }, (_, index) => index * 0.01);
  const cleaned = contracts.sanitizeAuditMetadata({
    memberCode: 'MEM-00000123',
    photoStatus: 'NO_PHOTO',
    photoVersion: 2,
    password: 'SecretPassword@123',
    passwordHash: '$2b$10$abcdefghijklmnopqrstuvABCDEF1234567890abcd',
    refreshToken: 'opaque-token',
    leakedJwtInNote:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig',
    idPhotoUrl: 'https://storage.example/private/photo.jpg?token=abc',
    previewDataUri: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==',
    inlineSignedLink:
      'https://supabase.example/storage/v1/object/sign/member-photos/a.jpg?token=secret',
    objectKey: 'members/mem-1/v2.jpg',
    storageBucket: 'member-photos',
    descriptor: embedding,
    unlabeledVector: embedding,
    classIds: ['class-1', 'class-2'],
  });

  assert.deepEqual(cleaned, {
    memberCode: 'MEM-00000123',
    photoStatus: 'NO_PHOTO',
    photoVersion: 2,
    classIds: ['class-1', 'class-2'],
  });
  assert.equal(
    contracts.sanitizeAuditMetadata({ password: 'only-secret' }),
    null,
  );
});

test('audit entity aliases and notification policy constants match B2 governance contracts', () => {
  assert.ok(
    contracts.AUDIT_ENTITY_ALIASES.PaymentRecord.includes('PAYMENT_RECORD'),
  );
  assert.ok(
    contracts.AUDIT_ENTITY_ALIASES.MemberProfile.includes('MEMBER_PHOTO'),
  );
  assert.equal(contracts.NOTIFICATION_POLICY.defaultLimit, 15);
  assert.equal(contracts.NOTIFICATION_POLICY.maxLimit, 20);
  assert.equal(contracts.NOTIFICATION_POLICY.foregroundPollIntervalMs, 30_000);
  assert.deepEqual(
    contracts.NOTIFICATION_POLICY.expiryReminderMilestonesDays,
    [7, 1],
  );
});
