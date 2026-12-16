# Rapport d'Audit & Durcissement G0D-PRÆTOR — Kit Streaming v2.2 Ultimate

**Cible :** `LIVE SRTREAMING PROJECT` (Kit Streaming 24/7 pour VPS Hostinger KVM 2)  
**Version consolidée :** **v2.2 G0D-PRÆTOR Ultimate** — fusionne l'ensemble des durcissements sécurité/résilience G0D-PRÆTOR et les évolutions S1 (loudnorm 2 passes linéaire), S2 (logo PNG H/10 + bandeau `textfile`), S3 (`HEARTBEAT_URL`), S4 (`streamctl backup`).

---

## 1. Anomalies & Failles Corrigées (v2 → v2.2)

| # | Sévérité | Fichier | Constat v2 | Correctif v2.2 G0D-PRÆTOR |
|---|---|---|---|---|
| **F1** | **CRITIQUE** | `install.sh` | `README.md` absent (crash `set -euo pipefail`), `python3` et `fonts-dejavu-core` non garantis. | Création de `README.md`, garde `[ -f ]`, ajout de `python3` et `fonts-dejavu-core`. |
| **F2** | **HAUTE** | `units/stream@.service` | Clé RTMP exposable via `/proc/<pid>/cmdline`, durcissement systemd incomplet. | `ProtectProc=invisible`, `LockPersonality=true`, `RestrictNamespaces=true`, `CapabilityBoundingSet=`, `ProtectKernel*`, `ProtectControlGroups=true`. |
| **F3** | **MOYENNE** | `scheduler.sh` | `24:01`–`24:59` acceptés comme horaires valides. | Rejet strict (code 2) ; seul `24:00` reste autorisé. |
| **F4** | **MOYENNE** | `run.sh` | Pas de `-rw_timeout` RTMP (blocage 5–10 min sur trou noir TCP). | `-rw_timeout 15000000` (15 s) + `-flvflags no_duration_filesize`. |
| **F5** | **MOYENNE** | `watchdog.sh` | État non atomique, `grep` regex, `/proc/$pid/stat` fragile si espace dans `(comm)`. | `mktemp` atomique, matching exact `awk`, parsing canonique après `") "`. |
| **F6** | **BASSE** | `streamctl` | `on|off` sans effet si `ENABLED=` absent dans `<ch>.conf`. | Ajout automatique de `ENABLED=true|false` si absent. |
| **F7** | **MOYENNE** | `normalize.sh` | Valeur avec espaces non guillemettée dans `.conf` (ex: `BANNER=EN DIRECT`) → erreur bash cryptique. | Fonction `validate_conf()` qui rejette immédiatement avec un message explicite. |
| **F8** | **CRITIQUE** | Tous les `.sh` | Risque CRLF (`\r\n`) sous Windows cassant l'exécution Ubuntu. | LF strict (`\n`) vérifié octet par octet sur les 15 fichiers. |

---

## 2. Évolutions S1–S4 Intégrées & Vérifiées

- **S1 — Loudnorm 2 passes linéaire :** Passe 1 mesure `input_i/tp/lra/thresh/offset` (`-vn`, rapide) ; passe 2 applique un gain linéaire (`linear=true`) vers **−16,0 LUFS**. Pistes silencieuses (`-inf` ou ≤ −70 LUFS) détectées et ignorées proprement.
- **S2 — Habillage incrusté :** Logo PNG auto-détecté (`channels/<ch>/logo.png`), transparence RGBA préservée, hauteur = `H/10`, haut droite + bandeau texte bas gauche via `textfile` et `expansion=none` (tolère `%`, `:`, `'`, `—`, `24/7` sans échappement).
- **S3 — Heartbeat « serveur mort » :** `HEARTBEAT_URL` (et alias `HEALTHCHECK_URL`) dans `watchdog.env`, vérifié contre un vrai serveur HTTP local.
- **S4 — Sauvegarde :** `streamctl backup [dossier]` crée une archive `chmod 600` des configs et playlists.
