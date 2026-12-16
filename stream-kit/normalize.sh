#!/usr/bin/env bash
# ============================================================================
# Normalise les vidéos d'UN CANAL vers un format uniforme compatible
# "stream copy" YouTube + Facebook. 720p par défaut (v2.2 G0D-PRÆTOR).
#
# Usage :  /opt/stream/normalize.sh [canal]        (défaut : ch1)
# Priorité des réglages : variables d'env > <canal>.conf > défauts 720p
# Intègre :
#   - S1 : loudnorm EBU R128 en 2 passes (mesure + gain linéaire -16 LUFS)
#   - S2 : logo PNG auto-dimensionné (H/10, haut droite) + bandeau texte
#          bas gauche via textfile + expansion=none (aucun échappement fragile)
#   - Garde anti-valeurs non guillemettées dans <canal>.conf
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CONF_DIR="${CONF_DIR:-/etc/stream}"
CH="${1:-ch1}"
BASE="$STREAM_DIR/channels/$CH"
CONF="$CONF_DIR/channels/$CH.conf"
[ -d "$BASE" ] || { echo "ERREUR : canal '$CH' inconnu. Créez-le : /opt/stream/add-channel.sh $CH"; exit 1; }

# Garde-fou syntaxe & valeurs avec espaces non guillemettées dans le .conf
validate_conf() {
  local file="$1" line lineno=0 val
  [ -r "$file" ] || return 0
  if ! bash -n "$file" 2>/dev/null; then
    echo "ERREUR : syntaxe invalide dans $file" >&2
    exit 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    if [[ "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*=(.*)$ ]]; then
      val="${BASH_REMATCH[1]}"
      # Autorise les valeurs entourées de guillemets simples ou doubles
      if [[ "$val" =~ ^\".*\"[[:space:]]*$ ]] || [[ "$val" =~ ^\'.*\'[[:space:]]*$ ]]; then
        continue
      fi
      # Rejette toute valeur non guillemettée contenant un espace
      if [[ "$val" =~ [[:space:]] ]]; then
        echo "ERREUR : valeur avec espaces non guillemettée dans $file (ligne $lineno) : $line" >&2
        echo "         Entourez la valeur de guillemets, ex : BANNER=\"EN DIRECT\"" >&2
        exit 1
      fi
    fi
  done < "$file"
}

validate_conf "$CONF"

# Réglages : l'environnement gagne sur le .conf
declare -A OV
for v in RES VBITRATE ABITRATE FPS PRESET LOUDNORM LOGO BANNER FONTFILE; do
  [ -n "${!v:-}" ] && OV[$v]="${!v}"
done
# shellcheck disable=SC1090
[ -r "$CONF" ] && . "$CONF"
for v in "${!OV[@]}"; do printf -v "$v" '%s' "${OV[$v]}"; done

RES="${RES:-1280:720}"; W="${RES%%:*}"; H="${RES##*:}"
FPS="${FPS:-30}"; VBITRATE="${VBITRATE:-2500k}"; ABITRATE="${ABITRATE:-160k}"
PRESET="${PRESET:-veryfast}"; LOUDNORM="${LOUDNORM:-true}"
LOGO="${LOGO:-}"; BANNER="${BANNER:-}"
BUF=$(( ${VBITRATE%k} * 2 ))k

# Détection automatique du logo du canal si LOGO est vide
if [ -z "$LOGO" ] && [ -f "$BASE/logo.png" ]; then
  LOGO="$BASE/logo.png"
fi

# Résolution de la police pour BANNER (Linux DejaVu -> fallback Windows Arial)
resolve_font() {
  if [ -n "${FONTFILE:-}" ] && [ -f "$FONTFILE" ]; then echo "$FONTFILE"; return 0; fi
  local f
  for f in \
    /usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf \
    /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf \
    /usr/share/fonts/TTF/DejaVuSans-Bold.ttf \
    "C:/Windows/Fonts/arialbd.ttf" \
    "C:/Windows/Fonts/arial.ttf"; do
    if [ -f "$f" ]; then echo "$f"; return 0; fi
  done
  return 1
}

# Mesure loudnorm passe 1 : renvoie "measured_I|measured_TP|measured_LRA|measured_thresh|offset"
measure_loudnorm() {
  local src="$1" json
  json="$(ffmpeg -hide_banner -nostdin -vn -i "$src" \
    -af "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json" -f null - 2>&1 \
    | awk '/^\{/{flag=1} flag{print} /^\}/{flag=0}' | tail -n 20)"
  # Parsing awk POSIX (sub/arrays) : compatible mawk (awk par défaut d'Ubuntu)
  # ET gawk — l'ancien match() à 3 arguments est gawk-only et faisait retomber
  # silencieusement la normalisation en loudnorm 1 passe dynamique sur le VPS.
  awk '
    /"input_i"|"input_tp"|"input_lra"|"input_thresh"|"target_offset"/ {
      key=$0; sub(/^[[:space:]]*"/,"",key); sub(/".*/,"",key)
      val=$0; sub(/^[^:]*:[[:space:]]*"/,"",val); sub(/".*/,"",val)
      v[key]=val
    }
    END {
      if ("input_i" in v && "input_tp" in v && "input_lra" in v && "input_thresh" in v && "target_offset" in v)
        printf "%s|%s|%s|%s|%s\n", v["input_i"], v["input_tp"], v["input_lra"], v["input_thresh"], v["target_offset"]
    }
  ' <<< "$json"
}

IN="$BASE/incoming"; OUT="$BASE/library"
mkdir -p "$IN" "$OUT"
echo "Canal $CH — ${W}x${H}@${FPS}, vidéo ${VBITRATE}, audio ${ABITRATE}, preset ${PRESET}, loudnorm=${LOUDNORM}, logo=${LOGO:-aucun}, banner=${BANNER:-aucun}"
shopt -s nullglob
count=0
banner_tmp=""
cleanup() { [ -n "$banner_tmp" ] && rm -f "$banner_tmp" 2>/dev/null || true; }
trap cleanup EXIT

for f in "$IN"/*; do
  [ -f "$f" ] || continue
  case "${f,,}" in
    *.mp4|*.mkv|*.mov|*.avi|*.webm|*.m4v|*.ts|*.flv) ;;
    *) echo "   ignoré (extension non vidéo) : $f"; continue ;;
  esac
  base="$(basename "$f")"; stem="${base%.*}"
  slug="$(printf '%s' "$stem" | tr -c 'A-Za-z0-9_-' '_' | cut -c1-60)"
  out="$OUT/${slug}.mp4"
  if [ -e "$out" ]; then echo "   déjà normalisé : $(basename "$out")"; continue; fi

  echo ">> Normalisation : $base  ->  $(basename "$out")"
  args=(-y -hide_banner -loglevel error -stats -i "$f")
  next_idx=1
  has_audio=false
  extra_flags=()

  if ffprobe -v error -select_streams a -show_entries stream=index -of csv=p=0 "$f" | grep -q .; then
    has_audio=true
    a_map="0:a:0"
  else
    echo "   (pas d'audio dans la source -> ajout d'une piste silencieuse)"
    args+=(-f lavfi -i "anullsrc=r=48000:cl=stereo")
    a_map="${next_idx}:a:0"
    next_idx=$((next_idx + 1))
    extra_flags+=(-shortest)
  fi

  # S1 : Loudnorm en 2 passes linéaire (mesure -> gain linéaire)
  a_filter_args=()
  if [ "$has_audio" = true ] && [ "${LOUDNORM,,}" = "true" ]; then
    stats="$(measure_loudnorm "$f" || true)"
    if [ -n "$stats" ]; then
      IFS='|' read -r m_i m_tp m_lra m_th m_off <<< "$stats"
      if [ "$m_i" = "-inf" ] || awk "BEGIN{exit !($m_i <= -70.0)}"; then
        echo "   (piste audio silencieuse mesurée : $m_i LUFS -> loudnorm ignoré)"
      else
        echo "   (loudnorm 2 passes : mesuré ${m_i} LUFS -> cible -16.0 LUFS linéaire)"
        a_filter_args=(-af "loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${m_i}:measured_TP=${m_tp}:measured_LRA=${m_lra}:measured_thresh=${m_th}:offset=${m_off}:linear=true")
      fi
    else
      echo "   (mesure loudnorm indisponible -> fallback 1 passe)"
      a_filter_args=(-af "loudnorm=I=-16:TP=-1.5:LRA=11")
    fi
  fi

  # S2 : Chaîne vidéo (scale+pad+setsar+fps + logo PNG H/10 + bandeau textfile)
  base_chain="scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS}"
  draw_part=""
  if [ -n "$BANNER" ]; then
    font_path="$(resolve_font || true)"
    banner_tmp="$(mktemp)"
    printf '%s' "$BANNER" > "$banner_tmp"
    tf_raw="$banner_tmp"
    command -v cygpath >/dev/null 2>&1 && tf_raw="$(cygpath -m "$banner_tmp")"
    # Échappe les : et \ du chemin pour ffmpeg drawtext (utile sur Windows C:/...)
    tf_esc="$(printf '%s' "$tf_raw" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g')"
    fsize=$(( H / 26 ))
    [ "$fsize" -lt 14 ] && fsize=14
    font_opt=""
    if [ -n "$font_path" ]; then
      fp_raw="$font_path"
      command -v cygpath >/dev/null 2>&1 && fp_raw="$(cygpath -m "$font_path")"
      fp_esc="$(printf '%s' "$fp_raw" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g')"
      font_opt="fontfile='${fp_esc}':"
    fi
    draw_part=",drawtext=${font_opt}textfile='${tf_esc}':expansion=none:fontcolor=white:fontsize=${fsize}:box=1:boxcolor=black@0.55:boxborderw=10:x=20:y=h-th-20"
  fi

  v_filter_args=()
  if [ -n "$LOGO" ] && [ -f "$LOGO" ]; then
    args+=(-i "$LOGO")
    logo_idx=$next_idx
    next_idx=$((next_idx + 1))
    logo_h=$(( H / 10 ))
    [ "$logo_h" -lt 16 ] && logo_h=16
    fc="[0:v]${base_chain}[base];[${logo_idx}:v]format=rgba,scale=-1:${logo_h}[lg];[base][lg]overlay=W-w-20:20${draw_part},format=yuv420p[vout]"
    v_filter_args=(-filter_complex "$fc" -map "[vout]" -map "$a_map")
  else
    vf="${base_chain}${draw_part},format=yuv420p"
    v_filter_args=(-map 0:v:0 -map "$a_map" -vf "$vf")
  fi

  nice -n 10 ffmpeg "${args[@]}" "${v_filter_args[@]}" "${extra_flags[@]}" \
    -c:v libx264 -preset "$PRESET" -profile:v high -level 4.1 \
    -g "$((FPS*2))" -keyint_min "$((FPS*2))" -sc_threshold 0 \
    -b:v "$VBITRATE" -maxrate "$VBITRATE" -bufsize "$BUF" \
    "${a_filter_args[@]}" -c:a aac -b:a "$ABITRATE" -ar 48000 -ac 2 \
    -movflags +faststart "${out}.part.mp4"
  mv "${out}.part.mp4" "$out"
  [ "${EUID:-1}" -eq 0 ] && chown stream:stream "$out" 2>/dev/null || true
  [ -n "$banner_tmp" ] && { rm -f "$banner_tmp"; banner_tmp=""; }
  count=$((count+1))
done
echo "Terminé : $count nouveau(x) fichier(s) dans $OUT"
echo "Pensez à régénérer la playlist : /opt/stream/make-playlist.sh $CH"
