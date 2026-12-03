'use client';
import { ThemeSelect } from '@/components/shared/theme-select';

import { openCameraStream } from '@/lib/camera-stream';
import { withStationDeadline, createStationPoller } from './station-polling';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  CheckCircle2,
  FlipHorizontal,
  Link2Off,
  Loader2,
  Smartphone,
  XCircle,
} from 'lucide-react';
import {
  CAMERA_GRANT_HEADER,
  CAMERA_MEASURE_HEADER,
  CAMERA_STATION_V2_RULES,
  CameraGrantPurpose,
  cameraGrantAllowsOperation,
  CameraDeviceState,
  CheckinStatus,
  UserRole,
  type CameraChallengeIssuedResponse,
  type CameraGrantIssuedResponse,
  type CameraGrantSummary,
  type CameraPhoneScanResponse,
  type PhoneScanTimingSample,
  type CameraPhoneStationState,
} from '@gym/contracts';
import { cn } from '@/lib/utils';
import { apiClient, ApiClientError } from '@/services/api-client';
import { useAuthStore } from '@/stores/auth-store';
import {
  buildFrontCameraConstraints,
  classifyPhoneCameraError,
  isPhoneVideoReady,
  stopMediaStreamTracks,
  type ClassifiedPhoneCameraError,
} from './phone-enrollment-capture';
import {
  createAutomaticPhoneScanController,
  captureScanCompressedFrame,
  extractScanTransportError,
  isDefinitiveGrantInvalidationError,
  type AutomaticPhoneScanController,
  type PhoneScanLoopStatusSnapshot,
} from './phone-face-scan-loop';
import { resolveStationId } from './station';
import {
  createPhoneScanTimingSession,
  appendPhoneScanTiming,
  formatPhoneScanTimings,
  observePhoneTimingUiDelay,
} from './phone-scan-timing';
import { createPhoneFacePresenceDetector } from './phone-face-presence';
import {
  hasUnresolvedPhoneScan,
  markPhoneScanUnresolved,
  clearPhoneScanRecovery,
} from './phone-scan-interruption';

const SCAN_DEVICE_STORAGE_KEY = 'aura_phone_station_device_v2';
const SCAN_GRANT_STORAGE_KEY = 'aura_phone_station_grant_v2';
const HEARTBEAT_INTERVAL_MS = 2_500;

interface StoredPhoneScanGrant {
  stationId: string;
  deviceId: string;
  grantToken: string;
  grant: CameraGrantSummary;
}

function getOrCreateScanDeviceId(): string {
  if (typeof window === 'undefined') return 'dev_phone_scan_default';
  try {
    const existing = window.sessionStorage.getItem(SCAN_DEVICE_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9._:-]{8,64}$/.test(existing)) {
      return existing;
    }
    const randomPart = Array.from(crypto.getRandomValues(new Uint8Array(10)))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const created = `dev_scan_${randomPart}`;
    window.sessionStorage.setItem(SCAN_DEVICE_STORAGE_KEY, created);
    return created;
  } catch {
    return `dev_scan_${Math.random().toString(36).slice(2, 14)}`;
  }
}

function readStoredScanGrant(
  expectedStationId: string,
): StoredPhoneScanGrant | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(SCAN_GRANT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPhoneScanGrant>;
    if (
      !parsed ||
      parsed.stationId !== expectedStationId ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.grantToken !== 'string' ||
      !parsed.grant ||
      !cameraGrantAllowsOperation(parsed.grant.purpose, CameraGrantPurpose.SCAN)
    ) {
      return null;
    }
    if (Date.parse(parsed.grant.expiresAt) <= Date.now()) {
      window.sessionStorage.removeItem(SCAN_GRANT_STORAGE_KEY);
      return null;
    }
    return parsed as StoredPhoneScanGrant;
  } catch {
    return null;
  }
}

function saveStoredScanGrant(value: StoredPhoneScanGrant | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!value) {
      window.sessionStorage.removeItem(SCAN_GRANT_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(
        SCAN_GRANT_STORAGE_KEY,
        JSON.stringify(value),
      );
    }
  } catch {
    // Ignore sessionStorage quota errors in private browsing
  }
}

