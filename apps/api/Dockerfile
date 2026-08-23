# Build context is the monorepo root — the workspace lockfile and the shared packages
# must both be visible for a reproducible install.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# ---- dependencies -----------------------------------------------------------
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/control-plane/package.json packages/control-plane/
COPY packages/tenant-runtime/package.json packages/tenant-runtime/
COPY packages/tenant-db/package.json packages/tenant-db/
COPY packages/auth/package.json packages/auth/
COPY apps/api/package.json apps/api/
# --frozen-lockfile makes an out-of-date lockfile a build failure rather than a
# silently different dependency tree.
RUN pnpm install --frozen-lockfile --filter @bmscore/api...

# ---- build ------------------------------------------------------------------
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/control-plane packages/control-plane
COPY packages/tenant-runtime packages/tenant-runtime
COPY packages/tenant-db packages/tenant-db
COPY packages/auth packages/auth
COPY apps/api apps/api
RUN pnpm exec tsc -b apps/api
# Strip dev dependencies from the tree that ships.
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/api...

# ---- runtime ----------------------------------------------------------------
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /app/apps/api/package.json ./apps/api/package.json

# Never run as root.
USER node
EXPOSE 3000

# Run node directly, not through a shell or pnpm, so the process receives SIGTERM
# as PID 1 and the graceful shutdown in server.ts actually fires.
CMD ["node", "apps/api/dist/server.js"]
