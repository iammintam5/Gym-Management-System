import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional } from 'class-validator';
import { Gender } from '@gym/contracts';

export class UpdateMemberSelfDto {
  @ApiPropertyOptional({
    enum: Gender,
    example: Gender.MALE,
    description: 'Updated gender (MALE, FEMALE, OTHER, or null)',
  })
  @IsOptional()
  @IsEnum(Gender)
  gender?: Gender | null;
}
