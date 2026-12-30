import { HttpException } from '@nestjs/common';
import {
  instagramContactPlaceholderKind,
  instagramPlaceholderKind,
  instagramUsername,
  isOpaqueHandle,
  isPermanentSendError,
  isRecipientUnreachableError,
  stripMediaLabels,
} from './messaging.service';

describe('instagramPlaceholderKind', () => {
  it('reconoce los textos fijos con los que Instagram devuelve el eco de un archivo propio', () => {
    expect(instagramPlaceholderKind('You sent an audio clip.')).toBe('audio');
    expect(instagramPlaceholderKind('You sent a voice message.')).toBe('audio');
    expect(instagramPlaceholderKind('You sent a photo.')).toBe('image');
    expect(instagramPlaceholderKind('You sent a video.')).toBe('video');
    expect(instagramPlaceholderKind('You sent a GIF.')).toBe('sticker');
    expect(instagramPlaceholderKind('You sent a sticker.')).toBe('sticker');
    expect(instagramPlaceholderKind('You sent an attachment.')).toBe('document');
    expect(instagramPlaceholderKind('You sent some attachments.')).toBe('document');
    expect(instagramPlaceholderKind('  you sent an audio clip ')).toBe('audio');
  });

  it('no confunde un mensaje normal con un eco de archivo', () => {
    expect(instagramPlaceholderKind('You sent me an audio clip yesterday, right?')).toBeUndefined();
    expect(instagramPlaceholderKind('Hola, ¿qué tal?')).toBeUndefined();
    expect(instagramPlaceholderKind('')).toBeUndefined();
    expect(instagramPlaceholderKind(undefined)).toBeUndefined();
  });
});

describe('instagramContactPlaceholderKind', () => {
  it('reconoce el aviso de archivo del contacto («Fulano sent a voice message.»)', () => {
    expect(instagramContactPlaceholderKind('aleex✝️ sent a voice message.')).toBe('audio');
    expect(instagramContactPlaceholderKind('David sent a voice message.')).toBe('audio');
    expect(instagramContactPlaceholderKind('Noelia sent a photo.')).toBe('image');
    expect(instagramContactPlaceholderKind('Alexandre sent a video.')).toBe('video');
    expect(instagramContactPlaceholderKind('Ismael Montero | Ventas 🧠 sent an attachment.')).toBe('document');
  });

  it('deja pasar los mensajes normales y los ecos propios', () => {
    expect(instagramContactPlaceholderKind('You sent a photo.')).toBeUndefined();
    expect(instagramContactPlaceholderKind('Hola, te he mandado un audio')).toBeUndefined();
    expect(instagramContactPlaceholderKind('sent a photo')).toBeUndefined();
    expect(instagramContactPlaceholderKind('')).toBeUndefined();
    expect(instagramContactPlaceholderKind(undefined)).toBeUndefined();
  });
});

describe('instagramUsername / isOpaqueHandle', () => {
  it('saca el @usuario de specifics (Instagram) o del identificador público', () => {
    expect(
      instagramUsername({ provider_id: '17843770404160164', specifics: { provider: 'INSTAGRAM', public_identifier: 'matias_nozieres' } }),
    ).toBe('matias_nozieres');
    expect(instagramUsername({ public_identifier: '@pepe.lopez' })).toBe('pepe.lopez');
    expect(instagramUsername({ public_identifier: '34600000000@s.whatsapp.net' })).toBeNull();
    expect(instagramUsername({ public_identifier: '17843770404160164' })).toBeNull();
    expect(instagramUsername(undefined)).toBeNull();
  });

  it('distingue un handle legible de un id interno', () => {
    expect(isOpaqueHandle('17843770404160164')).toBe(true);
    expect(isOpaqueHandle('123456789@lid')).toBe(true);
    expect(isOpaqueHandle(null)).toBe(true);
    expect(isOpaqueHandle('')).toBe(true);
    expect(isOpaqueHandle('@matias_nozieres')).toBe(false);
    expect(isOpaqueHandle('+34600000000')).toBe(false);
  });
});

describe('stripMediaLabels', () => {
  it('quita la marca del archivo y deja el texto que salió como mensaje', () => {
    expect(stripMediaLabels('que tal Bullet\n[Audio: A1 Apertura]')).toBe('que tal Bullet');
    expect(stripMediaLabels('[Vídeo: V2 Caso]')).toBe('');
    expect(stripMediaLabels('hola\n[Documento: guia.pdf]\n[Imagen: foto]')).toBe('hola');
    expect(stripMediaLabels('texto normal [con corchetes] dentro')).toBe('texto normal [con corchetes] dentro');
  });
});

describe('isPermanentSendError', () => {
  it('aparca los rechazos del proveedor que no cambian reintentando (404/415)', () => {
    expect(isPermanentSendError(new HttpException('No se pudo enviar el mensaje (415)', 415))).toBe(true);
    expect(isPermanentSendError(new HttpException('Chat no encontrado (404)', 404))).toBe(true);
    expect(isPermanentSendError('HttpException: No se pudo enviar el archivo (415)')).toBe(true);
  });

  it('sigue reintentando los errores transitorios (red, 429, 5xx, cuenta desconectada)', () => {
    expect(isPermanentSendError(new HttpException('Too many requests (429)', 429))).toBe(false);
    expect(isPermanentSendError(new HttpException('Provider error (500)', 500))).toBe(false);
    expect(isPermanentSendError(new HttpException('cuenta desconectada (disconnected_account)', 401))).toBe(false);
    expect(isPermanentSendError(new Error('fetch failed'))).toBe(false);
  });

  it('el «destinatario no alcanzable» (422) no es permanente: se reintenta espaciado', () => {
    expect(isPermanentSendError(new HttpException('No se pudo enviar el mensaje (422)', 422))).toBe(false);
    expect(isRecipientUnreachableError(new HttpException('No se pudo enviar el mensaje (422)', 422))).toBe(true);
    expect(isRecipientUnreachableError('HttpException: No se pudo enviar el archivo (422)')).toBe(true);
    expect(isRecipientUnreachableError(new HttpException('Provider error (500)', 500))).toBe(false);
  });
});
