import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CancelClassScheduleDto {
  @ApiPropertyOptional({
    description: 'Reason for cancelling the class schedule',
    example: 'HLV nghỉ ốm đột xuất',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;

  @ApiPropertyOptional({
    description:
      'Optional client operation key so network retries return the same cancellation outcome idempotently',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  operationKey?: string;
}
