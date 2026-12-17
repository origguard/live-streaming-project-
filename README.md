# Live Streaming 24/7 — StreamKit v2.2 + Studio v4.0 (G0D-PRÆTOR Ultimate)

Plateforme souveraine de diffusion vidéo en boucle **24/7** et **multi-canaux** vers **YouTube (RTMP)** et **Facebook (RTMPS)**, optimisée pour un VPS CPU-only (**Hostinger KVM 2** : 2 vCPU, 8 Go RAM, 100 Go NVMe, 8 To/mois).

Elle associe le moteur système **StreamKit v2.2** (Zero-Transcode `-c copy`, boucle `loop.ts`, watchdog) et la régie web **StreamKit Studio v4.0** (Node.js ESM natif, 0 dépendance NPM, accès HTTPS autonome sur le VPS sans laisser le PC allumé).

## Points clés
- **Architecture Zero-Transcode (`-c copy`)** : normalisation unique des vidéos sources, puis diffusion en *stream copy* (~2 à 5 % CPU par flux, 0 GPU requis).
- **S1 · Loudness EBU R128 en 2 passes linéaire** (`LOUDNORM=true`) : mesure passe 1 puis gain linéaire à **−16,0 LUFS** (`linear=true`), sans pompage dynamique.
- **S2 · Habillage incrusté à la normalisation** : logo PNG auto-détecté (`channels/<ch>/logo.png`, hauteur `H/10`, transparence RGBA) + bandeau texte (`BANNER="EN DIRECT"`, `textfile` + `expansion=none`).
- **S3 · Heartbeat « serveur mort »** (`HEARTBEAT_URL=` dans `watchdog.env`) + alertes Telegram **anti-spam** (`ALERT_COOLDOWN_S`, le journal garde tout) + alerte **loop.ts absent/périmé** (fallback concat visible) + suivi quota `vnstat`.
- **S4 · Sauvegarde chiffrable** (`streamctl backup [dossier] [--encrypt]`, `chmod 600`) : configs, playlists **et logos** ; chiffrement réel via `age` (recommandé) ou `gpg`.
- **Boucle `loop.ts` à couture unique** : `make-playlist.sh` pré-muxe toute la bibliothèque (vidéo copiée, audio AAC continu) ; `run.sh` boucle sur ce fichier unique — élimine la dérive A/V des jointures concat en 24/7 (fallback playlist automatique si absent/périmé).
- **Hygiène disque & sources** : garde d'espace libre avant chaque encodage (`MIN_FREE_MB`), sources traitées déplacées vers `incoming/processed/` (`PURGE_SOURCES=true` pour supprimer), anti-collision des noms sanitisés (suffixe hash — plus de vidéo ignorée en silence).
- **Durcissement G0D-PRÆTOR** : systemd `ProtectProc=invisible` + isolation capacités/noyau, `-rw_timeout 15000000` RTMP, validation stricte des horaires (`scheduler.sh`) **et de `LIMIT`/`RW_TIMEOUT`** (`run.sh`, échec bruyant), garde-fou `.conf` non guillemettée, **75/75 tests validés** (`verify-and-pack.mjs`, portable Windows/Linux).

## StreamKit Studio v4.0 (Régie Web Multi-Tenant)

- **Séparation stricte Admin VPS / Utilisateur (RBAC)** : page de connexion native (`scrypt` + `timingSafeEqual`, cookies `HttpOnly; SameSite=Strict`, `users.json` en `chmod 600`), rôles `admin` / `user`, contrôle d'accès `401`/`403`, quotas disque par client (`413`) et filtrage des logs SSE (réservés aux administrateurs).
- **Espace Créateur (`user`)** :
  - Wizard 3 étapes : sélection de boucle 24/7, upload streaming + import URL (`yt-dlp` avec support `--cookies` + conversion directe Google Drive / Dropbox), Stream Builder `16:9` / `9:16`.
  - Prévisualisation vidéo HTML5 (`HTTP 206 Range`) dans la médiathèque et canvas WYSIWYG `16:9`/`9:16` avec logo & bandeau.
  - Vue **Lives & Historique** (`live-streams.json` + découverte `.env` existants) : état `systemd` temps réel, vidéos diffusées avec lecture `▶`, et **Stream Keys dédiées** masquées (`chmod 600`, garde anti-Stream URL et édition).
  - Générateur FFmpeg de **jingle / bumper de transition (3 s)** et option de **cycle VOD YouTube `11h50`** (`LIMIT=42600` sous le plafond DVR 12 h).
- **Console Admin VPS (`admin`)** :
  - Télémétrie temps réel du serveur : CPU, RAM, NVMe, quota bande passante `vnstat` (8 To/mois) et uptime `systemd`.
  - Gestion multi-tenant des comptes clients et de leurs quotas disque.
  - Gestion multi-canaux (`ch1`, `ch2`…) + **clone 1-clic vers Shorts Vertical `9:16`** (`crop=ih*9/16:ih`).
  - Configuration Watchdog (Telegram / `HEARTBEAT_URL` / seuil `vnstat`) + bouton de test Telegram, et téléchargement de **sauvegarde `.tar.gz` en 1 clic**.

