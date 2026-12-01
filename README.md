# QCC Job Site Workflow board

Shared, live schedule board (Gantt chart, goal-date colors, categories, responsibility, photos, history) for Quality Choice Construction jobs. Runs as a Cloudflare Worker with a D1 database.

## How it's served
- The page and its API answer only at `https://<host>/<BOARD_KEY>/`. Every other path returns 404 and the page is marked `noindex`.
- No logins: anyone with the link can view and edit. Each person types their name once; History records changes by that name. Deleted items can be restored from History.

## Files
- `src/app.html` – the page (front end)
- `src/worker.src.js` – the server (API + D1)
- `seed.json` – the starting #8420 schedule, loaded once from the empty board's "Load" button
- `build.py` – combines the three into `worker.js` (run `python3 build.py` after editing anything in `src/` or `seed.json`)
- `worker.js` – the built Worker that Cloudflare deploys (committed so no build step is needed)

## Cloudflare setup
1. D1 database `qcc-schedule-db`; its ID goes in `wrangler.jsonc`.
2. Workers & Pages → Create → Import a repository → this repo. Build command: none. Deploy command: `npx wrangler deploy`.
3. Worker → Settings → Variables and Secrets → Secret `BOARD_KEY` = the private link path.
4. Worker → Settings → Domains & Routes → Custom domain `schedule.qcc.construction`.
