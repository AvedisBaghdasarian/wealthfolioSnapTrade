# SnapTrade Sync Addon

A [Wealthfolio](https://wealthfolio.app) addon that imports your brokerage accounts and
transaction history from [SnapTrade](https://snaptrade.com) using the **free** SnapTrade
Personal plan. Data is read-only: it always flows from SnapTrade into Wealthfolio.

## What it does

- Reads your SnapTrade brokerage accounts via the SnapTrade API (signed with your Personal
  API key).
- Creates one Wealthfolio account (TRANSACTIONS tracking mode) per SnapTrade account.
- Imports the full transaction history (buys, sells, dividends, interest, deposits,
  withdrawals, fees, taxes, splits) into those accounts.
- Remembers the account mapping and last-synced date, so re-running a sync only pulls new
  activity.
- **Auto-syncs in the background**: syncs once when Wealthfolio starts, then every 5 minutes
  (configurable) while the app is open — no need to visit the addon page. A "Sync now" button
  is also available for manual runs.
- Refreshes market prices and portfolio valuations after each sync.

## Repository structure

```
snaptrade-sync-addon/
├── manifest.json            # Addon metadata, permissions, network hosts
├── package.json             # Scripts + dev tooling
├── vite.config.ts           # Build config (externalizes host-provided deps)
├── tsconfig.json            # TypeScript config
├── pnpm-workspace.yaml      # pnpm 11: allows esbuild's install script
├── .env.example             # Template for the CLI connection test (copy to .env)
├── scripts/
│   ├── package.mjs          # Packages the release zip (dist/<name>-<version>.zip)
│   └── test-connection.mjs  # CLI connectivity test — reads .env, hits the live API
└── src/
    ├── addon.tsx               # Entry point: enable(), registers UI + background sync
    ├── types/
    │   └── snaptrade.ts        # SnapTrade API response shapes
    ├── lib/
    │   ├── signer.ts           # Request signing (canonical JSON + HMAC-SHA256)
    │   ├── snapTradeClient.ts  # Typed SnapTrade client over ctx.api.network
    │   └── sync.ts             # Account/activity mapping + sync orchestration
    └── pages/
        └── SnapTradeSyncPage.tsx  # The addon's UI (credentials, auto-sync, Sync now)
```

## How the code works

**Entry point (`src/addon.tsx`).** The addon has no `contributes` in `manifest.json`, so
Wealthfolio treats it as a *pinned* addon: `enable()` runs at app startup and the runtime
stays alive for the whole session. `enable()` registers the sidebar item and page route
programmatically, then starts the background scheduler. A timer ticks every 60 s and runs a
sync when all of these hold: auto-sync is enabled, credentials exist, and the configured
interval has elapsed since the last sync. The manual "Sync now" button and the background
timer share a single lock so two syncs never overlap.

**Sync flow (`src/lib/sync.ts`).** For each sync run:

1. Read `clientId`/`consumerKey` from the secrets API (OS keyring, scoped to this addon).
2. `GET /accounts` to list SnapTrade brokerage accounts.
3. For each `INVESTMENT`, non-paper account, look up (or create) the matching Wealthfolio
   account. The `snapTradeAccountId → wealthfolioAccountId` mapping is persisted in the
   addon's key-value storage, so accounts are created exactly once.
4. `GET /accounts/{id}/activities?startDate=…&endDate=…` — paginated at 1000 rows. On the
   first sync `startDate` is omitted (full backfill); afterwards it's the last successful
   sync date, so only new activity is fetched.
5. Translate each SnapTrade activity into a Wealthfolio `ActivityImport` (see mapping
   below), validate with `activities.checkImport()`, then `activities.import()` (which
   resolves assets and deduplicates).
6. Record the sync date, then sync market prices for the touched symbols and call
   `portfolio.update()` so valuations/performance reflect the new data.

**Request signing (`src/lib/signer.ts`).** SnapTrade authenticates every request with a
`Signature` header: HMAC-SHA256 of a canonical JSON payload
`{ content, path, query }` (keys sorted, no whitespace) signed with the `consumerKey`.
`stringifyOrdered()` produces the canonical JSON; `computeHmacSha256()` uses Web Crypto when
available and falls back to a pure-JS SHA-256. `snapTradeClient.ts` builds the URL, timestamp,
and signature, then sends everything through Wealthfolio's brokered
`ctx.api.network.request()` (the host `api.snaptrade.com` is declared in
`network.allowedHosts`).

**Activity mapping (`src/lib/sync.ts` → `mapActivity`).** SnapTrade's `type` field is mapped
to one of Wealthfolio's 14 canonical activity types: `BUY`/`SELL`, `DIVIDEND` (incl. `REI` →
`DRIP`, `RETURN_OF_CAPITAL`), `INTEREST`, `CONTRIBUTION` → `DEPOSIT`, `WITHDRAWAL`, `FEE`,
`TAX`, `REBATE` → `CREDIT`, `SPLIT`/`REVERSE_SPLIT`, and the asset/cash transfer variants →
`TRANSFER_IN`/`TRANSFER_OUT`. Anything else is imported as `UNKNOWN` and flagged for review.
Signs are normalized (e.g. negative SnapTrade amounts become positive Wealthfolio amounts).
Every row always carries the `symbol` field (empty string for cash-only activities) because the
host's import command requires it (`ActivityImport.symbol: String` in `activities_model.rs`).

## Setup

1. Create a free [SnapTrade](https://snaptrade.com) account and verify your email.
2. Create a **Personal API key** in the SnapTrade Dashboard (enable 2FA first), which gives
   you a `clientId` and a `consumerKey`.
3. Connect your brokerage(s) in the SnapTrade Dashboard (Connection Portal).
4. Install the addon zip in Wealthfolio: **Add-ons → import from file**, then approve the
   requested permissions.
5. Open **SnapTrade Sync** in the sidebar, paste your `clientId` and `consumerKey`, and hit
   **Sync now**. Auto-sync then keeps it up to date in the background (adjustable in the
   addon page).

Credentials are stored in your OS keyring via Wealthfolio's secrets API — never written to
disk.

## How background auto-sync works

This addon deliberately does **not** declare `contributes` in `manifest.json`. Wealthfolio
treats addons without contributed routes as "pinned": their `enable()` function runs at app
startup and the runtime stays alive for the whole session. The sidebar entry and page are
therefore registered programmatically, and a background timer syncs once a few seconds after
launch and then on the configured interval (default 5 minutes).

Notes:

- It only runs while the Wealthfolio app is open. When the app is closed, nothing runs — that
  is the one hard limit of the addon sandbox.
- If you haven't entered credentials yet, the background timer simply skips (no error spam)
  until you save them on the addon page.
- A sync already in progress is never overlapped — the manual button and the background timer
  share a single lock.

## Development

```bash
pnpm install
pnpm dev:server        # addon dev server with hot reload
pnpm test:connection   # CLI connectivity test (reads SNAPTRADE_* from .env)
pnpm type-check        # TypeScript checks
pnpm build             # production build to dist/addon.js
pnpm bundle            # build + zip (dist/snaptrade-sync-addon-1.0.0.zip)
```

Run the CLI connectivity test:

```bash
cp .env.example .env   # then paste your clientId/consumerKey
pnpm test:connection
```

Run Wealthfolio in addon development mode to test live:

```bash
VITE_ENABLE_ADDON_DEV_MODE=true pnpm tauri dev
```

## Notes

- Only brokerage accounts with category `INVESTMENT` are imported; bank/credit accounts are
  skipped. Paper (simulated/sandbox) accounts are skipped unless you tick **Include paper
  (simulated/sandbox) accounts** in the addon page — enable this to test against the SnapTrade
  sandbox.
- Unrecognized SnapTrade activity types are imported as `UNKNOWN` and flagged for review so
  you can reclassify them in Wealthfolio.
- SnapTrade's free plan serves daily-cached data; holdings update once a day.
