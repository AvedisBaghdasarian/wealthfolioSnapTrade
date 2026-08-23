# Agent Guide

## Repository

- This is a Wealthfolio addon, not a standalone web app. `src/addon.tsx` is the runtime entrypoint and `manifest.json` points to `dist/addon.js`.
- The addon intentionally has no `manifest.json` `contributes` section: Wealthfolio treats it as pinned, so `enable()` registers the sidebar/route and starts the background scheduler at app startup.
- The host provides React, React DOM, React Query, and the Wealthfolio SDK; `vite.config.ts` externalizes these dependencies. Do not bundle them or create a separate React root; the host mounts route components.

## Commands

- Install with `pnpm install`; `pnpm-workspace.yaml` allows the esbuild install script, and `pnpm-lock.yaml` is the dependency source of truth.
- Use `pnpm type-check` (or the equivalent `pnpm lint`) for strict TypeScript verification, then `pnpm build` for the production bundle.
- Use `pnpm test` for the fast unit regression suite covering pure SnapTrade position mapping.
- Use `pnpm dev:server` for the Wealthfolio addon dev server and `pnpm dev` for a Vite watch build.
- Use `pnpm bundle` for a release artifact; it removes `dist/`, builds `dist/addon.js`, then packages the addon as `dist/<name>-<version>.zip`.
- `pnpm test:connection` is a separate live SnapTrade API check: copy `.env.example` to `.env`, set `SNAPTRADE_CLIENT_ID` and `SNAPTRADE_CONSUMER_KEY`, and expect network access and real account data.
- `pnpm test:integration` runs the Docker-backed integration suite (exercises addon logic against real Wealthfolio + SnapTrade APIs via the exposed HTTP API). The integration harness reads `.env` at the repo root, hosts the Wealthfolio server on `localhost:18088`, and never touches the DB directly.

## Runtime Constraints

- Addon credentials belong in Wealthfolio's secrets API/keyring; never persist them in addon storage or source. Only the CLI connection test reads the gitignored `.env` file.
- SnapTrade requests must continue through `ctx.api.network.request()` and use the allowed host `api.snaptrade.com`; do not replace this with unrestricted browser `fetch` in addon code.
- Sync state and account mappings use the addon storage API. Preserve the single-sync lock shared by manual and background sync so runs cannot overlap.
- Holdings mode uses SnapTrade positions/cash saved through the SDK snapshots API; transaction mode uses activity imports instead and must not also save snapshots for the same account.
- Transaction mode is optional for investment accounts and automatic for `DEPOSIT`/`LOC` accounts; keep both paths mapped to their matching Wealthfolio tracking modes.
- `dist/`, `.env`, and `node_modules/` are ignored/generated; change source, config, or manifest rather than generated build output.

## Integration Suite

- The `integration/` directory's `ServerAPI` and `harness` talk to the real Wealthfolio server solely through its documented HTTP API (`/api/v1`). `diagnostic` helpers call `/holdings` and `/valuations/latest` as the UI does.
- `resetServerState(api)` deletes accounts via the server API and wipes addon-scoped storage keys; use `resetServerState(api)` in `beforeEach` for per-test isolation (chaining without it is intentional on `beforeAll` where idempotency is asserted).

## Build

- `Makefile` wraps `pnpm` commands; `make check` is the CI gate (`type-check` + `unit`). `make build` emits `dist/addon.js`, `make bundle` produces the release zip `dist/<name>-<version>.zip`.
