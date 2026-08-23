# SnapTrade Sync Addon

A [Wealthfolio](https://wealthfolio.app) addon that imports brokerage data from
[SnapTrade](https://snaptrade.com) using the **free** SnapTrade Personal plan. Investment holdings
are the default; an optional transaction mode is available. Data is read-only.

## What it does

- Reads your SnapTrade brokerage accounts via the SnapTrade API (signed with your Personal
  API key).
- Creates one Wealthfolio account (HOLDINGS tracking mode) per SnapTrade account.
- Saves SnapTrade's current positions and cash balances as a Wealthfolio holdings snapshot.
- Optionally imports investment transactions; bank and credit accounts always use transactions.
- Remembers the account mapping, so every sync updates the same account and snapshot.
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
│   └── test-connection.mjs  # CLI holdings connectivity test — reads .env, hits the live API
└── src/
    ├── addon.tsx               # Entry point: enable(), registers UI + background sync
    ├── types/
    │   └── snaptrade.ts        # SnapTrade API response shapes
    ├── lib/
    │   ├── signer.ts           # Request signing (canonical JSON + HMAC-SHA256)
    │   ├── snapTradeClient.ts  # Typed SnapTrade client over ctx.api.network
    │   └── sync.ts             # Account/position mapping + snapshot orchestration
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
3. For each non-paper `INVESTMENT`, `DEPOSIT`, or `LOC` account, look up (or create) the matching
   Wealthfolio account. The `snapTradeAccountId → wealthfolioAccountId` mapping is persisted in
   addon storage.
4. Use holdings snapshots for investments unless transaction mode is enabled. Bank and credit
   accounts always use transaction imports.
5. Resolve saved Wealthfolio asset IDs, refresh market prices, and call `portfolio.update()`.

**Request signing (`src/lib/signer.ts`).** SnapTrade authenticates every request with a
`Signature` header: HMAC-SHA256 of a canonical JSON payload
`{ content, path, query }` (keys sorted, no whitespace) signed with the `consumerKey`.
`stringifyOrdered()` produces the canonical JSON; `computeHmacSha256()` uses Web Crypto when
available and falls back to a pure-JS SHA-256. `snapTradeClient.ts` builds the URL, timestamp,
and signature, then sends everything through Wealthfolio's brokered
`ctx.api.network.request()` (the host `api.snaptrade.com` is declared in
`network.allowedHosts`).

**Holdings mapping (`src/lib/sync.ts` → `mapPosition`).** SnapTrade position quantities, cost
basis, currency, exchange, instrument type, and description are passed to Wealthfolio's snapshot
API. Cash is saved separately by currency.

**Transaction mapping (`src/lib/sync.ts` → `mapActivity`).** When enabled for investments, or
automatically for bank/credit accounts, SnapTrade activities are imported incrementally.

## Setup

1. Create a free [SnapTrade](https://snaptrade.com) account and verify your email.
2. Create a **Personal API key** in the SnapTrade Dashboard (enable 2FA first), which gives
   you a `clientId` and a `consumerKey`.
3. Connect your brokerage(s) in the SnapTrade Dashboard (Connection Portal).
4. Install the addon zip in Wealthfolio: **Add-ons → import from file**, then approve the
   requested permissions.
5. Open **SnapTrade Sync** in the sidebar, paste your `clientId` and `consumerKey`, and hit
   **Sync now**. Enable transaction mode if desired; bank and credit accounts use it automatically.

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
pnpm test:connection   # CLI holdings connectivity check (reads SNAPTRADE_* from .env)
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
- SnapTrade's free plan serves daily-cached data; holdings update once a day.
