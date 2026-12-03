import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  UserRole,
  type AuthUser,
  type FaceEnrollmentDraftSummary,
  type FaceEnrollmentSummary,
  type MemberDetail,
  type MemberFaceEnrollmentStatusResponse,
  type PaginatedMembersResponse,
} from '@gym/contracts';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { CameraStationSecurityService } from '../checkins/camera-station-security.service';
import { FaceEnrollmentV2Service } from '../face-recognition/v2/face-enrollment-v2.service';
import { MembersService } from './members.service';
import { CreateMemberDto } from './dto/create-member.dto';
import {
  CreateFaceEnrollmentDraftDto,
  DraftReferenceParamsDto,
  MemberFaceEnrollmentQueryDto,
  RevokeMemberFaceEnrollmentDto,
} from './dto/face-enrollment-v2.dto';
import { UpdateMemberDto } from './dto/update-member.dto';
import { UpdateMemberSelfDto } from './dto/update-member-self.dto';
import { QueryMembersDto } from './dto/query-members.dto';
import { MemberLookupDto } from './dto/member-lookup.dto';

@ApiTags('members')
@ApiBearerAuth()
@Controller('members')
export class MembersController {
  constructor(
    private readonly membersService: MembersService,
    private readonly faceEnrollmentV2: FaceEnrollmentV2Service,
    private readonly stationSecurity: CameraStationSecurityService,
  ) {}

  @Get('lookup/:id')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  lookupById(@Param('id', ParseUUIDPipe) id: string) {
    return this.membersService.lookupById(id);
  }

  @Get('lookup')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  lookup(@Query() query: MemberLookupDto) {
    return this.membersService.lookup(query.search ?? '');
  }

