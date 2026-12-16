# Kit Streaming 24/7 — v2.2 (G0D-PRÆTOR Ultimate)

Diffusion en boucle multi-canaux vers **YouTube (RTMP)** et **Facebook (RTMPS)** sur VPS Hostinger KVM 2 (2 vCPU, 8 Go RAM, 100 Go NVMe, 8 To/mois).

## Architecture Zero-Transcode & Nouveautés v2.2
1. **S1 · Loudness EBU R128 en 2 passes linéaire** (`LOUDNORM=true` par défaut) : mesure audio passe 1 → gain linéaire exact à **−16,0 LUFS** (`linear=true`), sans pompage dynamique. Les pistes silencieuses sont détectées et préservées. Parsing de la mesure en **awk POSIX** (mawk/gawk) : le chemin 2 passes fonctionne sur l'awk par défaut d'Ubuntu (l'ancien `match()` à 3 arguments, gawk-only, retombait silencieusement en 1 passe dynamique).
2. **S2 · Habillage incrusté à la normalisation** :
   - **Logo PNG** : transparence gérée, hauteur auto = `H/10`, coin supérieur droit. Déposez simplement `/var/lib/stream/channels/<ch>/logo.png` (détecté automatiquement).
   - **Bandeau texte** : coin inférieur gauche, fond semi-transparent, police DejaVu (`fonts-dejavu-core`), lu via `textfile` + `expansion=none` (caractères `%`, `:`, `—`, `24/7` acceptés littéralement). **Guillemets obligatoires dans `.conf`** : `BANNER="EN DIRECT"`.
3. **S3 · Heartbeat « serveur mort » + alertes utiles** : configurez `HEARTBEAT_URL=` dans `/etc/stream/watchdog.env` (healthchecks.io ou Uptime Kuma en mode Push, période 5 min, grâce 10 min). Le watchdog alerte aussi si **`loop.ts` est absent/périmé pendant la diffusion** (fallback concat = dérive A/V possible → relancez `make-playlist.sh`). **Anti-spam Telegram** : `ALERT_COOLDOWN_S=3600` limite les envois par type d'alerte (crash-loop, quota…) ; le journal (`journalctl -t stream-watchdog`) conserve TOUTES les alertes.
4. **S4 · Sauvegarde chiffrable** : `streamctl backup [dossier] [--encrypt]` génère une archive `chmod 600` des configs, playlists **et logos**. `--encrypt` chiffre réellement l'archive via `age` (recommandé : `apt install age`) ou `gpg` à défaut — passphrase demandée sur le terminal, archive claire supprimée après chiffrement.
5. **Durcissement G0D-PRÆTOR** : systemd `ProtectProc=invisible` + isolation noyau/capacités, `-rw_timeout 15000000` RTMP, validation stricte `scheduler.sh` (rejet `24:01`–`24:59`) **et `run.sh`** (`LIMIT`/`RW_TIMEOUT` non numériques = échec immédiat, l'arrêt propre Facebook ne peut plus être désactivé en silence), garde-fou `.conf` non guillemettée.
6. **Boucle `loop.ts` à couture unique** : `make-playlist.sh` écrit `playlist.txt` PUIS pré-muxe `loop.ts` (vidéo `-c:v copy`, audio AAC réencodé en timeline continue). `run.sh` préfère `loop.ts` : **1 jointure par cycle au lieu de N** → supprime la dérive A/V (priming AAC) des boucles concat 24/7. Fallback automatique sur la playlist concat si `loop.ts` est absent ou périmé (alerte watchdog). Options : `ABITRATE=160k` (bitrate audio du loop), `LOOP_AUDIO=copy` (remux pur, plus rapide, conserve les micro-coutures). Stockage : bibliothèque + loop ≈ 2× la taille des vidéos normalisées (garde espace disque intégrée).
7. **Hygiène disque & sources (normalisation)** :
   - **Garde disque** : espace libre vérifié avant chaque encodage (sortie estimée + marge `MIN_FREE_MB=500` Mio) — échec explicite, source conservée.
   - **Sources traitées** : déplacées vers `incoming/processed/` (rien n'est supprimé ; `processed/` est rescanné, la ré-normalisation reste possible). `PURGE_SOURCES=true` dans `<ch>.conf` pour supprimer la source après normalisation et libérer le disque.
   - **Anti-collision** : deux sources dont les noms sanitisés coïncident (ex : `a b.mp4` et `a_b.mp4`) produisent désormais 2 fichiers distincts (provenance dans `library/.sources/`, suffixe hash SHA-256 en cas de collision) — plus de vidéo ignorée silencieusement. Les bibliothèques héritées sont adoptées sans ré-encodage.

## Déploiement rapide sur Hostinger KVM 2 (Ubuntu 22.04 / 24.04)

```powershell
# Depuis votre PC Windows (PowerShell) — archive générée par `node verify-and-pack.mjs`
# (ou téléchargée depuis les artifacts CI / releases GitHub) :
scp "$HOME\Desktop\stream-kit-v2.2-praetor.tar.gz" root@IP_DU_VPS:/root/
```

```bash
# Sur le VPS (SSH) :
tar xzf /root/stream-kit-v2.2-praetor.tar.gz -C /root/
sudo bash /root/stream-kit/install.sh
```

## Activation rapide (S1, S2, S3)

```bash
# S1 : actif par défaut (LOUDNORM=true dans ch1.conf)
# S2 : logo + bandeau
scp logo.png root@IP_DU_VPS:/var/lib/stream/channels/ch1/logo.png
#      Dans /etc/stream/channels/ch1.conf : BANNER="EN DIRECT 100% — 24/7"
# S3 : dans /etc/stream/watchdog.env : HEARTBEAT_URL=https://hc-ping.com/VOTRE-UUID
#      Anti-spam Telegram : ALERT_COOLDOWN_S=3600 (0 = aucune limitation)
```

### Ré-appliquer S1/S2 sur une bibliothèque déjà normalisée
```bash
rm -f /var/lib/stream/channels/ch1/library/*.mp4
/opt/stream/normalize.sh ch1
/opt/stream/make-playlist.sh ch1
streamctl restart ch1
```
Les sources restent dans `incoming/processed/` (rescanné par `normalize.sh`) : ce flux fonctionne même si `incoming/` est vide — sauf si `PURGE_SOURCES=true` avait supprimé les sources (redéposez-les dans `incoming/`).

`make-playlist.sh` régénère aussi `loop.ts` (boucle pré-muxée à couture unique) — c'est lui que `run.sh` diffuse en priorité ; la playlist concat sert de fallback (le watchdog alerte si ce fallback est actif pendant la diffusion).

## Commandes d'exploitation

| Action | Commande |
|---|---|
| Tableau de bord | `streamctl status` |
| Couper / rallumer un canal | `streamctl off ch1` / `streamctl on ch1` |
| Appliquer une nouvelle playlist | `streamctl restart ch1` |
| Sauvegarder configs + playlists + logos (`chmod 600`) | `streamctl backup [dossier]` |
| Sauvegarde chiffrée (age ou gpg) | `streamctl backup [dossier] --encrypt` |
| Ajouter un canal | `/opt/stream/add-channel.sh ch2` |
| Logs d'un flux | `journalctl -u stream@ch1-youtube -f` |
| Logs ordonnanceur / sonde | `journalctl -t stream-scheduler` / `-t stream-watchdog` |
| Trafic mensuel | `vnstat -m` |
