import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  CAMERA_STATION_VIEW_RULES,
  isMatchedCameraScanResult,
  type AuthUser,
  type CameraDeskComparisonPhotos,
  type CameraStationV2DeskEvent,
  type CameraStationV2DeskState,
  FaceRecognitionOutcomeCode,
} from '@gym/contracts';
import { CameraStationSecurityService } from './camera-station-security.service';
import { FaceScanV2Service } from './face-scan-v2.service';
import { FaceEnrollmentV2Service } from '../face-recognition/v2/face-enrollment-v2.service';

interface TemporaryFrame {
  stationId: string;
  eventId: string;
  bytes: Buffer;
  expiresAt: number;
  event: CameraStationV2DeskEvent;
}

/** One compressed frame per station, bounded globally, zeroed on expiry/replacement/revoke. */
@Injectable()
export class CameraComparisonService implements OnModuleDestroy {
  private readonly frames = new Map<string, TemporaryFrame>();
  private retainedBytes = 0;
  private activeReads = 0;
  private stopped = false;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unregister: () => void;
  private readonly now = () => Date.now();

  constructor(
    private readonly security: CameraStationSecurityService,
    private readonly scans: FaceScanV2Service,
    private readonly enrollment: FaceEnrollmentV2Service,
  ) {
    this.unregister = security.registerScanArtifactInvalidator((stationId) =>
      this.dropStation(stationId),
    );
    this.timer = setInterval(() => this.sweep(), 5_000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.unregister();
    for (const id of this.frames.keys()) this.drop(id);
  }

  private drop(id: string): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.retainedBytes -= frame.bytes.length;
    frame.bytes.fill(0);
    this.frames.delete(id);
  }

  private dropStation(stationId: string): void {
    for (const [id, frame] of this.frames)
      if (frame.stationId === stationId) this.drop(id);
  }

  private sweep(): void {
    const now = this.now();
    for (const [id, frame] of this.frames)
      if (
        frame.expiresAt <= now ||
        !this.scans.isComparisonEnrollmentCurrent(frame.event.result)
      )
        this.drop(id);
  }

  getDiagnostics(): {
    frames: number;
    retainedBytes: number;
    activeReads: number;
  } {
    this.sweep();
    return {
      frames: this.frames.size,
      retainedBytes: this.retainedBytes,
      activeReads: this.activeReads,
    };
  }

  capture(
    stationId: string,
    requestId: string,
    user: AuthUser,
    jpeg: Buffer,
  ): void {
    if (
      this.stopped ||
      jpeg.length > CAMERA_STATION_VIEW_RULES.maxComparisonPhotoBytes
    )
      return;
    this.sweep();
    const event = this.security.peekCommittedPhoneScan(
      stationId,
      requestId,
      user,
    );
    if (
      !event ||
      !isMatchedCameraScanResult(event.result) ||
      !this.scans.isComparisonEnrollmentCurrent(event.result)
    )
      return;
    if (this.frames.has(event.eventId)) return; // Replay must never extend image retention.
    this.dropStation(stationId);
    while (
      this.retainedBytes + jpeg.length >
      CAMERA_STATION_VIEW_RULES.maxComparisonCacheBytes
    ) {
      const oldest = this.frames.keys().next().value as string | undefined;
      if (!oldest) return;
      this.drop(oldest);
    }
    const expiresAt =
      Date.parse(event.receivedAt) +
      CAMERA_STATION_VIEW_RULES.comparisonPhotoTtlMs;
    if (expiresAt <= this.now()) return;
    const bytes = Buffer.from(jpeg); // Controller zeroes its request buffer after this synchronous publication.
    this.frames.set(event.eventId, {
      stationId,
      eventId: event.eventId,
      bytes,
      expiresAt,
      event,
    });
    this.retainedBytes += bytes.length;
  }

  private current(
    stationId: string,
    user: AuthUser,
  ): { frame: TemporaryFrame; event: CameraStationV2DeskEvent } | null {
    this.sweep();
    const latest = this.security.peekDeskScanEvent(stationId, user);
    if (!latest) return null;
    const frame =
      this.frames.get(latest.eventId) ??
      (latest.result.outcome === FaceRecognitionOutcomeCode.NO_FACE
        ? Array.from(this.frames.values()).find(
            (f) =>
              f.stationId === stationId &&
              f.event.result.grantRevision === latest.result.grantRevision,
          )
        : undefined);
    if (!frame) return null;
    if (!this.scans.isComparisonEnrollmentCurrent(frame.event.result)) {
      this.drop(frame.eventId);
      return null;
    }
    return { frame, event: frame.event };
  }