  @Post()
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @ApiOperation({
    summary: 'Create a new member (Admin & Staff only)',
    description:
      'Creates a user account, assigns the MEMBER role, creates a member profile, and optionally activates a server-bound v2 phone face enrollment draft atomically.',
  })
  @ApiOkResponse({ description: 'Member successfully created' })
  @ApiConflictResponse({ description: 'Email, phone, or face already in use' })
  @ApiForbiddenResponse({ description: 'Forbidden (Admin/Staff only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async create(
    @Body() dto: CreateMemberDto,
    @CurrentUser() user: AuthUser,
  ): Promise<MemberDetail> {
    const created = await this.membersService.create(dto, user.id, user);
    if (dto.faceEnrollmentDraftRef) {
      this.stationSecurity.clearCapturedDraftSessionIfMatching({
        draftReference: dto.faceEnrollmentDraftRef,
        actorId: user.id,
        deskSessionId: user.sessionId ?? null,
      });
    }
    return created;
  }

  @Post('face-enrollment-drafts')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Create a server-bound new-member phone face enrollment draft (Admin & Staff only)',
  })
  async createFaceEnrollmentDraft(
    @Body() dto: CreateFaceEnrollmentDraftDto,
    @CurrentUser() user: AuthUser,
  ): Promise<FaceEnrollmentDraftSummary> {
    return this.faceEnrollmentV2.createOnboardingDraft(dto, user);
  }

  @Get('face-enrollment-drafts/:draftReference')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Read server-bound new-member phone face enrollment draft status (Admin & Staff only)',
  })
  async getFaceEnrollmentDraft(
    @Param() params: DraftReferenceParamsDto,
    @CurrentUser() user: AuthUser,
  ): Promise<FaceEnrollmentDraftSummary> {
    return this.faceEnrollmentV2.getOnboardingDraft(
      params.draftReference,
      user,
    );
  }

  @Post('face-enrollment-drafts/:draftReference/cancel')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Cancel an unused new-member phone face enrollment draft (Admin & Staff only)',
  })
  async cancelFaceEnrollmentDraft(
    @Param() params: DraftReferenceParamsDto,
    @CurrentUser() user: AuthUser,
  ): Promise<FaceEnrollmentDraftSummary> {
    const cancelled = await this.faceEnrollmentV2.cancelOnboardingDraft(
      params.draftReference,
      user,
    );
    this.stationSecurity.clearCapturedDraftSessionIfMatching({
      draftReference: params.draftReference,
      actorId: user.id,
      deskSessionId: user.sessionId ?? null,
    });
    return cancelled;
  }

  @Get()
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @ApiOperation({
    summary:
      'List members with pagination, search, filter and sorting (Admin & Staff only)',
  })
  @ApiOkResponse({ description: 'Paginated list of members' })
  @ApiForbiddenResponse({ description: 'Forbidden (Admin/Staff only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async findAll(
    @Query() query: QueryMembersDto,
  ): Promise<PaginatedMembersResponse> {
    return this.membersService.findAll(query);
  }

  @Get('directory')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  directory(@Query() query: QueryMembersDto) {
    return this.membersService.directory(query);
  }

  @Get('me')
  @Roles(UserRole.MEMBER)
  @ApiOperation({
    summary: 'Get current member profile (Member self-service)',
  })
  @ApiOkResponse({ description: 'Current member profile' })
  @ApiNotFoundResponse({
    description: 'Member profile not found for current user',
  })
  @ApiForbiddenResponse({ description: 'Forbidden (Member only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async findMe(@CurrentUser() currentUser: AuthUser): Promise<MemberDetail> {
    return this.membersService.findSelf(currentUser.id);
  }

  @Patch('me')
  @Roles(UserRole.MEMBER)
  @ApiOperation({
    summary: 'Update current member profile (Member self-service)',
    description:
      'Allows member to update gender only. Contact reception to change identity or phone details.',
  })
  @ApiOkResponse({ description: 'Member profile successfully updated' })
  @ApiForbiddenResponse({ description: 'Forbidden (Member only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async updateMe(
    @CurrentUser() currentUser: AuthUser,
    @Body() dto: UpdateMemberSelfDto,
  ): Promise<MemberDetail> {
    return this.membersService.updateSelf(currentUser.id, dto);
  }

  @Get('code/:memberCode')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @ApiOperation({
    summary: 'Get member detail by member code (Admin & Staff only)',
  })
  @ApiOkResponse({ description: 'Member detail' })
  @ApiNotFoundResponse({ description: 'Member not found' })
  @ApiForbiddenResponse({ description: 'Forbidden (Admin/Staff only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async findByCode(
    @Param('memberCode') memberCode: string,
  ): Promise<MemberDetail> {
    return this.membersService.findByMemberCode(memberCode);
  }

  @Get(':id/face-enrollment')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Get member v2 biometric enrollment status and optional short-lived private preview URL (Admin & Staff only)',
  })
  async getMemberFaceEnrollment(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: MemberFaceEnrollmentQueryDto,
  ): Promise<MemberFaceEnrollmentStatusResponse> {
    return this.faceEnrollmentV2.getMemberFaceEnrollmentStatus(id, {
      includePreview: query.includePreview === 'true',
    });
  }

  @Post(':id/face-enrollment/revoke')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Revoke member active v2 biometric enrollment and schedule private samples for cleanup (Admin & Staff only)',
  })
  async revokeMemberFaceEnrollment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RevokeMemberFaceEnrollmentDto,
    @CurrentUser() user: AuthUser,
  ): Promise<FaceEnrollmentSummary> {
    return this.faceEnrollmentV2.revokeMemberFaceEnrollment(id, dto, user);
  }

  @Get(':id')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @ApiOperation({
    summary: 'Get member detail by ID (Admin & Staff only)',
  })
  @ApiOkResponse({ description: 'Member detail' })
  @ApiNotFoundResponse({ description: 'Member not found' })
  @ApiForbiddenResponse({ description: 'Forbidden (Admin/Staff only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async findById(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<MemberDetail> {
    return this.membersService.findById(id);
  }

  @Patch(':id')
  @Roles(UserRole.ADMIN, UserRole.STAFF)
  @ApiOperation({
    summary: 'Update member profile by ID (Admin & Staff only)',
  })
  @ApiOkResponse({ description: 'Member profile successfully updated' })
  @ApiNotFoundResponse({ description: 'Member not found' })
  @ApiConflictResponse({ description: 'Email already in use' })
  @ApiForbiddenResponse({ description: 'Forbidden (Admin/Staff only)' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMemberDto,
    @CurrentUser() user: AuthUser,
  ): Promise<MemberDetail> {
    return this.membersService.update(id, dto, user.id);
  }
}
