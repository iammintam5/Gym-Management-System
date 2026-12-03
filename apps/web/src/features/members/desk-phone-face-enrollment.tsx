'use client';

import { useSearchParams } from 'next/navigation';
import { resolveStationId } from '@/features/checkins/station';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  KeyRound,
  Link2Off,
  RefreshCw,
  Smartphone,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  CameraGrantPurpose,
  cameraGrantAllowsOperation,
  EnrollmentCaptureSessionStatus,
  EnrollmentCaptureTargetType,
  FaceEnrollmentDraftStatus,
  type CameraPairingIssuedResponse,
  type CameraStationV2DeskState,
  type EnrollmentCaptureSessionMetadata,
  type FaceEnrollmentDraftSummary,
  type MemberFaceConflict,
  type MemberFaceEnrollmentStatusResponse,
} from '@gym/contracts';
import { FaceConflicts } from '@/features/members/face-conflicts';
import { getFaceConflicts } from '@/features/members/member-photo-flow';
import { cn } from '@/lib/utils';
import { apiClient, ApiClientError } from '@/services/api-client';

const DESK_POLL_INTERVAL_MS = 2_500;

export interface OnboardingPhoneDraftBinding {
  draftReference: string | null;
  ready: boolean;
  sampleCount: number;
}

interface DeskPhoneFaceEnrollmentPanelProps {
  mode: 'ONBOARDING_DRAFT' | 'EXISTING_MEMBER';
  disabled?: boolean;
  memberId?: string;
  memberCode?: string;
  memberName?: string;
  activeDraftRef?: string | null;
  onDraftBindingChange?: (binding: OnboardingPhoneDraftBinding) => void;
  onExistingMemberEnrolled?: (summaryMessage: string) => void;
}

