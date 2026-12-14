import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { IsEmail, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthContext } from '../auth/auth.types';
import { AgencyService } from './agency.service';
import { ACCOUNT_PLANS, type AccountPlan } from './provisioning.service';

class CreateSubaccountDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsEmail() admin_email!: string;
  @IsOptional() @IsString() @MaxLength(120) admin_name?: string;
  /** 'trial' (por defecto): prueba sin tarjeta; 'paid': debe activar la suscripción para entrar. */
  @IsOptional() @IsIn(ACCOUNT_PLANS) plan?: AccountPlan;
}

class UpdateSubaccountDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
}

/** Subcuentas de la agencia activa (X-Org-Id = agencia). */
@Controller('agency/subaccounts')
@UseGuards(AuthGuard)
export class AgencyController {
  constructor(private readonly agency: AgencyService) {}

  @Get()
  list(@CurrentUser() user: AuthContext) {
    return this.agency.list(user);
  }

  @Post()
  create(@CurrentUser() user: AuthContext, @Body() dto: CreateSubaccountDto) {
    return this.agency.create(user, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthContext, @Param('id') id: string, @Body() dto: UpdateSubaccountDto) {
    return this.agency.update(user, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthContext, @Param('id') id: string) {
    return this.agency.remove(user, id);
  }
}
