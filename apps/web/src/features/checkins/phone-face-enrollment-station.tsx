'use client';
import { ThemeSelect } from '@/components/shared/theme-select';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  FlipHorizontal,
  Link2Off,
  RefreshCw,
  RotateCcw,
  Send,
  Smartphone,
  Trash2,
} from 'lucide-react';
import {
  CAMERA_GRANT_HEADER,
  CAMERA_STATION_V2_RULES,
  CameraGrantPurpose,
  cameraGrantAllowsOperation,
  UserRole,
  type CameraChallengeIssuedResponse,
  type CameraGrantIssuedResponse,
  type CameraGrantSummary,
  type CameraPhoneCaptureAssignment,
  type CameraPhoneStationState,
  type MemberFaceConflict,
  type PhoneEnrollmentUploadResponse,
} from '@gym/contracts';
import { resolveStationId } from './station';
import { FaceConflicts } from '@/features/members/face-conflicts';
import { getFaceConflicts } from '@/features/members/member-photo-flow';
import { cn } from '@/lib/utils';
import { apiClient, ApiClientError } from '@/services/api-client';
import { useAuthStore } from '@/stores/auth-store';
import {
  PHONE_CAPTURE_POSE_STEPS,
  PhoneCaptureValidationError,
  buildEnrollmentMultipartFormData,
  buildFrontCameraConstraints,
  captureStableCompressedSample,
  classifyPhoneCameraError,
  createObjectUrlRegistry,
  createSingleFlightEnrollmentUploader,
  isPhoneVideoReady,
  stopMediaStreamTracks,
  type ClassifiedPhoneCameraError,
  type PreparedPhoneCaptureSample,
} from './phone-enrollment-capture';

const DEVICE_STORAGE_KEY = 'aura_phone_station_device_v2';
const GRANT_STORAGE_KEY = 'aura_phone_station_grant_v2';
const HEARTBEAT_INTERVAL_MS = 10_000;

interface StoredPhoneEnrollmentGrant {
  stationId: string;
  deviceId: string;
  grantToken: string;
  grant: CameraGrantSummary;
}

interface PendingSubmissionEnvelope {
  captureSessionId: string;
  sampleFingerprint: string;
  requestId: string;
  challengeToken: string;
  formData: FormData;
}

