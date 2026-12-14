#!/usr/bin/env bash
# Empaqueta la skill "brief-eneryeter" (skills/brief-eneryeter) para descargarla
# desde la app: apps/web/public/brief/. Ejecutar tras editar la skill y commitear
# los archivos generados.
set -euo pipefail
cd "$(dirname "$0")/.."

OUT=apps/web/public/brief
mkdir -p "$OUT"
rm -f "$OUT/brief-eneryeter-skill.zip"

# El zip contiene la carpeta brief-eneryeter/ con SKILL.md en su raíz (formato Agent Skills).
(cd skills && zip -qr "../$OUT/brief-eneryeter-skill.zip" brief-eneryeter -x 'brief-eneryeter/prompt-chat.txt' -x '*.DS_Store')
cp skills/brief-eneryeter/prompt-chat.txt "$OUT/prompt-brief-eneryeter.txt"
cp skills/brief-eneryeter/reference/plantilla-brief.md "$OUT/plantilla-brief.md"

ls -la "$OUT"
