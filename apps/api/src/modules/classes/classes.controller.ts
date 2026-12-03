import {
  Body,
  Controller,
  Delete,
  Get,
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
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import {
  type AuthUser,
  GymClassDetail,
  DeleteGymClassResponse,
  PaginatedClassesResponse,
  UserRole,
} from '@gym/contracts';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ClassesService } from './classes.service';
import { CreateGymClassDto } from './dto/create-gym-class.dto';
import { UpdateGymClassDto } from './dto/update-gym-class.dto';
import { UpdateGymClassStatusDto } from './dto/update-gym-class-status.dto';
import { QueryGymClassesDto } from './dto/query-gym-classes.dto';

@ApiTags('Classes')
@Controller('classes')
export class ClassesController {
  constructor(private readonly classesService: ClassesService) {}

  @Post()
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new gym class (ADMIN only)' })
  @ApiResponse({ status: 201, description: 'Class created successfully' })
  @ApiResponse({ status: 400, description: 'Validation error' })
  @ApiResponse({ status: 409, description: 'Class name already exists' })
  async create(
    @Body() dto: CreateGymClassDto,
    @CurrentUser() user: AuthUser,
  ): Promise<GymClassDetail> {
    return this.classesService.create(dto, user.id);
  }

  @Get()
  @Public()
  @ApiOperation({
    summary: 'List gym classes with search, filter and pagination',
  })
  @ApiResponse({ status: 200, description: 'Paginated list of gym classes' })
  async findAll(
    @Query() query: QueryGymClassesDto,
  ): Promise<PaginatedClassesResponse> {
    return this.classesService.findAll(query);
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Delete an unused class subject (ADMIN only); referenced subjects must be deactivated',
  })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<DeleteGymClassResponse> {
    return this.classesService.remove(id, user.id);
  }

  @Get(':id')
  @Public()
  @ApiOperation({ summary: 'Get class details by ID' })
  @ApiResponse({ status: 200, description: 'Gym class detail' })
  @ApiResponse({ status: 404, description: 'Gym class not found' })
  async findById(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<GymClassDetail> {
    return this.classesService.findById(id);
  }

  @Patch(':id')
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update class name and description (ADMIN only)' })
  @ApiResponse({ status: 200, description: 'Class updated successfully' })
  @ApiResponse({ status: 404, description: 'Class not found' })
  @ApiResponse({ status: 409, description: 'Class name collision' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGymClassDto,
    @CurrentUser() user: AuthUser,
  ): Promise<GymClassDetail> {
    return this.classesService.update(id, dto, user.id);
  }

  @Patch(':id/status')
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Activate or deactivate a gym class (ADMIN only)',
  })
  @ApiResponse({ status: 200, description: 'Class status updated' })
  @ApiResponse({ status: 404, description: 'Class not found' })
  async updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateGymClassStatusDto,
    @CurrentUser() user: AuthUser,
  ): Promise<GymClassDetail> {
    return this.classesService.updateStatus(id, dto, user.id);
  }
}
