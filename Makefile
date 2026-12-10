# Sentinela developer commands. Run `make help` for the list.

COMPOSE := docker compose $(if $(wildcard .env),--env-file .env) -f infra/compose.yaml

.DEFAULT_GOAL := help
.PHONY: help install up down clean logs ps lint format typecheck test e2e e2e-install sim-build seed core core-host core-linux ml-synthetic ml-eval

help: ## List commands
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  %-12s %s\n", $$1, $$2}'

install: ## Install workspace dependencies
	pnpm install --frozen-lockfile

up: ## Build and start the whole stack, wait until healthy
	$(COMPOSE) up --build --detach --wait

down: ## Stop the stack (keeps the database volume)
	$(COMPOSE) down

clean: ## Stop the stack and delete its volumes
	$(COMPOSE) down --volumes

logs: ## Follow the stack logs
	$(COMPOSE) logs --follow

ps: ## Show stack services and health
	$(COMPOSE) ps

lint: ## ESLint + Prettier check on all packages
	pnpm lint

format: ## Prettier + ESLint autofix on all packages
	pnpm format

typecheck: ## TypeScript checks on all packages
	pnpm typecheck

test: ## Unit tests of all packages
	pnpm test

seed: ## Load the development seed (tenants, sites, users); needs the stack up
	$(COMPOSE) exec api node dist/seed.js

e2e-install: ## Install the Playwright browser
	pnpm --filter e2e exec playwright install --with-deps chromium

sim-build: ## Build the device simulator image
	$(COMPOSE) --profile sim build simulator

# The suite never reaches the paid API: the worker runs on recorded fixtures (the specs verify it).
e2e: export AI_MODE = fixture
# ... and never the payment gateway: the suite uses the in-process fake (it asserts so).
e2e: export BILLING_PROVIDER = fake
e2e: up sim-build ## Stack checks, simulator and browser tests against the running stack
	pnpm e2e

core-host: ## C++ core: host build + unit tests (CMake, GoogleTest; simulator if libmosquitto is found)
	cmake -S core -B build/core -DCMAKE_BUILD_TYPE=Debug $(CORE_CMAKE_ARGS)
	cmake --build build/core --parallel
	ctest --test-dir build/core --output-on-failure

core-linux: ## C++ core: GCC build + unit tests in Docker
	docker build -f core/Dockerfile --target test .

core: core-host core-linux ## C++ core: host and Linux (Docker) build + tests

ml-synthetic: core-host ## ML: synthetic-fault evaluation of the detector (no network), exact asserted results
	cd ml && uv run pytest tests/test_synthetic.py

MACHINE ?= pump
ml-eval: core-host ## ML: DCASE 2020 evaluation on MACHINE=fan|pump|slider|valve (downloads ~1 GB), writes ml/results/
	cd ml && uv run python -m sentinela_ml.report --machine $(MACHINE)
