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
RUN pnpm --filter @sentinela/schemas build \
 && pnpm --filter @sentinela/api build \
 && pnpm_config_inject_workspace_packages=true pnpm --filter @sentinela/api deploy --prod /out

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
