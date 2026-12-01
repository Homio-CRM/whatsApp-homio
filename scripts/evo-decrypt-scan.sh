#!/usr/bin/env bash
#
# evo-decrypt-scan.sh — conta erros de descriptografia Signal/Baileys nos logs da
# Evolution API e agrega por LOCATION (subconta GHL) e por instancia.
#
# Contexto: o placeholder "Aguardando mensagem / Waiting for this message" no
# aparelho do destinatario = falha de descriptografia E2E. A causa quase sempre
# aparece nos logs do Baileys como "Closing stale open session ..." e/ou "Bad MAC".
# Esses logs SO existem no processo da Evolution (stdout/container), nao no Supabase.
#
# O nome da instancia na Evolution e "<locationId>-<n>", entao a location e o
# proprio prefixo do nome — da pra agregar sem consultar o banco.
#
# ---------------------------------------------------------------------------
# USO (rodar NO SERVIDOR da Evolution, ou via SSH):
#
#   # Docker (mais comum) — ultimas 48h:
#   ./evo-decrypt-scan.sh --source docker:evolution_api --since 48h
#
#   # Arquivo de log:
#   ./evo-decrypt-scan.sh --source file:/var/log/evolution/out.log
#
#   # pm2:
#   ./evo-decrypt-scan.sh --source pm2:evolution-api
#
#   # via stdin (pipe de qualquer fonte):
#   docker logs --since 24h evolution_api 2>&1 | ./evo-decrypt-scan.sh
#
# Flags:
#   --source  docker:<container> | file:<path> | pm2:<app>   (default: stdin)
#   --since   janela p/ docker (ex: 24h, 48h, '2026-05-27')   (default: tudo)
#   --top     quantas locations/instancias listar por padrao  (default: 40)
#   --map     TSV evolution_name<TAB>location<TAB>numero ...   (default: ./evo-instances.tsv se existir)
#   --raw     N  imprime N linhas cru de exemplo por padrao p/ conferir formato (default: 3)
#
# Saida: por padrao de erro, total + ranking por location e por instancia, com
# o numero conectado quando o --map estiver disponivel. Destaca a Mivita.
# ---------------------------------------------------------------------------

set -uo pipefail

SOURCE=""
SINCE=""
TOP=40
RAW=3
HIGHLIGHT="Ew4LzbKZmyOVYwv4iwDI"   # Mivita (quem reportou)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAP="$SCRIPT_DIR/evo-instances.tsv"

while [ $# -gt 0 ]; do
  case "$1" in
    --source) SOURCE="$2"; shift 2 ;;
    --since)  SINCE="$2";  shift 2 ;;
    --top)    TOP="$2";    shift 2 ;;
    --raw)    RAW="$2";    shift 2 ;;
    --map)    MAP="$2";    shift 2 ;;
    --highlight) HIGHLIGHT="$2"; shift 2 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) echo "Flag desconhecida: $1" >&2; exit 1 ;;
  esac
done

# Regex do nome da instancia: locationId GHL (~20 alfanum) + "-" + numero.
# Usa faixa larga (15..30) pra cobrir variacoes de tamanho de locationId.
INSTANCE_RE='[A-Za-z0-9]{15,30}-[0-9]+'

# Padroes de falha (chave -> regex, case-insensitive). Ordem importa so na saida.
PATTERN_KEYS=(stale_session bad_mac no_session no_senderkey decrypt_fail session_closed prekey)
declare -A PATTERNS=(
  [stale_session]='Closing stale open session'
  [bad_mac]='Bad MAC'
  [no_session]='No session (record|found)|No open session'
  [no_senderkey]='SenderKeyRecord|No sender key'
  [decrypt_fail]='[Ff]ailed to decrypt|decryption failed|failed to decrypt message with any known session'
  [session_closed]='Closing session: SessionEntry'
  [prekey]='outgoing prekey bundle|pre-?key'
)
# Regex combinada (qualquer falha de descriptografia)
ALL_RE='Closing stale open session|Bad MAC|No session (record|found)|No open session|SenderKeyRecord|[Ff]ailed to decrypt|decryption failed|Closing session: SessionEntry'

