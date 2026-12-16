# Kit Streaming 24/7 — Code source complet & explications techniques

**Version 2** · 720p par défaut · horaires de diffusion · canaux multiples ·
YouTube + Facebook · VPS Hostinger KVM 2 (2 vCPU, 8 Go RAM, 100 Go NVMe, 8 TB/mois)
· Document généré le 17 décembre 2026 · **38/38 tests validés**

Ce document contient l'intégralité du code source du kit (14 fichiers), chaque
fichier étant précédé de ses explications techniques : rôle, choix de
conception, paramètres ffmpeg/systemd/bash et leurs justifications.

---

## 1. Architecture d'ensemble

```
/etc/stream/channels/
├── ch1.conf            horaires + jours + fuseau + qualité vidéo du canal 1
├── ch1-youtube.env     clé RTMP + playlist + LIMIT=0
├── ch1-facebook.env    clé RTMPS + playlist + LIMIT=28200 (7 h 50)
└── ch2...              autres canaux (mêmes fichiers)
        │
scheduler.sh (cron, chaque minute) ── démarre/arrête selon l'horaire désiré
        ▼
stream@ch1-youtube.service   stream@ch1-facebook.service   stream@ch2-...
        │  ffmpeg -re -stream_loop -1 -c copy (playlist du canal)
        ▼
YouTube (RTMP)            Facebook (RTMPS)
        ▲
watchdog.sh (cron, 5 min) ── flux figé → restart, alertes, quota trafic
```

Trois idées structurent tout le kit :

1. **Encoder une fois, diffuser à l'infini.** Les vidéos sont normalisées une
   seule fois (`normalize.sh`) dans un format strictement uniforme, puis
   diffusées en *stream copy* (`-c copy`) : ffmpeg ne fait que remuxer le
   bitstream H.264/AAC vers FLV/RTMP. Coût CPU : quelques % d'un cœur par flux,
   ce qui rend le KVM 2 (2 vCPU, sans GPU) parfaitement dimensionné.
2. **État désiré vs état réel (réconciliation).** L'ordonnanceur ne « programme »
   pas des événements : chaque minute, il calcule l'état désiré (horaire du
   canal) et corrige l'état réel (services systemd). Ce motif, utilisé par les
   orchestrateurs modernes, est auto-correctif : reboot, coupure, changement
   d'horaire — tout converge en moins d'une minute, sans état à corrompre.
3. **Une instance par sortie, pas un flux dupliqué.** YouTube et Facebook ont
   des contraintes différentes (8 h max côté Facebook, RTMPS obligatoire).
   Deux services indépendants par canal = cycles de vie indépendants : la
   relance Facebook des 7 h 50 ne coupe jamais YouTube, et une panne d'une
   plateforme n'affecte pas l'autre. En stream copy, lire deux fois la même
   playlist ne coûte pratiquement rien (le goulot est la bande passante, pas
   le CPU — et elle est identique dans les deux architectures).

## 2. Principes techniques clés

### 2.1 Pourquoi le format de normalisation est-il si strict ?

La concaténation en boucle sans réencodage (`-f concat -c copy`) exige des
fichiers **homogènes** : même codec, profil, résolution, SAR, cadence, fréquence
audio, nombre de canaux. Le moindre écart provoque des erreurs `Non-monotonic
DTS`, des à-coups ou une coupure du live à la jonction. D'où la chaîne de
filtres de `normalize.sh` :

| Paramètre | Valeur | Justification |
|---|---|---|
| Codec vidéo | H.264 High, level 4.1 | Seul codec accepté en ingestion RTMP YouTube/Facebook avec l'AAC |
| `pix_fmt` | yuv420p | Chroma 4:2:0 : compatibilité lecteurs/plateformes universelle |
| Résolution | 1280×720 (défaut) | `scale…decrease` + `pad` : tout contenu (même 4:3 ou vertical) entre dans un canevas uniforme, bandes noires si nécessaire |
| `setsar=1` | pixels carrés | Un SAR différent entre fichiers casse la concaténation |
| Cadence | 30 fps constant (filtre `fps`) | Les plateformes exigent un CFR ; le filtre duplique/écarte les images proprement |
| GOP | `-g 60 -keyint_min 60 -sc_threshold 0` | Image-clé toutes les 2 s **exactement** (recommandation YT/FB) ; `sc_threshold 0` désactive les keyframes « scene cut » qui casseraient le GOP fixe |
| Débit | `-b:v 2500k -maxrate 2500k -bufsize 5000k` | Quasi-CBR (VBV) : débit prévisible pour l'ingestion et pour le quota de trafic |
| Audio | AAC 160 kb/s, 48 kHz, stéréo | Recommandé par les deux plateformes ; piste silencieuse (`anullsrc`) ajoutée si la source n'a pas de son — la concaténation exige la même structure de flux partout |

### 2.2 La boucle infinie

`ffmpeg -re -stream_loop -1 -f concat -safe 0 -i playlist.txt -c copy -f flv URL`

- `-re` : lit à la vitesse réelle (sinon ffmpeg pousserait le fichier aussi vite
  que possible et saturerait/déconnecterait le RTMP) ;
- `-stream_loop -1` : boucle infinie **au niveau du démuxer** — appliqué au
  démuxer concat, c'est toute la playlist qui reboucle, avec des horodatages
  régénérés continûment (testé : 30 s produites à partir de 19 s de contenu,
  zéro avertissement DTS) ;
- `-c copy` : passthrough du bitstream, aucune perte de qualité supplémentaire ;
- `-f flv` : le conteneur FLV est le format natif du RTMP.

### 2.3 Contraintes plateformes gérées par le kit

| Contrainte | Réponse du kit |
|---|---|
| Facebook coupe les lives à **8 h** | `LIMIT=28200` (`-t 7 h 50`) : arrêt propre, systemd relance 15 s plus tard si dans la plage horaire → nouveau live |
| Facebook exige **RTMPS** | `rtmps://live-api-s.facebook.com:443/rtmp/` — TLS supporté nativement par ffmpeg |
| YouTube : reconnexion après coupure | Clé **permanente** + « Démarrage/Arrêt automatiques » côté Studio ; `Restart=always` côté serveur |
| Première activation YouTube | Jusqu'à 24 h — à faire avant le lancement |
| Archivage VOD YouTube | Pas d'archive au-delà de 12 h de live (sans impact sur la boucle) |

### 2.4 Bande passante (quota KVM 2 : 8 TB/mois)

720p = 2500k vidéo + 160k audio ≈ 2,66 Mbps par destination, ×2 destinations
≈ 5,32 Mbps ≈ 2,4 GB/h :

| Scénario | Trafic/mois |
|---|---|
| 1 canal 24/7 | ≈ 1,7 TB |
| 1 canal 06:00–23:00 (17 h/j) | ≈ 1,2 TB |
| 2 canaux 17 h/j | ≈ 2,4 TB |
| 3 canaux 17 h/j | ≈ 3,7 TB |
| 1 canal 1080p 24/7 (×1,8) | ≈ 3 TB |

## 3. Arborescence

```
stream-kit/                        → installé sur le VPS dans :
├── install.sh                     (exécuté une fois, en root)
├── add-channel.sh                 → /opt/stream/
├── normalize.sh                   → /opt/stream/
├── make-playlist.sh               → /opt/stream/
├── run.sh                         → /opt/stream/
├── scheduler.sh                   → /opt/stream/
├── watchdog.sh                    → /opt/stream/
├── streamctl                      → /opt/stream/ + lien /usr/local/bin/streamctl
├── stream.cron                    → /etc/cron.d/stream
├── units/stream@.service          → /etc/systemd/system/
└── env/
    ├── channel.conf.example       → /etc/stream/channels/<ch>.conf (via add-channel)
    ├── youtube.env.example        → /etc/stream/channels/<ch>-youtube.env
    ├── facebook.env.example       → /etc/stream/channels/<ch>-facebook.env
    └── watchdog.env.example       → /etc/stream/watchdog.env
```

Données : `/var/lib/stream/channels/<ch>/{incoming,library,playlist.txt}`.

---

