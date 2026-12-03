/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, nodes, text } = require('./helpers/component-harness.cjs');

test('DashboardShell notification bell renders server unreadCount, distinguishes error/retry, loads more, polls at 30s in foreground, and tears down on hide/logout/unmount', async () => {
  const calls = [];
  let failPage1 = true;
  let page1Data = [
    {
      id: 'notif-1',
      userId: 'staff-u1',
      title: 'Hủy lớp Boxing',
      body: 'Ca học 18:00 đã bị hủy',
      isRead: false,
      readAt: null,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    },
  ];

  const auth = {
    user: {
      id: 'staff-u1',
      roles: ['STAFF'],
      fullName: 'Lễ Tân Minh',
      phone: '0901112222',
      email: 'staff@gym.com',
    },
    setUser(next) {
      auth.user = next;
    },
    logout() {
      auth.user = null;
    },
  };

  const api = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    if (url === '/auth/me') {
      if (!auth.user) throw new Error('Unauthenticated');
      return { ...auth.user };
    }
    if (url === '/employees/me') {
      return {
        id: 'emp-1',
        fullName: 'Lễ Tân Minh',
        phone: '0901112222',
        canTeachClasses: false,
      };
    }
    if (url === '/notifications/my') {
      if (failPage1) throw new Error('Network down');
      return {
        unreadCount: 4,
        totalCount: 2,
        data: page1Data,
        meta: { page: 1, limit: 15, total: 2, totalPages: 2, hasMore: true },
      };
    }
    if (url.startsWith('/notifications/my?page=2')) {
      return {
        unreadCount: 4,
        totalCount: 2,
        data: [
          {
            id: 'notif-2',
            userId: 'staff-u1',
            title: 'Gói tập mới',
            body: 'Hội viên vừa thanh toán gói tập',
            isRead: true,
            readAt: new Date().toISOString(),
            createdAt: new Date(Date.now() - 600_000).toISOString(),
          },
        ],
        meta: { page: 2, limit: 15, total: 2, totalPages: 2, hasMore: false },
      };
    }
    if (url === '/auth/logout') return { ok: true };
    throw new Error('Unexpected request ' + url);
  };

  const h = harness(
    'src/components/layout/administrative-dashboard-shell.tsx',
    api,
    { auth },
  );
  let tree;
  const settleZero = async () => {
    for (let i = 0; i < 4; i++) {
      tree = h.render('DashboardShell', { children: null });
      await h.flush(0);
    }
    tree = h.render('DashboardShell', { children: null });
  };

  await settleZero();

  // Initial load failed -> open bell and verify explicit error + retry (not swallowed as empty)
  nodes(tree)
    .find((n) => n.type === 'button' && n.props['aria-label'] === 'Thông báo')
    .props.onClick();
  await settleZero();
  assert.match(text(tree), /Không thể tải thông báo/);
  assert.doesNotMatch(text(tree), /Chưa có thông báo mới/);

  // Retry succeeds -> shows server unreadCount (4 mới) and Load More button
  failPage1 = false;
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Thử lại')
    .props.onClick();
  await settleZero();
  assert.match(text(tree), /4\s+mới/);
  assert.match(text(tree), /Hủy lớp Boxing/);

  // Load page 2 appends notif-2 and hides Load More when hasMore=false
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Tải thêm thông báo')
    .props.onClick();
  await settleZero();
  assert.match(text(tree), /Gói tập mới/);
  assert.equal(
    nodes(tree).some(
      (n) => n.type === 'button' && text(n).trim() === 'Tải thêm thông báo',
    ),
    false,
  );

  // Foreground 30s poll refreshes notifications
  const beforePollCalls = calls.filter(
    (c) => c.url === '/notifications/my',
  ).length;
  page1Data = [
    ...page1Data,
    {
      id: 'notif-3',
      userId: 'staff-u1',
      title: 'Đổi giờ dạy',
      body: 'Lớp Yoga chuyển sang 19:00',
      isRead: false,
      readAt: null,
      createdAt: new Date().toISOString(),
    },
  ];
  await h.flush(30_000);
  tree = h.render('DashboardShell', { children: null });
  const afterPollCalls = calls.filter(
    (c) => c.url === '/notifications/my',
  ).length;
  assert.ok(afterPollCalls > beforePollCalls);
  assert.match(text(tree), /Đổi giờ dạy/);

  // Tab hidden immediately clears the 30s polling timer and stops background requests
  h.setVisibilityState('hidden');
  assert.equal(h.activeTimerCount, 0);
  const hiddenBaseline = calls.filter(
    (c) => c.url === '/notifications/my',
  ).length;
  await h.flush(60_000);
  assert.equal(
    calls.filter((c) => c.url === '/notifications/my').length,
    hiddenBaseline,
  );

  // Returning tab to visible refreshes immediately and reschedules foreground timer
  h.setVisibilityState('visible');
  await h.flush(0);
  assert.ok(
    calls.filter((c) => c.url === '/notifications/my').length > hiddenBaseline,
  );
  assert.ok(h.activeTimerCount >= 1);

  // Window focus refreshes notifications
  const beforeFocusCalls = calls.filter(
    (c) => c.url === '/notifications/my',
  ).length;
  h.dispatchWindow('focus');
  await h.flush(0);
  assert.ok(
    calls.filter((c) => c.url === '/notifications/my').length >
      beforeFocusCalls,
  );

  // Logout clears user & tears down polling timer
  auth.logout();
  await settleZero();
  assert.equal(h.activeTimerCount, 0);

  // Unmount runs remaining cleanups cleanly
  h.unmount();
  assert.equal(h.activeTimerCount, 0);
});

