import { withCameraScanServerTiming } from '../../common/diagnostics/camera-scan-timing';
import { CameraComparisonService } from './camera-comparison.service';
import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpStatus,
  Injectable,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  CAMERA_GRANT_HEADER,
  CAMERA_MEASURE_HEADER,
  CameraGrantPurpose,
  UserRole,
  type AuthUser,
  type CameraChallengeIssuedResponse,
  type CameraGrantIssuedResponse,
  type CameraPairingIssuedResponse,
  type CameraPhoneScanResponse,
  type CameraDeskComparisonPhotos,
  type CameraPhoneStationState,
  type CameraScanResult,
  type CameraStationRevokeResponse,
  type CameraStationV2DeskState,
  type EnrollmentCaptureOutcomeSummary,
  type EnrollmentCaptureSessionMetadata,
  type PhoneEnrollmentUploadResponse,
} from '@gym/contracts';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { FaceEnrollmentV2Service } from '../face-recognition/v2/face-enrollment-v2.service';
import { CameraStationSecurityService } from './camera-station-security.service';
import { FaceScanV2Service } from './face-scan-v2.service';
import {
  readBoundedMultipartEnrollmentRequest,
  readBoundedMultipartScanRequest,
} from './multipart-enrollment-parser';
import {
  CameraPhoneDisconnectDto,
  CameraPhoneHeartbeatDto,
  CameraScanV2MultipartDto,
  CameraStationV2ParamsDto,
  CameraStationComparisonParamsDto,
  CameraStationV2ReadQueryDto,
  CaptureSessionParamsDto,
  CreateCameraPairingDto,
  ConnectDesktopCameraDto,
  CreateEnrollmentCaptureSessionDto,
  IssueCameraChallengeDto,
  RedeemCameraPairingDto,
  RevokeCameraStationDto,
} from './dto/camera-station-v2.dto';

@Injectable()
export class NoQuerySecretsGuard implements CanActivate {
  constructor(private readonly security: CameraStationSecurityService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<{ query?: Record<string, unknown> }>();
    this.security.assertNoQuerySecrets(request.query);
    return true;
  }
}

@ApiTags('Camera stations v2')
@ApiBearerAuth()
@Roles(UserRole.ADMIN, UserRole.STAFF)
@UseGuards(NoQuerySecretsGuard)
@Controller('checkins/camera/v2')
export class CameraStationsV2Controller {
  constructor(
    private readonly security: CameraStationSecurityService,
    private readonly faceEnrollmentV2: FaceEnrollmentV2Service,
    private readonly faceScanV2: FaceScanV2Service,
    private readonly comparison: CameraComparisonService,
  ) {}

