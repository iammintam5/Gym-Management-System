import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  CAMERA_STATION_V2_RULES,
  CameraGrantPurpose,
  CameraDeviceState,
  EnrollmentCaptureTargetType,
  type CameraPhoneDisconnectRequest,
  type CameraPhoneHeartbeatRequest,
  type CameraScanV2Request,
  type CreateCameraPairingRequest,
  type ConnectDesktopCameraRequest,
  type CreateEnrollmentCaptureSessionRequest,
  type IssueCameraChallengeRequest,
  type RedeemCameraPairingRequest,
  type RevokeCameraStationRequest,
} from '@gym/contracts';

export class CameraStationV2ParamsDto {
  @ApiProperty({ example: CAMERA_STATION_V2_RULES.defaultStationId })
  @IsString()
  @MinLength(1)
  @MaxLength(CAMERA_STATION_V2_RULES.stationIdMaxLength)
  @Matches(/^[a-zA-Z0-9_-]{1,50}$/)
  stationId!: string;
}

export class CaptureSessionParamsDto extends CameraStationV2ParamsDto {
  @ApiProperty()
  @IsUUID()
  captureSessionId!: string;
}

export class CreateCameraPairingDto implements CreateCameraPairingRequest {
  @ApiProperty({ enum: CameraGrantPurpose })
  @IsEnum(CameraGrantPurpose)
  purpose!: CameraGrantPurpose;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  replaceExisting?: boolean;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  adminOverride?: boolean;
}

export class RedeemCameraPairingDto implements RedeemCameraPairingRequest {
  @ApiProperty({ example: CAMERA_STATION_V2_RULES.defaultStationId })
  @IsString()
  @MinLength(1)
  @MaxLength(CAMERA_STATION_V2_RULES.stationIdMaxLength)
  @Matches(/^[a-zA-Z0-9_-]{1,50}$/)
  stationId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.pairingCodeMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.pairingCodeMaxLength)
  @Matches(/^[A-Za-z0-9-]+$/)
  pairingCode!: string;

  @ApiProperty({
    description:
      'Opaque device correlation identifier; never treated as hardware attestation.',
  })
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.deviceIdMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.deviceIdMaxLength)
  @Matches(/^[a-zA-Z0-9._:-]{8,64}$/)
  deviceId!: string;
}

export class CameraStationV2ReadQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  afterEventId?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'] })
  @IsOptional()
  @IsIn(['true', 'false'])
  adminOverride?: 'true' | 'false';
}

export class RevokeCameraStationDto implements RevokeCameraStationRequest {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reason?: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  adminOverride?: boolean;
}

export class CreateEnrollmentCaptureSessionDto implements CreateEnrollmentCaptureSessionRequest {
  @ApiProperty({ enum: EnrollmentCaptureTargetType })
  @IsEnum(EnrollmentCaptureTargetType)
  targetType!: EnrollmentCaptureTargetType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  @Matches(/^[a-zA-Z0-9_-]{8,64}$/)
  draftReference?: string;

  @ApiPropertyOptional({
    default: CAMERA_STATION_V2_RULES.defaultEnrollmentSampleCount,
  })
  @IsOptional()
  @IsInt()
  @Min(CAMERA_STATION_V2_RULES.minEnrollmentSampleCount)
  @Max(CAMERA_STATION_V2_RULES.maxEnrollmentSampleCount)
  targetSampleCount?: number;

  @ApiPropertyOptional({
    description:
      'Explicit reception confirmation of member biometric consent (never inferred).',
  })
  @IsOptional()
  @IsBoolean()
  consentConfirmed?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  consentVersion?: string;
}

export class CameraPhoneHeartbeatDto implements CameraPhoneHeartbeatRequest {
  @IsOptional()
  @IsEnum(CameraDeviceState)
  cameraState?: CameraDeviceState;
  @ApiProperty({ example: CAMERA_STATION_V2_RULES.defaultStationId })
  @IsString()
  @MinLength(1)
  @MaxLength(CAMERA_STATION_V2_RULES.stationIdMaxLength)
  @Matches(/^[a-zA-Z0-9_-]{1,50}$/)
  stationId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.deviceIdMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.deviceIdMaxLength)
  @Matches(/^[a-zA-Z0-9._:-]{8,64}$/)
  deviceId!: string;
}

export class CameraPhoneDisconnectDto
  extends CameraPhoneHeartbeatDto
  implements CameraPhoneDisconnectRequest {}

export class IssueCameraChallengeDto implements IssueCameraChallengeRequest {
  @ApiProperty({ example: CAMERA_STATION_V2_RULES.defaultStationId })
  @IsString()
  @MinLength(1)
  @MaxLength(CAMERA_STATION_V2_RULES.stationIdMaxLength)
  @Matches(/^[a-zA-Z0-9_-]{1,50}$/)
  stationId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.deviceIdMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.deviceIdMaxLength)
  @Matches(/^[a-zA-Z0-9._:-]{8,64}$/)
  deviceId!: string;

  @ApiProperty({ enum: CameraGrantPurpose })
  @IsIn([CameraGrantPurpose.SCAN, CameraGrantPurpose.ENROLL_CAPTURE])
  purpose!: CameraGrantPurpose;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  captureSessionId?: string;
}

export class CameraScanV2MultipartDto implements CameraScanV2Request {
  @ApiProperty({ example: CAMERA_STATION_V2_RULES.defaultStationId })
  @IsString()
  @MinLength(1)
  @MaxLength(CAMERA_STATION_V2_RULES.stationIdMaxLength)
  @Matches(/^[a-zA-Z0-9_-]{1,50}$/)
  stationId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.deviceIdMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.deviceIdMaxLength)
  @Matches(/^[a-zA-Z0-9._:-]{8,64}$/)
  deviceId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.requestIdMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.requestIdMaxLength)
  @Matches(/^[a-zA-Z0-9_-]{8,100}$/)
  requestId!: string;

  @ApiProperty()
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.challengeMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.challengeMaxLength)
  @Matches(/^[A-Za-z0-9_-]{40,128}$/)
  challengeToken!: string;

  @ApiProperty({
    type: 'string',
    format: 'binary',
    description:
      'Single compressed unmirrored JPEG frame (<= 512 KiB, <= 960px long edge, <= 1,000,000 decoded pixels).',
  })
  frame?: unknown;
}

export { CameraScanV2MultipartDto as CameraScanV2Dto };

export class CameraStationComparisonParamsDto extends CameraStationV2ParamsDto {
  @IsUUID()
  eventId!: string;
}

export class ConnectDesktopCameraDto implements ConnectDesktopCameraRequest {
  @ApiProperty({
    description:
      'Opaque device correlation identifier; never treated as hardware attestation.',
  })
  @IsString()
  @MinLength(CAMERA_STATION_V2_RULES.deviceIdMinLength)
  @MaxLength(CAMERA_STATION_V2_RULES.deviceIdMaxLength)
  @Matches(/^[a-zA-Z0-9._:-]{8,64}$/)
  deviceId!: string;
}