function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function createDeskIdempotencyKey(prefix: string): string {
  const bytes = Array.from(crypto.getRandomValues(new Uint8Array(10)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}_${bytes}`;
}

export function DeskPhoneFaceEnrollmentPanel({
  mode,
  disabled = false,
  memberId,
  memberName,
  activeDraftRef,
  onDraftBindingChange,
  onExistingMemberEnrolled,
}: DeskPhoneFaceEnrollmentPanelProps) {
  const params = useSearchParams();
  const [stationId, setStationId] = useState(() =>
    resolveStationId(params.get('station')),
  );
  const [consentConfirmed, setConsentConfirmed] = useState(false);

  const [deskState, setDeskState] = useState<CameraStationV2DeskState | null>(
    null,
  );
  const [issuedPairing, setIssuedPairing] =
    useState<CameraPairingIssuedResponse | null>(null);
  const [memberEnrollmentStatus, setMemberEnrollmentStatus] =
    useState<MemberFaceEnrollmentStatusResponse | null>(null);
  const [draftSummary, setDraftSummary] =
    useState<FaceEnrollmentDraftSummary | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<MemberFaceConflict[]>([]);

  const notifiedRevisionRef = useRef<number | null>(null);
  const notifiedDraftCapturedRef = useRef<string | null>(null);
  const panelActiveRef = useRef(true);
  const panelEpochRef = useRef(0);
  const ownedCaptureRef = useRef<{
    stationId: string;
    captureSessionId: string;
  } | null>(null);

  useEffect(() => {
    panelActiveRef.current = true;
    panelEpochRef.current += 1;
    return () => {
      panelActiveRef.current = false;
      panelEpochRef.current += 1;
      const owned = ownedCaptureRef.current;
      ownedCaptureRef.current = null;
      if (owned)
        void apiClient
          .post(
            `/checkins/camera/v2/stations/${encodeURIComponent(owned.stationId)}/capture-sessions/${encodeURIComponent(owned.captureSessionId)}/cancel`,
            {},
          )
          .catch(() => undefined);
    };
  }, [memberId, mode, stationId]);

  const rememberOpenedCapture = (
    capture: EnrollmentCaptureSessionMetadata,
    station: string,
    expectedEpoch: number,
  ): boolean => {
    if (!panelActiveRef.current || panelEpochRef.current !== expectedEpoch) {
      void apiClient
        .post(
          `/checkins/camera/v2/stations/${encodeURIComponent(station)}/capture-sessions/${encodeURIComponent(capture.captureSessionId)}/cancel`,
          {},
        )
        .catch(() => undefined);
      return false;
    }
    ownedCaptureRef.current = {
      stationId: station,
      captureSessionId: capture.captureSessionId,
    };
    return true;
  };

  const loadExistingMemberStatus = useCallback(async () => {
    if (mode !== 'EXISTING_MEMBER' || !memberId) return;
    try {
      const res = await apiClient.get<MemberFaceEnrollmentStatusResponse>(
        `/members/${memberId}/face-enrollment?includePreview=true`,
        { skipCache: true },
      );
      setMemberEnrollmentStatus(res);
    } catch {
      // Keep UI functional even if status check fails transiently
    }
  }, [memberId, mode]);

  const pollDeskStation = useCallback(async () => {
    const cleanStation = stationId.trim();
    const pollingEpoch = panelEpochRef.current;
    if (!cleanStation) return;
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }

    try {
      const state = await apiClient.get<CameraStationV2DeskState>(
        `/checkins/camera/v2/stations/${encodeURIComponent(cleanStation)}`,
        { skipCache: true },
      );
      if (!panelActiveRef.current || panelEpochRef.current !== pollingEpoch)
        return;
      setDeskState(state);

      if (
        issuedPairing &&
        (state.paired || Date.parse(issuedPairing.expiresAt) <= Date.now())
      ) {
        setIssuedPairing(null);
      }

      const capture = state.activeCaptureSession;
      if (
        ownedCaptureRef.current?.captureSessionId ===
          capture?.captureSessionId &&
        capture?.status !== EnrollmentCaptureSessionStatus.OPEN
      )
        ownedCaptureRef.current = null;
      if (mode === 'ONBOARDING_DRAFT' && activeDraftRef) {
        if (
          capture?.draftReference === activeDraftRef &&
          capture.status === EnrollmentCaptureSessionStatus.CAPTURED &&
          notifiedDraftCapturedRef.current !== activeDraftRef
        ) {
          const latestDraft = await apiClient.get<FaceEnrollmentDraftSummary>(
            `/members/face-enrollment-drafts/${encodeURIComponent(activeDraftRef)}`,
            { skipCache: true },
          );
          setDraftSummary(latestDraft);
          if (latestDraft.status === FaceEnrollmentDraftStatus.CAPTURED) {
            notifiedDraftCapturedRef.current = activeDraftRef;
            setStatusMessage(
              `Đã nhận đủ ${latestDraft.sampleCount} ảnh mẫu từ điện thoại. Tiếp tục sang Bước 3 để hoàn tất đăng ký.`,
            );
            onDraftBindingChange?.({
              draftReference: activeDraftRef,
              ready: true,
              sampleCount: latestDraft.sampleCount,
            });
          }
        }
      }

      if (
        mode === 'EXISTING_MEMBER' &&
        memberId &&
        capture?.memberId === memberId &&
        capture.status === EnrollmentCaptureSessionStatus.CAPTURED &&
        capture.outcomeSummary?.enrollmentId &&
        capture.outcomeSummary.enrollmentRevision &&
        notifiedRevisionRef.current !==
          capture.outcomeSummary.enrollmentRevision
      ) {
        notifiedRevisionRef.current = capture.outcomeSummary.enrollmentRevision;
        setStatusMessage(
          `Đã cập nhật dữ liệu khuôn mặt mới (${capture.receivedSampleCount} góc chụp) cho ${memberName || 'hội viên'}.`,
        );
        await loadExistingMemberStatus();
        onExistingMemberEnrolled?.(
          `Đã cập nhật dữ liệu nhận diện khuôn mặt cho ${memberName || 'hội viên'}.`,
        );
      }
    } catch {
      // Ignore transient poll errors
    }
  }, [
    activeDraftRef,
    issuedPairing,
    loadExistingMemberStatus,
    memberId,
    memberName,
    mode,
    onDraftBindingChange,
    onExistingMemberEnrolled,
    stationId,
  ]);

  useEffect(() => {
    const kickoff = window.setTimeout(() => {
      void pollDeskStation();
      if (mode === 'EXISTING_MEMBER' && memberId) {
        void loadExistingMemberStatus();
      }
    }, 0);
    const timer = window.setInterval(() => {
      void pollDeskStation();
    }, DESK_POLL_INTERVAL_MS);
    return () => {
      window.clearTimeout(kickoff);
      window.clearInterval(timer);
    };
  }, [loadExistingMemberStatus, memberId, mode, pollDeskStation]);

  const handleIssuePairingCode = async () => {
    const cleanStation = stationId.trim();
    if (!cleanStation || busyAction || disabled) return;

    setBusyAction('pair');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const issued = await apiClient.post<CameraPairingIssuedResponse>(
        `/checkins/camera/v2/stations/${encodeURIComponent(cleanStation)}/pairings`,
        {
          purpose: CameraGrantPurpose.STATION,
          replaceExisting: Boolean(deskState?.paired),
        },
      );
      setIssuedPairing(issued);
      setStatusMessage(
        'Mở trang /camera/scan trên iPhone của quầy và nhập mã ghép nối bên dưới.',
      );
      await pollDeskStation();
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể cấp mã ghép nối điện thoại.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeStation = async () => {
    const cleanStation = stationId.trim();
    if (!cleanStation || busyAction || disabled) return;

    setBusyAction('revoke-station');
    setErrorMessage(null);
    try {
      await apiClient.post(
        `/checkins/camera/v2/stations/${encodeURIComponent(cleanStation)}/revoke`,
        {},
      );
      setIssuedPairing(null);
      setStatusMessage('Đã thu hồi kết nối trạm điện thoại.');
      await pollDeskStation();
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể thu hồi kết nối trạm.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartCaptureSession = async () => {
    const cleanStation = stationId.trim();
    const openingEpoch = panelEpochRef.current;
    if (!cleanStation || busyAction || disabled) return;

    if (!consentConfirmed) {
      setErrorMessage(
        'Vui lòng tích xác nhận đã đối chiếu giấy tờ và hội viên đồng ý lưu dữ liệu khuôn mặt.',
      );
      return;
    }

    setBusyAction('open-session');
    setErrorMessage(null);
    setStatusMessage(null);
    setConflicts([]);

    try {
      if (mode === 'ONBOARDING_DRAFT') {
        let draftRefToUse = activeDraftRef ?? null;
        if (!draftRefToUse) {
          const createdDraft = await apiClient.post<FaceEnrollmentDraftSummary>(
            '/members/face-enrollment-drafts',
            {
              consentConfirmed: true,
            },
          );
          if (!panelActiveRef.current || panelEpochRef.current !== openingEpoch)
            return;
          draftRefToUse = createdDraft.draftReference;
          setDraftSummary(createdDraft);
          notifiedDraftCapturedRef.current = null;
          onDraftBindingChange?.({
            draftReference: draftRefToUse,
            ready: false,
            sampleCount: 0,
          });
        }

        const opened = await apiClient.post<EnrollmentCaptureSessionMetadata>(
          `/checkins/camera/v2/stations/${encodeURIComponent(cleanStation)}/capture-sessions`,
          {
            targetType: EnrollmentCaptureTargetType.ONBOARDING_DRAFT,
            draftReference: draftRefToUse,
            targetSampleCount: 3,
            consentConfirmed: true,
          },
        );
        if (!rememberOpenedCapture(opened, cleanStation, openingEpoch)) return;
        setStatusMessage(
          'Đã mở phiên chụp trên điện thoại. Chụp đủ 3 góc mặt rồi bấm Gửi trên điện thoại.',
        );
      } else if (memberId) {
        const opened = await apiClient.post<EnrollmentCaptureSessionMetadata>(
          `/checkins/camera/v2/stations/${encodeURIComponent(cleanStation)}/capture-sessions`,
          {
            targetType: EnrollmentCaptureTargetType.EXISTING_MEMBER,
            memberId,
            targetSampleCount: 3,
            consentConfirmed: true,
          },
        );
        if (!rememberOpenedCapture(opened, cleanStation, openingEpoch)) return;
        setStatusMessage(
          'Đã mở phiên chụp thay thế trên điện thoại. Chụp đủ 3 góc mặt cho hội viên.',
        );
      }

      await pollDeskStation();
    } catch (err) {
      setConflicts(getFaceConflicts(err));
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể mở phiên chụp trên trạm điện thoại.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelCaptureSession = async () => {
    const cleanStation = stationId.trim();
    if (!cleanStation || busyAction || disabled) return;

    setBusyAction('cancel-session');
    setErrorMessage(null);
    try {
      const activeSessionId = deskState?.activeCaptureSession?.captureSessionId;
      if (activeSessionId) {
        await apiClient
          .post(
            `/checkins/camera/v2/stations/${encodeURIComponent(cleanStation)}/capture-sessions/${encodeURIComponent(activeSessionId)}/cancel`,
            {},
          )
          .catch(() => undefined);
      }

      if (mode === 'ONBOARDING_DRAFT' && activeDraftRef) {
        await apiClient
          .post(
            `/members/face-enrollment-drafts/${encodeURIComponent(activeDraftRef)}/cancel`,
            {},
          )
          .catch(() => undefined);
        setDraftSummary(null);
        notifiedDraftCapturedRef.current = null;
        onDraftBindingChange?.({
          draftReference: null,
          ready: false,
          sampleCount: 0,
        });
      }

      setStatusMessage('Đã hủy phiên chụp khuôn mặt.');
      await pollDeskStation();
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể hủy phiên chụp.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeExistingEnrollment = async () => {
    if (mode !== 'EXISTING_MEMBER' || !memberId || busyAction || disabled) {
      return;
    }

    setBusyAction('revoke-enrollment');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await apiClient.post(`/members/${memberId}/face-enrollment/revoke`, {
        reason: 'Lễ tân thu hồi dữ liệu nhận diện theo yêu cầu tại quầy',
        idempotencyKey: createDeskIdempotencyKey('rev'),
      });
      setStatusMessage('Đã thu hồi dữ liệu nhận diện khuôn mặt của hội viên.');
      await loadExistingMemberStatus();
      onExistingMemberEnrolled?.(
        `Đã thu hồi dữ liệu nhận diện khuôn mặt của ${memberName || 'hội viên'}.`,
      );
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể thu hồi dữ liệu khuôn mặt.',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const pairedForEnroll =
    Boolean(deskState?.paired) &&
    Boolean(
      deskState?.activeGrant &&
      cameraGrantAllowsOperation(
        deskState.activeGrant.purpose,
        CameraGrantPurpose.ENROLL_CAPTURE,
      ),
    );
  const activeCapture = deskState?.activeCaptureSession ?? null;
  const isDraftReady =
    mode === 'ONBOARDING_DRAFT' &&
    Boolean(activeDraftRef) &&
    (draftSummary?.status === FaceEnrollmentDraftStatus.CAPTURED ||
      (activeCapture !== null &&
        activeCapture.draftReference === activeDraftRef &&
        activeCapture.status === EnrollmentCaptureSessionStatus.CAPTURED));

  return (
    <div className="rounded-xl border border-line-tint/10 bg-card p-3.5 space-y-3">
      {/* Dòng trạng thái hiện tại của hội viên (chế độ Sửa hội viên) */}
      {mode === 'EXISTING_MEMBER' && memberEnrollmentStatus && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line-tint/[0.08] pb-3">
          <div className="flex items-center gap-3">
            {memberEnrollmentStatus.previewSignedUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={memberEnrollmentStatus.previewSignedUrl}
                alt={memberName || 'Ảnh khuôn mặt'}
                className="h-12 w-9 rounded-md border border-line-tint/15 object-cover"
              />
            ) : null}
            <div>
              <p className="text-xs font-semibold text-foreground">
                {memberEnrollmentStatus.hasActiveV2Enrollment
                  ? `Đang có dữ liệu khuôn mặt (${memberEnrollmentStatus.activeEnrollment?.sampleCount ?? 3} mẫu)`
                  : 'Chưa có dữ liệu khuôn mặt 3 góc'}
              </p>
              <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {memberEnrollmentStatus.activeEnrollment?.activatedAt
                  ? `Cập nhật: ${formatDateTimeShort(memberEnrollmentStatus.activeEnrollment.activatedAt)}`
                  : memberEnrollmentStatus.latestRevokedAt
                    ? `Đã thu hồi: ${formatDateTimeShort(memberEnrollmentStatus.latestRevokedAt)}`
                    : 'Chưa đăng ký bằng điện thoại'}
              </p>
            </div>
          </div>

          {memberEnrollmentStatus.hasActiveV2Enrollment && (
            <button
              type="button"
              disabled={disabled || Boolean(busyAction)}
              onClick={() => void handleRevokeExistingEnrollment()}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 text-xs font-medium text-status-danger hover:bg-red-500/20 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Thu hồi khuôn mặt
            </button>
          )}
        </div>
      )}

      {/* Trạng thái trạm điện thoại + Cấp mã ghép nối */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'h-2 w-2 rounded-full',
              pairedForEnroll
                ? deskState?.online
                  ? 'bg-emerald-400'
                  : 'bg-amber-400'
                : 'bg-subtle-foreground',
            )}
          />
          <span className="text-xs font-medium text-secondary-foreground">
            {pairedForEnroll
              ? deskState?.online
                ? 'Điện thoại quầy đang trực tuyến'
                : 'Điện thoại đã ghép nối (chờ tín hiệu)'
              : 'Chưa ghép nối điện thoại chụp mẫu'}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={stationId}
            disabled={disabled || Boolean(busyAction)}
            onChange={(e) => setStationId(e.target.value)}
            aria-label="Mã trạm điện thoại"
            className="h-7 w-28 rounded-lg border border-line-tint/10 bg-muted px-2 font-mono text-[11px] text-secondary-foreground focus:border-primary focus:outline-none"
          />
          <button
            type="button"
            disabled={disabled || Boolean(busyAction)}
            onClick={() => void handleIssuePairingCode()}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line-tint/15 bg-muted px-2.5 text-[11px] font-semibold text-foreground hover:border-primary disabled:opacity-50"
          >
            <KeyRound className="h-3 w-3 text-primary" />
            {pairedForEnroll ? 'Đổi điện thoại' : 'Lấy mã ghép nối'}
          </button>
          {(pairedForEnroll || issuedPairing) && (
            <button
              type="button"
              disabled={disabled || Boolean(busyAction)}
              onClick={() => void handleRevokeStation()}
              title="Thu hồi kết nối điện thoại"
              className="inline-flex h-7 items-center rounded-lg border border-line-tint/10 bg-muted px-2 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
            >
              <Link2Off className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {issuedPairing && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2">
          <div>
            <p className="text-[11px] text-secondary-foreground">
              Mở <span className="font-mono text-foreground">/camera/scan</span>{' '}
              trên iPhone và nhập mã:
            </p>
            <p className="font-mono text-base font-bold tracking-[0.2em] text-primary tabular-nums">
              {issuedPairing.pairingCode}
            </p>
          </div>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            Hết hạn lúc {formatDateTimeShort(issuedPairing.expiresAt)}
          </span>
        </div>
      )}

      {/* Ô tích xác nhận đồng ý bắt buộc */}
      <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-line-tint/[0.08] bg-muted p-2.5">
        <input
          type="checkbox"
          checked={consentConfirmed}
          disabled={disabled || Boolean(busyAction) || isDraftReady}
          onChange={(e) => {
            setConsentConfirmed(e.target.checked);
            if (e.target.checked) setErrorMessage(null);
          }}
          className="mt-0.5 h-4 w-4 rounded border-line-tint/20 accent-primary"
        />
        <span className="text-[11px] leading-relaxed text-secondary-foreground">
          Đã đối chiếu giấy tờ tùy thân và hội viên đồng ý lưu dữ liệu khuôn mặt
          để đối chiếu ra vào tại cổng.
        </span>
      </label>

      {/* Điều khiển mở / hủy phiên chụp */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={
            disabled ||
            Boolean(busyAction) ||
            !pairedForEnroll ||
            !consentConfirmed
          }
          onClick={() => void handleStartCaptureSession()}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Smartphone className="h-3.5 w-3.5" />
          {activeCapture?.status === EnrollmentCaptureSessionStatus.OPEN
            ? 'Cấp lại phiên chụp'
            : isDraftReady
              ? 'Chụp lại 3 góc trên điện thoại'
              : 'Mở phiên chụp 3 góc'}
        </button>

        {(activeCapture || activeDraftRef) && (
          <button
            type="button"
            disabled={disabled || Boolean(busyAction)}
            onClick={() => void handleCancelCaptureSession()}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-line-tint/10 bg-muted px-2.5 text-xs font-medium text-secondary-foreground hover:text-foreground disabled:opacity-50"
          >
            <XCircle className="h-3.5 w-3.5 text-muted-foreground" />
            Hủy phiên chụp
          </button>
        )}

        <button
          type="button"
          disabled={disabled || Boolean(busyAction)}
          onClick={() => void pollDeskStation()}
          aria-label="Làm mới trạng thái trạm"
          className="inline-flex h-8 items-center rounded-lg border border-line-tint/10 bg-muted px-2 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      {isDraftReady && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-status-success">
          <Check className="h-4 w-4 shrink-0 text-status-success" />
          <span>
            Đã thu nhận và kiểm tra 3 góc khuôn mặt. Sẵn sàng kích hoạt cùng hồ
            sơ mới.
          </span>
        </div>
      )}

      {statusMessage && !isDraftReady && (
        <p className="rounded-lg border border-line-tint/10 bg-muted px-3 py-1.5 text-[11px] leading-relaxed text-secondary-foreground">
          {statusMessage}
        </p>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-1.5 text-[11px] leading-relaxed text-status-danger"
        >
          <p>{errorMessage}</p>
          <FaceConflicts conflicts={conflicts} />
        </div>
      )}
    </div>
  );
}
