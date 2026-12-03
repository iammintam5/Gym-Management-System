'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  MemberLookupItem,
  MemberDetail,
  MemberFaceEnrollmentStatusResponse,
} from '@gym/contracts';
import { MemberAvatar } from '@/components/shared/member-avatar';
import { apiClient } from '@/services/api-client';

export function ManualCheckinIdentity({
  member,
}: {
  member: MemberLookupItem;
}) {
  const [clock, setClock] = useState(0);
  const photo = useQuery({
    queryKey: ['manual-checkin-identity', member.id],
    staleTime: 0,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const enrollment =
        await apiClient.get<MemberFaceEnrollmentStatusResponse>(
          '/members/' + member.id + '/face-enrollment?includePreview=true',
          { signal, skipCache: true },
        );
      if (enrollment.memberId !== member.id)
        throw new Error('Thông tin ảnh không khớp hội viên.');
      if (enrollment.hasActiveV2Enrollment) {
        const validUntil =
          enrollment.previewExpiresAt &&
          Date.parse(enrollment.previewExpiresAt);
        return {
          memberId: member.id,
          src:
            validUntil && validUntil > Date.now()
              ? enrollment.previewSignedUrl
              : null,
          expiresAt: enrollment.previewExpiresAt,
          hasEnrollment: true,
        };
      }
      // Never revive a revoked photo from the legacy profile.
      if (enrollment.latestRevokedAt)
        return {
          memberId: member.id,
          src: null,
          expiresAt: null,
          hasEnrollment: false,
        };
      const profile = await apiClient.get<MemberDetail>(
        '/members/' + member.id,
        { signal, skipCache: true },
      );
      if (profile.id !== member.id)
        throw new Error('Thông tin hồ sơ không khớp hội viên.');
      return {
        memberId: member.id,
        src: profile.idPhotoUrl ?? null,
        expiresAt: null,
        hasEnrollment: false,
      };
    },
  });
  const expiresAt = photo.data?.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry)) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(0, expiry - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const expired = Boolean(expiresAt && clock >= Date.parse(expiresAt));
  const current = photo.data?.memberId === member.id ? photo.data : null;
  const src = !photo.isError && !expired ? current?.src : null;
  return (
    <div className="rounded-xl border border-border bg-background p-2.5">
      <div className="flex items-start gap-3">
        <figure className="shrink-0">
          <MemberAvatar
            key={src ?? member.id}
            src={src}
            fullName={member.fullName}
            aspect="portrait"
            size="md"
            className="h-24 w-[4.5rem] rounded-lg"
          />
          <figcaption className="sr-only">Ảnh nhận diện</figcaption>
        </figure>
        <div className="min-w-0 py-1">
          <p className="break-words text-sm font-semibold text-foreground">
            {member.fullName}
          </p>
          <p className="mt-1 text-xs tabular-nums text-muted-foreground">
            {member.phone || 'Chưa có số điện thoại'}
          </p>
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            {photo.isPending
              ? 'Đang tải ảnh…'
              : photo.isError
                ? 'Chưa tải được ảnh nhận diện.'
                : expired
                  ? 'Ảnh xem trước đã hết hạn.'
                  : !src
                    ? current?.hasEnrollment
                      ? 'Chưa có ảnh xem trước.'
                      : 'Chưa có ảnh nhận diện.'
                    : 'Đối chiếu ảnh với khách.'}
          </p>
          {(photo.isError || expired || (current?.hasEnrollment && !src)) && (
            <button
              type="button"
              disabled={photo.isFetching}
              onClick={() => void photo.refetch()}
              className="mt-2 min-h-9 text-xs font-medium text-primary underline disabled:opacity-50"
            >
              {photo.isFetching ? 'Đang tải…' : 'Tải lại ảnh'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
