import { HttpException } from '@nestjs/common';
import { instagramPlaceholderKind, isPermanentSendError } from './messaging.service';

describe('instagramPlaceholderKind', () => {
  it('reconoce los textos fijos con los que Instagram devuelve el eco de un archivo propio', () => {
    expect(instagramPlaceholderKind('You sent an audio clip.')).toBe('audio');
    expect(instagramPlaceholderKind('You sent a voice message.')).toBe('audio');
    expect(instagramPlaceholderKind('You sent a photo.')).toBe('image');
    expect(instagramPlaceholderKind('You sent a video.')).toBe('video');
    expect(instagramPlaceholderKind('You sent a GIF.')).toBe('sticker');
    expect(instagramPlaceholderKind('You sent a sticker.')).toBe('sticker');
    expect(instagramPlaceholderKind('You sent an attachment.')).toBe('document');
    expect(instagramPlaceholderKind('  you sent an audio clip ')).toBe('audio');
  });

  it('no confunde un mensaje normal con un eco de archivo', () => {
    expect(instagramPlaceholderKind('You sent me an audio clip yesterday, right?')).toBeUndefined();
    expect(instagramPlaceholderKind('Hola, ¿qué tal?')).toBeUndefined();
    expect(instagramPlaceholderKind('')).toBeUndefined();
    expect(instagramPlaceholderKind(undefined)).toBeUndefined();
  });
});

describe('isPermanentSendError', () => {
  it('aparca los rechazos del proveedor que no cambian reintentando (404/415/422)', () => {
    expect(isPermanentSendError(new HttpException('No se pudo enviar el archivo (422)', 422))).toBe(true);
    expect(isPermanentSendError(new HttpException('No se pudo enviar el mensaje (415)', 415))).toBe(true);
    expect(isPermanentSendError(new HttpException('Chat no encontrado (404)', 404))).toBe(true);
    expect(isPermanentSendError('HttpException: No se pudo enviar el mensaje (422)')).toBe(true);
  });

  it('sigue reintentando los errores transitorios (red, 429, 5xx, cuenta desconectada)', () => {
    expect(isPermanentSendError(new HttpException('Too many requests (429)', 429))).toBe(false);
    expect(isPermanentSendError(new HttpException('Provider error (500)', 500))).toBe(false);
    expect(isPermanentSendError(new HttpException('cuenta desconectada (disconnected_account)', 401))).toBe(false);
    expect(isPermanentSendError(new Error('fetch failed'))).toBe(false);
  });
});
