# 今年の野菜はどうだった？ — standalone rebuild package

This is a clean-room rebuild for public hosting on Render + Supabase.
It is **not** an export of the Muse fullstack artifact: Muse does not provide
a supported source/data export route for interactive apps.

## Included now
- Regional harvest summary (spring/autumn, counts + percentages, pie-style chart)
- Harvest posting with one entry per device/crop/year/season (re-post overwrites)
- Radius selection (1/2/3/5/10/20/30/50/100 km + nationwide)
- つぶやき掲示板 with nickname, comments, one resized photo, bear/boar marks and alert banners
- Invite/copy-link section
- `/healthz` endpoint for keep-alive pings
- Automatic Postgres table creation on startup
- Photo upload to a public Supabase Storage bucket when env vars are set

## Not yet at parity with the Muse artifact
- Full prefecture/city list (currently Zama + nearby places only)
- Watercolour crop illustrations and hero photo
- Weather/technique diagnosis flow
- Planting reports, neighbourhood detail screen, comment-notification banner
- Existing Muse artifact data/photos (no supported export route found)
- Exact crop count must be re-verified: records conflict between 23 named crops
  and “24 types”; this package lists the 23 names documented in the summary.

## Run locally
```bash
npm install
npm start
```
Without `DATABASE_URL`, data is kept in memory for local testing only.

## Production environment variables (Render)
- `DATABASE_URL`: Supabase **Session pooler** connection string, with the database password inserted.
- `SUPABASE_URL`: `https://mnivhgynzuxwrqdussbl.supabase.co`
- `SUPABASE_SERVICE_ROLE_KEY`: Supabase service-role/secret key. Server-side only; never commit it.
- `SUPABASE_STORAGE_BUCKET`: `board-photos`

Never put secrets in GitHub, screenshots, or chat. Enter them only in Render's
Environment settings (or Muse's Secure Vault if Muse must handle them).
