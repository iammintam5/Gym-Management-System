import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import type {
  CreateFaceEnrollmentDraftRequest,
  RevokeMemberFaceEnrollmentRequest,
} from '@gym/contracts';

export class CreateFaceEnrollmentDraftDto implements CreateFaceEnrollmentDraftRequest {
  @ApiProperty({
    example: true,
    description:
      'Explicit staff confirmation that ID was verified and member consented to biometric storage',
  })
  @IsBoolean()
  consentConfirmed!: boolean;

  @ApiPropertyOptional({
    example: '2026-11-v1',
    description: 'Biometric consent policy version identifier',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  consentVersion?: string;
}

export class DraftReferenceParamsDto {
  @ApiProperty({
    example: 'fdr_0123456789abcdef0123456789abcdef',
    description: 'Server-generated onboarding face enrollment draft reference',
  })
  @IsString()
  @Matches(/^fdr_[0-9a-f]{32}$/, {
    message: 'draftReference format is invalid',
  })
  draftReference!: string;
}

export class MemberFaceEnrollmentQueryDto {
  @ApiPropertyOptional({
    enum: ['true', 'false'],
    example: 'false',
    description:
      'Whether to mint a short-lived private signed preview URL for reception verification',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  includePreview?: 'true' | 'false';
}

export class RevokeMemberFaceEnrollmentDto implements RevokeMemberFaceEnrollmentRequest {
  @ApiPropertyOptional({
    example: 'MEMBER_REVOKED_CONSENT_AT_DESK',
    description: 'Reason for revoking active biometric enrollment',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  reason?: string;

  @ApiPropertyOptional({
    example: 'rev_20261128_0001',
    description: 'Client idempotency key for safe desk retries',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-zA-Z0-9_-]{8,100}$/)
  idempotencyKey?: string;
}
