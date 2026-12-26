import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { InviteAcceptController, InvitesController } from './invites.controller';
import { InviteService } from './invites.service';

@Module({
  imports: [AuthModule], // for PasswordService
  controllers: [InvitesController, InviteAcceptController],
  providers: [InviteService],
})
export class InvitesModule {}
