# Agent Guide

## Repository

- The only package is `snaptrade-sync-addon/`; run all package commands from that directory.
- This is a Wealthfolio addon, not a standalone web app. `src/addon.tsx` is the runtime entrypoint and `manifest.json` points to `dist/addon.js`.
- The addon intentionally has no `manifest.json` `contributes` section: Wealthfolio treats it as pinned, so `enable()` registers the sidebar/route and starts the background scheduler at app startup.
- The host provides React, React DOM, React Query, and the Wealthfolio SDK; `vite.config.ts` externalizes these dependencies. Do not bundle them or create a separate React root; the host mounts route components.

## Commands

- Install with `pnpm install`; `pnpm-workspace.yaml` allows the esbuild install script, and `pnpm-lock.yaml` is the dependency source of truth.
- From `snaptrade-sync-addon/`, use `pnpm type-check` (or the equivalent `pnpm lint`) for strict TypeScript verification, then `pnpm build` for the production bundle.
- Use `pnpm test` for the fast unit regression suite covering pure SnapTrade position mapping.
- Use `pnpm dev:server` for the Wealthfolio addon dev server and `pnpm dev` for a Vite watch build.
- Use `pnpm bundle` for a release artifact; it removes `dist/`, builds `dist/addon.js`, then packages the addon as `dist/<name>-<version>.zip`.
- `pnpm test:connection` is a separate live SnapTrade API check: copy `.env.example` to `.env`, set `SNAPTRADE_CLIENT_ID` and `SNAPTRADE_CONSUMER_KEY`, and expect network access and real account data.

## Runtime Constraints

- Addon credentials belong in Wealthfolio's secrets API/keyring; never persist them in addon storage or source. Only the CLI connection test reads the gitignored `.env` file.
- SnapTrade requests must continue through `ctx.api.network.request()` and use the allowed host `api.snaptrade.com`; do not replace this with unrestricted browser `fetch` in addon code.
- Sync state and account mappings use the addon storage API. Preserve the single-sync lock shared by manual and background sync so runs cannot overlap.
- Current holdings come directly from SnapTrade positions/cash saved through the SDK snapshots API; do not add transaction imports or opening-balance inference.
- `dist/`, `.env`, and `node_modules/` are ignored/generated; change source, config, or manifest rather than generated build output.
