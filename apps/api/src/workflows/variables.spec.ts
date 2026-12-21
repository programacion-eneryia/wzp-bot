import { renderMessage, resolveVariables } from './variables';

describe('workflow variables', () => {
  const conv = { id: 'conv-123', contact_name: 'Ana López', stage: 'new', contact_handle: '+34600000000' };

  it('expone setter_id y conversation_id (el id de la conversación, el mismo que recibe el CRM)', () => {
    const vars = resolveVariables({ conversation: conv, lead: null });
    expect(vars.setter_id).toBe('conv-123');
    expect(vars.conversation_id).toBe('conv-123');
    expect(renderMessage('{"setter_id":"{setter_id}","name":"{{name}}"}', vars)).toBe(
      '{"setter_id":"conv-123","name":"Ana"}',
    );
  });

  it('los campos del formulario no pisan setter_id', () => {
    const vars = resolveVariables({ conversation: conv, lead: { fields: { ciudad: 'Madrid', setter_id: 'otro' } } });
    expect(vars.ciudad).toBe('Madrid');
    expect(vars.setter_id).toBe('conv-123');
  });
});
