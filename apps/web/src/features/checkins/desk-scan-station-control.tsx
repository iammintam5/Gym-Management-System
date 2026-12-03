'use client';

import Link from 'next/link';
import Image from 'next/image';
import {
  withStationDeadline,
  createStationPoller,
  type StationPoller,
} from './station-polling';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  KeyRound,
  Link2Off,
  RefreshCw,
  Smartphone,
  Camera,
  XCircle,
} from 'lucide-react';
import {
  CameraGrantPurpose,
  cameraGrantAllowsOperation,
  CameraDeviceState,
  type CameraDeskComparisonPhotos,
  CheckinStatus,
  FaceRecognitionOutcomeCode,
  isMatchedCameraScanResult,
  type CameraPairingIssuedResponse,
  type CameraStationV2DeskEvent,
  type CameraStationV2DeskState,
} from '@gym/contracts';
import { cn, formatTimeVi } from '@/lib/utils';
import { apiClient, ApiClientError } from '@/services/api-client';
import {
  cameraStationPath,
  desktopCameraStationPath,
  resolveStationId,
} from './station';

const DESK_SCAN_POLL_INTERVAL_MS = 2_500;

function describeNonMatchedDeskOutcome(
  outcome: FaceRecognitionOutcomeCode,
): string {
  switch (outcome) {
    case FaceRecognitionOutcomeCode.NO_FACE:
      return 'Chưa có khuôn mặt trong khung hình';
    case FaceRecognitionOutcomeCode.MULTIPLE_FACES:
      return 'Có nhiều người đứng trước camera cùng lúc';
    case FaceRecognitionOutcomeCode.LOW_QUALITY:
      return 'Hình ảnh mờ hoặc góc mặt lệch, đang quét lại';
    case FaceRecognitionOutcomeCode.UNKNOWN_PERSON:
      return 'Khách chưa có hồ sơ nhận diện khuôn mặt';
    case FaceRecognitionOutcomeCode.AMBIGUOUS_MATCH:
      return 'Cần lễ tân kiểm tra trực tiếp tại quầy';
    case FaceRecognitionOutcomeCode.INDEX_NOT_READY:
      return 'Đang đồng bộ danh sách nhận diện tại quầy';
    default:
      return 'Đang chờ lượt quét tiếp theo';
  }
}

interface StationSnapshotState {
  stationId: string;
  deskState: CameraStationV2DeskState | null;
  latestEvent: CameraStationV2DeskEvent | null;
  comparisonEvent: CameraStationV2DeskEvent | null;
  issuedPairing: CameraPairingIssuedResponse | null;
  errorMessage: string | null;
  connection: 'CONNECTING' | 'ONLINE' | 'OFFLINE';
}

const createEmptySnapshot = (stationId: string): StationSnapshotState => ({
  stationId,
  deskState: null,
  latestEvent: null,
  comparisonEvent: null,
  issuedPairing: null,
  errorMessage: null,
  connection: 'CONNECTING',
});

/**
 * Additive P5 desk control bar for issuing/revoking a `SCAN` phone pairing and viewing
 * the latest typed v2 scan outcome without editing the preserved `reception-monitor.tsx`.
 */
