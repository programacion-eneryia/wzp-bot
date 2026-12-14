#!/usr/bin/env bash
# =============================================================================
# Entorno de DEMO 100 % local: Supabase en Docker (datos de prueba del
# seed.sql), Stripe simulado y correos simulados. No toca producción.
#
#   ./scripts/demo-local.sh            arranca Supabase local + API + web
#   ./scripts/demo-local.sh reset      vuelve a dejar los datos de demo limpios
#   ./scripts/demo-local.sh stop       para Supabase local
#
# Usuarios de demo (ver supabase/seed.sql):
#   admin@local.test / admin1234     super-admin de plataforma
#   agencia@local.test / demo1234    agencia en cobro automático (sin activar)
#   cliente@local.test / demo1234    cliente directo en cobro automático (sin activar)
#   legacy@local.test / demo1234     cuenta como las actuales (sin cobro)
#   afiliado@local.test / demo1234   afiliado con código PEPE
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

SB="npx --yes supabase@latest"

case "${1:-start}" in
  stop)  $SB stop; exit 0 ;;
  reset) $SB db reset; exit 0 ;;
esac

# 1) Supabase local (migraciones 0001..0037 + seed). Si ya está arrancado, no hace nada.
$SB status >/dev/null 2>&1 || $SB start

# 2) Credenciales locales (las imprime el propio CLI).
STATUS="$($SB status -o json 2>/dev/null)"
json() { python3 -c "import sys,json; print(json.load(sys.stdin)['$1'])" <<<"$STATUS"; }
LOCAL_URL="$(json API_URL)"
LOCAL_ANON="$(json ANON_KEY)"
LOCAL_SERVICE="$(json SERVICE_ROLE_KEY)"
MAIL_URL="$(json MAILPIT_URL)"

# 3) Variables que sustituyen a las de producción SOLO en estos procesos.
#    (El resto, p.ej. OpenRouter/Unipile, se lee del .env normal.)
export SUPABASE_URL="$LOCAL_URL"
export SUPABASE_ANON_KEY="$LOCAL_ANON"
export SUPABASE_SERVICE_ROLE_KEY="$LOCAL_SERVICE"
# El navegador debe usar "localhost" (la CSP de la web solo permite http://localhost:*).
export NEXT_PUBLIC_SUPABASE_URL="${LOCAL_URL/127.0.0.1/localhost}"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$LOCAL_ANON"
export NEXT_PUBLIC_API_URL="http://localhost:3001"
export WEB_URL="http://localhost:3000"
export API_URL="http://localhost:3001"
export WEBHOOK_BASE_URL="http://localhost:3001"
export CORS_ORIGINS="http://localhost:3000"
export NODE_ENV="development"
export STRIPE_MODE="mock"          # pasarela simulada: no se cobra nada
export RESEND_API_KEY=""           # correos simulados → tabla email_logs y consola
export CRON_SECRET="demo"
export LOCAL_SCHEDULER="off"       # sin cron local: no se llama a proveedores externos
export NEW_CONVERSATIONS_START_PAUSED="false"

cat <<MSG

  Supabase local : $LOCAL_URL   (BD limpia con datos de demo)
  Correos        : simulados; se ven en la consola de la API y en la tabla email_logs
  Stripe         : simulado (STRIPE_MODE=mock)
  Web            : http://localhost:3000     API: http://localhost:3001/api
  Mailpit        : $MAIL_URL (solo correos de Supabase Auth, no se usan)

MSG

# 4) API + web en paralelo (Ctrl+C para parar los dos).
exec pnpm -r --parallel dev
