import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import { Gender } from '@gym/contracts';

export class UpdateMemberSelfDto {
  @ApiPropertyOptional({
    example: '0901234567',
    description: 'Updated phone number',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20, { message: 'Phone number must not exceed 20 characters' })
  phone?: string;

  @ApiPropertyOptional({
    enum: Gender,
    example: Gender.MALE,
    description: 'Updated gender (MALE, FEMALE, OTHER, or null)',
  })
  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender | null;
}