function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return 'dev_phone_enroll_default';
  try {
    const existing = window.sessionStorage.getItem(DEVICE_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
      return existing;
    }
    const randomPart = Array.from(crypto.getRandomValues(new Uint8Array(10)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const created = `dev_iphone_${randomPart}`;
    window.sessionStorage.setItem(DEVICE_STORAGE_KEY, created);
    return created;
  } catch {
    return `dev_iphone_${Math.random().toString(36).slice(2, 14)}`;
  }
}

function createOperationRequestId(): string {
  const bytes = Array.from(crypto.getRandomValues(new Uint8Array(12)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `penr_${bytes}`;
}

function readStoredGrant(
  expectedStationId: string,
): StoredPhoneEnrollmentGrant | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(GRANT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPhoneEnrollmentGrant>;
    if (
      !parsed ||
      parsed.stationId !== expectedStationId ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.grantToken !== 'string' ||
      !parsed.grant ||
      !cameraGrantAllowsOperation(
        parsed.grant.purpose,
        CameraGrantPurpose.ENROLL_CAPTURE,
      )
    ) {
      return null;
    }
    if (Date.parse(parsed.grant.expiresAt) <= Date.now()) {
      window.sessionStorage.removeItem(GRANT_STORAGE_KEY);
      return null;
    }
    return parsed as StoredPhoneEnrollmentGrant;
  } catch {
    return null;
  }
}

function saveStoredGrant(value: StoredPhoneEnrollmentGrant | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!value) {
      window.sessionStorage.removeItem(GRANT_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(GRANT_STORAGE_KEY, JSON.stringify(value));
    }
  } catch {
    // Ignore storage quota errors in private browsing
  }
}

function formatBytesCompact(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function PhoneFaceEnrollmentStation() {
  const params = useSearchParams();
  const router = useRouter();
  const initialStation = resolveStationId(params.get('station'));

  const { user, isAuthenticated } = useAuthStore();
  const [isHydrated, setIsHydrated] = useState(() =>
    typeof window === 'undefined' ? false : useAuthStore.persist.hasHydrated(),
  );
  useEffect(() => {
    const unsub = useAuthStore.persist.onFinishHydration(() => {
      setIsHydrated(true);
    });
    return unsub;
  }, []);
  const hasStaffRole = Boolean(
    user?.roles?.some(
      (role) => role === UserRole.ADMIN || role === UserRole.STAFF,
    ),
  );

  const [stationId, setStationId] = useState(initialStation);
  const [pairingCode, setPairingCode] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);

  const [grantState, setGrantState] =
    useState<StoredPhoneEnrollmentGrant | null>(() =>
      readStoredGrant(initialStation),
    );
  const [activeCapture, setActiveCapture] =
    useState<CameraPhoneCaptureAssignment | null>(null);

  const [cameraOpen, setCameraOpen] = useState(false);
  const [videoFrameReady, setVideoFrameReady] = useState(false);
  const [mirrorPreview, setMirrorPreview] = useState(true);
  const [cameraAccessError, setCameraAccessError] =
    useState<ClassifiedPhoneCameraError | null>(null);

  const [samples, setSamples] = useState<
    Array<PreparedPhoneCaptureSample | null>
  >([null, null, null]);
  const [selectedStepIdx, setSelectedStepIdx] = useState<number>(0);
  const [capturingSample, setCapturingSample] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<MemberFaceConflict[]>([]);
  const [completedUpload, setCompletedUpload] =
    useState<PhoneEnrollmentUploadResponse | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const urlRegistryRef = useRef(createObjectUrlRegistry());
  const uploaderRef = useRef(createSingleFlightEnrollmentUploader());
  const pendingEnvelopeRef = useRef<PendingSubmissionEnvelope | null>(null);
  const currentCaptureIdRef = useRef<string | null>(null);
  const aliveRef = useRef(true);
  const cameraEpochRef = useRef(0);

  const stopCameraOnly = useCallback(() => {
    cameraEpochRef.current += 1;
    stopMediaStreamTracks(streamRef.current, videoRef.current);
    streamRef.current = null;
    setCameraOpen(false);
    setVideoFrameReady(false);
  }, []);

  const clearSamplesAndUrls = useCallback(() => {
    urlRegistryRef.current.revokeAll();
    pendingEnvelopeRef.current = null;
    setSamples([null, null, null]);
    setSelectedStepIdx(0);
  }, []);

  const releaseAllMediaResources = useCallback(() => {
    stopCameraOnly();
    clearSamplesAndUrls();
  }, [clearSamplesAndUrls, stopCameraOnly]);

  // Stop camera tracks & revoke object URLs on page hide, tab switch, or unmount (iPhone Safari lifecycle)
  useEffect(() => {
    aliveRef.current = true;
    const videoEl = videoRef.current;
    const urlRegistry = urlRegistryRef.current;

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopCameraOnly();
      }
    };
    const handlePageHide = () => {
      stopMediaStreamTracks(streamRef.current, videoRef.current);
      streamRef.current = null;
      urlRegistry.revokeAll();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      aliveRef.current = false;
      cameraEpochRef.current += 1;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      stopMediaStreamTracks(streamRef.current, videoEl);
      streamRef.current = null;
      urlRegistry.revokeAll();
    };
  }, [stopCameraOnly]);

  const handleGrantInvalidated = useCallback(
    (reasonMessage: string) => {
      releaseAllMediaResources();
      saveStoredGrant(null);
      setGrantState(null);
      setActiveCapture(null);
      currentCaptureIdRef.current = null;
      setErrorMessage(reasonMessage);
    },
    [releaseAllMediaResources],
  );

  const syncHeartbeat = useCallback(async () => {
    if (!grantState) return;
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }

    try {
      const hb = await apiClient.post<CameraPhoneStationState>(
        '/checkins/camera/v2/phone/heartbeat',
        {
          stationId: grantState.stationId,
          deviceId: grantState.deviceId,
        },
        {
          headers: {
            [CAMERA_GRANT_HEADER]: grantState.grantToken,
          },
        },
      );

      if (!aliveRef.current) return;
      const nextCapture = hb.activeCaptureAssignment ?? null;
      const prevCaptureId = currentCaptureIdRef.current;
      const nextCaptureId = nextCapture?.captureSessionId ?? null;

      if (prevCaptureId !== nextCaptureId) {
        currentCaptureIdRef.current = nextCaptureId;
        clearSamplesAndUrls();
        setConflicts([]);
        setErrorMessage(null);
        if (nextCaptureId) {
          setCompletedUpload(null);
          setNotice('Quầy lễ tân đã mở phiên chụp mới. Sẵn sàng chụp 3 góc.');
        } else if (prevCaptureId && !completedUpload) {
          stopCameraOnly();
          setNotice('Phiên chụp tại quầy đã đóng hoặc hết hạn.');
        }
      }

      setActiveCapture(nextCapture);
      if (!nextCapture && hb.grant.purpose === CameraGrantPurpose.STATION) {
        releaseAllMediaResources();
        router.replace(
          '/camera/scan?station=' +
            encodeURIComponent(grantState.stationId) +
            '&resume=1',
        );
      }
    } catch (err) {
      if (
        err instanceof ApiClientError &&
        (err.status === 401 || err.status === 403)
      ) {
        handleGrantInvalidated(
          'Phiên ghép nối điện thoại đã hết hạn hoặc được thu hồi tại quầy. Vui lòng nhập mã mới.',
        );
      }
    }
  }, [
    clearSamplesAndUrls,
    completedUpload,
    grantState,
    handleGrantInvalidated,
    stopCameraOnly,
    releaseAllMediaResources,
    router,
  ]);

  useEffect(() => {
    if (!grantState || !isAuthenticated || !hasStaffRole) return;
    const kickoff = window.setTimeout(() => {
      void syncHeartbeat();
    }, 0);
    const timer = window.setInterval(() => {
      void syncHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    return () => {
      window.clearTimeout(kickoff);
      window.clearInterval(timer);
    };
  }, [grantState, hasStaffRole, isAuthenticated, syncHeartbeat]);

  const markVideoReady = useCallback(() => {
    if (isPhoneVideoReady(videoRef.current)) {
      setVideoFrameReady(true);
    }
  }, []);

  useEffect(() => {
    if (cameraOpen && videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      void videoRef.current
        .play()
        .then(() => {
          markVideoReady();
        })
        .catch(() => undefined);
    }
  }, [cameraOpen, markVideoReady]);

  const openFrontCamera = async () => {
    setErrorMessage(null);
    setCameraAccessError(null);

    const hasMedia =
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia);
    const isSecure =
      typeof window !== 'undefined' ? window.isSecureContext : true;

    if (!isSecure || !hasMedia) {
      setCameraAccessError(
        classifyPhoneCameraError(null, {
          isSecureContext: isSecure,
          protocol:
            typeof window !== 'undefined' ? window.location.protocol : 'http:',
          hostname:
            typeof window !== 'undefined' ? window.location.hostname : '',
          hasMediaDevices: hasMedia,
        }),
      );
      return;
    }

    try {
      stopCameraOnly();
      const openingEpoch = cameraEpochRef.current;
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(
          buildFrontCameraConstraints(),
        );
      } catch (primaryErr) {
        const name =
          typeof primaryErr === 'object' &&
          primaryErr !== null &&
          'name' in primaryErr
            ? String((primaryErr as { name?: unknown }).name)
            : '';
        if (name === 'OverconstrainedError') {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: 'user' },
          });
        } else {
          throw primaryErr;
        }
      }

      if (
        !aliveRef.current ||
        cameraEpochRef.current !== openingEpoch ||
        document.visibilityState === 'hidden'
      ) {
        stopMediaStreamTracks(stream, null);
        return;
      }
      streamRef.current = stream;
      setVideoFrameReady(false);
      setCameraOpen(true);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        void videoRef.current
          .play()
          .then(() => {
            markVideoReady();
          })
          .catch(() => undefined);
      }
    } catch (err) {
      setCameraAccessError(
        classifyPhoneCameraError(err, {
          isSecureContext: window.isSecureContext,
          protocol: window.location.protocol,
          hostname: window.location.hostname,
          hasMediaDevices: true,
        }),
      );
    }
  };

  const resumeAttemptedRef = useRef(false);
  const openCameraActionRef = useRef(openFrontCamera);
  useEffect(() => {
    openCameraActionRef.current = openFrontCamera;
  });
  useEffect(() => {
    if (
      params.get('resume') !== '1' ||
      resumeAttemptedRef.current ||
      !(
        grantState &&
        activeCapture &&
        isHydrated &&
        isAuthenticated &&
        hasStaffRole
      )
    )
      return;
    const timer = window.setTimeout(() => {
      resumeAttemptedRef.current = true;
      void openCameraActionRef.current();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    params,
    grantState,
    isHydrated,
    isAuthenticated,
    hasStaffRole,
    activeCapture,
  ]);

  const handleRedeemPairing = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalizedStation = stationId.trim();
    const rawTrimmedCode = pairingCode.trim().toUpperCase();
    const compactSymbols = rawTrimmedCode.replace(/[^A-Z0-9]/g, '');

    if (
      !normalizedStation ||
      compactSymbols.length < CAMERA_STATION_V2_RULES.pairingCodeMinLength ||
      pairingBusy
    ) {
      setErrorMessage(
        'Vui lòng nhập đầy đủ mã ghép nối hiển thị tại màn hình quầy.',
      );
      return;
    }

    setPairingBusy(true);
    setErrorMessage(null);
    setNotice(null);

    try {
      const deviceId = getOrCreateDeviceId();
      const redeemed = await apiClient.post<CameraGrantIssuedResponse>(
        '/checkins/camera/v2/pairings/redeem',
        {
          stationId: normalizedStation,
          pairingCode: rawTrimmedCode,
          deviceId,
        },
      );

      if (
        !cameraGrantAllowsOperation(
          redeemed.grant.purpose,
          CameraGrantPurpose.ENROLL_CAPTURE,
        )
      ) {
        await apiClient
          .post(
            '/checkins/camera/v2/phone/disconnect',
            { stationId: normalizedStation, deviceId },
            { headers: { [CAMERA_GRANT_HEADER]: redeemed.grantToken } },
          )
          .catch(() => undefined);
        setErrorMessage(
          'Mã ghép nối này không dành cho chế độ chụp đăng ký khuôn mặt. Nhờ quầy cấp mã đăng ký khuôn mặt.',
        );
        return;
      }

      const nextGrant: StoredPhoneEnrollmentGrant = {
        stationId: normalizedStation,
        deviceId,
        grantToken: redeemed.grantToken,
        grant: redeemed.grant,
      };
      saveStoredGrant(nextGrant);
      setGrantState(nextGrant);
      setPairingCode('');
      setNotice(
        'Đã ghép nối với quầy lễ tân. Chờ quầy mở phiên chụp cho hội viên.',
      );
    } catch (err) {
      setErrorMessage(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể ghép nối điện thoại. Vui lòng kiểm tra mã và thử lại.',
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const handleDisconnect = async () => {
    const active = grantState;
    releaseAllMediaResources();
    saveStoredGrant(null);
    setGrantState(null);
    setActiveCapture(null);
    currentCaptureIdRef.current = null;
    setCompletedUpload(null);
    setConflicts([]);
    setNotice('Đã ngắt kết nối trạm điện thoại.');

    if (active) {
      await apiClient
        .post(
          '/checkins/camera/v2/phone/disconnect',
          {
            stationId: active.stationId,
            deviceId: active.deviceId,
          },
          {
            headers: {
              [CAMERA_GRANT_HEADER]: active.grantToken,
            },
          },
        )
        .catch(() => undefined);
    }
  };

  const handleCaptureCurrentPose = async () => {
    if (
      !cameraOpen ||
      !videoFrameReady ||
      capturingSample ||
      submitting ||
      !activeCapture
    ) {
      return;
    }

    const poseStep =
      PHONE_CAPTURE_POSE_STEPS[selectedStepIdx] ?? PHONE_CAPTURE_POSE_STEPS[0]!;
    setCapturingSample(true);
    setErrorMessage(null);
    setNotice(null);

    try {
      const captured = await captureStableCompressedSample({
        video: videoRef.current,
        ordinal: poseStep.ordinal,
        pose: poseStep.pose,
        urlRegistry: urlRegistryRef.current,
      });

      pendingEnvelopeRef.current = null;
      setSamples((prev) => {
        const copy = [...prev];
        const previousSample = copy[selectedStepIdx];
        if (previousSample) {
          urlRegistryRef.current.revoke(previousSample.previewUrl);
        }
        copy[selectedStepIdx] = captured;

        const nextEmpty = copy.findIndex((item) => item === null);
        if (nextEmpty !== -1) {
          setSelectedStepIdx(nextEmpty);
        }
        return copy;
      });
    } catch (err) {
      if (err instanceof PhoneCaptureValidationError) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage(
          'Không thể chụp mẫu ảnh rõ nét. Vui lòng giữ yên và thử lại.',
        );
      }
    } finally {
      setCapturingSample(false);
    }
  };

  const handleRetakeSlot = (slotIdx: number) => {
    if (submitting) return;
    pendingEnvelopeRef.current = null;
    setErrorMessage(null);
    setConflicts([]);
    setSamples((prev) => {
      const copy = [...prev];
      const existing = copy[slotIdx];
      if (existing) {
        urlRegistryRef.current.revoke(existing.previewUrl);
      }
      copy[slotIdx] = null;
      return copy;
    });
    setSelectedStepIdx(slotIdx);
    if (!cameraOpen) {
      void openFrontCamera();
    }
  };

  const readySamples = useMemo(
    () =>
      samples.filter(
        (item): item is PreparedPhoneCaptureSample => item !== null,
      ),
    [samples],
  );
  const allThreeCaptured = readySamples.length === 3;

  const handleSubmitEnrollment = async () => {
    if (
      !grantState ||
      !activeCapture ||
      !allThreeCaptured ||
      submitting ||
      uploaderRef.current.isInFlight()
    ) {
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    setNotice(null);
    setConflicts([]);

    const sampleFingerprint = readySamples
      .map((s) => `${s.ordinal}:${s.pose}:${s.byteLength}:${s.qualityUsed}`)
      .join('|');

    try {
      const response = await uploaderRef.current.run(async () => {
        let envelope = pendingEnvelopeRef.current;
        if (
          !envelope ||
          envelope.captureSessionId !== activeCapture.captureSessionId ||
          envelope.sampleFingerprint !== sampleFingerprint
        ) {
          const challenge = await apiClient.post<CameraChallengeIssuedResponse>(
            '/checkins/camera/v2/phone/challenges',
            {
              stationId: grantState.stationId,
              deviceId: grantState.deviceId,
              purpose: CameraGrantPurpose.ENROLL_CAPTURE,
              captureSessionId: activeCapture.captureSessionId,
            },
            {
              headers: {
                [CAMERA_GRANT_HEADER]: grantState.grantToken,
              },
            },
          );

          const requestId = createOperationRequestId();
          const { formData } = buildEnrollmentMultipartFormData({
            stationId: grantState.stationId,
            deviceId: grantState.deviceId,
            captureSessionId: activeCapture.captureSessionId,
            requestId,
            challengeToken: challenge.challengeToken,
            samples: readySamples,
          });

          envelope = {
            captureSessionId: activeCapture.captureSessionId,
            sampleFingerprint,
            requestId,
            challengeToken: challenge.challengeToken,
            formData,
          };
          pendingEnvelopeRef.current = envelope;
        }

        return apiClient.post<PhoneEnrollmentUploadResponse>(
          '/checkins/camera/v2/phone/enrollments',
          envelope.formData,
          {
            headers: {
              [CAMERA_GRANT_HEADER]: grantState.grantToken,
            },
          },
        );
      });

      pendingEnvelopeRef.current = null;
      releaseAllMediaResources();
      setActiveCapture(null);
      currentCaptureIdRef.current = null;
      setCompletedUpload(response);
      setNotice('Đã xác thực và chuyển mẫu khuôn mặt về màn hình lễ tân.');
      if (grantState.grant.purpose === CameraGrantPurpose.STATION)
        router.replace(
          '/camera/scan?station=' +
            encodeURIComponent(grantState.stationId) +
            '&resume=1',
        );
    } catch (err) {
      pendingEnvelopeRef.current = null;
      if (err instanceof PhoneCaptureValidationError) {
        setErrorMessage(err.message);
      } else if (err instanceof ApiClientError) {
        if (err.status === 401) {
          handleGrantInvalidated(
            'Phiên ghép nối hoặc phiên chụp đã hết hiệu lực. Vui lòng kiểm tra lại với quầy lễ tân.',
          );
          return;
        }
        setConflicts(getFaceConflicts(err));
        setErrorMessage(err.message);
      } else {
        setErrorMessage(
          'Không thể gửi mẫu đăng ký khuôn mặt. Vui lòng kiểm tra kết nối Wi-Fi và thử lại.',
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  const currentPoseStep =
    PHONE_CAPTURE_POSE_STEPS[selectedStepIdx] ?? PHONE_CAPTURE_POSE_STEPS[0]!;

  if (!isHydrated) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-background px-4 text-sm text-muted-foreground">
        Đang kiểm tra phiên làm việc…
      </main>
    );
  }

  if (!isAuthenticated || !hasStaffRole) {
    return (
      <main className="mx-auto flex min-h-[100dvh] max-w-md flex-col justify-center bg-background px-5 py-8 text-foreground">
        <div className="rounded-xl border border-line-tint/10 bg-card p-5 space-y-4">
          <h1 className="font-heading text-xl font-bold uppercase tracking-wide text-foreground">
            Trạm chụp ảnh hội viên
          </h1>
          <p className="text-sm leading-relaxed text-secondary-foreground">
            Đăng nhập bằng tài khoản lễ tân hoặc quản trị viên trên điện thoại
            trước khi ghép nối với máy tính tại quầy.
          </p>
          <Link
            href="/login?next=/camera/enroll"
            className="inline-flex h-11 w-full items-center justify-center rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover"
          >
            Đăng nhập tài khoản quầy
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-[100dvh] bg-background text-foreground pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))]">
      <div className="mx-auto flex w-full max-w-md flex-col gap-3.5">
        {/* Thanh trạng thái gọn cho màn hình dọc iPhone */}
        <header className="flex items-center justify-between border-b border-line-tint/[0.08] pb-3">
          <div>
            <h1 className="font-heading text-lg font-bold uppercase tracking-wide text-foreground">
              Đăng ký khuôn mặt
            </h1>
            <p className="font-mono text-xs text-muted-foreground tabular-nums">
              Trạm: {stationId}
            </p>
          </div>
          {grantState && (
            <button
              type="button"
              onClick={() => void handleDisconnect()}
              disabled={submitting}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-tint/10 bg-card px-3 text-xs font-medium text-secondary-foreground hover:border-line-tint/25 hover:text-foreground disabled:opacity-50"
            >
              <Link2Off className="h-3.5 w-3.5 text-muted-foreground" />
              Ngắt trạm
            </button>
          )}
          <ThemeSelect compact />
        </header>

        {notice && (
          <div
            role="status"
            className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-status-success"
          >
            {notice}
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-status-danger"
          >
            <p>{errorMessage}</p>
            <FaceConflicts conflicts={conflicts} />
          </div>
        )}

        {/* Chưa ghép nối: Form nhập mã 8 ký tự từ quầy */}
        {!grantState ? (
          <form
            onSubmit={handleRedeemPairing}
            className="rounded-xl border border-line-tint/[0.08] bg-card p-4 space-y-3.5"
          >
            <div>
              <label
                htmlFor="enroll-station-id"
                className="mb-1 block text-xs font-medium text-secondary-foreground"
              >
                Mã trạm tại quầy
              </label>
              <input
                id="enroll-station-id"
                type="text"
                value={stationId}
                onChange={(e) => {
                  const next = e.target.value;
                  setStationId(next);
                  setGrantState(readStoredGrant(next.trim()));
                }}
                disabled={pairingBusy}
                className="h-10 w-full rounded-lg border border-line-tint/10 bg-muted px-3 font-mono text-sm text-foreground focus:border-primary focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="enroll-pairing-code"
                className="mb-1 block text-xs font-medium text-secondary-foreground"
              >
                Mã ghép nối từ màn hình quầy
              </label>
              <input
                id="enroll-pairing-code"
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                autoComplete="off"
                autoCorrect="off"
                maxLength={24}
                value={pairingCode}
                onChange={(e) => setPairingCode(e.target.value.toUpperCase())}
                placeholder="VD: ABCD-EFGH-JKLM-NPQR"
                disabled={pairingBusy}
                className="h-12 w-full rounded-lg border border-line-tint/15 bg-muted px-3.5 text-center font-mono text-base font-bold tracking-[0.14em] text-foreground uppercase tabular-nums placeholder:tracking-normal placeholder:text-subtle-foreground focus:border-primary focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={
                pairingBusy ||
                pairingCode.replace(/[^A-Za-z0-9]/g, '').length <
                  CAMERA_STATION_V2_RULES.pairingCodeMinLength
              }
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
            >
              <Smartphone className="h-4 w-4" />
              {pairingBusy ? 'Đang ghép nối…' : 'Ghép nối điện thoại'}
            </button>
          </form>
        ) : !activeCapture ? (
          /* Đã ghép nối nhưng đang chờ quầy mở phiên chụp */
          <section className="rounded-xl border border-line-tint/[0.08] bg-card p-5 space-y-4">
            {completedUpload ? (
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-1.5 text-sm font-semibold text-status-success">
                  <Check className="h-4 w-4" />
                  Đã hoàn tất gửi {completedUpload.acceptedSampleCount} ảnh mẫu
                </div>
                <p className="text-xs leading-relaxed text-secondary-foreground">
                  {completedUpload.outcome === 'ENROLLED_ACTIVE'
                    ? 'Ảnh khuôn mặt mới đã được cập nhật cho hội viên. Bạn có thể đặt điện thoại xuống hoặc chờ lượt tiếp theo.'
                    : 'Mẫu khuôn mặt đã sẵn sàng trên màn hình quầy. Lễ tân bấm Hoàn tất đăng ký trên máy tính để kích hoạt thẻ.'}
                </p>
              </div>
            ) : (
              <div className="space-y-1">
                <p className="text-sm font-semibold text-foreground">
                  Đang chờ quầy lễ tân mở phiên chụp
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Trên máy tính quầy, tích xác nhận đồng ý của hội viên và bấm
                  Mở phiên chụp 3 góc.
                </p>
              </div>
            )}

            <button
              type="button"
              onClick={() => void syncHeartbeat()}
              className="inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-lg border border-line-tint/10 bg-muted px-3 text-xs font-semibold text-secondary-foreground hover:border-line-tint/25 hover:text-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5 text-primary" />
              Kiểm tra phiên chụp ngay
            </button>
          </section>
        ) : (
          /* Phiên chụp đang mở: Hướng dẫn chụp 3 góc khuôn mặt */
          <section className="space-y-3">
            {/* Thanh 3 bước góc chụp */}
            <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-line-tint/[0.08] bg-card p-1.5">
              {PHONE_CAPTURE_POSE_STEPS.map((step, idx) => {
                const captured = samples[idx];
                const isSelected = selectedStepIdx === idx;
                return (
                  <button
                    key={step.pose}
                    type="button"
                    disabled={submitting}
                    onClick={() => setSelectedStepIdx(idx)}
                    className={cn(
                      'flex flex-col items-center rounded-lg px-2 py-2 text-center transition-colors',
                      isSelected
                        ? 'bg-primary text-primary-foreground'
                        : captured
                          ? 'bg-emerald-500/15 text-status-success'
                          : 'bg-muted text-muted-foreground',
                    )}
                  >
                    <span className="font-mono text-[11px] font-bold tabular-nums">
                      {captured
                        ? `✓ Mẫu ${step.ordinal}`
                        : `Mẫu ${step.ordinal}`}
                    </span>
                    <span className="mt-0.5 truncate text-[11px] font-medium">
                      {step.label}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Khung camera trước tỷ lệ chân dung 3:4 */}
            <div className="theme-inverse relative mx-auto aspect-[3/4] w-full max-w-[340px] overflow-hidden rounded-2xl border border-line-tint/15 bg-card">
              {cameraOpen ? (
                <>
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    onLoadedData={markVideoReady}
                    onCanPlay={markVideoReady}
                    onPlaying={markVideoReady}
                    className={cn(
                      'h-full w-full object-cover',
                      mirrorPreview && '-scale-x-100',
                    )}
                  />
                  {/* Khung dẫn bầu dục */}
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <svg
                      viewBox="0 0 120 160"
                      className="h-full w-full text-foreground/35"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeDasharray="4 3"
                    >
                      <ellipse cx="60" cy="62" rx="31" ry="40" />
                    </svg>
                  </div>
                  <div className="absolute top-2.5 right-2.5">
                    <button
                      type="button"
                      onClick={() => setMirrorPreview((prev) => !prev)}
                      aria-label="Đảo chiều gương xem trước"
                      className={cn(
                        'inline-flex h-8 w-8 items-center justify-center rounded-lg border backdrop-blur-sm',
                        mirrorPreview
                          ? 'border-primary/60 bg-black/60 text-primary'
                          : 'border-line-tint/20 bg-black/60 text-secondary-foreground',
                      )}
                    >
                      <FlipHorizontal className="h-4 w-4" />
                    </button>
                  </div>
                  {!videoFrameReady && (
                    <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
                      <span className="rounded-full bg-black/80 px-3 py-1 text-xs text-secondary-foreground">
                        Đang khởi động ống kính trước…
                      </span>
                    </div>
                  )}
                </>
              ) : samples[selectedStepIdx] ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={samples[selectedStepIdx]!.previewUrl}
                  alt={`Mẫu ${currentPoseStep.label}`}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                  <Camera className="h-9 w-9 text-primary" />
                  <p className="text-xs leading-relaxed text-secondary-foreground">
                    Bấm mở camera trước để chụp 3 góc khuôn mặt cho hội viên.
                  </p>
                  <button
                    type="button"
                    onClick={() => void openFrontCamera()}
                    className="inline-flex h-11 items-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground hover:bg-primary-hover"
                  >
                    <Camera className="h-4 w-4" />
                    Mở camera trước
                  </button>
                </div>
              )}
            </div>

            {cameraAccessError && (
              <div
                role="alert"
                className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 space-y-2"
              >
                <p className="text-xs font-semibold text-status-warning">
                  {cameraAccessError.title}
                </p>
                <p className="text-xs leading-relaxed text-status-warning/90">
                  {cameraAccessError.guidance}
                </p>
                <button
                  type="button"
                  onClick={() => void openFrontCamera()}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-amber-400/40 bg-muted px-3 text-xs font-semibold text-foreground"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-primary" />
                  Mở lại camera
                </button>
              </div>
            )}

            {/* Hướng dẫn góc chụp hiện tại + nút bấm chụp */}
            <div className="rounded-xl border border-line-tint/[0.08] bg-card p-3.5 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-foreground">
                    Góc {currentPoseStep.ordinal}/3: {currentPoseStep.label}
                  </p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    {currentPoseStep.instruction}
                  </p>
                </div>
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {readySamples.length}/3 mẫu
                </span>
              </div>

              <div className="flex items-center gap-2">
                {cameraOpen ? (
                  <button
                    type="button"
                    disabled={!videoFrameReady || capturingSample || submitting}
                    onClick={() => void handleCaptureCurrentPose()}
                    className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                  >
                    <Camera className="h-4 w-4" />
                    {capturingSample
                      ? 'Đang kiểm tra độ nét…'
                      : samples[selectedStepIdx]
                        ? `Chụp lại mẫu ${currentPoseStep.ordinal}`
                        : `Chụp mẫu ${currentPoseStep.ordinal}`}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void openFrontCamera()}
                    className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-line-tint/15 bg-muted px-4 text-sm font-semibold text-foreground hover:border-primary disabled:opacity-50"
                  >
                    <Camera className="h-4 w-4 text-primary" />
                    Mở camera chụp tiếp
                  </button>
                )}

                {readySamples.length > 0 && (
                  <button
                    type="button"
                    disabled={submitting || capturingSample}
                    onClick={clearSamplesAndUrls}
                    aria-label="Xoá cả 3 mẫu để chụp lại từ đầu"
                    className="inline-flex h-11 items-center justify-center rounded-xl border border-line-tint/10 bg-muted px-3 text-xs font-medium text-secondary-foreground hover:text-foreground disabled:opacity-50"
                  >
                    <Trash2 className="h-4 w-4 text-status-danger" />
                  </button>
                )}
              </div>
            </div>

            {/* Xem lại nhanh 3 ảnh mẫu đã nén */}
            <div className="grid grid-cols-3 gap-2">
              {PHONE_CAPTURE_POSE_STEPS.map((step, idx) => {
                const item = samples[idx];
                return (
                  <div
                    key={step.pose}
                    className="overflow-hidden rounded-xl border border-line-tint/[0.08] bg-card"
                  >
                    <div className="aspect-[3/4] w-full bg-muted">
                      {item ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={item.previewUrl}
                          alt={step.label}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full items-center justify-center px-2 text-center text-[11px] text-subtle-foreground">
                          Chưa chụp
                        </div>
                      )}
                    </div>
                    <div className="flex items-center justify-between px-2 py-1.5 text-[11px]">
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {item
                          ? formatBytesCompact(item.byteLength)
                          : `Góc ${step.ordinal}`}
                      </span>
                      {item && (
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleRetakeSlot(idx)}
                          className="font-semibold text-primary hover:underline disabled:opacity-50"
                        >
                          Chụp lại
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Nút xác nhận gửi duy nhất cho phiên đăng ký */}
            <button
              type="button"
              disabled={!allThreeCaptured || submitting}
              onClick={() => void handleSubmitEnrollment()}
              className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Send className="h-4 w-4" />
              {submitting
                ? 'Đang kiểm tra & lưu mẫu khuôn mặt…'
                : 'Gửi 3 mẫu đăng ký về quầy'}
            </button>
          </section>
        )}
      </div>
    </main>
  );
}
