import {
  BookingStatus,
  ClassBookingEventType,
  ClassBookingSource,
  ClassCancellationSource,
  describeClassQuotaEffectVi,
  formatClassBookingEventSummaryVi,
  type ClassBookingDetail,
  type ClassBookingEventDetail,
} from '@gym/contracts';
const dateTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  weekday: 'short',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
const time = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  hour: '2-digit',
  minute: '2-digit',
});
const eventTimestamp = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

interface MemberScheduleHistoryEntry {
  key: string;
  className: string;
  slotLabel: string;
  summaryText: string;
  occurredAtIso: string;
  actorDetail: string | null;
}

function formatLegacyBookingSummary(item: ClassBookingDetail): {
  summaryText: string;
  occurredAtIso: string;
} {
  const parts: string[] = [];

  if (item.status === BookingStatus.CANCELLED) {
    if (
      item.cancellationSource === ClassCancellationSource.GYM_SCHEDULE_CANCELLED
    ) {
      parts.push('Phòng tập hủy lớp');
    } else if (item.cancellationSource === ClassCancellationSource.STAFF_DESK) {
      parts.push('Quầy lễ tân hủy chỗ');
    } else if (
      item.cancellationSource === ClassCancellationSource.SUBSCRIPTION_CANCELLED
    ) {
      parts.push('Hủy chỗ do hủy gói tập');
    } else if (
      item.cancellationSource === ClassCancellationSource.MEMBER_SELF
    ) {
      parts.push('Bạn đã hủy chỗ');
    } else {
      // Pre-B2 historical cancellation without persisted source: never fabricate actor or reason.
      parts.push('Đã hủy');
    }

    if (item.cancelReason && item.cancelReason.trim()) {
      parts.push(item.cancelReason.trim());
    }

    if (item.quotaEffect) {
      const quotaDesc = describeClassQuotaEffectVi(
        item.quotaEffect,
        Boolean(item.unlimitedQuota),
      );
      if (quotaDesc) parts.push(quotaDesc);
    }

    return {
      summaryText: parts.join(' — '),
      occurredAtIso: item.cancelledAt ?? item.createdAt,
    };
  }

  if (item.status === BookingStatus.COMPLETED) {
    parts.push(
      item.bookingSource === ClassBookingSource.DESK_WALK_IN
        ? 'Điểm danh trực tiếp tại quầy'
        : 'Đã tham gia',
    );
    if (item.quotaEffect) {
      const quotaDesc = describeClassQuotaEffectVi(
        item.quotaEffect,
        Boolean(item.unlimitedQuota),
      );
      if (quotaDesc) parts.push(quotaDesc);
    }
    return {
      summaryText: parts.join(' — '),
      occurredAtIso: item.attendedAt ?? item.endsAt,
    };
  }

  if (item.status === BookingStatus.NO_SHOW) {
    parts.push('Vắng mặt');
    if (item.quotaEffect) {
      const quotaDesc = describeClassQuotaEffectVi(
        item.quotaEffect,
        Boolean(item.unlimitedQuota),
      );
      if (quotaDesc) parts.push(quotaDesc);
    }
    return {
      summaryText: parts.join(' — '),
      occurredAtIso: item.endsAt,
    };
  }

  return {
    summaryText: 'Chờ ghi nhận',
    occurredAtIso: item.startsAt,
  };
}

function buildEventActorLabel(ev: ClassBookingEventDetail): string | null {
  if (ev.eventType === ClassBookingEventType.CANCELLED_BY_GYM) {
    return ev.actorName
      ? `Thực hiện bởi: ${ev.actorName}`
      : 'Thực hiện bởi: Phòng tập';
  }
  if (ev.eventType === ClassBookingEventType.CANCELLED_BY_STAFF) {
    return ev.actorName
      ? `Quầy lễ tân: ${ev.actorName}`
      : 'Thực hiện tại quầy lễ tân';
  }
  if (ev.eventType === ClassBookingEventType.WALK_IN_ATTENDED) {
    return ev.actorName
      ? `Lễ tân xác nhận: ${ev.actorName}`
      : 'Xác nhận tại quầy lễ tân';
  }
  return null;
}

export function memberHistoryRows(bookings: ClassBookingDetail[]) {
  const upcomingIds = new Set(
    bookings
      .filter(
        (b) =>
          b.status === BookingStatus.BOOKED &&
          new Date(b.endsAt).getTime() > Date.now(),
      )
      .map((b) => b.id),
  );
  const slot = (start: string, end: string) =>
    dateTime.format(new Date(start)) + ' – ' + time.format(new Date(end));
  const list: MemberScheduleHistoryEntry[] = [];

  for (const item of bookings) {
    const isUpcomingActive = upcomingIds.has(item.id);
    const slotLabel = slot(item.startsAt, item.endsAt);

    if (item.events && item.events.length > 0) {
      // If booking is currently active upcoming without prior cancellations (only initial BOOKED),
      // keep it solely in "Lớp đã đăng ký". If it was cancelled & rebooked, retain full transition trail!
      const hasPriorTransitions = item.events.some(
        (ev) => ev.eventType !== ClassBookingEventType.BOOKED,
      );
      if (isUpcomingActive && !hasPriorTransitions) {
        continue;
      }
      for (const ev of item.events) {
        list.push({
          key: `event-${ev.id}`,
          className: ev.className || item.className,
          slotLabel,
          summaryText: formatClassBookingEventSummaryVi(ev),
          occurredAtIso: ev.occurredAt,
          actorDetail: buildEventActorLabel(ev),
        });
      }
    } else if (!isUpcomingActive) {
      const legacy = formatLegacyBookingSummary(item);
      list.push({
        key: `booking-${item.id}`,
        className: item.className,
        slotLabel,
        summaryText: legacy.summaryText,
        occurredAtIso: legacy.occurredAtIso,
        actorDetail: item.cancelledByName
          ? `Thực hiện bởi: ${item.cancelledByName}`
          : null,
      });
    }
  }

  list.sort(
    (a, b) =>
      new Date(b.occurredAtIso).getTime() - new Date(a.occurredAtIso).getTime(),
  );
  return list;
}
export { eventTimestamp };
