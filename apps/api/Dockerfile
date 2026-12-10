# Build context: the repository root.
#   docker build -f apps/api/Dockerfile -t sentinela-api:dev .
FROM node:24-alpine AS build
RUN corepack enable
WORKDIR /repo

# Manifests first so the install layer is cached until dependencies change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/schemas/package.json packages/schemas/
RUN pnpm install --frozen-lockfile --filter @sentinela/api...

# Copy only sources (never host node_modules or dist, even without a .dockerignore).
COPY tsconfig.base.json ./
COPY packages/schemas/tsconfig.json packages/schemas/tsconfig.build.json packages/schemas/
COPY packages/schemas/src packages/schemas/src
COPY apps/api/tsconfig.json apps/api/tsconfig.build.json apps/api/
COPY apps/api/src apps/api/src
COPY apps/api/prisma apps/api/prisma
COPY apps/api/prisma.config.ts apps/api/
# The report's embedded fonts (IBM Plex, OFL): read at runtime from assets/fonts, never the network.
COPY apps/api/assets apps/api/assets
# Recorded-style AI fixtures: the worker replays them when AI_MODE=fixture (CI and e2e, no API calls).
COPY apps/api/test/fixtures/ai apps/api/test/fixtures/ai
# `build` runs `prisma generate` first, so the client is compiled into dist/generated.
RUN pnpm --filter @sentinela/schemas build \
 && pnpm --filter @sentinela/api build \
 && pnpm_config_inject_workspace_packages=true pnpm --filter @sentinela/api deploy --prod /out

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
# The Prisma schema engine (migrate deploy) links against OpenSSL.
RUN apk add --no-cache openssl
WORKDIR /app
COPY --from=build --chown=node:node /out ./
# Migrations ship with the image; the entrypoint applies them, then starts the API.
COPY --from=build --chown=node:node /repo/apps/api/prisma ./prisma
COPY --from=build --chown=node:node /repo/apps/api/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=node:node /repo/apps/api/test/fixtures/ai ./test/fixtures/ai
COPY --chown=node:node apps/api/docker-entrypoint.sh ./docker-entrypoint.sh
USER node
EXPOSE 4000
ENTRYPOINT ["/bin/sh", "/app/docker-entrypoint.sh"]
CMD ["node", "dist/main.js"]
