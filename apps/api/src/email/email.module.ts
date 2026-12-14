import { Global, Module } from '@nestjs/common';
import { EmailService } from './email.service';

/** Correo transaccional (Resend). Global: lo usan admin, team, billing y cron. */
@Global()
@Module({
  providers: [EmailService],
  exports: [EmailService],
})
export class EmailModule {}
