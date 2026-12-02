import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  FaceScanErrorCode,
  UserRole,
  type CameraStationState,
  type FaceScanErrorBody,
} from '@gym/contracts';
import { Roles } from '../../common/decorators/roles.decorator';
import { CameraStationsService } from './camera-stations.service';
import {
  CameraStationParamsDto,
  CameraStationReadQueryDto,
} from './dto/camera-checkin.dto';

function throwLegacyCameraEndpointRetired(message: string): never {
  const body: FaceScanErrorBody = {
    statusCode: HttpStatus.GONE,
    code: FaceScanErrorCode.LEGACY_CAMERA_ENDPOINT_RETIRED,
    message,
    error: 'Gone',
  };
  throw new HttpException(body, HttpStatus.GONE);
}

/**
 * Legacy v1 camera station controller after P5 server-side recognition cutover:
 * - Roster/photo gallery exports and client-chosen `memberId` camera writes are permanently
 *   closed (`410 LEGACY_CAMERA_ENDPOINT_RETIRED`) and never invoke `CheckinsService`.
 * - Read-only station status (`GET /checkins/camera/:stationId`) remains safe and empty so
 *   preserved legacy monitor views do not error while v2 scan runs on `/checkins/camera/v2/*`.
 */
@ApiTags('Camera stations')
@ApiBearerAuth()
@Roles(UserRole.ADMIN, UserRole.STAFF)
@Controller('checkins/camera')
export class CameraStationsController {
  constructor(private readonly stations: CameraStationsService) {}

  @Get('members')
  @Header('Cache-Control', 'no-store')
  roster(): never {
    throwLegacyCameraEndpointRetired(
      'Đường tải danh sách khuôn mặt phía trình duyệt đã ngừng cung cấp. Vui lòng sử dụng trạm quét xác thực /camera/scan.',
    );
  }

  @Get('members/:memberId/photo')
  @Header('Cache-Control', 'no-store')
  photo(@Param('memberId', ParseUUIDPipe) _memberId: string): never {
    void _memberId;
    throwLegacyCameraEndpointRetired(
      'Đường xuất ảnh nhận diện cho trình duyệt camera cũ đã ngừng cung cấp. Vui lòng sử dụng trạm quét xác thực /camera/scan.',
    );
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  checkin(): never {
    throwLegacyCameraEndpointRetired(
      'Đường check-in camera cũ tự chọn hội viên đã đóng vĩnh viễn. Vui lòng sử dụng trạm quét xác thực /camera/scan hoặc điểm danh thủ công tại quầy.',
    );
  }

  @Post('checkin')
  @Header('Cache-Control', 'no-store')
  checkinLegacyAlias(): never {
    throwLegacyCameraEndpointRetired(
      'Đường check-in camera cũ tự chọn hội viên đã đóng vĩnh viễn. Vui lòng sử dụng trạm quét xác thực /camera/scan hoặc điểm danh thủ công tại quầy.',
    );
  }

  @Get(':stationId')
  @Header('Cache-Control', 'no-store')
  read(
    @Param() params: CameraStationParamsDto,
    @Query() query: CameraStationReadQueryDto,
  ): CameraStationState {
    const state = this.stations.read(params.stationId);
    return state.latest && state.latest.checkin.id === query.after
      ? { ...state, latest: null, latestUnchanged: true }
      : state;
  }

  @Post(':stationId/heartbeat')
  @HttpCode(HttpStatus.GONE)
  @Header('Cache-Control', 'no-store')
  heartbeat(@Param() _params: CameraStationParamsDto): never {
    void _params;
    throwLegacyCameraEndpointRetired(
      'Trạm camera cũ đã ngừng hoạt động. Vui lòng ghép nối trạm tại /camera/scan.',
    );
  }
}
