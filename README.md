# Live Streaming 24/7 — Kit v2.2 (G0D-PRÆTOR Ultimate)

Kit de diffusion vidéo en boucle **24/7** et **multi-canaux** vers **YouTube (RTMP)** et **Facebook (RTMPS)**, optimisé pour un VPS CPU-only (**Hostinger KVM 2** : 2 vCPU, 8 Go RAM, 100 Go NVMe, 8 To/mois).

## Points clés
- **Architecture Zero-Transcode (`-c copy`)** : normalisation unique des vidéos sources, puis diffusion en *stream copy* (~2 à 5 % CPU par flux, 0 GPU requis).
- **S1 · Loudness EBU R128 en 2 passes linéaire** (`LOUDNORM=true`) : mesure passe 1 puis gain linéaire à **−16,0 LUFS** (`linear=true`), sans pompage dynamique.
- **S2 · Habillage incrusté à la normalisation** : logo PNG auto-détecté (`channels/<ch>/logo.png`, hauteur `H/10`, transparence RGBA) + bandeau texte (`BANNER="EN DIRECT"`, `textfile` + `expansion=none`).
- **S3 · Heartbeat « serveur mort »** (`HEARTBEAT_URL=` dans `watchdog.env`) + alertes Telegram **anti-spam** (`ALERT_COOLDOWN_S`, le journal garde tout) + alerte **loop.ts absent/périmé** (fallback concat visible) + suivi quota `vnstat`.
- **S4 · Sauvegarde chiffrable** (`streamctl backup [dossier] [--encrypt]`, `chmod 600`) : configs, playlists **et logos** ; chiffrement réel via `age` (recommandé) ou `gpg`.
- **Boucle `loop.ts` à couture unique** : `make-playlist.sh` pré-muxe toute la bibliothèque (vidéo copiée, audio AAC continu) ; `run.sh` boucle sur ce fichier unique — élimine la dérive A/V des jointures concat en 24/7 (fallback playlist automatique si absent/périmé).
- **Hygiène disque & sources** : garde d'espace libre avant chaque encodage (`MIN_FREE_MB`), sources traitées déplacées vers `incoming/processed/` (`PURGE_SOURCES=true` pour supprimer), anti-collision des noms sanitisés (suffixe hash — plus de vidéo ignorée en silence).
- **Durcissement G0D-PRÆTOR** : systemd `ProtectProc=invisible` + isolation capacités/noyau, `-rw_timeout 15000000` RTMP, validation stricte des horaires (`scheduler.sh`) **et de `LIMIT`/`RW_TIMEOUT`** (`run.sh`, échec bruyant), garde-fou `.conf` non guillemettée, **75/75 tests validés** (`verify-and-pack.mjs`, portable Windows/Linux).

## Contenu du dépôt
- [`stream-kit/`](stream-kit/) : les 15 fichiers prêts à installer sur Ubuntu 22.04 / 24.04 (LF strict).
- [`landing/`](landing/) : landing page interactive du projet (régie live, simulateur KVM 2, quickstart) — publiée automatiquement via [`.github/workflows/pages.yml`](.github/workflows/pages.yml) sur [GitHub Pages](https://origguard.github.io/live-streaming-project-/).
- [`studio/`](studio/) : **StreamKit Studio v3.0** (Node.js ESM natif, 0 dépendance NPM) — interface web complète de création de lives 24/7 (upload streaming, import URL anti-SSRF, playlist double panneau, canvas `16:9`/`9:16`, coffre `Stream Keys` `chmod 600`, console SSE) + [`stream-studio.service`](studio/stream-studio.service) pour le VPS (accès sécurisé par tunnel SSH : `ssh -L 4174:127.0.0.1:4174 root@IP_DU_VPS`).
- [`verify-and-pack.mjs`](verify-and-pack.mjs) : harnais de vérification portable Windows/Linux (Node.js ESM natif, 0 dépendance NPM) — 75 tests automatisés (LF, `bash -n`, horaires, LUFS + chemin 2 passes réel, pixels logo/bandeau, HTTP heartbeat, boucle FLV, `loop.ts` + fallback, validation `LIMIT`/`RW_TIMEOUT`, anti-collision + garde disque + `processed/`, alerte loop périmé + anti-spam Telegram, backup `--encrypt` + logos) ; génère l'archive de déploiement `stream-kit-v2.2-praetor.tar.gz`.
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) : CI GitHub Actions — shellcheck + les 75 tests sur Ubuntu à chaque push/PR ; l'archive est publiée en artifact (et en release sur tag `v*`). Elle n'est plus versionnée dans le dépôt (zéro dérive archive ↔ scripts).
- [`PRAETOR-AUDIT-REPORT.md`](PRAETOR-AUDIT-REPORT.md) : rapport d'audit sécurité & correctifs v2 → v2.2.
- [`CODE-SOURCE-COMPLET.md`](CODE-SOURCE-COMPLET.md) : spécification d'origine v2.

## Déploiement rapide sur Hostinger KVM 2

```bash
# Option A — directement depuis le dépôt (aucune archive nécessaire)
ssh root@IP_DU_VPS "git clone https://github.com/origguard/live-streaming-project-.git /root/live-streaming && sudo bash /root/live-streaming/stream-kit/install.sh"

# Option B — archive locale (générée par `node verify-and-pack.mjs`, ou artifact CI / release GitHub)
scp stream-kit-v2.2-praetor.tar.gz root@IP_DU_VPS:/root/
ssh root@IP_DU_VPS "tar xzf /root/stream-kit-v2.2-praetor.tar.gz -C /root/ && sudo bash /root/stream-kit/install.sh"
```

Installation idempotente ; migration automatique v1/v2 → canal `ch1`.

Documentation complète d'exploitation : [`stream-kit/README.md`](stream-kit/README.md).

## Licence — Logiciel Propriétaire (Non Open-Source)

Copyright © 2026 OrigGuard — Tous droits réservés. Ce projet est strictement propriétaire et non open-source : aucune utilisation, copie, modification, redistribution ou exploitation (commerciale ou SaaS) n'est autorisée sans accord écrit préalable. Voir [LICENSE](LICENSE).
