import { creditsExhausted, htmlToText, passwordReset, welcomeAccess } from './email.templates';

describe('email templates', () => {
  it('welcomeAccess incluye el nombre de la organización y el enlace', () => {
    const t = welcomeAccess({
      name: 'Ana',
      organizationName: 'Clínica <Sol>',
      isAgency: true,
      setPasswordUrl: 'https://app/acceso?token_hash=abc&type=recovery',
      trialDays: 30,
    });
    expect(t.subject).toContain('Clínica <Sol>');
    expect(t.html).toContain('Clínica &lt;Sol&gt;'); // escapado
    expect(t.html).toContain('https://app/acceso?token_hash=abc&amp;type=recovery');
    expect(t.html).toContain('30 días de prueba');
    expect(t.html).toContain('Mis subcuentas');
  });

  it('htmlToText deja un texto plano legible', () => {
    const t = passwordReset({ resetUrl: 'https://app/acceso?token_hash=x' });
    const text = htmlToText(t.html);
    expect(text).not.toMatch(/<[a-z]/i);
    expect(text).toContain('Restablecer contraseña');
    expect(text).toContain('https://app/acceso?token_hash=x');
  });

  it('creditsExhausted avisa de la pausa del agente', () => {
    const t = creditsExhausted({ organizationName: 'Goro', topupUrl: 'https://app/dashboard/facturacion' });
    expect(t.subject).toMatch(/sin créditos/i);
    expect(t.html).toContain('ha dejado de responder');
  });
});