  decorate(
    state: CameraStationV2DeskState,
    user: AuthUser,
  ): CameraStationV2DeskState {
    const current = this.current(state.stationId, user);
    return {
      ...state,
      comparisonPhotoAvailable: Boolean(current),
      comparisonEvent: current?.event ?? null,
      comparisonPhotoExpiresAt: current
        ? new Date(current.frame.expiresAt).toISOString()
        : null,
      ...(state.latestOutcome
        ? {
            latestOutcome: {
              ...state.latestOutcome,
              comparisonPhotoAvailable:
                current?.event.eventId === state.latestOutcome.eventId,
            },
          }
        : {}),
    };
  }

  async read(
    stationId: string,
    eventId: string,
    user: AuthUser,
  ): Promise<CameraDeskComparisonPhotos> {
    if (this.stopped || this.activeReads >= 4)
      throw new HttpException(
        'Ảnh đối chiếu đang bận. Vui lòng thử lại.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    this.activeReads += 1;
    let ownedFrame: TemporaryFrame | null = null;
    try {
      await this.security.readDeskStationState(stationId, user);
      const initial = this.current(stationId, user);
      if (
        !initial ||
        initial.event.eventId !== eventId ||
        !isMatchedCameraScanResult(initial.event.result)
      )
        throw new NotFoundException(
          'Ảnh đối chiếu đã hết hạn hoặc lượt quét đã thay đổi.',
        );
      ownedFrame = initial.frame;
      const result = initial.event.result;
      await this.scans.assertPhoneScanReplayFreshness({
        requestId: result.requestId,
        stationId,
        actorId: user.id,
        phoneResponse: this.security.toPhoneScanResponse(result),
      });
      if (this.stopped) throw new NotFoundException();
      const profile = await this.enrollment.getMemberFaceEnrollmentStatus(
        result.checkin.memberId,
        { includePreview: true },
      );
      const proof = result.verifiedProvenance;
      if (
        !proof ||
        profile.activeEnrollment?.id !== proof.verifiedEnrollmentId ||
        profile.activeEnrollment.revision !== proof.verifiedEnrollmentRevision
      ) {
        this.drop(eventId);
        throw new NotFoundException(
          'Ảnh hồ sơ vừa thay đổi hoặc đã được thu hồi.',
        );
      }
      if (this.stopped) throw new NotFoundException();
      // Signing/storage I/O may race revoke/re-pair; re-check both live sessions and the exact event afterwards.
      await this.security.readDeskStationState(stationId, user);
      const binding = this.security.getDeskScanSessionBinding(stationId, user);
      if (!binding) throw new NotFoundException();
      await this.scans.assertPhoneScanReplayFreshness({
        requestId: result.requestId,
        stationId,
        actorId: user.id,
        phoneResponse: this.security.toPhoneScanResponse(result),
        liveSessions: binding,
      });
      const current = this.current(stationId, user);
      if (
        this.stopped ||
        !current ||
        current.frame !== initial.frame ||
        current.event.eventId !== eventId
      )
        throw new NotFoundException('Lượt đối chiếu không còn hiệu lực.');
      const expiresAt = Math.min(
        current.frame.expiresAt,
        profile.previewSignedUrl && profile.previewExpiresAt
          ? Date.parse(profile.previewExpiresAt)
          : current.frame.expiresAt,
      );
      if (expiresAt <= this.now())
        throw new NotFoundException('Ảnh đối chiếu đã hết hạn.');
      return {
        eventId,
        expiresAt: new Date(expiresAt).toISOString(),
        capturedPhotoDataUrl: `data:image/jpeg;base64,${current.frame.bytes.toString('base64')}`,
        referencePhotoUrl: profile.previewSignedUrl,
      };
    } catch (error) {
      if (
        ownedFrame &&
        this.frames.get(eventId) === ownedFrame &&
        error instanceof HttpException &&
        [401, 403, 404, 409, 410].includes(error.getStatus())
      )
        this.drop(eventId);
      throw error;
    } finally {
      this.activeReads -= 1;
    }
  }
}
