import { instagramPlaceholderKind } from './messaging.service';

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
