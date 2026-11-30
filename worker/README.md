# rohertrag-worker

Quelle der Daten für den Hub (marketing-4es.pages.dev). Live: https://rohertrag-worker.can-11b.workers.dev

- Jeder Push auf `worker/**` deployt automatisch (`.github/workflows/worker-deploy.yml`).
- Nach dem Deploy laufen Smoke-Tests; schlagen sie fehl, wird automatisch auf die Vorversion zurückgerollt.
- Secrets liegen nur in Cloudflare. Nie Werte ins Repo schreiben – das Repo ist öffentlich.
- `live-config.json` = ausgelesene Live-Konfiguration (nur Namen/Typen), erzeugt von `worker-inspect`.
- Altrouten (/cockpit.json, /summary.json, …) bleiben ohne Key erreichbar – siehe `src/upstream-auth.ts`.