export function PhoneFaceScanStation() {
  const params = useSearchParams();
  const router = useRouter();
  const desktopMode = params.get('device') === 'desktop';
  const initialStation = resolveStationId(params.get('station'));
  const measurementEnabled = params.get('measure') === '1';
  const [timingSamples, setTimingSamples] = useState<PhoneScanTimingSample[]>(
    [],
  );
  const [timingCopied, setTimingCopied] = useState(false);
  const timingHandledAtRef = useRef(0);
  const latestTiming = timingSamples.at(-1);
  useEffect(() => {
    if (!measurementEnabled || !latestTiming || latestTiming.uiDelayMs !== null)
      return;
    return observePhoneTimingUiDelay(
      timingHandledAtRef.current,
      (uiDelayMs) => {
        setTimingSamples((previous) =>
          previous.at(-1) === latestTiming
            ? [...previous.slice(0, -1), { ...latestTiming, uiDelayMs }]
            : previous,
        );
      },
    );
  }, [measurementEnabled, latestTiming]);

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

  const [grantState, setGrantState] = useState<StoredPhoneScanGrant | null>(
    () => readStoredScanGrant(initialStation),
  );

  const [needsDeskReview, setNeedsDeskReview] = useState(
    () => typeof window !== 'undefined' && hasUnresolvedPhoneScan(),
  );
  const [cameraStarting, setCameraStarting] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<
    'CONNECTING' | 'ONLINE' | 'OFFLINE'
  >('CONNECTING');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [videoFrameReady, setVideoFrameReady] = useState(false);
  const [mirrorPreview, setMirrorPreview] = useState(true);
  const [cameraAccessError, setCameraAccessError] =
    useState<ClassifiedPhoneCameraError | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [scanStatus, setScanStatus] = useState<PhoneScanLoopStatusSnapshot>({
    phase: 'IDLE',
    message: 'Bấm bật camera để bắt đầu quét ra vào tự động.',
    memberCode: null,
    memberFullName: null,
    lastOutcome: null,
    checkinStatus: null,
    inFlight: false,
    pendingRequestId: null,
    canRetrySameRequest: false,
  });

  const aliveRef = useRef(true);
  const grantRef = useRef(grantState);
  useEffect(() => {
    grantRef.current = grantState;
  }, [grantState]);
  const startupRef = useRef<AbortController | null>(null);
  const actionRef = useRef<AbortController | null>(null);
  const cameraRuntimeRef = useRef(CameraDeviceState.PAUSED);
  const captureRequestedRef = useRef(false);
  const heartbeatFlightRef = useRef<Promise<boolean> | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const loopControllerRef = useRef<AutomaticPhoneScanController | null>(null);

  const stopScanAndCamera = useCallback((pauseMessage?: string) => {
    startupRef.current?.abort();
    startupRef.current = null;
    actionRef.current?.abort();
    actionRef.current = null;
    setPairingBusy(false);
    cameraRuntimeRef.current = CameraDeviceState.PAUSED;
    setCameraStarting(false);
    streamRef.current?.getVideoTracks().forEach((track) => {
      track.onended = null;
      track.onmute = null;
    });
    if (hasUnresolvedPhoneScan()) setNeedsDeskReview(true);
    loopControllerRef.current?.stopAndAbort();
    loopControllerRef.current = null;
    stopMediaStreamTracks(streamRef.current, videoRef.current);
    streamRef.current = null;
    setCameraOpen(false);
    setVideoFrameReady(false);
    if (pauseMessage) {
      setScanStatus({
        phase: 'IDLE',
        message: pauseMessage,
        memberCode: null,
        memberFullName: null,
        lastOutcome: null,
        checkinStatus: null,
        inFlight: false,
        pendingRequestId: null,
        canRetrySameRequest: false,
      });
    }
  }, []);

  const handleGrantInvalidated = useCallback(
    (reasonMessage: string) => {
      stopScanAndCamera();
      saveStoredScanGrant(null);
      setGrantState(null);
      setNotice(null);
      setErrorMessage(reasonMessage);
    },
    [stopScanAndCamera],
  );

  // Stop camera, abort active scan, and clear timers on tab hide, pagehide, or unmount
  useEffect(() => {
    aliveRef.current = true;
    const videoEl = videoRef.current;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopScanAndCamera(
          'Đã tạm dừng quét khi ẩn màn hình. Bấm bật lại camera khi sẵn sàng.',
        );
      } else {
        setConnectionStatus('CONNECTING');
      }
    };
    const handlePageHide = () => {
      stopScanAndCamera('Đã tạm dừng camera. Bấm bật lại khi trở về màn hình.');
    };
    const handlePageShow = () => {
      setConnectionStatus('CONNECTING');
      stopScanAndCamera(
        'Đã tạm dừng camera. Bấm bật lại để kiểm tra kết nối và tiếp tục.',
      );
    };
    const handleOffline = () => {
      setConnectionStatus('OFFLINE');
      stopScanAndCamera('Mất kết nối mạng. Kiểm tra Wi-Fi rồi bật lại camera.');
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pageshow', handlePageShow);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      aliveRef.current = false;
      startupRef.current?.abort();
      startupRef.current = null;
      actionRef.current?.abort();
      actionRef.current = null;
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pageshow', handlePageShow);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      loopControllerRef.current?.stopAndAbort();
      loopControllerRef.current = null;
      stopMediaStreamTracks(streamRef.current, videoEl);
      streamRef.current = null;
    };
  }, [stopScanAndCamera]);

  // Verification and heartbeats never overlap or publish an old grant's late response.
  const syncHeartbeat = useCallback(
    async (signal?: AbortSignal): Promise<boolean> => {
      if (
        !grantState ||
        !aliveRef.current ||
        document.visibilityState === 'hidden'
      )
        return false;
      if (heartbeatFlightRef.current) return heartbeatFlightRef.current;
      const captured = grantState;
      const task = (async () => {
        try {
          const hb = await withStationDeadline(
            (requestSignal) =>
              apiClient.post<CameraPhoneStationState>(
                '/checkins/camera/v2/phone/heartbeat',
                {
                  stationId: captured.stationId,
                  deviceId: captured.deviceId,
                  cameraState: cameraRuntimeRef.current,
                },
                {
                  signal: requestSignal,
                  headers: { [CAMERA_GRANT_HEADER]: captured.grantToken },
                },
              ),
            {
              signal,
              schedule: (fn, ms) => window.setTimeout(fn, ms),
              cancel: (h) => window.clearTimeout(h as number),
            },
          );
          if (
            signal?.aborted ||
            !aliveRef.current ||
            grantRef.current !== captured
          )
            return false;
          if (
            !cameraGrantAllowsOperation(
              hb.grant.purpose,
              CameraGrantPurpose.SCAN,
            )
          ) {
            handleGrantInvalidated(
              'Trạm đã chuyển sang chụp ảnh đăng ký. Vui lòng ghép nối lại trạm quét.',
            );
            return false;
          }
          setConnectionStatus('ONLINE');
          captureRequestedRef.current = Boolean(hb.activeCaptureAssignment);
          if (hb.activeCaptureAssignment) {
            // Let an already submitted scan settle; never erase uncertain writes.
            if (
              !loopControllerRef.current?.isInFlight?.() &&
              !hasUnresolvedPhoneScan()
            ) {
              stopScanAndCamera();
              router.replace(
                '/camera/enroll?station=' +
                  encodeURIComponent(captured.stationId) +
                  '&resume=1',
              );
            }
            return false;
          }
          return true;
        } catch (err) {
          if (
            signal?.aborted ||
            !aliveRef.current ||
            grantRef.current !== captured
          )
            return false;
          if (
            isDefinitiveGrantInvalidationError(extractScanTransportError(err))
          ) {
            handleGrantInvalidated(
              'Phiên camera đã hết hạn hoặc được thu hồi tại quầy. Vui lòng kết nối lại.',
            );
            return false;
          }
          setConnectionStatus('OFFLINE');
          stopScanAndCamera(
            'Mất kết nối với quầy. Kiểm tra Wi-Fi rồi bật lại camera.',
          );
          throw err;
        }
      })();
      heartbeatFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (heartbeatFlightRef.current === task)
          heartbeatFlightRef.current = null;
      }
    },
    [grantState, handleGrantInvalidated, stopScanAndCamera, router],
  );

  useEffect(() => {
    if (!grantState || !isAuthenticated || !hasStaffRole) return;
    const expected = grantState;
    const poller = createStationPoller({
      task: async (signal) => {
        await syncHeartbeat(signal);
      },
      intervalMs: HEARTBEAT_INTERVAL_MS,
      schedule: (fn, ms) => window.setTimeout(fn, ms),
      cancel: (h) => window.clearTimeout(h as number),
      onError: () => {
        if (aliveRef.current && grantRef.current === expected) {
          setConnectionStatus('OFFLINE');
          stopScanAndCamera(
            'Mất kết nối với quầy. Kiểm tra Wi-Fi rồi bật lại camera.',
          );
        }
      },
    });
    const visible = () => {
      if (document.visibilityState === 'hidden') poller.stop();
      else poller.start();
    };
    const pause = () => poller.stop();
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('offline', pause);
    window.addEventListener('online', visible);
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', visible);
    visible();
    return () => {
      poller.stop();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('offline', pause);
      window.removeEventListener('online', visible);
      window.removeEventListener('pagehide', pause);
      window.removeEventListener('pageshow', visible);
    };
  }, [
    grantState,
    hasStaffRole,
    isAuthenticated,
    syncHeartbeat,
    stopScanAndCamera,
  ]);

  useEffect(() => {
    let cancelled = false;
    if (isHydrated && (!isAuthenticated || !hasStaffRole)) {
      saveStoredScanGrant(null);
      // Auth hydration comes from the external store; defer UI reconciliation and
      // discard it if authentication changes again before the microtask runs.
      void Promise.resolve().then(() => {
        if (cancelled) return;
        stopScanAndCamera('Vui lòng đăng nhập lễ tân để tiếp tục.');
        setGrantState(null);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [isHydrated, isAuthenticated, hasStaffRole, stopScanAndCamera]);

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

  // Start automatic single-flight scan loop once camera frames & SCAN grant are ready
  useEffect(() => {
    if (!cameraOpen || !videoFrameReady || !grantState || needsDeskReview) {
      loopControllerRef.current?.stopAndAbort();
      loopControllerRef.current = null;
      return;
    }

    const timingSession = measurementEnabled
      ? createPhoneScanTimingSession({
          onSample: (sample, handledAt) => {
            timingHandledAtRef.current = handledAt;
            setTimingSamples((previous) =>
              appendPhoneScanTiming(previous, sample),
            );
            setTimingCopied(false);
          },
        })
      : null;
    const requestChallenge = (signal: AbortSignal) => {
      if (captureRequestedRef.current)
        throw new Error('Quầy đang yêu cầu chụp ảnh hồ sơ.');
      return apiClient.post<CameraChallengeIssuedResponse>(
        '/checkins/camera/v2/phone/challenges',
        {
          stationId: grantState.stationId,
          deviceId: grantState.deviceId,
          purpose: CameraGrantPurpose.SCAN,
        },
        {
          signal,
          headers: {
            [CAMERA_GRANT_HEADER]: grantState.grantToken,
          },
        },
      );
    };
    const submitScan = async (formData: FormData, signal: AbortSignal) => {
      // Persist before sending: hiding/reloading Safari must not silently create a new visit.
      // If browser storage is unavailable, fail before the network write.
      const requestId = String(formData.get('requestId'));
      try {
        markPhoneScanUnresolved(requestId);
      } catch (err) {
        setNeedsDeskReview(true);
        throw err;
      }
      try {
        const response = await apiClient.post<CameraPhoneScanResponse>(
          '/checkins/camera/v2/scan',
          formData,
          {
            signal,
            headers: {
              [CAMERA_GRANT_HEADER]: grantState.grantToken,
              ...(measurementEnabled ? { [CAMERA_MEASURE_HEADER]: '1' } : {}),
            },
          },
        );
        clearPhoneScanRecovery(undefined, requestId);
        return response;
      } catch (err) {
        // A capture-mode fence is an authoritative pre-commit rejection.
        if (
          extractScanTransportError(err).code ===
          'CAPTURE_SESSION_INVALID_STATE'
        )
          clearPhoneScanRecovery(undefined, requestId);
        throw err;
      }
    };

    const presenceDetector = createPhoneFacePresenceDetector();
    const controller = createAutomaticPhoneScanController({
      stationId: grantState.stationId,
      deviceId: grantState.deviceId,
      getVideo: () => videoRef.current,
      probePresence: (video, signal) =>
        timingSession
          ? timingSession.probe(() => presenceDetector.probe(video, signal))
          : presenceDetector.probe(video, signal),
      isDocumentHidden: () =>
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden',
      captureFrame: timingSession
        ? (video) =>
            timingSession.capture(() => captureScanCompressedFrame({ video }))
        : undefined,
      issueChallenge: (signal) =>
        timingSession
          ? timingSession.challenge(() => requestChallenge(signal))
          : requestChallenge(signal),
      submitScanMultipart: (formData, signal) =>
        timingSession
          ? timingSession.request(() => submitScan(formData, signal))
          : submitScan(formData, signal),
      onStatusChange: (next) => {
        setScanStatus(next);
        timingSession?.resultHandled(next.lastOutcome);
      },
      onGrantInvalidated: handleGrantInvalidated,
    });

    loopControllerRef.current = controller;
    controller.start();

    return () => {
      controller.stopAndAbort();
      presenceDetector.dispose();
      timingSession?.dispose();
      if (loopControllerRef.current === controller) {
        loopControllerRef.current = null;
      }
    };
  }, [
    cameraOpen,
    grantState,
    handleGrantInvalidated,
    videoFrameReady,
    needsDeskReview,
    measurementEnabled,
  ]);

  const openFrontCamera = async () => {
    if (hasUnresolvedPhoneScan()) {
      setNeedsDeskReview(true);
      return;
    }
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

    if (!grantState || startupRef.current) return;
    stopScanAndCamera();
    const capturedGrant = grantState;
    const controller = new AbortController();
    startupRef.current = controller;
    cameraRuntimeRef.current = CameraDeviceState.STARTING;
    setCameraStarting(true);
    try {
      if (!(await syncHeartbeat(controller.signal).catch(() => false))) return;
      if (
        controller.signal.aborted ||
        !aliveRef.current ||
        grantRef.current !== capturedGrant
      )
        return;
      const video = videoRef.current;
      if (!video) return;
      const messages = {
        deviceTimeout:
          'Chưa mở được camera. Kiểm tra quyền camera của trình duyệt rồi thử lại.',
        frameTimeout:
          'Camera chưa có hình. Đóng ứng dụng đang dùng camera rồi thử lại.',
        playbackFailure:
          'Camera không phát được hình. Kiểm tra camera rồi thử lại.',
      };
      let stream: MediaStream;
      try {
        stream = await openCameraStream(
          video,
          navigator.mediaDevices,
          desktopMode
            ? {
                audio: false,
                video: {
                  width: { ideal: 960, max: 1280 },
                  height: { ideal: 720, max: 1280 },
                },
              }
            : buildFrontCameraConstraints(),
          controller.signal,
          15_000,
          messages,
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        if (
          err instanceof DOMException &&
          err.name === 'OverconstrainedError'
        ) {
          stream = await openCameraStream(
            video,
            navigator.mediaDevices,
            desktopMode
              ? { audio: false, video: true }
              : { audio: false, video: { facingMode: 'user' } },
            controller.signal,
            15_000,
            messages,
          );
        } else throw err;
      }
      if (
        controller.signal.aborted ||
        !aliveRef.current ||
        grantRef.current !== capturedGrant ||
        document.visibilityState === 'hidden' ||
        videoRef.current !== video
      ) {
        stopMediaStreamTracks(stream, video);
        return;
      }
      cameraRuntimeRef.current = CameraDeviceState.READY;
      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          stopScanAndCamera(
            'Camera đã ngắt kết nối. Bấm bật lại camera để tiếp tục quét.',
          );
        };
      });

      streamRef.current = stream;
      setVideoFrameReady(true);
      setCameraOpen(true);
      setScanStatus({
        phase: 'WAITING_VISITOR',
        message: 'Đang mở camera trước…',
        memberCode: null,
        memberFullName: null,
        lastOutcome: null,
        checkinStatus: null,
        inFlight: false,
        pendingRequestId: null,
        canRetrySameRequest: false,
      });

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
      if (
        controller.signal.aborted ||
        !aliveRef.current ||
        grantRef.current !== capturedGrant
      )
        return;
      cameraRuntimeRef.current = CameraDeviceState.ERROR;
      setCameraAccessError(
        classifyPhoneCameraError(err, {
          isSecureContext: window.isSecureContext,
          protocol: window.location.protocol,
          hostname: window.location.hostname,
          hasMediaDevices: true,
        }),
      );
    } finally {
      if (startupRef.current === controller) {
        startupRef.current = null;
        setCameraStarting(false);
      }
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
      !(grantState && isHydrated && isAuthenticated && hasStaffRole)
    )
      return;
    const timer = window.setTimeout(() => {
      resumeAttemptedRef.current = true;
      void openCameraActionRef.current();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [params, grantState, isHydrated, isAuthenticated, hasStaffRole]);

  const handleRedeemPairing = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const normalizedStation = stationId.trim();
    const rawTrimmedCode = pairingCode.trim().toUpperCase();
    const compactSymbols = rawTrimmedCode.replace(/[^A-Z0-9]/g, '');

    if (
      !normalizedStation ||
      (!desktopMode &&
        compactSymbols.length < CAMERA_STATION_V2_RULES.pairingCodeMinLength) ||
      pairingBusy
    ) {
      setErrorMessage(
        'Vui lòng nhập đầy đủ mã ghép nối quét ra vào từ màn hình quầy.',
      );
      return;
    }

    if (actionRef.current) return;
    setPairingBusy(true);
    setErrorMessage(null);
    setNotice(null);

    const controller = new AbortController();
    actionRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    try {
      const deviceId = getOrCreateScanDeviceId();
      const redeemed = desktopMode
        ? await apiClient.post<CameraGrantIssuedResponse>(
            '/checkins/camera/v2/stations/' +
              encodeURIComponent(normalizedStation) +
              '/desktop',
            { deviceId },
            { signal: controller.signal },
          )
        : await apiClient.post<CameraGrantIssuedResponse>(
            '/checkins/camera/v2/pairings/redeem',
            {
              stationId: normalizedStation,
              pairingCode: rawTrimmedCode,
              deviceId,
            },
            { signal: controller.signal },
          );

      if (
        controller.signal.aborted ||
        !aliveRef.current ||
        actionRef.current !== controller ||
        document.visibilityState === 'hidden'
      ) {
        const discard = new AbortController();
        const timer = window.setTimeout(() => discard.abort(), 4_000);
        void apiClient
          .post(
            '/checkins/camera/v2/phone/disconnect',
            { stationId: normalizedStation, deviceId },
            {
              signal: discard.signal,
              headers: { [CAMERA_GRANT_HEADER]: redeemed.grantToken },
            },
          )
          .catch(() => undefined)
          .finally(() => window.clearTimeout(timer));
        return;
      }
      if (
        !cameraGrantAllowsOperation(
          redeemed.grant.purpose,
          CameraGrantPurpose.SCAN,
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
          'Mã vừa nhập dành cho chụp ảnh đăng ký. Vui lòng mở /camera/enroll hoặc cấp mã quét ra vào tại quầy.',
        );
        return;
      }

      const nextGrant: StoredPhoneScanGrant = {
        stationId: normalizedStation,
        deviceId,
        grantToken: redeemed.grantToken,
        grant: redeemed.grant,
      };
      saveStoredScanGrant(nextGrant);
      setGrantState(nextGrant);
      setPairingCode('');
      setNotice(
        'Đã kết nối với quầy lễ tân. Bấm bật camera để tự động quét ra vào.',
      );
    } catch (err) {
      if (
        !aliveRef.current ||
        actionRef.current !== controller ||
        document.visibilityState === 'hidden'
      )
        return;
      setErrorMessage(
        controller.signal.aborted
          ? desktopMode
            ? 'Chưa kết nối được camera máy tính. Kiểm tra mạng rồi thử lại.'
            : 'Chưa nhận được kết quả ghép nối. Kiểm tra mạng và lấy mã mới tại quầy.'
          : err instanceof ApiClientError
            ? err.message
            : 'Không thể ghép nối trạm quét. Vui lòng kiểm tra mã tại quầy.',
      );
    } finally {
      window.clearTimeout(timeout);
      if (actionRef.current === controller) {
        actionRef.current = null;
        if (aliveRef.current) setPairingBusy(false);
      }
    }
  };

  const handleDisconnectStation = async () => {
    const active = grantState;
    stopScanAndCamera();
    saveStoredScanGrant(null);
    setGrantState(null);
    setNotice('Đã ngắt kết nối điện thoại khỏi trạm quét.');

    if (active) {
      const controller = new AbortController();
      actionRef.current = controller;
      try {
        await withStationDeadline(
          (signal) =>
            apiClient.post(
              '/checkins/camera/v2/phone/disconnect',
              { stationId: active.stationId, deviceId: active.deviceId },
              { headers: { [CAMERA_GRANT_HEADER]: active.grantToken }, signal },
            ),
          { signal: controller.signal, timeoutMs: 4_000 },
        );
      } catch {
        /* The local grant is already removed; server expiry remains authoritative. */
      } finally {
        if (actionRef.current === controller) actionRef.current = null;
      }
    }
  };

  if (!isHydrated) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-background p-6 text-sm text-muted-foreground">
        Đang kiểm tra phiên đăng nhập…
      </main>
    );
  }

  if (!isAuthenticated || !hasStaffRole) {
    return (
      <main
        className="flex min-h-[100dvh] flex-col items-center justify-center bg-background px-5 text-foreground"
        style={{
          paddingTop: 'max(1.25rem, env(safe-area-inset-top))',
          paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))',
        }}
      >
        <div className="w-full max-w-sm space-y-4 rounded-xl border border-line-tint/10 bg-card p-5">
          <h1 className="font-display text-xl font-bold uppercase tracking-tight text-foreground">
            Trạm quét cửa vào
          </h1>
          <p className="text-sm leading-relaxed text-secondary-foreground">
            Đăng nhập bằng tài khoản lễ tân hoặc quản trị để sử dụng trạm
            camera.
          </p>
          <Link
            href={`/login?next=${encodeURIComponent(`/camera/scan?station=${stationId}`)}`}
            className="inline-flex h-11 w-full items-center justify-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover"
          >
            Đăng nhập nhân sự
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main
      className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col bg-background md:max-w-3xl px-4 text-foreground"
      style={{
        paddingTop: 'max(0.875rem, env(safe-area-inset-top))',
        paddingBottom: 'max(1rem, env(safe-area-inset-bottom))',
      }}
    >
      <header className="flex items-center justify-between gap-3 border-b border-line-tint/10 pb-3">
        <div className="min-w-0">
          <h1 className="font-display text-lg font-bold uppercase tracking-tight text-foreground">
            Quét khuôn mặt ra vào
          </h1>
          <p className="truncate font-mono text-xs text-muted-foreground tabular-nums">
            Trạm: {grantState ? grantState.stationId : stationId}
          </p>
        </div>

        {grantState ? (
          <button
            type="button"
            onClick={() => void handleDisconnectStation()}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-tint/15 bg-card px-3 text-xs font-medium text-secondary-foreground hover:text-foreground"
          >
            <Link2Off className="h-3.5 w-3.5 text-muted-foreground" />
            Ngắt trạm
          </button>
        ) : (
          <Link
            href="/dashboard/staff"
            className="inline-flex h-9 items-center rounded-lg border border-line-tint/10 bg-card px-3 text-xs font-medium text-secondary-foreground hover:text-foreground"
          >
            Về quầy
          </Link>
        )}
        <ThemeSelect compact />
      </header>

      {errorMessage && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-status-danger"
        >
          {errorMessage}
        </div>
      )}

      {grantState && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {connectionStatus === 'ONLINE'
            ? 'Đã kết nối với quầy'
            : connectionStatus === 'OFFLINE'
              ? 'Mất kết nối với quầy · Kiểm tra Wi-Fi'
              : 'Đang xác minh kết nối với quầy…'}
        </p>
      )}
      {notice && !errorMessage && (
        <p
          role="status"
          className="mt-3 rounded-lg border border-line-tint/10 bg-surface px-3.5 py-2 text-xs leading-relaxed text-secondary-foreground"
        >
          {notice}
        </p>
      )}

      {!grantState ? (
        <form
          onSubmit={(e) => void handleRedeemPairing(e)}
          className="mt-5 space-y-4 rounded-xl border border-line-tint/10 bg-card p-4"
        >
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-foreground">
              {desktopMode ? 'Camera máy tính' : 'Ghép nối điện thoại với quầy'}
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {desktopMode
                ? 'Dùng webcam của máy tính này để tự động nhận diện khách. Không cần nhập mã ghép nối.'
                : 'Lấy mã ghép nối quét ra vào trên màn hình lễ tân rồi nhập vào bên dưới.'}
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="scan-station-id"
              className="block text-xs font-medium text-secondary-foreground"
            >
              Mã trạm tại quầy
            </label>
            <input
              id="scan-station-id"
              type="text"
              value={stationId}
              maxLength={50}
              disabled={pairingBusy}
              onChange={(e) => setStationId(e.target.value)}
              className="h-10 w-full rounded-lg border border-line-tint/15 bg-background px-3 font-mono text-sm text-foreground focus:border-primary focus:outline-none"
            />
          </div>

          {!desktopMode && (
            <div className="space-y-1.5">
              <label
                htmlFor="scan-pairing-code"
                className="block text-xs font-medium text-secondary-foreground"
              >
                Mã ghép nối một lần
              </label>
              <input
                id="scan-pairing-code"
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                value={pairingCode}
                disabled={pairingBusy}
                onChange={(e) => setPairingCode(e.target.value.toUpperCase())}
                className="h-11 w-full rounded-lg border border-line-tint/15 bg-background px-3 font-mono text-base tracking-[0.14em] text-foreground uppercase tabular-nums focus:border-primary focus:outline-none"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={pairingBusy}
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
          >
            {desktopMode ? (
              <Camera className="h-4 w-4" />
            ) : (
              <Smartphone className="h-4 w-4" />
            )}
            {pairingBusy
              ? 'Đang kết nối…'
              : desktopMode
                ? 'Dùng camera máy tính'
                : 'Kết nối trạm quét'}
          </button>
        </form>
      ) : (
        <section className="mt-4 flex flex-1 flex-col gap-3">
          {needsDeskReview && (
            <div
              role="alert"
              className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-status-warning"
            >
              <p>
                Lượt quét trước bị gián đoạn và chưa rõ kết quả. Lễ tân cần đối
                chiếu lượt vào tại quầy trước khi bật lại camera.
              </p>
              <button
                type="button"
                className="mt-2 rounded-lg border border-line-tint/20 px-3 py-2 text-xs font-semibold"
                onClick={() => {
                  if (clearPhoneScanRecovery()) setNeedsDeskReview(false);
                }}
              >
                Đã đối chiếu lượt trước tại quầy
              </button>
            </div>
          )}
          {/* Khung xem trước camera dọc (không có nút check-in cho từng khách) */}
          <div
            className={cn(
              'theme-inverse relative w-full overflow-hidden rounded-2xl border border-line-tint/15 bg-black',
              desktopMode ? 'aspect-video' : 'aspect-[3/4]',
            )}
          >
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              onLoadedData={markVideoReady}
              onCanPlay={markVideoReady}
              className={cn(
                'h-full w-full object-cover',
                mirrorPreview && '-scale-x-100',
                !cameraOpen && !cameraStarting && 'hidden',
              )}
            />

            {cameraOpen || cameraStarting ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center p-7"
              >
                <div
                  className={cn(
                    'h-[76%] w-[72%] rounded-[999px] border-2 transition-colors',
                    scanStatus.phase === 'ACCEPTED'
                      ? 'border-emerald-400'
                      : scanStatus.phase === 'REJECTED'
                        ? 'border-red-400'
                        : scanStatus.phase === 'CHECKING' ||
                            scanStatus.phase === 'RETRYING_NETWORK'
                          ? 'border-primary'
                          : 'border-line-tint/55',
                  )}
                />
              </div>
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                <CameraOff className="h-8 w-8 text-subtle-foreground" />
                <p className="text-sm text-secondary-foreground">
                  {cameraStarting
                    ? 'Cho phép camera khi Safari yêu cầu. Đang chờ hình…'
                    : 'Bấm bật camera một lần để tự động nhận diện hội viên ra vào.'}
                </p>
              </div>
            )}
          </div>

          {cameraAccessError && (
            <div
              role="alert"
              className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-relaxed text-status-warning"
            >
              <p className="font-semibold">{cameraAccessError.title}</p>
              <p className="mt-1 text-status-warning/90">
                {cameraAccessError.guidance}
              </p>
            </div>
          )}

          {/* Kết quả & trạng thái hướng dẫn một dòng rõ ràng */}
          <div
            role="status"
            aria-live="polite"
            className={cn(
              'rounded-xl border px-3.5 py-3',
              scanStatus.phase === 'ACCEPTED'
                ? 'border-emerald-500/40 bg-emerald-500/12 text-status-success'
                : scanStatus.phase === 'REJECTED'
                  ? 'border-red-500/40 bg-red-500/12 text-status-danger'
                  : 'border-line-tint/10 bg-card text-foreground',
            )}
          >
            <div className="flex items-start gap-2.5">
              {scanStatus.phase === 'ACCEPTED' ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-status-success" />
              ) : scanStatus.phase === 'REJECTED' ? (
                <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-status-danger" />
              ) : scanStatus.inFlight ? (
                <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary" />
              ) : (
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
              )}

              <div className="min-w-0 flex-1">
                {scanStatus.memberFullName && (
                  <p className="truncate text-sm font-bold text-foreground">
                    {scanStatus.memberFullName}{' '}
                    {scanStatus.memberCode ? (
                      <span className="font-mono text-xs font-normal text-secondary-foreground tabular-nums">
                        ({scanStatus.memberCode})
                      </span>
                    ) : null}
                  </p>
                )}
                <p
                  className={cn(
                    'text-xs leading-relaxed',
                    scanStatus.checkinStatus === CheckinStatus.ACCEPTED
                      ? 'text-status-success'
                      : scanStatus.checkinStatus === CheckinStatus.REJECTED
                        ? 'text-status-danger'
                        : 'text-secondary-foreground',
                  )}
                >
                  {scanStatus.message}
                </p>

                {scanStatus.phase === 'UNCERTAIN_RECOVERY' && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    {scanStatus.canRetrySameRequest && (
                      <button
                        type="button"
                        disabled={scanStatus.inFlight}
                        onClick={() =>
                          void loopControllerRef.current?.retryUnresolvedOperation()
                        }
                        className="inline-flex h-9 items-center justify-center rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
                      >
                        Kiểm tra lại lượt vừa quét
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={scanStatus.inFlight}
                      onClick={() =>
                        void (async () => {
                          if (!clearPhoneScanRecovery()) return;
                          await loopControllerRef.current?.acknowledgeUncertaintyAndReset();
                        })()
                      }
                      className="inline-flex h-9 items-center justify-center rounded-lg border border-line-tint/15 bg-muted px-3 text-xs font-medium text-secondary-foreground hover:text-foreground disabled:opacity-50"
                    >
                      Đã đối chiếu quầy · Tiếp tục
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Điều khiển trạm (chỉ bật/tạm dừng camera và lật gương xem trước; không có nút check-in thủ công) */}
          <div className="mt-auto flex items-center gap-2 pt-1">
            {!cameraOpen ? (
              <button
                type="button"
                disabled={needsDeskReview || cameraStarting}
                onClick={() => void openFrontCamera()}
                className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-hover"
              >
                <Camera className="h-4 w-4" />
                {cameraStarting ? 'Đang mở camera…' : 'Bật camera tự động quét'}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() =>
                    stopScanAndCamera(
                      'Đã tạm dừng camera. Bấm bật lại khi tiếp tục đón khách.',
                    )
                  }
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-line-tint/15 bg-card px-3 text-xs font-semibold text-secondary-foreground hover:text-foreground"
                >
                  <CameraOff className="h-3.5 w-3.5" />
                  Tạm dừng camera
                </button>
                <button
                  type="button"
                  onClick={() => setMirrorPreview((prev) => !prev)}
                  className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg border border-line-tint/15 bg-card px-3 text-xs font-medium text-secondary-foreground hover:text-foreground"
                >
                  <FlipHorizontal className="h-3.5 w-3.5" />
                  {mirrorPreview ? 'Đang soi gương' : 'Ảnh gốc'}
                </button>
              </>
            )}
          </div>
        </section>
      )}
      {measurementEnabled && (
        <section className="mt-4 space-y-2 border-t border-line-tint/10 pt-3 pb-4 text-xs text-muted-foreground">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-medium text-secondary-foreground">
              Đo tốc độ · {timingSamples.length}/20 lượt gần nhất
            </h2>
            <button
              type="button"
              disabled={!timingSamples.length}
              className="rounded-lg border border-line-tint/15 px-3 py-2 text-secondary-foreground disabled:opacity-40"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(formatPhoneScanTimings(timingSamples))
                  .then(() => setTimingCopied(true))
                  .catch(() => setTimingCopied(false));
              }}
            >
              {timingCopied ? 'Đã sao chép' : 'Sao chép số đo'}
            </button>
          </div>
          <p>
            Số đo bắt đầu khi dò thấy mặt; chưa tính thời gian chờ trước đó. Chờ
            thông báo thành công biến mất trước khi thử lượt tiếp theo.
          </p>
          <textarea
            aria-label="Kết quả đo tốc độ camera"
            readOnly
            rows={5}
            value={formatPhoneScanTimings(timingSamples)}
            className="w-full resize-y rounded-lg border border-line-tint/10 bg-card p-2 font-mono text-[10px] leading-relaxed text-secondary-foreground"
          />
        </section>
      )}
    </main>
  );
}