export function DeskScanStationControl() {
  const stationId = resolveStationId(useSearchParams().get('station'));
  const queryClient = useQueryClient();
  const [snapshot, setSnapshot] = useState<StationSnapshotState>(() =>
    createEmptySnapshot(stationId),
  );
  const [busyAction, setBusyAction] = useState<'pair' | 'revoke' | null>(null);
  const [photos, setPhotos] = useState<CameraDeskComparisonPhotos | null>(null);
  const [photoLoading, setPhotoLoading] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const lifeRef = useRef({ stationId, active: true });
  const pollerRef = useRef<StationPoller | null>(null);
  const actionRef = useRef<AbortController | null>(null);
  const eventRef = useRef<CameraStationV2DeskEvent | null>(null);
  const comparisonEventRef = useRef<CameraStationV2DeskEvent | null>(null);
  const photoRequestRef = useRef<AbortController | null>(null);
  const photoSeenRef = useRef<string | null>(null);
  const photoExpiryRef = useRef<number | null>(null);

  const clearPhotos = useCallback((update = true) => {
    photoRequestRef.current?.abort();
    photoRequestRef.current = null;
    if (photoExpiryRef.current !== null)
      window.clearTimeout(photoExpiryRef.current);
    photoExpiryRef.current = null;
    photoSeenRef.current = null;
    if (update) {
      setPhotos(null);
      setPhotoLoading(false);
      setPhotoError(null);
    }
  }, []);

  const loadPhotos = useCallback(
    async (event: CameraStationV2DeskEvent, force = false) => {
      const life = lifeRef.current;
      if (
        !life.active ||
        life.stationId !== stationId ||
        document.visibilityState === 'hidden' ||
        (!force && photoSeenRef.current === event.eventId)
      )
        return;
      clearPhotos();
      photoSeenRef.current = event.eventId;
      const controller = new AbortController();
      photoRequestRef.current = controller;
      const valid = () =>
        lifeRef.current === life &&
        life.active &&
        comparisonEventRef.current?.eventId === event.eventId;
      setPhotoLoading(true);
      const timer = window.setTimeout(() => {
        if (valid() && photoRequestRef.current === controller) {
          setPhotoLoading(false);
          setPhotoError('Chưa tải được ảnh đối chiếu. Vui lòng thử lại.');
        }
        controller.abort();
      }, 10_000);
      try {
        const data = await withStationDeadline(
          (signal) =>
            apiClient.get<CameraDeskComparisonPhotos>(
              '/checkins/camera/v2/stations/' +
                encodeURIComponent(stationId) +
                '/events/' +
                encodeURIComponent(event.eventId) +
                '/comparison',
              { signal, skipCache: true, cache: 'no-store' },
            ),
          {
            signal: controller.signal,
            schedule: (fn, ms) => window.setTimeout(fn, ms),
            cancel: (h) => window.clearTimeout(h as number),
          },
        );
        if (
          controller.signal.aborted ||
          !valid() ||
          data.eventId !== event.eventId ||
          Date.parse(data.expiresAt) <= Date.now()
        )
          return;
        setPhotos(data);
        const id = data.eventId;
        photoExpiryRef.current = window.setTimeout(
          () => {
            if (valid()) {
              setPhotos((prev) => (prev?.eventId === id ? null : prev));
              setPhotoError(null);
            }
          },
          Math.max(0, Date.parse(data.expiresAt) - Date.now()),
        );
      } catch {
        if (valid() && !controller.signal.aborted)
          setPhotoError('Ảnh không còn khả dụng hoặc kết nối đang gián đoạn.');
      } finally {
        window.clearTimeout(timer);
        if (photoRequestRef.current === controller) {
          photoRequestRef.current = null;
          if (valid()) setPhotoLoading(false);
        }
      }
    },
    [clearPhotos, stationId],
  );

  const pollStation = useCallback(
    async (signal: AbortSignal) => {
      const life = lifeRef.current;
      if (
        !life.active ||
        life.stationId !== stationId ||
        document.visibilityState === 'hidden'
      )
        return;
      const after = eventRef.current?.eventId;
      const state = await apiClient.get<CameraStationV2DeskState>(
        '/checkins/camera/v2/stations/' +
          encodeURIComponent(stationId) +
          (after ? '?afterEventId=' + encodeURIComponent(after) : ''),
        { signal, skipCache: true },
      );
      if (signal.aborted || !life.active || lifeRef.current !== life) return;
      const prior = eventRef.current;
      const incoming = state.latestOutcomeUnchanged
        ? prior
        : state.latestOutcome;
      eventRef.current = incoming;
      const comparisonEvent =
        state.comparisonEvent ??
        (incoming && isMatchedCameraScanResult(incoming.result)
          ? incoming
          : null);
      if (comparisonEvent?.eventId !== comparisonEventRef.current?.eventId)
        clearPhotos();
      comparisonEventRef.current = comparisonEvent;
      if (incoming?.eventId !== prior?.eventId) {
        if (incoming && isMatchedCameraScanResult(incoming.result)) {
          void queryClient.invalidateQueries({
            queryKey: ['reception-checkins'],
          });
          void queryClient.invalidateQueries({
            queryKey: ['reception-checkin-stats'],
          });
        }
      }
      if (state.comparisonPhotoAvailable === false) clearPhotos();
      else if (
        comparisonEvent &&
        isMatchedCameraScanResult(comparisonEvent.result) &&
        (state.comparisonPhotoAvailable ||
          comparisonEvent.comparisonPhotoAvailable)
      )
        void loadPhotos(comparisonEvent);
      setSnapshot((prev) => {
        const base =
          prev.stationId === stationId ? prev : createEmptySnapshot(stationId);
        return {
          ...base,
          connection: 'ONLINE',
          errorMessage: null,
          deskState: state,
          latestEvent: incoming,
          comparisonEvent,
          issuedPairing:
            base.issuedPairing &&
            (state.paired ||
              Date.parse(base.issuedPairing.expiresAt) <= Date.now())
              ? null
              : base.issuedPairing,
        };
      });
    },
    [clearPhotos, loadPhotos, queryClient, stationId],
  );

  useEffect(() => {
    const life = { stationId, active: true };
    lifeRef.current = life;
    eventRef.current = null;
    comparisonEventRef.current = null;
    clearPhotos();
    setBusyAction(null);
    const poller = createStationPoller({
      task: pollStation,
      intervalMs: DESK_SCAN_POLL_INTERVAL_MS,
      schedule: (fn, ms) => window.setTimeout(fn, ms),
      cancel: (h) => window.clearTimeout(h as number),
      onError: () => {
        if (!life.active || lifeRef.current !== life) return;
        eventRef.current = null;
        clearPhotos();
        setSnapshot((prev) => ({
          ...prev,
          stationId,
          connection: 'OFFLINE',
          latestEvent: null,
          comparisonEvent: null,
          errorMessage: 'Không kết nối được với quầy. Đang thử kết nối lại…',
        }));
      },
    });
    pollerRef.current = poller;
    const visible = () => {
      if (document.visibilityState === 'hidden') {
        poller.stop();
        clearPhotos();
        eventRef.current = null;
        actionRef.current?.abort();
      } else if (!actionRef.current) {
        setSnapshot((prev) => ({
          ...prev,
          connection: 'CONNECTING',
          latestEvent: null,
          comparisonEvent: null,
        }));
        comparisonEventRef.current = null;
        poller.start();
      }
    };
    const offline = () => {
      poller.stop();
      clearPhotos();
      eventRef.current = null;
      setSnapshot((prev) => ({
        ...prev,
        connection: 'OFFLINE',
        latestEvent: null,
        comparisonEvent: null,
        errorMessage: 'Mất kết nối mạng. Kiểm tra Wi-Fi để tiếp tục.',
      }));
    };
    const pageHide = () => {
      poller.stop();
      clearPhotos();
      eventRef.current = null;
      comparisonEventRef.current = null;
      actionRef.current?.abort();
    };
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', visible);
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('offline', offline);
    window.addEventListener('online', visible);
    visible();
    return () => {
      life.active = false;
      poller.stop();
      actionRef.current?.abort();
      actionRef.current = null;
      clearPhotos(false);
      eventRef.current = null;
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', visible);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', visible);
    };
  }, [clearPhotos, pollStation, stationId]);

  const activeSnap =
    snapshot.stationId === stationId
      ? snapshot
      : createEmptySnapshot(stationId);
  const {
    deskState,
    latestEvent,
    comparisonEvent,
    issuedPairing,
    errorMessage,
    connection,
  } = activeSnap;
  const runAction = async (
    kind: 'pair' | 'revoke',
    execute: (signal: AbortSignal) => Promise<void>,
  ) => {
    const life = lifeRef.current;
    if (!life.active || life.stationId !== stationId || actionRef.current)
      return;
    pollerRef.current?.stop();
    clearPhotos();
    const controller = new AbortController();
    actionRef.current = controller;
    setBusyAction(kind);
    setSnapshot((prev) => ({ ...prev, errorMessage: null }));
    const timer = window.setTimeout(() => controller.abort(), 10_000);
    try {
      await execute(controller.signal);
    } catch (err) {
      if (
        life.active &&
        lifeRef.current === life &&
        document.visibilityState !== 'hidden'
      )
        setSnapshot((prev) => ({
          ...prev,
          errorMessage: controller.signal.aborted
            ? 'Chưa nhận được phản hồi. Kiểm tra kết nối rồi thử lại.'
            : err instanceof ApiClientError
              ? err.message
              : 'Không thực hiện được thao tác. Vui lòng thử lại.',
        }));
    } finally {
      window.clearTimeout(timer);
      if (actionRef.current === controller) {
        actionRef.current = null;
        if (life.active && lifeRef.current === life) {
          setBusyAction(null);
          if (document.visibilityState !== 'hidden') {
            pollerRef.current?.start();
            void pollerRef.current?.refresh();
          }
        }
      }
    }
  };
  const handleIssueScanPairing = () =>
    runAction('pair', async (signal) => {
      const life = lifeRef.current;
      const issued = await apiClient.post<CameraPairingIssuedResponse>(
        '/checkins/camera/v2/stations/' +
          encodeURIComponent(stationId) +
          '/pairings',
        {
          purpose: CameraGrantPurpose.STATION,
          replaceExisting: Boolean(deskState?.paired),
        },
        { signal },
      );
      if (signal.aborted || !life.active || lifeRef.current !== life) return;
      setSnapshot((prev) => ({
        ...prev,
        stationId,
        issuedPairing: issued,
        errorMessage: null,
      }));
    });
  const handleRevokeStation = () =>
    runAction('revoke', async (signal) => {
      const life = lifeRef.current;
      await apiClient.post(
        '/checkins/camera/v2/stations/' +
          encodeURIComponent(stationId) +
          '/revoke',
        {},
        { signal },
      );
      if (signal.aborted || !life.active || lifeRef.current !== life) return;
      eventRef.current = null;
      setSnapshot((prev) => ({
        ...prev,
        stationId,
        issuedPairing: null,
        latestEvent: null,
        comparisonEvent: null,
        deskState: null,
        errorMessage: null,
      }));
    });

  const pairedForScan =
    Boolean(deskState?.paired) &&
    Boolean(
      deskState?.activeGrant &&
      cameraGrantAllowsOperation(
        deskState.activeGrant.purpose,
        CameraGrantPurpose.SCAN,
      ),
    );
  const pairedForEnroll =
    Boolean(deskState?.paired) &&
    deskState?.activeGrant?.purpose === CameraGrantPurpose.ENROLL_CAPTURE;
  const capturingProfile = deskState?.activeCaptureSession?.status === 'OPEN';
  const displayEvent = comparisonEvent ?? latestEvent;
  const matchedOutcome =
    displayEvent && isMatchedCameraScanResult(displayEvent.result)
      ? displayEvent.result
      : null;
  const unmatchedOutcome =
    latestEvent &&
    !isMatchedCameraScanResult(latestEvent.result) &&
    !(
      comparisonEvent &&
      latestEvent.result.outcome === FaceRecognitionOutcomeCode.NO_FACE
    )
      ? latestEvent.result
      : null;
  const freshCameraFrame =
    deskState?.lastScanAt &&
    Date.now() - Date.parse(deskState.lastScanAt) < 10_000;

  return (
    <section
      aria-label="Kết nối camera quét ra vào"
      className="min-w-0 rounded-2xl border border-border bg-surface p-5 text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={cn(
              'size-2 rounded-full',
              pairedForScan && connection === 'ONLINE'
                ? deskState?.online
                  ? 'bg-emerald-400'
                  : 'bg-amber-400'
                : 'bg-subtle-foreground',
            )}
          />
          <Camera className="size-4 text-primary" />
          <span className="text-sm font-medium text-foreground">
            {connection !== 'ONLINE'
              ? connection === 'OFFLINE'
                ? 'Mất kết nối với máy chủ'
                : 'Đang kết nối với quầy…'
              : capturingProfile
                ? 'Camera đang chụp ảnh hồ sơ'
                : pairedForScan
                  ? !deskState?.online
                    ? 'Thiết bị camera đang mất kết nối'
                    : deskState.cameraState === CameraDeviceState.STARTING
                      ? 'Đang mở camera'
                      : deskState.cameraState === CameraDeviceState.READY &&
                          freshCameraFrame
                        ? 'Camera đang quét cửa vào'
                        : deskState.cameraState === CameraDeviceState.READY
                          ? 'Đã kết nối · Đang chờ hình camera'
                          : 'Đã kết nối · Camera đang tạm dừng'
                  : pairedForEnroll
                    ? 'Trạm đang chụp ảnh đăng ký'
                    : 'Chưa kết nối camera cửa vào'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={desktopCameraStationPath(stationId)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary-hover"
          >
            <Camera className="size-3.5" /> Camera máy tính
          </Link>
          <details className="relative">
            <summary className="inline-flex min-h-10 cursor-pointer list-none items-center gap-1.5 rounded-lg border border-border px-3 text-xs font-medium text-secondary-foreground hover:bg-surface-hover [&::-webkit-details-marker]:hidden">
              <Smartphone className="size-3.5" /> Dùng điện thoại
            </summary>
            <div className="absolute right-0 top-full z-20 mt-2 w-64 space-y-3 rounded-xl border border-border bg-popover p-4 shadow-xl">
              <p className="text-xs leading-5 text-muted-foreground">
                Mở trang quét trên điện thoại và nhập mã cấp tại quầy.
              </p>
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleIssueScanPairing()}
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-secondary-foreground hover:text-foreground disabled:opacity-50"
                >
                  <KeyRound className="size-3.5" />
                  {pairedForScan
                    ? 'Đổi điện thoại quét'
                    : 'Cấp mã ghép nối điện thoại'}
                </button>

                <Link
                  href={cameraStationPath(stationId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-10 items-center rounded-lg border border-line-tint/15 bg-background px-3 text-xs font-medium text-secondary-foreground hover:text-foreground"
                >
                  Mở trên điện thoại
                </Link>
              </div>
              <p className="text-xs text-muted-foreground">
                Trạm: <span className="font-mono">{stationId}</span>
              </p>
            </div>
          </details>

          {(deskState?.paired || issuedPairing) && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleRevokeStation()}
              className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-line-tint/15 bg-background px-2.5 text-xs font-medium text-secondary-foreground hover:text-foreground disabled:opacity-50"
            >
              <Link2Off className="size-3.5" />
              Ngắt kết nối
            </button>
          )}

          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void pollerRef.current?.refresh()}
            aria-label="Làm mới trạng thái camera quét"
            className="inline-flex min-h-10 items-center rounded-lg border border-line-tint/10 bg-background px-2 text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className="size-3.5" />
          </button>
        </div>
      </div>

      {issuedPairing && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-tint/10 pt-3">
          <div>
            <p className="text-xs text-secondary-foreground">
              Mở <span className="font-mono text-foreground">/camera/scan</span>{' '}
              trên điện thoại quầy và nhập mã:
            </p>
            <p className="mt-0.5 font-mono text-lg font-bold tracking-[0.2em] text-primary tabular-nums">
              {issuedPairing.pairingCode}
            </p>
          </div>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            Hết hạn lúc {formatTimeVi(issuedPairing.expiresAt)}
          </span>
        </div>
      )}

      {!matchedOutcome && (
        <div className="flex min-h-48 flex-col items-center justify-center gap-2 border-t border-border px-4 py-8 text-center mt-5">
          <Camera className="mb-2 size-8 text-subtle-foreground" />
          <h2 className="text-lg font-semibold text-foreground">
            {pairedForScan ? 'Sẵn sàng nhận diện' : 'Chưa bật camera'}
          </h2>
          <p className="max-w-sm text-sm leading-6 text-muted-foreground">
            {pairedForScan
              ? 'Kết quả sẽ xuất hiện khi khách nhìn vào camera.'
              : 'Mở camera máy tính để bắt đầu, hoặc tìm hội viên bên cạnh để ghi nhận thủ công.'}
          </p>
        </div>
      )}
      {matchedOutcome && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
          <div className="flex items-center gap-2.5">
            {matchedOutcome.checkin.status === CheckinStatus.ACCEPTED ? (
              <CheckCircle2 className="size-4 shrink-0 text-status-success" />
            ) : (
              <XCircle className="size-4 shrink-0 text-status-danger" />
            )}
            <div className="text-sm">
              <span className="font-semibold text-foreground">
                {matchedOutcome.checkin.memberFullName}
              </span>{' '}
              <span className="font-mono text-muted-foreground tabular-nums">
                ({matchedOutcome.checkin.memberCode})
              </span>
              <span className="mx-1.5 text-subtle-foreground">·</span>
              <span
                className={cn(
                  matchedOutcome.checkin.status === CheckinStatus.ACCEPTED
                    ? 'text-status-success'
                    : 'text-status-danger',
                )}
              >
                {matchedOutcome.checkin.status === CheckinStatus.ACCEPTED
                  ? `Cho phép vào tập${matchedOutcome.checkin.planName ? ` (${matchedOutcome.checkin.planName})` : ''}`
                  : (matchedOutcome.checkin.rejectionReason ??
                    'Từ chối vào tập')}
              </span>
            </div>
          </div>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatTimeVi(matchedOutcome.evaluatedAt)}
          </span>
        </div>
      )}

      {matchedOutcome && displayEvent && (
        <div className="mt-3 border-t border-line-tint/10 pt-3">
          {photos?.eventId === displayEvent.eventId &&
          Date.parse(photos.expiresAt) > Date.now() ? (
            <div className="grid max-w-xl grid-cols-2 gap-4">
              <figure>
                <Image
                  src={photos.capturedPhotoDataUrl}
                  alt="Ảnh chụp tại trạm"
                  width={144}
                  height={180}
                  unoptimized
                  referrerPolicy="no-referrer"
                  className="aspect-[4/5] h-auto w-full rounded-xl bg-black object-cover"
                />
                <figcaption className="mt-1 text-xs text-muted-foreground">
                  Ảnh vừa chụp
                </figcaption>
              </figure>
              <figure>
                {photos.referencePhotoUrl ? (
                  <Image
                    src={photos.referencePhotoUrl}
                    alt="Ảnh hồ sơ đã đăng ký"
                    width={144}
                    height={180}
                    unoptimized
                    referrerPolicy="no-referrer"
                    className="aspect-[4/5] h-auto w-full rounded-xl bg-black object-cover"
                    onError={() =>
                      setPhotos((prev) =>
                        prev ? { ...prev, referencePhotoUrl: null } : prev,
                      )
                    }
                  />
                ) : (
                  <div className="flex aspect-[4/5] w-full items-center justify-center rounded-xl border border-border p-3 text-center text-xs text-muted-foreground">
                    Chưa tải được ảnh hồ sơ
                  </div>
                )}
                <figcaption className="mt-1 text-xs text-muted-foreground">
                  Ảnh hồ sơ
                </figcaption>
              </figure>
            </div>
          ) : photoLoading ? (
            <p className="text-xs text-muted-foreground">
              Đang tải ảnh đối chiếu…
            </p>
          ) : photoError ? (
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span>{photoError}</span>
              <button
                type="button"
                onClick={() => void loadPhotos(displayEvent, true)}
                className="text-foreground underline"
              >
                Tải lại ảnh
              </button>
            </div>
          ) : null}
        </div>
      )}

      {unmatchedOutcome && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line-tint/10 pt-2.5 text-xs text-secondary-foreground">
          <span>
            Lượt quét gần nhất:{' '}
            {describeNonMatchedDeskOutcome(unmatchedOutcome.outcome)}
          </span>
          <span className="font-mono text-muted-foreground tabular-nums">
            {formatTimeVi(unmatchedOutcome.evaluatedAt)}
          </span>
        </div>
      )}

      {errorMessage && (
        <p role="alert" className="mt-2.5 text-xs text-status-danger">
          {errorMessage}
        </p>
      )}
    </section>
  );
}