## 4. Code source complet, fichier par fichier


### 4.1 install.sh — installation idempotente + migration v1

**Rôle** : installer tout le kit sur un VPS Ubuntu 22.04/24.04, en root. Peut
être relancé sans risque (idempotent) et **migre automatiquement une v1**
(mono-canal 24/7) vers le canal `ch1` sans perdre les clés ni les vidéos.

**Points techniques** :
- `set -euo pipefail` : arrêt au premier échec, variables non définies interdites,
  erreurs propagées dans les tubes — aucun échec silencieux.
- Utilisateur système `stream` (`--system`, shell `nologin`) : les ffmpeg tournent
  sans privilèges et sans login possible.
- **Migration v1** : détection par la présence des anciennes unités ; les clés
  sont copiées vers `ch1-youtube.env`/`ch1-facebook.env` (avec ajout de
  `PLAYLIST` et `LIMIT`), les dossiers `incoming/`/`library/` déplacés, et les
  chemins de la playlist réécrits par `sed`. Les anciens fichiers `.env` restent
  en place par sécurité mais ne sont plus lus.
- Les modèles `env/*.example` sont copiés dans `/opt/stream/templates/` pour que
  `add-channel.sh` puisse créer de nouveaux canaux plus tard, sans le kit d'origine.
- `systemd-networkd-wait-online` (ou l'équivalent NetworkManager) est activé :
  `network-online.target` attendra alors un réseau réellement opérationnel au
  boot, pas seulement une interface configurée.
- L'ordonnanceur est exécuté une dernière fois en fin d'installation pour
  appliquer immédiatement l'état désiré.

**Code source** (`install.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Kit streaming v2 — Installation (Ubuntu 22.04 / 24.04)
# Nouveautés v2 : 720p par défaut, horaires de diffusion, canaux multiples.
# À lancer en root :  sudo bash install.sh
# Idempotent ; migre automatiquement une installation v1 vers le canal ch1.
# ============================================================================
set -euo pipefail
[ "$EUID" -eq 0 ] || { echo "ERREUR : lancez ce script avec sudo/root."; exit 1; }
KIT="$(cd "$(dirname "$0")" && pwd)"
STREAM_DIR=/var/lib/stream
CONF_DIR=/etc/stream

echo "==> 1/7 Paquets (ffmpeg, vnstat, curl, cron)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ffmpeg vnstat curl cron >/dev/null

echo "==> 2/7 Utilisateur de service 'stream' + arborescence"
id -u stream &>/dev/null || useradd --system --home-dir "$STREAM_DIR" --shell /usr/sbin/nologin stream
mkdir -p "$STREAM_DIR/channels" "$CONF_DIR/channels" /opt/stream/templates
chown -R stream:stream "$STREAM_DIR"

echo "==> 3/7 Migration v1 -> canal ch1 (si une v1 est détectée)"
if [ -f /etc/systemd/system/stream-youtube.service ] || [ -f /etc/systemd/system/stream-facebook.service ]; then
  systemctl disable --now stream-youtube stream-facebook 2>/dev/null || true
  rm -f /etc/systemd/system/stream-youtube.service /etc/systemd/system/stream-facebook.service
  mkdir -p "$STREAM_DIR/channels/ch1"
  for d in youtube facebook; do
    if [ -f "$CONF_DIR/$d.env" ] && [ ! -f "$CONF_DIR/channels/ch1-$d.env" ]; then
      cp "$CONF_DIR/$d.env" "$CONF_DIR/channels/ch1-$d.env"
      chmod 600 "$CONF_DIR/channels/ch1-$d.env"
      grep -q '^PLAYLIST=' "$CONF_DIR/channels/ch1-$d.env" \
        || echo "PLAYLIST=$STREAM_DIR/channels/ch1/playlist.txt" >> "$CONF_DIR/channels/ch1-$d.env"
      if [ "$d" = facebook ] && ! grep -q '^LIMIT=' "$CONF_DIR/channels/ch1-facebook.env"; then
        echo "LIMIT=28200" >> "$CONF_DIR/channels/ch1-facebook.env"
      fi
    fi
  done
  for sub in incoming library; do
    if [ -d "$STREAM_DIR/$sub" ] && [ ! -d "$STREAM_DIR/channels/ch1/$sub" ]; then
      mv "$STREAM_DIR/$sub" "$STREAM_DIR/channels/ch1/$sub"
    fi
  done
  if [ -f "$STREAM_DIR/playlist.txt" ] && [ ! -f "$STREAM_DIR/channels/ch1/playlist.txt" ]; then
    sed "s|$STREAM_DIR/library/|$STREAM_DIR/channels/ch1/library/|g" \
      "$STREAM_DIR/playlist.txt" > "$STREAM_DIR/channels/ch1/playlist.txt"
    rm -f "$STREAM_DIR/playlist.txt"
  fi
  chown -R stream:stream "$STREAM_DIR/channels/ch1"
  echo "    v1 migrée : clés et vidéos conservées dans le canal 'ch1'."
fi

echo "==> 4/7 Service template + scripts + modèles"
install -m 644 "$KIT/units/stream@.service" /etc/systemd/system/stream@.service
for s in run.sh normalize.sh make-playlist.sh add-channel.sh scheduler.sh watchdog.sh; do
  install -m 755 "$KIT/$s" "/opt/stream/$s"
done
install -m 755 "$KIT/streamctl" /opt/stream/streamctl
ln -sf /opt/stream/streamctl /usr/local/bin/streamctl
install -m 644 "$KIT/env/"*.example /opt/stream/templates/
install -m 644 "$KIT/README.md" /opt/stream/README.md
systemctl daemon-reload

echo "==> 5/7 Configuration (watchdog + canal ch1 par défaut)"
[ -f "$CONF_DIR/watchdog.env" ] || install -m 600 "$KIT/env/watchdog.env.example" "$CONF_DIR/watchdog.env"
if ! ls "$CONF_DIR/channels/"*.conf >/dev/null 2>&1; then
  bash "$KIT/add-channel.sh" ch1
fi

echo "==> 6/7 Cron : horaires (chaque minute) + sonde (5 min)"
rm -f /etc/cron.d/stream-watchdog
install -m 644 "$KIT/stream.cron" /etc/cron.d/stream
systemctl enable --now cron >/dev/null 2>&1 || true

echo "==> 7/7 Services système (trafic + attente réseau au boot)"
systemctl enable --now vnstat >/dev/null 2>&1 || true
systemctl enable systemd-networkd-wait-online.service >/dev/null 2>&1 \
  || systemctl enable NetworkManager-wait-online.service >/dev/null 2>&1 || true
/opt/stream/scheduler.sh || true

cat <<'FIN'

============================================================
 ✅ Installation v2 terminée (720p, horaires, multi-canaux).
============================================================
 Étapes suivantes :
  1) Vérifiez le FUSEAU HORAIRE du canal : /etc/stream/channels/ch1.conf
     (TIMEZONE=Europe/Paris par défaut — changez-le si besoin !)
  2) Réglez vos horaires : SCHEDULE=06:00-23:00 (ou 24/7, ou 20:00-02:00...)
  3) Vidéos -> /var/lib/stream/channels/ch1/incoming/ puis :
       /opt/stream/normalize.sh ch1 && /opt/stream/make-playlist.sh ch1
  4) Clés de flux :
       nano /etc/stream/channels/ch1-youtube.env
       nano /etc/stream/channels/ch1-facebook.env
  5) C'est tout : l'ordonnanceur démarre/arrête selon l'horaire.
     Tableau de bord :  streamctl status
     Canal supplémentaire : /opt/stream/add-channel.sh ch2

 Documentation : /opt/stream/README.md
============================================================
FIN
```


### 4.2 add-channel.sh — création d'un canal

**Rôle** : créer l'arborescence vidéo, le fichier d'horaires et les deux sorties
(YouTube/Facebook) d'un nouveau canal. Sans effet sur l'existant.

**Points techniques** :
- Validation du nom : `^[a-z0-9]{1,20}$`, **sans tiret** — le tiret est le
  séparateur canal/destination dans les instances (`stream@ch2-youtube`) ;
  `run.sh` retrouve le canal par `${INSTANCE%%-*}` (coupe au premier tiret).
  Un tiret dans le nom du canal casserait cette dérivation.
- Idempotent : aucun fichier existant n'est écrasé (une relance ne détruit ni
  clés ni horaires).
- Double substitution `sed` : `__CH__` → nom du canal, et `/var/lib/stream` →
  `$STREAM_DIR` (rend le kit relocalisable ; c'est ce qui permet les tests
  hors VPS).
- Permissions : `.env` en `600` (secrets), `.conf` en `644`, vidéos `chown stream`.

**Code source** (`add-channel.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Crée un canal : arborescence vidéo + conf horaires + 2 sorties (YouTube,
# Facebook). Sans effet sur l'existant (idempotent).
# Usage : /opt/stream/add-channel.sh ch2
# Noms autorisés : lettres minuscules et chiffres, SANS tiret (le tiret sépare
# le canal de la destination dans stream@ch2-youtube).
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CONF_DIR="${CONF_DIR:-/etc/stream}"
KIT="$(cd "$(dirname "$0")" && pwd)"
TPL="$KIT/env"; [ -d "$TPL" ] || TPL="/opt/stream/templates"

CH="${1:-}"
if ! [[ "$CH" =~ ^[a-z0-9]{1,20}$ ]]; then
  echo "Usage : add-channel.sh <nom>  (minuscules/chiffres, sans tiret — ex : ch1, ch2, music)"
  exit 1
fi

mkdir -p "$STREAM_DIR/channels/$CH/incoming" "$STREAM_DIR/channels/$CH/library" "$CONF_DIR/channels"

conf="$CONF_DIR/channels/$CH.conf"
if [ -e "$conf" ]; then
  echo "Le canal '$CH' existe déjà — fichiers conservés."
else
  sed "s/__CH__/$CH/g" "$TPL/channel.conf.example" > "$conf"
  chmod 644 "$conf"
  echo "créé : $conf  (horaires, fuseau, qualité vidéo)"
fi
for dest in youtube facebook; do
  f="$CONF_DIR/channels/$CH-$dest.env"
  if [ ! -e "$f" ]; then
    sed -e "s/__CH__/$CH/g" -e "s|/var/lib/stream|$STREAM_DIR|g" "$TPL/$dest.env.example" > "$f"
    chmod 600 "$f"
    echo "créé : $f  (clé de flux à renseigner)"
  fi
done
chown -R stream:stream "$STREAM_DIR/channels/$CH" 2>/dev/null || true

cat <<FIN

Canal '$CH' prêt. Étapes :
  1) Vidéos sources  -> $STREAM_DIR/channels/$CH/incoming/
  2) /opt/stream/normalize.sh $CH && /opt/stream/make-playlist.sh $CH
  3) Clés de flux    -> $CONF_DIR/channels/$CH-youtube.env et $CH-facebook.env
  4) Horaires        -> $CONF_DIR/channels/$CH.conf  (SCHEDULE, DAYS, TIMEZONE)
  L'ordonnanceur démarre/arrête tout seul selon l'horaire (vérif chaque minute).
FIN
```


### 4.3 channel.conf.example — horaires & qualité d'un canal

**Rôle** : la carte d'identité d'un canal. Ce fichier est *sourcé* comme du
bash par `scheduler.sh`, `normalize.sh` et `streamctl` : syntaxe `CLE=valeur`
strictement, sans espaces autour du `=`.

**Points techniques** :
- `SCHEDULE` : `HH:MM-HH:MM` (traversée de minuit autorisée), `24/7`, ou `off`.
  La grammaire est validée par expression régulière dans `in_window()` ; une
  valeur invalide éteint le canal et journalise un avertissement (une seule fois).
- `DAYS` : jours ISO (1=lundi … 7=dimanche), listes et plages (`1-5,7`).
  **Pour une plage traversant minuit, le jour compte au début de la plage** :
  `DAYS=5` + `20:00-02:00` = vendredi 20 h → samedi 02 h.
- `TIMEZONE` : le calcul de l'horaire utilise `TZ=<fuseau> date`, **pas**
  l'heure système — le VPS peut rester en UTC, chaque canal a son fuseau
  (gère aussi les changements d'heure été/hiver via la base tzdata).
- Réglages vidéo : priorité **environnement > .conf > défauts 720p** (voir
  `normalize.sh`).

**Code source** (`env/channel.conf.example`) :

```bash
# ===== Canal __CH__ — configuration =====

# Canal actif (true/false). Commande rapide : streamctl on|off __CH__
ENABLED=true

# Plage horaire de diffusion :
#   HH:MM-HH:MM   ex : 06:00-23:00 ; peut traverser minuit : 20:00-02:00
#   24/7          diffusion continue
#   off           éteint
SCHEDULE=06:00-23:00

# Jours actifs : * = tous ; 1=lundi ... 7=dimanche ; listes/plages : 1-5 ; 6,7 ; 1-5,7
# Pour une plage traversant minuit, le jour compte au DÉBUT de la plage
# (DAYS=5 + 20:00-02:00 = vendredi 20h -> samedi 02h).
DAYS=*

# Fuseau horaire de la plage (liste : timedatectl list-timezones)
TIMEZONE=Europe/Paris

# ===== Normalisation vidéo (720p par défaut) =====
# 1080p : RES=1920:1080 et VBITRATE=4500k (consomme ~1,8x plus de trafic)
RES=1280:720
VBITRATE=2500k
ABITRATE=160k
FPS=30
PRESET=veryfast
```


### 4.4 youtube.env.example — sortie YouTube

**Rôle** : destination RTMP d'un canal vers YouTube.

**Points techniques** :
- Clé **permanente** (pas la clé d'un événement ponctuel) + « Démarrage
  automatique » et « Arrêt automatique » activés dans le Live Control Room :
  c'est ce qui permet au live de reprendre seul après chaque coupure ou
  redémarrage de service.
- **Une clé distincte par canal** : une clé = un live ; deux canaux sur la même
  clé se déconnecteraient mutuellement.
- `LIMIT=0` : pas de limite de durée, YouTube accepte le 24/7.
- Le fichier est lu par systemd (PID 1, root) via `EnvironmentFile`, puis les
  variables sont transmises au processus déprivilégié — l'utilisateur `stream`
  ne peut jamais lire la clé directement (fichier `600` root).

**Code source** (`env/youtube.env.example`) :

```bash
# Sortie YouTube du canal __CH__
# Clé : YouTube Studio > Créer > Passer au direct > clé de flux PERMANENTE.
# Activez "Démarrage automatique" + "Arrêt automatique" dans le Live Control Room.
# ATTENTION : une clé DISTINCTE par canal (une clé = un live).
RTMP_URL=rtmp://a.rtmp.youtube.com/live2/REMPLACER_PAR_VOTRE_CLE
PLAYLIST=/var/lib/stream/channels/__CH__/playlist.txt
# 0 = pas de limite de durée (YouTube accepte le 24/7)
LIMIT=0
```


### 4.5 facebook.env.example — sortie Facebook

**Rôle** : destination RTMPS d'un canal vers une Page Facebook.

**Points techniques** :
- **RTMPS obligatoire** (`rtmps://…:443/rtmp/`) : RTMP chiffré par TLS,
  supporté nativement par ffmpeg (pas besoin de stunnel).
- **Page + clé persistante** : un profil personnel ne convient pas ; la clé
  persistante permet de relancer indéfiniment sans reconfigurer Live Producer.
- `LIMIT=28200` = 7 h 50 : Facebook coupe brutalement les lives à 8 h ; le kit
  arrête **proprement** 10 minutes avant, puis systemd relance (nouveau live)
  uniquement si l'on est dans la plage horaire du canal.

**Code source** (`env/facebook.env.example`) :

```bash
# Sortie Facebook du canal __CH__ (une PAGE, clé de flux PERSISTANTE)
# RTMPS obligatoire côté Facebook — supporté nativement par ffmpeg.
RTMP_URL=rtmps://live-api-s.facebook.com:443/rtmp/REMPLACER_PAR_VOTRE_CLE
PLAYLIST=/var/lib/stream/channels/__CH__/playlist.txt
# Arrêt PROPRE à 7 h 50 avant la limite Facebook de 8 h ; systemd relance
# automatiquement si l'on est toujours dans la plage horaire du canal.
LIMIT=28200
```


### 4.6 watchdog.env.example — alertes & quota

**Rôle** : configuration de la sonde (alertes Telegram optionnelles, seuil de
trafic mensuel).

**Points techniques** :
- Telegram : bot créé via @BotFather ; `chat_id` récupéré par `getUpdates`.
  Vide = journalisation seule (`journalctl -t stream-watchdog`).
- `BW_LIMIT_GB=7500` : marge de 500 GB sous le quota de 8 TB du KVM 2 ; la
  sonde alerte quand le trafic **sortant** du mois (vnstat) dépasse le seuil.

**Code source** (`env/watchdog.env.example`) :

```bash
# Alertes Telegram (OPTIONNEL — laissez vide pour journaliser uniquement).
# 1) Créez un bot avec @BotFather sur Telegram -> token
# 2) Envoyez un message à votre bot, puis récupérez votre chat_id via :
#    curl -s https://api.telegram.org/bot<TOKEN>/getUpdates
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=

# Alerte si le trafic SORTANT du mois dépasse ce seuil (en GB).
# KVM 2 = 8 TB/mois. Repères 720p (2 destinations) : ~1,7 TB/mois par canal
# en 24/7 ; ~1,2 TB/mois par canal sur 06:00-23:00.
BW_LIMIT_GB=7500
```


### 4.7 stream@.service — unité systemd template

**Rôle** : le moule de tous les flux. `systemctl start stream@ch1-youtube`
instancie le template avec `%i = ch1-youtube`.

**Points techniques** :
- `EnvironmentFile=/etc/stream/channels/%i.env` : PID 1 lit le fichier en root
  **avant** de déprivilégier le processus — les clés (fichiers `600`) ne sont
  jamais lisibles par l'utilisateur `stream`.
- `ExecStart=/opt/stream/run.sh %i` : un script lanceur plutôt qu'une ligne
  ffmpeg directe, car systemd ne sait pas construire d'arguments conditionnels
  (le `-t` de Facebook). Le wrapper reçoit la config par l'environnement.
- `Restart=always` + `RestartSec=10` : toute sortie de ffmpeg (coupure réseau,
  plateforme, crash) entraîne une relance. Un `systemctl stop` explicite de
  l'ordonnanceur est respecté (pas de relance) — c'est le contrat qui permet la
  diffusion par horaires.
- `StartLimitIntervalSec=0` : désactive la limitation de taux de démarrage ;
  sans cela, une panne prolongée finirait par faire échouer l'unité
  définitivement (« start request repeated too quickly »).
- Durcissement : `NoNewPrivileges`, `ProtectSystem=strict` (tout le système de
  fichiers en lecture seule — ffmpeg ne fait que lire la playlist et les
  vidéos), `ProtectHome`, `PrivateTmp`.
- L'unité n'est **pas activée au boot** (`systemctl enable` inutile) : c'est
  l'ordonnanceur qui possède le cycle de vie, y compris après un reboot.

**Code source** (`units/stream@.service`) :

```ini
[Unit]
Description=Boucle live %i (ffmpeg stream copy)
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=stream
Group=stream
EnvironmentFile=/etc/stream/channels/%i.env
ExecStart=/opt/stream/run.sh %i
Restart=always
RestartSec=10
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```


### 4.8 run.sh — lanceur ffmpeg

**Rôle** : construire et exécuter la commande ffmpeg exacte d'une sortie, à
partir de la configuration transmise par systemd.

**Points techniques** :
- Contrat d'environnement : `RTMP_URL` (obligatoire, garde `:?`), `PLAYLIST`
  (défaut dérivé de l'instance via `${INSTANCE%%-*}`), `LIMIT` (0 = illimité).
- Garde-fou playlist : message d'erreur actionnable si le canal n'a pas encore
  été normalisé, plutôt qu'une boucle de crash obscure.
- `LIMIT > 0` → ajout de `-t <secondes>` (option de **sortie** : coupe propre
  après la durée voulue, en écrivant la fin du conteneur FLV).
- **`exec`** : remplace le shell par ffmpeg → systemd suit ffmpeg comme
  `MainPID` (indispensable pour la détection de flux figé par la sonde, et
  pour un SIGTERM propre à l'arrêt).
- La ligne ffmpeg : `-re` (lecture à vitesse réelle), `-stream_loop -1`
  (boucle infinie de la playlist au niveau démuxer), `-f concat -safe 0`
  (chemins absolus autorisés), `-c copy` (passthrough), `-f flv` (conteneur
  RTMP), `-nostdin` (pas d'attente clavier), `-loglevel warning` (journal
  propre).

**Code source** (`run.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Lanceur ffmpeg — appelé par stream@.service.
# La configuration arrive par l'environnement (EnvironmentFile lu par systemd) :
#   RTMP_URL  : destination (rtmp:// YouTube ou rtmps:// Facebook)
#   PLAYLIST  : chemin du playlist.txt du canal
#   LIMIT     : durée max en secondes (28200 pour Facebook ; 0 = illimité)
# ============================================================================
set -eu
: "${RTMP_URL:?RTMP_URL non défini — vérifiez EnvironmentFile du service}"
INSTANCE="${1:-manual}"
CH="${INSTANCE%%-*}"
PLAYLIST="${PLAYLIST:-/var/lib/stream/channels/$CH/playlist.txt}"
LIMIT="${LIMIT:-0}"

if [ ! -s "$PLAYLIST" ]; then
  echo "ERREUR : playlist vide ou absente : $PLAYLIST" >&2
  echo "Lancez : /opt/stream/normalize.sh $CH && /opt/stream/make-playlist.sh $CH" >&2
  exit 1
fi

extra=()
if [ "$LIMIT" -gt 0 ] 2>/dev/null; then extra+=(-t "$LIMIT"); fi

exec /usr/bin/ffmpeg -hide_banner -loglevel warning -nostdin -re -stream_loop -1 \
  -f concat -safe 0 -i "$PLAYLIST" -c copy "${extra[@]}" -f flv "$RTMP_URL"
```


### 4.9 normalize.sh — normalisation par canal (720p par défaut)

**Rôle** : réencoder **une seule fois** chaque vidéo source du canal dans le
format uniforme décrit en §2.1. C'est la seule étape coûteuse en CPU du kit ;
elle a lieu hors diffusion (ou `nice`-ée pendant).

**Points techniques** :
- Priorité des réglages **env > .conf > défauts** : les valeurs d'environnement
  sont capturées dans un tableau associatif `OV` avant de sourcer le `.conf`,
  puis restaurées après — le `.conf` ne peut pas écraser un override explicite.
- Chaîne `-vf` : `scale…force_original_aspect_ratio=decrease` (tient dans le
  canevas), `pad` (complète en noir), `setsar=1` (pixels carrés), `fps` (CFR),
  `format=yuv420p`. Ordre important : le pad travaille sur la taille réduite,
  le SAR est normalisé avant l'encodage.
- GOP strict : `-g 60 -keyint_min 60 -sc_threshold 0` (2 s à 30 fps, pas de
  keyframes « scene cut »). `-b:v = -maxrate`, `-bufsize = 2×` : VBV quasi-CBR.
- Sources sans audio : détection `ffprobe`, puis entrée `anullsrc` (silence
  48 kHz stéréo) + `-shortest` — la concaténation exige la même structure de
  flux dans tous les fichiers.
- `-map 0:v:0 -map 0:a:0` explicites : élimine sous-titres/data/2ᵉ piste audio
  qui perturberaient le remuxage.
- `nice -n 10` : la normalisation ne prend jamais le pas sur un live en cours.
- Écriture **atomique** : encodage vers `*.part.mp4` puis `mv` — jamais de
  fichier à moitié écrit dans `library/` (qui entrerait dans la playlist).
- Slug : noms de fichiers assainis en `[A-Za-z0-9_-]` (sécurité de la syntaxe
  concat), reprise idempotente (fichiers déjà normalisés ignorés).

**Code source** (`normalize.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Normalise les vidéos d'UN CANAL vers un format uniforme compatible
# "stream copy" YouTube + Facebook. 720p par défaut.
#
# Usage :  /opt/stream/normalize.sh [canal]        (défaut : ch1)
# Priorité des réglages : variables d'env > <canal>.conf > défauts 720p
# Exemple forcé 1080p :  RES=1920:1080 VBITRATE=4500k /opt/stream/normalize.sh ch1
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CONF_DIR="${CONF_DIR:-/etc/stream}"
CH="${1:-ch1}"
BASE="$STREAM_DIR/channels/$CH"
CONF="$CONF_DIR/channels/$CH.conf"
[ -d "$BASE" ] || { echo "ERREUR : canal '$CH' inconnu. Créez-le : /opt/stream/add-channel.sh $CH"; exit 1; }

# Réglages : l'environnement gagne sur le .conf
declare -A OV
for v in RES VBITRATE ABITRATE FPS PRESET; do [ -n "${!v:-}" ] && OV[$v]="${!v}"; done
# shellcheck disable=SC1090
[ -r "$CONF" ] && . "$CONF"
for v in "${!OV[@]}"; do printf -v "$v" '%s' "${OV[$v]}"; done
RES="${RES:-1280:720}"; W="${RES%%:*}"; H="${RES##*:}"
FPS="${FPS:-30}"; VBITRATE="${VBITRATE:-2500k}"; ABITRATE="${ABITRATE:-160k}"; PRESET="${PRESET:-veryfast}"
BUF=$(( ${VBITRATE%k} * 2 ))k

IN="$BASE/incoming"; OUT="$BASE/library"
mkdir -p "$IN" "$OUT"
echo "Canal $CH — ${W}x${H}@${FPS}, vidéo ${VBITRATE}, audio ${ABITRATE}, preset ${PRESET}"
shopt -s nullglob
count=0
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
  vf="scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS},format=yuv420p"

  args=(-y -hide_banner -loglevel error -stats -i "$f")
  if ffprobe -v error -select_streams a -show_entries stream=index -of csv=p=0 "$f" | grep -q .; then
    maps=(-map 0:v:0 -map 0:a:0)
  else
    echo "   (pas d'audio dans la source -> ajout d'une piste silencieuse)"
    args+=(-f lavfi -i "anullsrc=r=48000:cl=stereo")
    maps=(-map 0:v:0 -map 1:a:0 -shortest)
  fi

  nice -n 10 ffmpeg "${args[@]}" "${maps[@]}" \
    -vf "$vf" \
    -c:v libx264 -preset "$PRESET" -profile:v high -level 4.1 \
    -g "$((FPS*2))" -keyint_min "$((FPS*2))" -sc_threshold 0 \
    -b:v "$VBITRATE" -maxrate "$VBITRATE" -bufsize "$BUF" \
    -c:a aac -b:a "$ABITRATE" -ar 48000 -ac 2 \
    -movflags +faststart "${out}.part.mp4"
  mv "${out}.part.mp4" "$out"
  [ "$EUID" -eq 0 ] && chown stream:stream "$out" 2>/dev/null || true
  count=$((count+1))
done
echo "Terminé : $count nouveau(x) fichier(s) dans $OUT"
echo "Pensez à régénérer la playlist : /opt/stream/make-playlist.sh $CH"
```


### 4.10 make-playlist.sh — playlist du canal

**Rôle** : générer `playlist.txt` (démuxer concat) à partir des vidéos
normalisées du canal.

**Points techniques** :
- `sort -V` : tri « naturel » (01_, 02_, … 10_ dans le bon ordre) — l'ordre de
  passage se contrôle par préfixes numériques.
- Échappement concat : les apostrophes deviennent `'\''` (fermeture de quote,
  quote échappée, réouverture) via `sed` — ceinture et bretelles, les slugs
  étant déjà assainis.
- Chemins **absolus** (lus avec `-safe 0`) : aucun piège de répertoire courant.
- Écriture atomique `mktemp` + `mv` : la playlist n'est jamais vue à moitié
  écrite par un flux qui démarre.
- La playlist est relue à chaque (re)démarrage de flux : pour appliquer un
  changement en cours de créneau, `streamctl restart <canal>`.

**Code source** (`make-playlist.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Génère la playlist d'UN CANAL à partir de ses vidéos normalisées, triées
# par nom (préfixes 01_, 02_... pour choisir l'ordre).
# Usage : /opt/stream/make-playlist.sh [canal]     (défaut : ch1)
# Après modification, la playlist est relue au prochain (re)démarrage du flux :
#   streamctl restart <canal>   (ou attendez le prochain créneau horaire)
# ============================================================================
set -euo pipefail
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
CH="${1:-ch1}"
BASE="$STREAM_DIR/channels/$CH"
OUT="$BASE/library"
PL="$BASE/playlist.txt"
[ -d "$OUT" ] || { echo "ERREUR : canal '$CH' inconnu ($OUT absent)"; exit 1; }
shopt -s nullglob
files=("$OUT"/*.mp4)
if [ "${#files[@]}" -eq 0 ]; then
  echo "ERREUR : aucune vidéo dans $OUT — lancez d'abord : /opt/stream/normalize.sh $CH"
  exit 1
fi
tmp="$(mktemp)"
printf '%s\n' "${files[@]}" | sort -V | while IFS= read -r f; do
  esc="$(printf '%s' "$f" | sed "s/'/'\\\\''/g")"
  printf "file '%s'\n" "$esc" >> "$tmp"
done
mv "$tmp" "$PL"
chmod 644 "$PL"
[ "$EUID" -eq 0 ] && chown stream:stream "$PL" 2>/dev/null || true
echo "Playlist écrite : $PL ($(grep -c '^file' "$PL") vidéo(s))"
grep '^file' "$PL" | sed 's/^/   /'
```


### 4.11 scheduler.sh — ordonnanceur d'horaires (cœur de la v2)

**Rôle** : chaque minute (cron), calculer l'état désiré de chaque canal et
corriger l'état réel des instances systemd. C'est le seul composant qui
démarre/arrête les flux selon les horaires.

**Points techniques** :
- **Réconciliation** plutôt qu'événements : aucun état interne à maintenir,
  donc rien à corrompre. Reboot, changement d'horaire à chaud, service tué
  manuellement : tout converge en ≤ 1 minute.
- Fonctions pures testables : `day_ok(spec, jour)` et
  `in_window(schedule, days, minutes, jour)` avec codes retour explicites
  (0 = diffuser, 1 = arrêter, 2 = horaire invalide). 19 cas unitaires les
  couvrent (bornes exactes, minuit, filtres de jours, formats invalides).
- **Traversée de minuit** : si `début > fin`, la plage est active soit aujourd'hui
  après le début (si le jour est autorisé), soit avant la fin **si hier était
  autorisé** — jour d'hier calculé par `(dow+5)%7+1`. `début == fin` = journée
  entière des jours autorisés.
- Heure locale du canal : `TZ="$TIMEZONE" date` — indépendant de l'heure
  système du VPS, gère l'heure d'été via tzdata.
- Sous-shell `( … )` par canal : les variables sourcées d'un `.conf` ne fuient
  jamais vers le canal suivant.
- `warn_once` : les avertissements (horaire invalide, clé non renseignée) sont
  dédupliqués par clé dans un fichier d'état — pas de spam du journal à 1/min ;
  la clé contient la valeur fautive, donc tout changement re-déclenche une alerte.
- Garde `REMPLACER` : une sortie dont la clé contient encore le placeholder
  n'est jamais démarrée (évite une boucle de crash inutile).
- `activating` traité comme actif : pas de double démarrage pendant l'init.
- Garde `BASH_SOURCE[0] == $0` : le fichier peut être **sourcé** (tests,
  `streamctl`) sans exécuter `main` — source unique de vérité pour la logique
  d'horaire.

**Code source** (`scheduler.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Ordonnanceur des horaires de diffusion (cron chaque minute, en root).
# Pour chaque canal (/etc/stream/channels/<ch>.conf) :
#   - calcule l'état désiré (ENABLED + SCHEDULE + DAYS dans le TIMEZONE du canal)
#   - démarre / arrête les instances stream@<ch>-<destination> en conséquence
# Idempotent et auto-correctif : après un reboot, l'état est réappliqué en < 1 min.
# Fonctions pures (day_ok, in_window) testables : ce fichier peut être sourcé.
# ============================================================================
set -u
CONF_DIR="${CONF_DIR:-/etc/stream}"
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
WARNED="$STREAM_DIR/scheduler.warned"

log() { logger -t stream-scheduler -- "$*" 2>/dev/null || echo "$*"; }
warn_once() {
  local key="$1"; shift
  touch "$WARNED" 2>/dev/null || WARNED=/tmp/stream-scheduler.warned
  touch "$WARNED"
  grep -qxF "$key" "$WARNED" 2>/dev/null || { echo "$key" >> "$WARNED"; log "$*"; }
}

# day_ok <spec> <dow 1..7>  — spec : "*" | "5" | "1-5" | "6,7" | "1-5,7"
day_ok() {
  local spec="$1" d="$2" part lo hi
  [ "$spec" = "*" ] && return 0
  local IFS=','
  for part in $spec; do
    if [[ "$part" == *-* ]]; then
      lo="${part%-*}"; hi="${part#*-}"
      [ "$d" -ge "$lo" ] && [ "$d" -le "$hi" ] && return 0
    else
      [ "$d" = "$part" ] && return 0
    fi
  done
  return 1
}

# in_window <schedule> <days> <now_minutes> <dow>
# Retour : 0 = doit diffuser, 1 = doit être arrêté, 2 = horaire invalide.
# Plage traversant minuit (20:00-02:00) : le jour compte au DÉBUT de la plage.
in_window() {
  local s="$1" days="$2" now="$3" dow="$4"
  case "$s" in
    24/7|always) day_ok "$days" "$dow"; return $? ;;
    off|jamais)  return 1 ;;
  esac
  [[ "$s" =~ ^([0-9]{1,2}):([0-9]{2})-([0-9]{1,2}):([0-9]{2})$ ]] || return 2
  local h1="${BASH_REMATCH[1]}" m1="${BASH_REMATCH[2]}" h2="${BASH_REMATCH[3]}" m2="${BASH_REMATCH[4]}"
  [ "$h1" -le 24 ] && [ "$h2" -le 24 ] && [ "$m1" -le 59 ] && [ "$m2" -le 59 ] || return 2
  local start=$((10#$h1*60 + 10#$m1)) end=$((10#$h2*60 + 10#$m2))
  local yd=$(( (dow+5)%7 + 1 ))   # jour d'hier (1..7)
  if [ "$start" -lt "$end" ]; then
    day_ok "$days" "$dow" && [ "$now" -ge "$start" ] && [ "$now" -lt "$end" ]
  elif [ "$start" -gt "$end" ]; then
    { day_ok "$days" "$dow" && [ "$now" -ge "$start" ]; } \
      || { day_ok "$days" "$yd" && [ "$now" -lt "$end" ]; }
  else
    day_ok "$days" "$dow"   # début == fin : toute la journée des jours autorisés
  fi
}

main() {
  shopt -s nullglob
  local confs=("$CONF_DIR"/channels/*.conf)
  [ "${#confs[@]}" -gt 0 ] || exit 0
  local conf ch
  for conf in "${confs[@]}"; do
    ch="$(basename "$conf" .conf)"
    (
      ENABLED=true; SCHEDULE="24/7"; DAYS="*"; TIMEZONE="Europe/Paris"
      # shellcheck disable=SC1090
      . "$conf"
      local_now=$(( 10#$(TZ="$TIMEZONE" date +%H)*60 + 10#$(TZ="$TIMEZONE" date +%M) ))
      dow="$(TZ="$TIMEZONE" date +%u)"
      desired=1   # 1 = arrêté, 0 = en diffusion
      if [ "${ENABLED,,}" = "true" ]; then
        in_window "$SCHEDULE" "$DAYS" "$local_now" "$dow"; rc=$?
        if [ "$rc" -eq 0 ]; then
          desired=0
        elif [ "$rc" -eq 2 ]; then
          warn_once "sched-$ch-$SCHEDULE" "Horaire invalide pour $ch : '$SCHEDULE' (attendu HH:MM-HH:MM, 24/7 ou off) — canal considéré éteint"
        fi
      fi
      for envf in "$CONF_DIR/channels/$ch"-*.env; do
        out="$(basename "$envf" .env)"; svc="stream@$out"
        active="$(systemctl is-active "$svc" 2>/dev/null || true)"
        if [ "$desired" -eq 0 ]; then
          if grep -q "REMPLACER" "$envf" 2>/dev/null; then
            warn_once "key-$out" "$out : clé de flux non renseignée ($envf) — démarrage ignoré"
            continue
          fi
          if [ "$active" != "active" ] && [ "$active" != "activating" ]; then
            log "$out : démarrage (horaire $SCHEDULE $DAYS, $TIMEZONE)"
            systemctl start "$svc"
          fi
        else
          if [ "$active" = "active" ] || [ "$active" = "activating" ]; then
            log "$out : arrêt (hors plage horaire ou canal désactivé)"
            systemctl stop "$svc"
          fi
        fi
      done
    )
  done
}

# Exécuté seulement si lancé directement (pas si sourcé pour tests/streamctl)
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main; fi
```


### 4.12 watchdog.sh — sonde de santé (5 min)

**Rôle** : détecter ce que `Restart=always` ne voit pas, et prévenir l'exploitant.

**Points techniques** :
- Inventaire **dynamique** : parcourt `/etc/stream/channels/*.env` — tout
  nouveau canal est automatiquement surveillé, sans reconfiguration.
- **Détection de flux figé** : un ffmpeg peut rester vivant alors que le TCP
  est mort (trou noir réseau) — systemd le croit actif, YouTube ne reçoit plus
  rien. La sonde lit `/proc/<PID>/stat` (champs 14+15 : `utime+stime`, en
  jiffies) : même PID **et** compteur CPU strictement identique entre deux
  contrôles espacés de 5 min = processus gelé → `systemctl restart` + alerte.
  En stream copy, un ffmpeg sain consomme toujours quelques jiffies sur 5 min
  (lecture à vitesse réelle), donc pas de faux positif.
- `NRestarts` (systemd) en hausse entre deux contrôles → alerte : visibilité
  sur les boucles de crash (mauvaise clé, réseau instable).
- Un service **arrêté est normal** (hors plage horaire) : aucune alerte — la
  v2 ne crie pas au loup chaque nuit.
- Quota trafic : `vnstat --json m` (vnstat ≥ 2.6 : valeurs en **octets**),
  parsé en python3, mois courant, interface de la route par défaut ; alerte
  au-delà de `BW_LIMIT_GB`.
- Alertes : `logger` (journal) + Telegram si configuré, `curl` avec timeout
  15 s pour ne jamais bloquer la sonde.

**Code source** (`watchdog.sh`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# Sonde de surveillance (cron toutes les 5 min, en root) — v2 multi-canaux.
# Parcourt TOUTES les sorties configurées (/etc/stream/channels/*.env) :
#  1) flux FIGÉ (process vivant mais 0 CPU depuis 5 min) -> restart + alerte
#  2) redémarrages répétés (NRestarts en hausse)          -> alerte
#  3) trafic sortant mensuel proche du quota (vnstat)     -> alerte
# Les services arrêtés HORS plage horaire sont normaux : aucune alerte.
# Alertes : journal (journalctl -t stream-watchdog) + Telegram si configuré.
# ============================================================================
set -u
CONF_DIR="${CONF_DIR:-/etc/stream}"
STREAM_DIR="${STREAM_DIR:-/var/lib/stream}"
STATE="$STREAM_DIR/watchdog.state"
BW_LIMIT_GB=7500
[ -r "$CONF_DIR/watchdog.env" ] && . "$CONF_DIR/watchdog.env"

log()   { logger -t stream-watchdog -- "$*"; }
alert() {
  log "ALERTE : $*"
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
    curl -fsS -m 15 -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
      --data-urlencode "text=[$(hostname)] $*" >/dev/null 2>&1 \
      || log "envoi Telegram échoué"
  fi
}

touch "$STATE" 2>/dev/null || STATE=/tmp/stream-watchdog.state
touch "$STATE"
get_state() { grep "^$1 " "$STATE" 2>/dev/null | tail -n1; }
set_state() {
  grep -v "^$1 " "$STATE" > "$STATE.tmp" 2>/dev/null || true
  echo "$1 $2 $3 $4" >> "$STATE.tmp"
  mv "$STATE.tmp" "$STATE"
}

shopt -s nullglob
for envf in "$CONF_DIR"/channels/*.env; do
  s="stream@$(basename "$envf" .env)"
  active="$(systemctl is-active "$s" 2>/dev/null || true)"
  pid="$(systemctl show -p MainPID --value "$s" 2>/dev/null || echo 0)"
  nr="$(systemctl show -p NRestarts --value "$s" 2>/dev/null || echo 0)"
  prev="$(get_state "$s")"
  prev_pid="$(echo "$prev" | awk '{print $2}')"
  prev_cpu="$(echo "$prev" | awk '{print $3}')"
  prev_nr="$(echo "$prev" | awk '{print $4}')"

  if [ "$active" != "active" ]; then
    set_state "$s" 0 0 "$nr"   # arrêt normal (hors horaire) : pas d'alerte
    continue
  fi

  cpu="$(awk '{print $14+$15}' "/proc/$pid/stat" 2>/dev/null || echo 0)"
  # Flux figé : même PID, compteur CPU strictement identique au contrôle précédent
  if [ -n "$prev_pid" ] && [ "$pid" = "$prev_pid" ] \
     && [ -n "$prev_cpu" ] && [ "$cpu" = "$prev_cpu" ] && [ "$prev_cpu" != "0" ]; then
    alert "Flux figé détecté sur $s (aucune activité CPU depuis 5 min) -> redémarrage"
    systemctl restart "$s"
  fi
  if [ -n "$prev_nr" ] && [ "$nr" -gt "$prev_nr" ] 2>/dev/null; then
    alert "$s a redémarré $((nr - prev_nr)) fois depuis le dernier contrôle"
  fi
  set_state "$s" "$pid" "$cpu" "$nr"
done

# --- Trafic sortant mensuel (vnstat >= 2.6 : JSON en octets) -----------------
if command -v vnstat >/dev/null 2>&1; then
  iface="$(ip route show default 2>/dev/null | awk '{print $5; exit}')"
  txgb="$(vnstat --json m 2>/dev/null | python3 -c '
import json, sys, datetime
try:
    d = json.load(sys.stdin)
    now = datetime.date.today()
    for i in d["interfaces"]:
        if i["name"] != sys.argv[1]:
            continue
        for m in i["traffic"]["month"]:
            dt = m.get("date", {})
            if dt.get("year") == now.year and dt.get("month") == now.month:
                print(m["tx"] // 10**9)
                break
except Exception:
    pass
' "$iface" 2>/dev/null || true)"
  if [ -n "$txgb" ] && [ "$txgb" -ge "$BW_LIMIT_GB" ] 2>/dev/null; then
    alert "Trafic sortant du mois : ${txgb} GB (seuil : ${BW_LIMIT_GB} GB) — surveillez le quota Hostinger"
  fi
fi
exit 0
```


### 4.13 streamctl — tableau de bord & commandes rapides

**Rôle** : l'interface humaine : `status`, `on|off <canal>`, `restart <canal>`.

**Points techniques** :
- Source `scheduler.sh` pour réutiliser `in_window`/`day_ok` : l'état
  « attendu : DIFFUSION / ARRÊT » affiché est calculé par **exactement** la
  même logique que l'ordonnanceur (pas de divergence possible).
- `status` : par canal, la config (ENABLED, horaire, jours, fuseau), l'état
  attendu, puis l'état réel de chaque sortie (`▶` = en ligne).
- `on|off` : édite `ENABLED=` par `sed` puis applique immédiatement en appelant
  l'ordonnanceur — pas d'attente du prochain cron.
- `restart` : relance les instances du canal (application d'une nouvelle
  playlist en cours de créneau).
- Rappel : un `systemctl stop` manuel en pleine plage sera annulé par
  l'ordonnanceur en ≤ 1 min — pour couper, c'est `streamctl off`.

**Code source** (`streamctl`) :

```bash
#!/usr/bin/env bash
# ============================================================================
# streamctl — tableau de bord et commandes rapides
#   streamctl status           : état de tous les canaux (horaire + flux)
#   streamctl on|off <canal>   : active/désactive le canal (applique immédiatement)
#   restart <canal>            : relance les flux du canal (ex : nouvelle playlist)
# ============================================================================
set -u
CONF_DIR="${CONF_DIR:-/etc/stream}"
DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
. "$DIR/scheduler.sh"   # fournit day_ok / in_window (main non exécuté)

usage() { echo "Usage : streamctl status | on <canal> | off <canal> | restart <canal>"; exit 1; }
cmd="${1:-status}"

case "$cmd" in
  status)
    shopt -s nullglob
    confs=("$CONF_DIR"/channels/*.conf)
    if [ "${#confs[@]}" -eq 0 ]; then
      echo "Aucun canal. Créez-en un : /opt/stream/add-channel.sh ch1"; exit 0
    fi
    for conf in "${confs[@]}"; do
      ch="$(basename "$conf" .conf)"
      (
        ENABLED=true; SCHEDULE="24/7"; DAYS="*"; TIMEZONE="Europe/Paris"
        # shellcheck disable=SC1090
        . "$conf"
        now=$(( 10#$(TZ="$TIMEZONE" date +%H)*60 + 10#$(TZ="$TIMEZONE" date +%M) ))
        dow="$(TZ="$TIMEZONE" date +%u)"
        want="ARRÊT"
        if [ "${ENABLED,,}" = "true" ]; then
          in_window "$SCHEDULE" "$DAYS" "$now" "$dow" && want="DIFFUSION"
        fi
        echo "Canal $ch — ENABLED=$ENABLED  horaire=$SCHEDULE  jours=$DAYS  tz=$TIMEZONE  → attendu : $want"
        for envf in "$CONF_DIR/channels/$ch"-*.env; do
          out="$(basename "$envf" .env)"
          st="$(systemctl is-active "stream@$out" 2>/dev/null || echo inconnu)"
          mark="·"; [ "$st" = "active" ] && mark="▶"
          printf "   %s %-24s %s\n" "$mark" "$out" "$st"
        done
      )
    done
    ;;
  on|off)
    ch="${2:-}"; [ -n "$ch" ] || usage
    conf="$CONF_DIR/channels/$ch.conf"
    [ -f "$conf" ] || { echo "Canal inconnu : $ch"; exit 1; }
    val=true; [ "$cmd" = "off" ] && val=false
    sed -i "s/^ENABLED=.*/ENABLED=$val/" "$conf"
    bash "$DIR/scheduler.sh"
    echo "Canal $ch : ENABLED=$val (appliqué immédiatement)."
    ;;
  restart)
    ch="${2:-}"; [ -n "$ch" ] || usage
    shopt -s nullglob
    envs=("$CONF_DIR/channels/$ch"-*.env)
    [ "${#envs[@]}" -gt 0 ] || { echo "Canal inconnu : $ch"; exit 1; }
    for envf in "${envs[@]}"; do
      out="$(basename "$envf" .env)"
      systemctl restart "stream@$out" && echo "relancé : stream@$out"
    done
    ;;
  *) usage ;;
esac
```


### 4.14 stream.cron — planification système

**Rôle** : les deux battements de cœur du kit, installés dans `/etc/cron.d/stream`.

**Points techniques** :
- Format `cron.d` : champ utilisateur (`root`) obligatoire, newline final requis.
- `* * * * *` : l'ordonnanceur chaque minute (précision des horaires ± 1 min,
  et auto-correction post-reboot dès que cron démarre).
- `*/5 * * * *` : la sonde toutes les 5 minutes (fenêtre de détection de flux
  figé : 5 à 10 min).
- Sorties redirigées : les scripts journalisent eux-mêmes via `logger`
  (`journalctl -t stream-scheduler` / `-t stream-watchdog`), pas de mail cron.

**Code source** (`stream.cron`) :

```text
# Horaires de diffusion : applique l'état désiré de chaque canal chaque minute
* * * * * root /opt/stream/scheduler.sh >/dev/null 2>&1
# Sonde : flux figé, redémarrages, quota trafic — toutes les 5 minutes
*/5 * * * * root /opt/stream/watchdog.sh >/dev/null 2>&1
```


---

## 5. Modèle de sécurité

| Mesure | Détail |
|---|---|
| Utilisateur dédié | `stream`, système, shell `nologin` : les ffmpeg n'ont aucun privilège |
| Secrets | `/etc/stream/channels/*.env` en `600` root ; lus par PID 1 puis passés par l'environnement — jamais lisibles par `stream` |
| Durcissement systemd | `NoNewPrivileges`, `ProtectSystem=strict` (FS en lecture seule), `ProtectHome`, `PrivateTmp` |
| Surface réseau | Aucune entrée ouverte : tous les flux sont **sortants** (RTMP/RTMPS). UFW : seul SSH |
| Recommandé après install | SSH par clé uniquement, `ufw allow OpenSSH && ufw enable`, fail2ban, unattended-upgrades |

## 6. Déploiement & exploitation (résumé)

```bash
# Installation (migre automatiquement une v1 vers ch1)
scp stream-kit.tar.gz root@IP_DU_VPS:/root/
ssh root@IP_DU_VPS
tar xzf stream-kit.tar.gz && bash stream-kit/install.sh

# Canal ch1 : fuseau + horaires, puis vidéos, puis clés
nano /etc/stream/channels/ch1.conf
scp *.mp4 root@IP_DU_VPS:/var/lib/stream/channels/ch1/incoming/
/opt/stream/normalize.sh ch1 && /opt/stream/make-playlist.sh ch1
nano /etc/stream/channels/ch1-youtube.env /etc/stream/channels/ch1-facebook.env
streamctl status        # l'ordonnanceur fait le reste

# Canal supplémentaire
/opt/stream/add-channel.sh ch2
```

| Action | Commande |
|---|---|
| Tableau de bord | `streamctl status` |
| Couper / rallumer un canal | `streamctl off ch1` / `streamctl on ch1` |
| Appliquer une nouvelle playlist | `streamctl restart ch1` |
| Logs d'un flux | `journalctl -u stream@ch1-youtube -f` |
| Décisions d'horaires | `journalctl -t stream-scheduler` |
| Alertes sonde | `journalctl -t stream-watchdog` |
| Trafic du mois | `vnstat -m` |

Checklist avant lancement : live YouTube activé (24 h de délai initial), clé
permanente + Démarrage/Arrêt automatiques, Page Facebook + clé persistante,
`TIMEZONE` correct, premier test en Non répertorié / Moi uniquement, contenu
libre de droits.

## 7. Rapport de tests (38/38)

Exécutés dans un environnement Linux réel avec ffmpeg :

1. **19 cas unitaires d'horaires** : bornes exactes (06:00 inclus, 23:00 exclu),
   traversée de minuit avec attribution du jour (ven 21 h ✓, sam 01 h ✓,
   dim 01 h ✗, sam 19 h ✗), filtres `1-5` / `6,7`, `24/7` filtré, `off`,
   `début == fin`, fin `24:00`, formats invalides rejetés (code 2).
2. **Création de canaux** : défauts 720p et horaire présents, `PLAYLIST`/`LIMIT`
   corrects, nom avec tiret refusé.
3. **Normalisation** : override d'environnement prioritaire sur le `.conf`
   (vérifié en pixels : 320×180), réglages du `.conf` appliqués sur un 2ᵉ canal
   (256×144), piste silencieuse ajoutée à une source muette.
4. **Lanceur** : boucle + `LIMIT` produisent la durée exacte demandée ; playlist
   absente détectée avec message actionnable.
5. **Ordonnanceur en intégration** (systemctl simulé) : démarrage des deux
   sorties, **idempotence** (aucune action répétée au 2ᵉ passage), `off` → arrêt,
   `on` → redémarrage, sortie à clé placeholder jamais démarrée.
6. **Boucle stream copy** (v1, inchangée en v2) : 30 s produites à partir de
   19 s de contenu hétérogène normalisé, **zéro avertissement DTS**.

## 8. Suggestions d'évolution

### Quick wins (intégrables immédiatement, faible risque)

**S1 — Normalisation du volume audio (`loudnorm`).** Des vidéos sources mixées
à des niveaux différents donnent un live au volume en dents de scie. Ajouter
le filtre EBU R128 à `normalize.sh` (cible −16 LUFS, true peak −1,5 dB) :
```bash
# dans normalize.sh, remplacer -c:a aac ... par :
-af "loudnorm=I=-16:TP=-1.5:LRA=11" -c:a aac -b:a "$ABITRATE" -ar 48000 -ac 2
```

**S2 — Habillage incrusté à la normalisation.** Le stream copy ne permet aucun
overlay à la volée : logo, bandeau « EN DIRECT », nom du canal doivent être
**cuits dans la vidéo** lors de la normalisation. Exemple (logo + filigrane) :
```bash
# ajouter à la chaîne -vf (logo.png dans le coin haut droit, marge 20 px) :
-vf "scale=...,pad=...,setsar=1,fps=30,format=yuv420p" \
# puis, avec une 2e entrée -i logo.png et -filter_complex :
-filter_complex "[0:v]scale=...,pad=...[base];[base][1:v]overlay=W-w-20:20"
```

**S3 — Alerte « serveur mort » (dead man's switch).** La sonde ne peut pas
alerter si le VPS lui-même est éteint/injoignable. Ajouter un ping sortant vers
un service externe (healthchecks.io, Uptime Kuma en mode push) à la fin du
cron ; l'alerte vient de l'extérieur quand le ping **cesse** d'arriver :
```bash
# dans stream.cron (UUID fourni par healthchecks.io) :
*/5 * * * * root curl -fsS -m 10 https://hc-ping.com/VOTRE-UUID >/dev/null 2>&1
```

**S4 — Sauvegarde hors serveur.** Les vidéos normalisées se régénèrent, mais
les clés/horaires/playlists méritent une copie externe hebdomadaire :
```bash
tar czf - /etc/stream /var/lib/stream/channels/*/playlist.txt | \
  ssh backup@autre-machine "cat > stream-conf-$(date +%F).tar.gz"
```

### Phase 2 (plus de valeur, plus de travail)

**S5 — Titres dynamiques via API.** YouTube Data API / Facebook Graph API pour
changer le titre selon le créneau (« Session du matin ☀️ », « Soirée 🌙 ») :
un script cron qui appelle l'API au démarrage de chaque plage. Attention aux
quotas API et à la nécessité d'OAuth.

**S6 — Facebook « continuous live » via Graph API.** Seule façon d'éviter la
coupure des 8 h côté Facebook (live continu officiel). Demande une app Meta
reviewée ; à réserver si les notifications de relance deviennent un problème.

**S7 — Mode relais pour du vrai direct.** Un serveur SRS sur le VPS reçoit un
flux unique depuis votre PC (OBS ou autre) et le re-distribue en stream copy
vers YT+FB, avec bascule automatique sur une vidéo d'attente si la source
tombe. Le kit actuel (normalisation, horaires, sonde) reste la brique « boucle ».

**S8 — Grille de programmes type TV.** Si vous voulez des rendez-vous (journal
à 8 h, film à 21 h) plutôt qu'une boucle homogène : passer la couche playlist à
`ffplayout` (moteur de playout 24/7 avec grille horaire), en gardant le reste du
kit (services, sonde, quotas).

---

*Fin du document — généré depuis les fichiers testés du kit v2 (38/38).*
