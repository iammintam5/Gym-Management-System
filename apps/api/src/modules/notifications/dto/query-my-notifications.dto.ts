import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { NOTIFICATION_POLICY } from '@gym/contracts';

export class QueryMyNotificationsDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @ApiPropertyOptional({
    default: NOTIFICATION_POLICY.defaultLimit,
    minimum: NOTIFICATION_POLICY.minLimit,
    maximum: NOTIFICATION_POLICY.maxLimit,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(NOTIFICATION_POLICY.minLimit)
  @Max(NOTIFICATION_POLICY.maxLimit)
  limit?: number = NOTIFICATION_POLICY.defaultLimit;

  @ApiPropertyOptional({
    description: 'Filter only unread notifications',
    type: Boolean,
  })
  @IsOptional()
  @Transform(({ value }) => {
    if (value === true || value === 'true' || value === '1') return true;
    if (value === false || value === 'false' || value === '0') return false;
    return value;
  })
  @IsBoolean()
  unreadOnly?: boolean;
}
