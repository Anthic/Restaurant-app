import { Module } from '@nestjs/common';
import { DeviceAuthController, DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';

@Module({
  controllers: [DevicesController, DeviceAuthController],
  providers: [DevicesService],
  exports: [DevicesService],
})
export class DevicesModule {}