## Contenu du dépôt
- [`stream-kit/`](stream-kit/) : les 15 fichiers prêts à installer sur Ubuntu 22.04 / 24.04 (LF strict).
- [`landing/`](landing/) : landing page interactive du projet (régie live, simulateur KVM 2, présentation Studio v4.0, quickstart) — publiée automatiquement via [`.github/workflows/pages.yml`](.github/workflows/pages.yml) sur [GitHub Pages](https://origguard.github.io/live-streaming-project-/).
- [`studio/`](studio/) : **StreamKit Studio v4.0** (Node.js ESM natif, 0 dépendance NPM) — régie web multi-tenant complète (auth native `scrypt`, RBAC Admin/User, upload streaming, import URL, prévisualisation HTML5, canvas `16:9`/`9:16`, Lives & Historique, coffre `Stream Keys` `chmod 600`, HUD VPS/`vnstat`, console SSE) + [`stream-studio.service`](studio/stream-studio.service) pour le VPS (écoute sur `127.0.0.1:4174`, derrière Nginx + Certbot HTTPS ou tunnel SSH).
- [`verify-and-pack.mjs`](verify-and-pack.mjs) : harnais de vérification portable Windows/Linux (Node.js ESM natif, 0 dépendance NPM) — 75 tests automatisés (LF, `bash -n`, horaires, LUFS + chemin 2 passes réel, pixels logo/bandeau, HTTP heartbeat, boucle FLV, `loop.ts` + fallback, validation `LIMIT`/`RW_TIMEOUT`, anti-collision + garde disque + `processed/`, alerte loop périmé + anti-spam Telegram, backup `--encrypt` + logos) ; génère l'archive de déploiement `stream-kit-v2.2-praetor.tar.gz`.
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) : CI GitHub Actions — shellcheck + les 75 tests sur Ubuntu à chaque push/PR ; l'archive est publiée en artifact (et en release sur tag `v*`). Elle n'est plus versionnée dans le dépôt (zéro dérive archive ↔ scripts).
- [`PRAETOR-AUDIT-REPORT.md`](PRAETOR-AUDIT-REPORT.md) : rapport d'audit sécurité & correctifs v2 → v2.2.
- [`CODE-SOURCE-COMPLET.md`](CODE-SOURCE-COMPLET.md) : spécification d'origine v2.
- [`deploy.sh`](deploy.sh) : installeur **Plug & Play 1-commande** (Ubuntu 22.04–25.10) — installe Node.js, `yt-dlp`, `stream-kit`, **StreamKit Studio v4.2**, Nginx + Certbot HTTPS automatique, UFW et la commande globale `stream-update`.
- [`LICENSE`](LICENSE) : licence propriétaire strictement non open-source (Tous droits réservés).

## Déploiement Plug & Play (1 commande) sur Hostinger KVM 2

Sur un VPS vierge ou existant (Ubuntu 22.04 / 24.04 / 25.10), une seule commande installe le moteur, le Studio web, le certificat HTTPS (via `<IP>.sslip.io` ou `--domain`) et la commande `stream-update` :

```bash
curl -fsSL https://raw.githubusercontent.com/origguard/live-streaming-project-/main/deploy.sh | sudo bash
```

Une fois installé :
- Connectez-vous sur `https://IP_DU_VPS.sslip.io` (`admin` / `admin1234` → **Assistant Premier Démarrage** pour sécuriser le mot de passe et importer en 1 clic le fichier `client_secret.json` de Google Cloud).
- Utilisez le **Diagnostic Plug & Play** (`preflight`) et le bouton **Mettre à jour le VPS (1-clic)** dans l'onglet **Admin VPS** (ou `sudo stream-update` en SSH).

### Déploiement manuel (options avancées)

```bash
# Option A — directement depuis le dépôt (aucune archive nécessaire)
ssh root@IP_DU_VPS "git clone https://github.com/origguard/live-streaming-project-.git /root/live-streaming && sudo bash /root/live-streaming/stream-kit/install.sh"

# Option B — archive locale (générée par `node verify-and-pack.mjs`, ou artifact CI / release GitHub)
scp stream-kit-v2.2-praetor.tar.gz root@IP_DU_VPS:/root/
ssh root@IP_DU_VPS "tar xzf /root/stream-kit-v2.2-praetor.tar.gz -C /root/ && sudo bash /root/live-streaming/stream-kit/install.sh"
```

### Activer StreamKit Studio v4.0 (HTTPS autonome 24/7)

```bash
# 1. Installer le service systemd du Studio sur le VPS (écoute locale 127.0.0.1:4174)
cp -r /root/live-streaming/studio /opt/stream/studio
install -m 644 /root/live-streaming/studio/stream-studio.service /etc/systemd/system/stream-studio.service
systemctl daemon-reload && systemctl enable --now stream-studio

# 2. Exposer en HTTPS sans PC allumé (Nginx + Certbot sur IP_DU_VPS.sslip.io ou votre domaine)
#    ou accéder en local via tunnel SSH : ssh -N -L 4174:127.0.0.1:4174 root@IP_DU_VPS
```

Installation idempotente ; migration automatique v1/v2 → canal `ch1`.

Documentation complète d'exploitation : [`stream-kit/README.md`](stream-kit/README.md).

## Licence — Logiciel Propriétaire (Non Open-Source)

Copyright © 2026 OrigGuard — Tous droits réservés. Ce projet est strictement propriétaire et non open-source : aucune utilisation, copie, modification, redistribution ou exploitation (commerciale ou SaaS) n'est autorisée sans accord écrit préalable. Voir [LICENSE](LICENSE).
