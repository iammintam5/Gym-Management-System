import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, Max, Min, IsUUID } from 'class-validator';
import {
  AttendanceStatus,
  BookingStatus,
  ClassBookingView,
  type ClassBookingQuery,
} from '@gym/contracts';

export class QueryClassBookingsDto implements ClassBookingQuery {
  @IsOptional()
  @IsUUID()
  scheduleId?: string;

  @IsOptional()
  @IsUUID()
  bookingId?: string;

  @ApiPropertyOptional({
    enum: ClassBookingView,
    default: ClassBookingView.HISTORY,
    description:
      'UPCOMING returns pending bookings in non-cancelled classes ordered by nearest start before pagination',
  })
  @IsOptional()
  @IsEnum(ClassBookingView)
  view?: ClassBookingView;

  @ApiPropertyOptional({ default: 1, minimum: 1, description: 'Page number' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({
    default: 20,
    minimum: 1,
    maximum: 100,
    description: 'Items per page',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @ApiPropertyOptional({
    enum: BookingStatus,
    description:
      'Filter by booking status (BOOKED, CANCELLED, COMPLETED, NO_SHOW)',
  })
  @IsOptional()
  @IsEnum(BookingStatus)
  status?: BookingStatus;

  @ApiPropertyOptional({
    enum: AttendanceStatus,
    description:
      'Filter by attendance status (PENDING, PRESENT, ABSENT, NO_SHOW)',
  })
  @IsOptional()
  @IsEnum(AttendanceStatus)
  attendance?: AttendanceStatus;
}
