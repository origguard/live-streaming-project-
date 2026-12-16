# Live Streaming 24/7 — Kit v2.2 (G0D-PRÆTOR Ultimate)

Kit de diffusion vidéo en boucle **24/7** et **multi-canaux** vers **YouTube (RTMP)** et **Facebook (RTMPS)**, optimisé pour un VPS CPU-only (**Hostinger KVM 2** : 2 vCPU, 8 Go RAM, 100 Go NVMe, 8 To/mois).

## Points clés
- **Architecture Zero-Transcode (`-c copy`)** : normalisation unique des vidéos sources, puis diffusion en *stream copy* (~2 à 5 % CPU par flux, 0 GPU requis).
- **S1 · Loudness EBU R128 en 2 passes linéaire** (`LOUDNORM=true`) : mesure passe 1 puis gain linéaire à **−16,0 LUFS** (`linear=true`), sans pompage dynamique.
- **S2 · Habillage incrusté à la normalisation** : logo PNG auto-détecté (`channels/<ch>/logo.png`, hauteur `H/10`, transparence RGBA) + bandeau texte (`BANNER="EN DIRECT"`, `textfile` + `expansion=none`).
- **S3 · Heartbeat « serveur mort »** (`HEARTBEAT_URL=` dans `watchdog.env`) + alertes Telegram + suivi quota `vnstat`.
- **S4 · Sauvegarde chiffrable** (`streamctl backup`, `chmod 600`).
- **Durcissement G0D-PRÆTOR** : systemd `ProtectProc=invisible` + isolation capacités/noyau, `-rw_timeout 15000000` RTMP, validation stricte des horaires (`scheduler.sh`), garde-fou `.conf` non guillemettée, **51/51 tests validés** (`verify-and-pack.mjs`).

## Contenu du dépôt
- [`stream-kit/`](stream-kit/) : les 15 fichiers prêts à installer sur Ubuntu 22.04 / 24.04 (LF strict).
- [`stream-kit-v2.2-praetor.tar.gz`](stream-kit-v2.2-praetor.tar.gz) : archive de déploiement prête pour `scp`.
- [`verify-and-pack.mjs`](verify-and-pack.mjs) : harnais de vérification (Node.js ESM natif, 0 dépendance NPM) — 51 tests automatisés (LF, `bash -n`, horaires, LUFS, pixels logo/bandeau, HTTP heartbeat, boucle FLV).
- [`PRAETOR-AUDIT-REPORT.md`](PRAETOR-AUDIT-REPORT.md) : rapport d'audit sécurité & correctifs v2 → v2.2.
- [`CODE-SOURCE-COMPLET.md`](CODE-SOURCE-COMPLET.md) : spécification d'origine v2.

## Déploiement rapide sur Hostinger KVM 2

```bash
# 1. Copier l'archive sur le VPS
scp stream-kit-v2.2-praetor.tar.gz root@IP_DU_VPS:/root/

# 2. Décompresser et installer (idempotent, migre automatiquement v1/v2 -> ch1)
ssh root@IP_DU_VPS "tar xzf /root/stream-kit-v2.2-praetor.tar.gz -C /root/ && sudo bash /root/stream-kit/install.sh"
```

Documentation complète d'exploitation : [`stream-kit/README.md`](stream-kit/README.md).
