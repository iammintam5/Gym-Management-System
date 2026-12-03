import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CancelClassBookingDto {
  @ApiPropertyOptional({
    description: 'Optional reason for cancelling the class booking',
    example: 'Bận lịch cá nhân đột xuất',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;

  @ApiPropertyOptional({
    description: 'Optional client operation key for idempotent retries',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  operationKey?: string;
}
