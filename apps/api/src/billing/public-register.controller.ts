import { BadRequestException, Body, Controller, Get, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { InvitationsService } from './invitations.service';

class RegisterDto {
  /** Invitación del super-admin… */
  @IsOptional() @IsString() @MinLength(10) @MaxLength(200) token?: string;
  /** …o código de afiliado (/registro?ref=CODIGO). Uno de los dos. */
  @IsOptional() @IsString() @MinLength(2) @MaxLength(40) ref?: string;
  @IsEmail() email!: string;
  @IsString() @MinLength(8) @MaxLength(72) password!: string;
  @IsOptional() @IsString() @MaxLength(120) full_name?: string;
  @IsOptional() @IsString() @MaxLength(80) organization_name?: string;
}

/** Registro público (sin sesión): por invitación del super-admin o por enlace de afiliado. */
@Controller('public')
@Throttle({ default: { ttl: 60_000, limit: 20 } })
export class PublicRegisterController {
  constructor(private readonly invitations: InvitationsService) {}

  @Get('invitations/:token')
  peek(@Param('token') token: string) {
    return this.invitations.peek(token);
  }

  /** Datos para pintar el formulario de alta por enlace de afiliado. */
  @Get('affiliates/:code')
  peekAffiliate(@Param('code') code: string) {
    return this.invitations.peekAffiliate(code);
  }

  @Post('register')
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  register(@Body() dto: RegisterDto) {
    if (dto.token) return this.invitations.register({ ...dto, token: dto.token });
    if (dto.ref) return this.invitations.registerByAffiliate({ ...dto, ref: dto.ref });
    throw new BadRequestException('Falta la invitación o el código de afiliado');
  }
}