test('AdminAuditLogsPage queries server with search, filters, and +07:00 bounds without fake page-local KPI cards', async () => {
  const urls = [];
  const api = async (url) => {
    urls.push(url);
    return {
      data: [
        {
          id: 'log-1',
          actorId: 'admin-1',
          actorName: 'Quản trị viên',
          actorEmail: 'admin@gym.com',
          action: 'CANCEL_CLASS_SCHEDULE',
          entityType: 'ClassSchedule',
          entityId: '12345678-1234-1234-1234-1234567890ab',
          metadata: {
            className: 'Power Boxing',
            reason: 'Bảo trì sàn tập',
            affectedBookingCount: 3,
          },
          createdAt: '2026-12-02T03:30:00.000Z',
        },
      ],
      meta: { page: 1, limit: 20, total: 148, totalPages: 8 },
    };
  };

  const h = harness('src/app/dashboard/audit-logs/page.tsx', api);
  let tree;
  for (let i = 0; i < 4; i++) {
    tree = h.render('default');
    await h.flush(0);
  }
  tree = h.render('default');

  // Displays server meta.total (148) and canonical Vietnamese labels, never fake 20-row KPI cards
  assert.match(text(tree), /148/);
  assert.match(text(tree), /Hủy ca học nhóm/);
  assert.match(text(tree), /Lịch lớp nhóm/);
  assert.doesNotMatch(text(tree), /Bản ghi trang hiện tại/i);

  // Typing search + selecting filters + Vietnam dates sends server query params
  nodes(tree)
    .find((n) => n.type === 'input' && n.props.id === 'audit-search-input')
    .props.onChange({ target: { value: '  Power Boxing  ' } });
  nodes(tree)
    .find(
      (n) =>
        n.type === 'select' && n.props['aria-label'] === 'Lọc theo phân hệ',
    )
    .props.onChange({ target: { value: 'ClassSchedule' } });
  nodes(tree)
    .find(
      (n) =>
        (n.type === 'input' || n.type === 'DateField') &&
        n.props['aria-label'] === 'Từ ngày',
    )
    .props.onChange({ target: { value: '2026-12-01' } });
  nodes(tree)
    .find(
      (n) =>
        (n.type === 'input' || n.type === 'DateField') &&
        n.props['aria-label'] === 'Đến ngày',
    )
    .props.onChange({ target: { value: '2026-12-02' } });

  for (let i = 0; i < 4; i++) {
    tree = h.render('default');
    await h.flush(300);
  }

  const latestUrl = urls.at(-1);
  assert.match(latestUrl, /search=Power\+Boxing/);
  assert.match(latestUrl, /entityType=ClassSchedule/);
  assert.match(latestUrl, /from=2026-12-01T00%3A00%3A00\.000%2B07%3A00/);
  assert.match(latestUrl, /to=2026-12-02T23%3A59%3A59\.999%2B07%3A00/);

  // Window focus triggers refresh
  const countBeforeFocus = urls.length;
  h.dispatchWindow('focus');
  await h.flush(0);
  assert.ok(urls.length > countBeforeFocus);
  h.unmount();
});

