.PHONY: help unit integration build bundle check type-check clean

help: ## Show this help
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | sed 's/:.*## /  — /'

unit: ## Fast unit suite (no Docker, no network)
	pnpm test

integration: ## Integration suite (needs Docker + SnapTrade creds in .env)
	pnpm test:integration

build: ## Build dist/addon.js
	pnpm build

bundle: ## Production bundle dist/addon.js + .zip
	pnpm bundle

test: unit ## Alias: fast unit suite is the default

check: type-check unit ## CI gate: type-check + fast unit suite (no network)

type-check: ## Strict TS check (src + integration)
	pnpm type-check

clean: ## Remove build output
	pnpm clean
