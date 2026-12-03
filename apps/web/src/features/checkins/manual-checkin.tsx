'use client';

import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, XCircle } from 'lucide-react';
import {
  CheckinStatus,
  type CheckinDetail,
  type CreateCheckinRequest,
  type MemberLookupItem,
} from '@gym/contracts';
import { ManualCheckinIdentity } from './manual-checkin-identity';
import { MemberCombobox } from '@/components/shared/member-combobox';
import { useToast } from '@/components/ui/toast';
import { apiClient } from '@/services/api-client';
import {
  stableStaffRequestKey,
  type StaffRequestKey,
} from '@/lib/staff-request-key';
import { cn, formatTimeVi } from '@/lib/utils';

export function ManualCheckin({ stationId }: { stationId: string }) {
  const [member, setMember] = useState<MemberLookupItem | null>(null);
  const [result, setResult] = useState<CheckinDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const key = useRef<StaffRequestKey | null>(null);
  const queryClient = useQueryClient();
  const { showToast } = useToast();

  const changeMember = (next: MemberLookupItem | null) => {
    if (flight.current) return;
    key.current = null;
    setMember(next);
    setResult(null);
    setError('');
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!member || flight.current || result) return;
    flight.current = true;
    setBusy(true);
    setError('');
    const payload = { memberId: member.id, gateIdentifier: stationId };
    const request: CreateCheckinRequest = {
      ...payload,
      idempotencyKey: stableStaffRequestKey(key, payload),
    };
    try {
      const recorded = await apiClient<CheckinDetail>('/checkins', {
        method: 'POST',
        body: JSON.stringify(request),
      });
      setResult(recorded);
      showToast(
        recorded.status === CheckinStatus.ACCEPTED
          ? 'Đã ghi nhận hội viên vào tập.'
          : (recorded.rejectionReason ?? 'Hội viên chưa đủ điều kiện vào tập.'),
        recorded.status === CheckinStatus.ACCEPTED ? 'success' : 'error',
      );
      void queryClient.invalidateQueries({ queryKey: ['reception-checkins'] });
      void queryClient.invalidateQueries({
        queryKey: ['reception-checkin-stats'],
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Chưa nhận được kết quả. Vui lòng thử lại.',
      );
      // Keep the same key on transport failure: a retry must not record a second visit.
    } finally {
      flight.current = false;
      setBusy(false);
    }
  };
  return (
    <section
      aria-labelledby="manual-checkin-heading"
      className="min-w-0 rounded-2xl border border-border bg-surface p-5"
    >
      <h2
        id="manual-checkin-heading"
        className="text-base font-semibold text-foreground"
      >
        Check-in thủ công
      </h2>
      <p className="mt-1 text-sm leading-6 text-muted-foreground">
        Dùng khi camera không nhận diện được khách.
      </p>
      <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-3">
        <MemberCombobox
          value={member}
          onChange={changeMember}
          disabled={busy}
          label="Tìm tên hoặc số điện thoại"
        />
        {member && <ManualCheckinIdentity key={member.id} member={member} />}
        {error && (
          <div role="alert" className="space-y-1 text-sm text-status-danger">
            <p>{error}</p>
            <p className="text-xs">
              Bấm thử lại để kiểm tra cùng lượt này, tránh ghi nhận trùng.
            </p>
          </div>
        )}
        {result && (
          <div
            role="status"
            aria-live="polite"
            className={cn(
              'rounded-xl border p-3',
              result.status === CheckinStatus.ACCEPTED
                ? 'border-status-success/25 bg-status-success/5 text-status-success'
                : 'border-status-danger/25 bg-status-danger/5 text-status-danger',
            )}
          >
            <div className="flex items-center gap-2 font-medium">
              {result.status === CheckinStatus.ACCEPTED ? (
                <CheckCircle2 className="size-4 shrink-0" />
              ) : (
                <XCircle className="size-4 shrink-0" />
              )}
              {result.status === CheckinStatus.ACCEPTED
                ? 'Cho phép vào tập'
                : 'Chưa đủ điều kiện vào tập'}
            </div>
            <p className="mt-2 text-sm text-foreground">
              {result.memberFullName}
            </p>
            <p className="mt-1 text-xs leading-5">
              {result.rejectionReason ?? result.planName ?? 'Đã ghi nhận'} ·{' '}
              {formatTimeVi(result.checkedInAt)}
            </p>
          </div>
        )}
        {result ? (
          <button
            type="button"
            onClick={() => changeMember(null)}
            className="min-h-11 w-full rounded-xl border border-border bg-background px-4 text-sm font-semibold text-foreground hover:bg-surface-hover"
          >
            Hội viên tiếp theo
          </button>
        ) : (
          <button
            type="submit"
            disabled={!member || busy}
            className="min-h-11 w-full rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy
              ? 'Đang ghi nhận…'
              : error
                ? 'Thử lại check-in'
                : 'Ghi nhận vào tập'}
          </button>
        )}
      </form>
    </section>
  );
}
