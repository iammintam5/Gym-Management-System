import { NotificationEventType, type NotificationDetail } from '@gym/contracts';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function memberNotificationTarget(
  item: NotificationDetail,
): { href: string; label: string } | null {
  const data = item.data;
  if (
    !data ||
    typeof data.type !== 'string' ||
    !Object.values(NotificationEventType).includes(
      data.type as NotificationEventType,
    )
  )
    return null;
  const id = (key: string) =>
    typeof data[key] === 'string' && uuid.test(data[key]) ? data[key] : null;
  if (data.type.startsWith('CLASS_')) {
    const booking = id('bookingId'),
      schedule = id('scheduleId');
    return booking
      ? {
          href: '/dashboard/member/schedule/history?booking=' + booking,
          label: 'Xem lịch của tôi',
        }
      : schedule
        ? { href: '/dashboard/member/schedule/' + schedule, label: 'Xem lớp' }
        : null;
  }
  if (data.type.startsWith('FREEZE_'))
    return { href: '/dashboard/member/billing/freezes', label: 'Xem bảo lưu' };
  const payment = id('paymentId');
  if (data.type === 'PAYMENT_CONFIRMED' && payment)
    return {
      href: '/dashboard/member/billing/receipts/' + payment,
      label: 'Xem biên lai',
    };
  if (
    data.type.startsWith('SUBSCRIPTION_') ||
    data.type === 'EXPIRY_REMINDER'
  ) {
    const subscription = id('subscriptionId');
    return {
      href: subscription
        ? '/dashboard/member/billing/packages/' + subscription
        : '/dashboard/member/billing',
      label: 'Xem gói tập',
    };
  }
  return null;
}
