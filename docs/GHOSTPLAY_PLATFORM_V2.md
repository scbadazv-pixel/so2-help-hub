# GhostPlay platform v2

## Deployment
The existing Cloudflare configuration is retained in `wrangler.jsonc`: Worker `worker.js`, static assets in `public/`, D1 binding `DB` to `ghostplay-db`. Existing Firebase and Telegram authentication is retained. The root page is the new mobile-first GhostPlay interface.

Deploy after review with:

```bash
npx wrangler deploy --config wrangler.jsonc
```

The existing GitHub Actions workflow deploys pushes to `main`.

## Games
- `standoff2` — Standoff 2
- `oxide` — Oxide: Survival Island
- `brawlstars` — Brawl Stars
- `metro_royale` — PUBG Mobile: Metro Royale (separate game key)

## API
Authenticated user routes:
- `GET/POST /api/v2/lft`, `POST /api/v2/lft/report`
- `GET/POST /api/v2/media`
- `GET /api/v2/battlepass`, `POST /api/v2/battlepass/submit`
- `GET /api/v2/tournaments`, `POST /api/v2/tournaments/register`
- `GET /api/v2/wallet`, `POST /api/v2/wallet/withdraw`

Admin routes:
- `GET /api/v2/admin/queue`
- `POST /api/v2/admin/tasks`
- `POST /api/v2/admin/tournaments`
- `POST /api/v2/admin/review`

Every admin route calls `requireAdmin` on the Worker. Guests receive 401; authenticated non-admins receive 403. Admin identity is determined by the existing server-side `ADMIN_UIDS` setting. Browser-provided roles and balances are never trusted.

## Data and safety
The v2 tables are also created lazily by `ensurePlatformV2Tables` so deployment does not require a separate migration command. The SQL migration is supplied at `migrations/0006_ghostplay_platform_v2.sql` for explicit schema management. Existing `users`, Firebase/Telegram sessions, `transactions`, and GC balances are retained. GC changes for video/Battle Pass awards happen only after a one-time pending-to-approved admin transition. Withdrawal debits and ledger entries are written in one D1 batch. Media links are unique and submissions are rate-limited per account.
