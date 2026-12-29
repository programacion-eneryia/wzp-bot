-- Outbox: permitir "aparcar" un envío que no va a salir (send_after nulo).
--
-- El código ya intentaba aparcar las filas tras OUTBOX_MAX_ATTEMPTS poniendo
-- send_after = null, pero la columna era NOT NULL, así que ese update fallaba
-- en silencio, el lock caducaba a los 3 min y el mensaje se reintentaba para
-- siempre (filas con >1.300 intentos y un error 422 cada 3 min durante días).
alter table public.outbox alter column send_after drop not null;

comment on column public.outbox.send_after is
  'No enviar antes de esto. NULL = aparcado: no se reintenta (ver last_error).';

-- Filas ya atascadas: las que superan el máximo de intentos quedan aparcadas.
update public.outbox
   set send_after = null, locked_at = null
 where sent_at is null
   and attempts >= 6;
