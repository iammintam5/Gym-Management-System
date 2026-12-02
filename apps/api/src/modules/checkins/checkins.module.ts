import { CameraComparisonService } from './camera-comparison.service';
import { CameraStationsService } from './camera-stations.service';
import { CameraStationsController } from './camera-stations.controller';
import { CameraStationSecurityService } from './camera-station-security.service';
import {
  CameraStationsV2Controller,
  NoQuerySecretsGuard,
} from './camera-stations-v2.controller';
import { FaceScanV2Service } from './face-scan-v2.service';
import { Module } from '@nestjs/common';
import { CheckinsController } from './checkins.controller';
import { CheckinsService } from './checkins.service';
import { DatabaseModule } from '../database/database.module';
import { FaceRecognitionModule } from '../face-recognition/face-recognition.module';

@Module({
  imports: [DatabaseModule, FaceRecognitionModule],
  controllers: [
    CheckinsController,
    CameraStationsController,
    CameraStationsV2Controller,
  ],
  providers: [
    CheckinsService,
    CameraStationsService,
    CameraStationSecurityService,
    FaceScanV2Service,
    CameraComparisonService,
    NoQuerySecretsGuard,
  ],
  exports: [CheckinsService, CameraStationSecurityService, FaceScanV2Service],
})
export class CheckinsModule {}