emit_logs() {
  case "$SOURCE" in
    docker:*) docker logs ${SINCE:+--since "$SINCE"} "${SOURCE#docker:}" 2>&1 ;;
    file:*)   cat "${SOURCE#file:}" ;;
    pm2:*)    pm2 logs "${SOURCE#pm2:}" --lines 100000000 --nostream 2>&1 ;;
    "")       cat ;;
    *) echo "Source invalido: $SOURCE (use docker:|file:|pm2:)" >&2; exit 1 ;;
  esac
}

TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT
emit_logs > "$TMP"
TOTAL_LINES=$(wc -l < "$TMP" | tr -d ' ')

# label de numero/status por location, a partir do --map (primeira instancia da location)
label_for_loc() {
  local loc="$1"
  [ -f "$MAP" ] || return 0
  awk -F'\t' -v L="$loc" 'NR>1 && $2==L {printf " (%s/%s)", $3, $4; exit}' "$MAP"
}

echo "############################################################"
echo "# Evolution decrypt-error scan"
echo "# fonte=${SOURCE:-stdin}  janela=${SINCE:-tudo}  linhas_lidas=$TOTAL_LINES"
echo "# data: $(date '+%Y-%m-%d %H:%M:%S')"
echo "############################################################"
echo

# ---- 1) Total por tipo de erro ----
echo "== 1) TOTAL por tipo de erro =="
for k in "${PATTERN_KEYS[@]}"; do
  c=$(grep -ciE "${PATTERNS[$k]}" "$TMP")
  printf "  %-16s %8d\n" "$k" "$c"
done
ALL_TOTAL=$(grep -ciE "$ALL_RE" "$TMP")
printf "  %-16s %8d\n" "TODOS(uniq-line)" "$ALL_TOTAL"
echo

# ---- 2) Ranking por LOCATION (todas as falhas combinadas) ----
echo "== 2) Por LOCATION (todas as falhas combinadas) — top $TOP =="
grep -hoiE "$ALL_RE|$INSTANCE_RE" "$TMP" >/dev/null 2>&1 || true
# extrai o token de instancia das linhas que casam ALL_RE, deriva location (tira -N)
grep -iE "$ALL_RE" "$TMP" \
  | grep -oE "$INSTANCE_RE" \
  | sed -E 's/-[0-9]+$//' \
  | sort | uniq -c | sort -rn | head -n "$TOP" \
  | while read -r cnt loc; do
      printf "  %8d  %s%s\n" "$cnt" "$loc" "$(label_for_loc "$loc")"
    done
LOC_HITS=$(grep -iE "$ALL_RE" "$TMP" | grep -oE "$INSTANCE_RE" | wc -l | tr -d ' ')
echo "  (linhas com instancia identificada: $LOC_HITS de $ALL_TOTAL)"
echo

# ---- 3) Ranking por INSTANCIA (todas as falhas combinadas) ----
echo "== 3) Por INSTANCIA (todas as falhas combinadas) — top $TOP =="
grep -iE "$ALL_RE" "$TMP" \
  | grep -oE "$INSTANCE_RE" \
  | sort | uniq -c | sort -rn | head -n "$TOP"
echo

# ---- 4) Breakdown da Mivita (ou --highlight) ----
echo "== 4) Destaque: location $HIGHLIGHT =="
for k in "${PATTERN_KEYS[@]}"; do
  c=$(grep -iE "${PATTERNS[$k]}" "$TMP" | grep -cE "${HIGHLIGHT}-[0-9]+")
  printf "  %-16s %8d\n" "$k" "$c"
done
echo "  -- amostra de linhas da $HIGHLIGHT --"
grep -E "${HIGHLIGHT}-[0-9]+" "$TMP" | grep -iE "$ALL_RE" | tail -n 5 | sed 's/^/    /'
echo

# ---- 5) Amostras cruas p/ conferir o formato do log ----
if [ "$RAW" -gt 0 ]; then
  echo "== 5) Amostras cruas (p/ validar regex de instancia) =="
  for k in "${PATTERN_KEYS[@]}"; do
    sample=$(grep -iE "${PATTERNS[$k]}" "$TMP" | head -n "$RAW")
    [ -n "$sample" ] || continue
    echo "  --- $k ---"
    printf '%s\n' "$sample" | sed 's/^/    /'
  done
  echo
  echo "NOTA: se a secao 2/3 vier vazia mas o total (1) > 0, o nome da instancia"
  echo "      nao aparece na mesma linha do erro. Nesse caso me manda as amostras"
  echo "      da secao 5 que eu ajusto a extracao (ex: instancia em linha anterior)."
fi