test('MemberBookSchedulePage renders append-only cancellation events across rebooking and truthful unlimited/legacy history', async () => {
  const futureStart = new Date(Date.now() + 6 * 3600000).toISOString();
  const futureEnd = new Date(Date.now() + 7 * 3600000).toISOString();
  const pastStart = '2026-12-01T11:00:00.000Z';
  const pastEnd = '2026-12-01T12:00:00.000Z';

  const api = async (url) => {
    if (url.startsWith('/class-schedules?')) {
      return {
        data: [
          {
            id: 'sched-rebook',
            className: 'Boxing',
            trainerName: 'HLV Khoa',
            startsAt: futureStart,
            endsAt: futureEnd,
            status: 'SCHEDULED',
            remainingSlots: 5,
            capacity: 15,
          },
        ],
      };
    }
    if (url.startsWith('/class-bookings/my?')) {
      return {
        data: [
          // Active rebooked session that ALSO has a prior cancellation in append-only events
          {
            id: 'bk-rebooked',
            scheduleId: 'sched-rebook',
            className: 'Boxing',
            trainerName: 'HLV Khoa',
            startsAt: futureStart,
            endsAt: futureEnd,
            status: 'BOOKED',
            attendance: 'PENDING',
            createdAt: futureStart,
            cancelledAt: null,
            attendedAt: null,
            events: [
              {
                id: 'ev-1',
                bookingId: 'bk-rebooked',
                scheduleId: 'sched-rebook',
                className: 'Boxing',
                startsAt: futureStart,
                endsAt: futureEnd,
                eventType: 'CANCELLED_BY_MEMBER',
                bookingSource: null,
                cancellationSource: 'MEMBER_SELF',
                quotaEffect: 'RELEASED_ONE',
                reservedDelta: -1,
                usedDelta: 0,
                unlimitedQuota: false,
                reason: 'Đổi ca tập tối',
                actorId: 'mem-u1',
                actorRole: 'MEMBER',
                actorName: 'Hội viên An',
                occurredAt: '2026-12-02T02:00:00.000Z',
              },
              {
                id: 'ev-2',
                bookingId: 'bk-rebooked',
                scheduleId: 'sched-rebook',
                className: 'Boxing',
                startsAt: futureStart,
                endsAt: futureEnd,
                eventType: 'REBOOKED',
                bookingSource: 'MEMBER_SELF',
                cancellationSource: null,
                quotaEffect: 'RESERVED_ONE',
                reservedDelta: 1,
                usedDelta: 0,
                unlimitedQuota: false,
                reason: null,
                actorId: 'mem-u1',
                actorRole: 'MEMBER',
                actorName: 'Hội viên An',
                occurredAt: '2026-12-02T03:00:00.000Z',
              },
            ],
          },
          // Gym-cancelled session on unlimited quota (must not claim +1 finite credit)
          {
            id: 'bk-unlimited-cancel',
            scheduleId: 'sched-unlim',
            className: 'Yoga Chuông',
            trainerName: 'HLV Mai',
            startsAt: pastStart,
            endsAt: pastEnd,
            status: 'CANCELLED',
            attendance: 'PENDING',
            createdAt: pastStart,
            cancelledAt: pastStart,
            attendedAt: null,
            events: [
              {
                id: 'ev-unlim',
                bookingId: 'bk-unlimited-cancel',
                scheduleId: 'sched-unlim',
                className: 'Yoga Chuông',
                startsAt: pastStart,
                endsAt: pastEnd,
                eventType: 'CANCELLED_BY_GYM',
                bookingSource: null,
                cancellationSource: 'GYM_SCHEDULE_CANCELLED',
                quotaEffect: 'UNLIMITED_NO_DEDUCTION',
                reservedDelta: 0,
                usedDelta: 0,
                unlimitedQuota: true,
                reason: 'HLV nghỉ phép',
                actorId: 'staff-1',
                actorRole: 'STAFF',
                actorName: 'Lễ tân Hà',
                occurredAt: '2026-12-01T09:00:00.000Z',
              },
            ],
          },
          // Legacy cancelled booking with null reason/actor/events
          {
            id: 'bk-legacy',
            scheduleId: 'sched-legacy',
            className: 'Zumba Cổ Điển',
            trainerName: 'HLV Tú',
            startsAt: pastStart,
            endsAt: pastEnd,
            status: 'CANCELLED',
            attendance: 'ABSENT',
            cancelReason: null,
            cancelledByName: null,
            cancellationSource: null,
            quotaEffect: null,
            createdAt: pastStart,
            cancelledAt: pastStart,
            attendedAt: null,
            events: [],
          },
        ],
      };
    }
    if (url.includes('/quotas')) {
      return [{ service: 'CLASS', allocated: null, remaining: null }];
    }
    throw new Error('Unexpected request ' + url);
  };

  const h = harness('src/features/member-portal/member-history.ts', api);
  const fixtures = await api('/class-bookings/my?limit=100');
  const entries = h.render('memberHistoryRows', fixtures.data);
  const rendered = entries
    .map((row) => [row.className, row.summaryText, row.actorDetail].join(' '))
    .join(' ');

  // Active rebooked session appears in upcoming AND retains prior cancellation in history
  assert.match(rendered, /Đổi ca tập tối/);
  assert.match(rendered, /Đã trả 1 lượt lớp/);
  assert.match(rendered, /Đặt lại chỗ lớp Boxing/);

  // Unlimited cancellation shows truthful non-deduction message and actor
  assert.match(rendered, /Phòng tập hủy lớp Yoga Chuông/);
  assert.match(rendered, /HLV nghỉ phép/);
  assert.match(rendered, /Gói không giới hạn lượt lớp \(không trừ lượt\)/);
  assert.match(rendered, /Thực hiện bởi: Lễ tân Hà/);

  // Legacy null-metadata row renders without inventing actor or reason
  assert.match(rendered, /Zumba Cổ Điển/);
  assert.match(rendered, /Đã hủy/);
  assert.doesNotMatch(rendered, /Thực hiện bởi: null/i);
});

