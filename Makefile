# Sentinela developer commands. Run `make help` for the list.

COMPOSE := docker compose $(if $(wildcard .env),--env-file .env) -f infra/compose.yaml

.DEFAULT_GOAL := help
.PHONY: help install up down clean logs ps lint format typecheck test e2e e2e-install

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

e2e-install: ## Install the Playwright browser
	pnpm --filter e2e exec playwright install --with-deps chromium

e2e: up ## Stack checks + browser tests against the running stack
	pnpm e2e
