import { Body, Controller, HttpCode, Logger, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsEmail } from 'class-validator';
import { UsersAdminService } from '../admin/users-admin.service';
import { EmailService } from '../email/email.service';
import { passwordReset } from '../email/email.templates';

class ForgotPasswordDto {
  @IsEmail() email!: string;
}

/**
 * Endpoints de autenticación SIN sesión (público). Muy limitados por IP.
 * Enviamos nosotros el correo (Resend) en vez del SMTP de Supabase para
 * controlar plantilla, remitente y registro en `email_logs`.
 */
@Controller('auth')
export class PublicAuthController {
  private readonly logger = new Logger(PublicAuthController.name);

  constructor(
    private readonly users: UsersAdminService,
    private readonly email: EmailService,
  ) {}

  /**
   * "Olvidé mi contraseña". Responde siempre 200 aunque el email no exista,
   * para no revelar qué cuentas hay.
   */
  @Post('forgot-password')
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  async forgot(@Body() dto: ForgotPasswordDto) {
    const email = dto.email.trim().toLowerCase();
    try {
      const user = await this.users.findByEmail(email);
      if (user) {
        const resetUrl = await this.users.generateSetPasswordLink(email);
        await this.email.send({ to: email, template: 'password_reset', content: passwordReset({ resetUrl }) });
      }
    } catch (err) {
      this.logger.warn(`forgot-password ${email}: ${String(err)}`);
    }
    return { ok: true };
  }
}
