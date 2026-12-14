import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { PublicAuthController } from './public-auth.controller';

@Module({
  imports: [AdminModule],
  controllers: [AuthController, PublicAuthController],
  providers: [AuthGuard],
})
export class AuthModule {}