  @Post('stations/:stationId/pairings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Issue a single-use short-lived pairing code bound to the authenticated desk session',
  })
  async createPairing(
    @Param() params: CameraStationV2ParamsDto,
    @Body() dto: CreateCameraPairingDto,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraPairingIssuedResponse> {
    return this.security.createPairingCode(params.stationId, dto, user);
  }

  @Post('stations/:stationId/desktop')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Connect the desk browser webcam using its authenticated session',
  })
  async connectDesktopCamera(
    @Param() params: CameraStationV2ParamsDto,
    @Body() dto: ConnectDesktopCameraDto,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraGrantIssuedResponse> {
    return this.security.connectDesktopCamera(params.stationId, dto, user);
  }

  @Post('pairings/redeem')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Redeem a pairing code from a distinct authenticated phone session of the same actor',
  })
  async redeemPairing(
    @Body() dto: RedeemCameraPairingDto,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraGrantIssuedResponse> {
    return this.security.redeemPairingCode(dto, user);
  }

  @Get('stations/:stationId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Read v2 camera station security and outcome state for the owning desk session',
  })
  async readStation(
    @Param() params: CameraStationV2ParamsDto,
    @Query() query: CameraStationV2ReadQueryDto,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraStationV2DeskState> {
    const state = await this.security.readDeskStationState(
      params.stationId,
      user,
      {
        afterEventId: query.afterEventId,
        adminOverride: query.adminOverride === 'true',
      },
    );
    return this.comparison.decorate(state, user);
  }

  @Get('stations/:stationId/events/:eventId/comparison')
  @Header('Cache-Control', 'no-store, private')
  @Header('Referrer-Policy', 'no-referrer')
  async comparisonPhotos(
    @Param() params: CameraStationComparisonParamsDto,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraDeskComparisonPhotos> {
    return this.comparison.read(params.stationId, params.eventId, user);
  }

  @Post('stations/:stationId/revoke')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Explicitly revoke active camera grant, pending pairing, challenges, and capture session',
  })
  async revokeStation(
    @Param() params: CameraStationV2ParamsDto,
    @Body() dto: RevokeCameraStationDto,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraStationRevokeResponse> {
    return this.security.revokeStationByDesk(params.stationId, dto, user);
  }

  @Post('stations/:stationId/capture-sessions')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Open bounded enrollment capture-session metadata on an ENROLL_CAPTURE station',
  })
  async createCaptureSession(
    @Param() params: CameraStationV2ParamsDto,
    @Body() dto: CreateEnrollmentCaptureSessionDto,
    @CurrentUser() user: AuthUser,
  ): Promise<EnrollmentCaptureSessionMetadata> {
    return this.security.createEnrollmentCaptureSession(
      params.stationId,
      dto,
      user,
    );
  }

  @Post('stations/:stationId/capture-sessions/:captureSessionId/cancel')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Cancel an open enrollment capture session on the owning station',
  })
  async cancelCaptureSession(
    @Param() params: CaptureSessionParamsDto,
    @CurrentUser() user: AuthUser,
  ): Promise<EnrollmentCaptureSessionMetadata> {
    return this.security.cancelEnrollmentCaptureSession(
      params.stationId,
      params.captureSessionId,
      user,
    );
  }

  @Post('phone/heartbeat')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Update paired phone liveness and read minimal phone capture assignment',
  })
  async phoneHeartbeat(
    @Body() dto: CameraPhoneHeartbeatDto,
    @Headers(CAMERA_GRANT_HEADER) cameraGrant: string | undefined,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraPhoneStationState> {
    return this.security.phoneHeartbeat(dto, cameraGrant, user);
  }

  @Post('phone/disconnect')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Disconnect the paired phone and atomically revoke its camera station grant',
  })
  async phoneDisconnect(
    @Body() dto: CameraPhoneDisconnectDto,
    @Headers(CAMERA_GRANT_HEADER) cameraGrant: string | undefined,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraStationRevokeResponse> {
    return this.security.phoneDisconnect(dto, cameraGrant, user);
  }

  @Post('phone/challenges')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Issue a short-lived one-use unpredictable challenge bound to grant, station, and purpose',
  })
  async issueChallenge(
    @Body() dto: IssueCameraChallengeDto,
    @Headers(CAMERA_GRANT_HEADER) cameraGrant: string | undefined,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraChallengeIssuedResponse> {
    return this.security.issueChallenge(dto, cameraGrant, user);
  }

  @Post('phone/enrollments')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Submit binary JPEG enrollment samples from an ENROLL_CAPTURE phone grant for server-side validation and activation/staging',
  })
  async uploadPhoneEnrollment(
    @Req() req: Request,
    @Headers(CAMERA_GRANT_HEADER) cameraGrant: string | undefined,
    @CurrentUser() user: AuthUser,
  ): Promise<PhoneEnrollmentUploadResponse> {
    // Reject invalid session or missing/wrong-purpose grant before reading multipart stream bytes
    await this.security.precheckPhoneGrantHeaderOrThrow(
      cameraGrant,
      user,
      CameraGrantPurpose.ENROLL_CAPTURE,
    );

    const parsed = await readBoundedMultipartEnrollmentRequest(req);
    let capturedOutcome: EnrollmentCaptureOutcomeSummary | null = null;

    return this.security.executeProtectedOperation(
      {
        user,
        rawGrantToken: cameraGrant,
        stationId: parsed.stationId,
        deviceId: parsed.deviceId,
        purpose: CameraGrantPurpose.ENROLL_CAPTURE,
        requestId: parsed.requestId,
        challengeToken: parsed.challengeToken,
        captureSessionId: parsed.captureSessionId,
        payload: {
          purpose: CameraGrantPurpose.ENROLL_CAPTURE,
          stationId: parsed.stationId,
          captureSessionId: parsed.captureSessionId,
          frames: parsed.samples.map((s) => s.bytes),
          metadata: {
            poses: JSON.stringify(parsed.samples.map((s) => s.pose)),
          },
        },
      },
      async (context) => {
        const target = this.security.getAuthoritativeCaptureTarget(context);
        const result = await this.faceEnrollmentV2.processPhoneEnrollmentUpload(
          {
            requestId: context.requestId,
            payloadDigest: context.payloadDigest,
            grantRevision: context.grantRevision,
            actorId: context.actorId,
            deskSessionId: context.deskSessionId,
            phoneSessionId: context.phoneSessionId,
            stationId: target.stationId,
            captureSessionId: target.captureSessionId,
            targetType: target.targetType,
            targetMemberId: target.memberId,
            targetDraftReference: target.draftReference,
            targetSampleCount: target.targetSampleCount,
            captureConsentConfirmed: target.consentConfirmed,
            captureConsentConfirmedAtMs: target.consentConfirmedAtMs,
            captureConsentVersion: target.consentVersion,
            samples: parsed.samples,
            stationCallbacks: {
              reverifyAfterAsyncWork: () =>
                this.security.reverifyCaptureOperationAfterAsyncWork(context),
              assertPreCommitSync: () =>
                this.security.assertCaptureOperationStillCurrentSync(context),
            },
          },
        );
        capturedOutcome = result.outcomeSummary;
        return result.phoneResponse;
      },
      {
        onCommitCaptureOutcome: (phoneRes) =>
          capturedOutcome
            ? {
                receivedSampleCount: phoneRes.acceptedSampleCount,
                acceptedPoses: phoneRes.acceptedPoses,
                outcomeSummary: capturedOutcome,
              }
            : null,
      },
    );
  }

  @Post('scan')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: CameraScanV2MultipartDto })
  @ApiOperation({
    summary:
      'Submit a single compressed unmirrored JPEG frame from a SCAN phone grant for server-side 1:N recognition and atomic check-in',
  })
  async scan(
    @Req() req: Request,
    @Headers(CAMERA_GRANT_HEADER) cameraGrant: string | undefined,
    @CurrentUser() user: AuthUser,
  ): Promise<CameraPhoneScanResponse> {
    return withCameraScanServerTiming(
      req.headers?.[CAMERA_MEASURE_HEADER] === '1',
      async () => {
        // Reject invalid session or missing/wrong-purpose grant before reading multipart stream bytes.
        await this.security.precheckPhoneGrantHeaderOrThrow(
          cameraGrant,
          user,
          CameraGrantPurpose.SCAN,
        );

        const parsed = await readBoundedMultipartScanRequest(req);
        let latestDeskScanResult: CameraScanResult | null = null;

        try {
          const response = await this.security.executeProtectedOperation(
            {
              user,
              rawGrantToken: cameraGrant,
              stationId: parsed.stationId,
              deviceId: parsed.deviceId,
              purpose: CameraGrantPurpose.SCAN,
              requestId: parsed.requestId,
              challengeToken: parsed.challengeToken,
              captureSessionId: null,
              payload: {
                purpose: CameraGrantPurpose.SCAN,
                stationId: parsed.stationId,
                captureSessionId: null,
                frames: [parsed.frame.bytes],
              },
            },
            async (context) => {
              const result = await this.faceScanV2.processPhoneScan({
                requestId: context.requestId,
                payloadDigest: context.payloadDigest,
                grantRevision: context.grantRevision,
                actorId: context.actorId,
                deskSessionId: context.deskSessionId,
                phoneSessionId: context.phoneSessionId,
                stationId: context.stationId,
                frameBytes: parsed.frame.bytes,
                stationCallbacks: {
                  reverifyAfterAsyncWork: () =>
                    this.security.reverifyScanOperationAfterAsyncWork(context),
                  assertPreCommitSync: () =>
                    this.security.assertScanOperationStillCurrentSync(context),
                  acquireCommitPermitSync: () =>
                    this.security.acquireScanCommitPermitSync(context),
                },
              });
              latestDeskScanResult = result.deskScanResult;
              return result.phoneResponse;
            },
            {
              onCommitPublishScanResult: () => latestDeskScanResult,
              validateReplayResult: (phoneRes, replayCtx) =>
                this.faceScanV2.assertPhoneScanReplayFreshness({
                  requestId: replayCtx.requestId,
                  actorId: replayCtx.actorId,
                  stationId: replayCtx.stationId,
                  phoneResponse: phoneRes,
                }),
            },
          );
          this.comparison.capture(
            parsed.stationId,
            parsed.requestId,
            user,
            parsed.frame.bytes,
          );
          return response;
        } finally {
          parsed.frame.bytes.fill(0);
        }
      },
    );
  }
}
