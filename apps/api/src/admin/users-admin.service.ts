import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'node:crypto';
import { SupabaseService } from '../supabase/supabase.service';
import { EmailService } from '../email/email.service';
import { teamInvite } from '../email/email.templates';

/**
 * Operaciones de bajo nivel sobre usuarios de Supabase Auth (service role).
 * Compartido por el panel de plataforma y el de equipo. Diseñado para que en el
 * futuro el alta también la pueda disparar el flujo de signup + Stripe.
 */
@Injectable()
export class UsersAdminService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {}

  /** Contraseña aleatoria para altas por correo (el usuario fija la suya con el enlace). */
  randomPassword(): string {
    return randomBytes(24).toString('base64url');
  }

  /**
   * Enlace de un solo uso para que el usuario FIJE su contraseña (alta nueva o
   * "olvidé mi contraseña"). Lo enviamos nosotros por correo (no Supabase), así
   * que generamos el token con el service role y lo canjea la página /acceso.
   */
  async generateSetPasswordLink(email: string): Promise<string> {
    const { data, error } = await this.supabase.admin.auth.admin.generateLink({
      type: 'recovery',
      email: email.toLowerCase(),
    });
    const tokenHash = data?.properties?.hashed_token;
    if (error || !tokenHash) {
      throw new BadRequestException(error?.message ?? 'No se pudo generar el enlace de acceso');
    }
    const web = (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
    return `${web}/acceso?token_hash=${encodeURIComponent(tokenHash)}&type=recovery`;
  }

  /** URL de la página de login. */
  loginUrl(): string {
    const web = (this.config.get<string>('WEB_URL') ?? 'http://localhost:3000').split(',')[0].trim();
    return `${web}/login`;
  }

  /** Crea un usuario con email + contraseña (confirmado). Devuelve su id. */
  async createAuthUser(params: { email: string; password: string; fullName?: string }): Promise<string> {
    const { data, error } = await this.supabase.admin.auth.admin.createUser({
      email: params.email,
      password: params.password,
      email_confirm: true,
      user_metadata: params.fullName ? { full_name: params.fullName } : undefined,
    });
    if (error || !data.user) {
      throw new BadRequestException(error?.message ?? 'No se pudo crear el usuario');
    }
    // Aseguramos el profile (el trigger lo crea, pero por si acaso).
    await this.supabase.admin
      .from('profiles')
      .upsert({ id: data.user.id, email: params.email, full_name: params.fullName ?? '' }, { onConflict: 'id' });
    return data.user.id;
  }

  async setPassword(userId: string, password: string): Promise<void> {
    const { error } = await this.supabase.admin.auth.admin.updateUserById(userId, { password });
    if (error) throw new BadRequestException(error.message);
  }

  /** Banea (deshabilita) o reactiva un usuario. */
  async setBanned(userId: string, banned: boolean): Promise<void> {
    const { error } = await this.supabase.admin.auth.admin.updateUserById(userId, {
      // ban_duration acepta una duración tipo Go ('876000h' ≈ 100 años) o 'none'.
      ban_duration: banned ? '876000h' : 'none',
    });
    if (error) throw new BadRequestException(error.message);
  }

  async deleteAuthUser(userId: string): Promise<void> {
    const { error } = await this.supabase.admin.auth.admin.deleteUser(userId);
    if (error) throw new BadRequestException(error.message);
  }

  async findByEmail(email: string): Promise<{ id: string } | null> {
    const { data } = await this.supabase.admin
      .from('profiles')
      .select('id')
      .eq('email', email.toLowerCase())
      .maybeSingle();
    return data ? { id: data.id as string } : null;
  }

  /** Genera un token de un solo uso para INICIAR SESIÓN como el usuario (impersonar). */
  async generateImpersonationToken(email: string): Promise<string> {
    const { data, error } = await this.supabase.admin.auth.admin.generateLink({
      type: 'magiclink',
      email,
    });
    const tokenHash = data?.properties?.hashed_token;
    if (error || !tokenHash) {
      throw new BadRequestException(error?.message ?? 'No se pudo generar el acceso de impersonación');
    }
    return tokenHash;
  }

  /**
   * Correo de acceso al añadir a alguien a una organización: con enlace para
   * fijar contraseña si el usuario es nuevo; si ya existía, con el login.
   * Nunca lanza: el alta ya está hecha y un fallo del correo no debe deshacerla.
   */
  async sendAccessEmail(
    email: string,
    fullName: string | undefined,
    orgId: string,
    role: 'admin' | 'closer',
    inviterEmail: string | null,
    isNewUser: boolean,
  ): Promise<void> {
    try {
      const { data: org } = await this.supabase.admin.from('organizations').select('name').eq('id', orgId).maybeSingle();
      const url = isNewUser ? await this.generateSetPasswordLink(email) : this.loginUrl();
      await this.email.send({
        to: email,
        template: 'team_invite',
        organizationId: orgId,
        content: teamInvite({
          name: fullName,
          organizationName: (org?.name as string) ?? 'tu organización',
          inviterEmail,
          setPasswordUrl: url,
          role,
        }),
      });
    } catch (err) {
      console.warn(`No se pudo enviar el correo de acceso a ${email}: ${String(err)}`);
    }
  }
}
