import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class CreateWalkInAttendanceDto {
  @ApiProperty({
    description: 'Class Schedule ID (UUID)',
    example: '55555555-5555-5555-5555-555555555555',
  })
  @IsUUID()
  @IsNotEmpty()
  scheduleId!: string;

  @ApiProperty({
    description: 'Target Member Profile ID (UUID)',
    example: '11111111-1111-1111-1111-111111111111',
  })
  @IsUUID()
  @IsNotEmpty()
  memberId!: string;

  @ApiPropertyOptional({
    description:
      'Stable client operation key so retries return the same walk-in attendance outcome without double quota deduction',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  operationKey?: string;
}