test('ClassSchedulePage gates desk walk-in to ADMIN/STAFF within the 10-minute window and preserves operationKey across retry', async () => {
  const activeStart = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const activeEnd = new Date(Date.now() + 58 * 60 * 1000).toISOString();
  const futureStart = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const futureEnd = new Date(Date.now() + 65 * 60 * 1000).toISOString();

  const walkInPayloads = [];
  let failFirstWalkIn = true;

  const makeApi = () => {
    const fn = async (url) => {
      if (url.startsWith('/classes?')) {
        return { data: [{ id: 'cls-1', name: 'Boxing', isActive: true }] };
      }
      if (url.startsWith('/trainers?')) {
        return [
          {
            id: 'tr-1',
            fullName: 'HLV Khoa',
            specialties: [],
            qualifiedClasses: [{ id: 'cls-1', isActive: true }],
          },
        ];
      }
      if (url.startsWith('/class-schedules?')) {
        return {
          data: [
            {
              id: 'sched-live',
              classId: 'cls-1',
              className: 'Boxing Đang Diễn Ra',
              trainerId: 'tr-1',
              trainerName: 'HLV Khoa',
              startsAt: activeStart,
              endsAt: activeEnd,
              capacity: 10,
              bookedCount: 2,
              remainingSlots: 8,
              status: 'SCHEDULED',
            },
            {
              id: 'sched-future',
              classId: 'cls-1',
              className: 'Boxing Chưa Tới Giờ',
              trainerId: 'tr-1',
              trainerName: 'HLV Khoa',
              startsAt: futureStart,
              endsAt: futureEnd,
              capacity: 10,
              bookedCount: 1,
              remainingSlots: 9,
              status: 'SCHEDULED',
            },
          ],
        };
      }
      if (
        (url.startsWith('/class-schedules/') && url.endsWith('/bookings')) ||
        url.startsWith('/class-bookings/schedule/')
      ) {
        return [];
      }
      if (url.startsWith('/members?')) {
        return {
          data: [
            {
              id: 'mem-walk-1',
              fullName: 'Nguyễn Minh Quân',
              phone: '0909123456',
            },
          ],
        };
      }
      throw new Error('Unexpected GET ' + url);
    };
    fn.post = async (url, body) => {
      if (url === '/class-bookings/walk-in') {
        walkInPayloads.push(body);
        if (failFirstWalkIn) {
          failFirstWalkIn = false;
          throw new Error('Mạng chập chờn');
        }
        return {
          id: 'bk-walk-1',
          memberFullName: 'Nguyễn Minh Quân',
          status: 'COMPLETED',
          attendance: 'PRESENT',
          bookingSource: 'DESK_WALK_IN',
        };
      }
      throw new Error('Unexpected POST ' + url);
    };
    return fn;
  };

  // 1. STAFF sees walk-in controls on live class (within 10m), blocks future class, and reuses operationKey on retry
  const toasts = [];
  const staffH = harness('src/app/dashboard/schedule/page.tsx', makeApi(), {
    onToast: (message) => toasts.push(message),
    roles: ['STAFF'],
  });
  let tree;
  const settle = async (h, delay = 0) => {
    for (let i = 0; i < 4; i++) {
      tree = h.render('default');
      await h.flush(delay);
    }
    tree = h.render('default');
  };

  await settle(staffH);

  // Open future class -> switch to Roster -> walk-in input hidden with pre-start guidance
  nodes(tree)
    .find(
      (n) =>
        n.props?.role === 'button' && text(n).includes('Boxing Chưa Tới Giờ'),
    )
    .props.onClick();
  await settle(staffH);
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Danh sách học viên')
    .props.onClick();
  await settle(staffH);
  assert.match(text(tree), /Ca học chưa bắt đầu/);
  assert.equal(
    nodes(tree).some(
      (n) => n.type === 'button' && text(n).trim() === 'Điểm danh trực tiếp',
    ),
    false,
  );

  // Close modal and open live class (started 2m ago) -> switch to Roster
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Đóng')
    .props.onClick();
  await settle(staffH);

  nodes(tree)
    .find(
      (n) =>
        n.props?.role === 'button' && text(n).includes('Boxing Đang Diễn Ra'),
    )
    .props.onClick();
  await settle(staffH);
  nodes(tree)
    .find((n) => n.type === 'button' && text(n).trim() === 'Danh sách học viên')
    .props.onClick();
  await settle(staffH);

  // The shared combobox owns search/debounce; the page receives the selected identity.
  nodes(tree)
    .find((node) => node.type === 'MemberCombobox')
    .props.onChange({
      id: 'mem-walk-1',
      fullName: 'Walk-in Member',
      phone: '0909123456',
    });
  tree = staffH.render('default');

  nodes(tree)
    .find(
      (n) => n.type === 'button' && text(n).trim() === 'Điểm danh trực tiếp',
    )
    .props.onClick();
  await settle(staffH);
  assert.equal(walkInPayloads.length, 1);

  // Retry after transient failure reuses the exact same operationKey
  nodes(tree)
    .find(
      (n) => n.type === 'button' && text(n).trim() === 'Điểm danh trực tiếp',
    )
    .props.onClick();
  await settle(staffH);
  assert.equal(walkInPayloads.length, 2);
  assert.ok(walkInPayloads[0].operationKey);
  assert.equal(walkInPayloads[1].operationKey, walkInPayloads[0].operationKey);
  assert.ok(
    toasts.some((message) => /Đã nhận khách trực tiếp/.test(message)),
    'Walk-in success must use the global corner toast, not an inline modal banner',
  );

  // 2. TRAINER inspecting the exact same live class does NOT see walk-in controls
  const trainerH = harness('src/app/dashboard/schedule/page.tsx', makeApi(), {
    roles: ['TRAINER'],
  });
  await settle(trainerH);
  nodes(tree)
    .find(
      (n) =>
        n.props?.role === 'button' && text(n).includes('Boxing Đang Diễn Ra'),
    )
    .props.onClick();
  await settle(trainerH);
  assert.equal(text(tree).includes('Khách đến trực tiếp tại quầy'), false);
});
