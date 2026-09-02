# Build context is the monorepo root — the workspace lockfile and the shared packages
# must both be visible for a reproducible install.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# ---- build ------------------------------------------------------------------
FROM base AS build
# pnpm refuses to remove a modules directory non-interactively without this, which is
# what the --prod prune below does.
ENV CI=true
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./

# The whole `packages` tree, not just this app's runtime dependencies. `tsc -b`
# resolves the *TypeScript project reference* graph, which is wider than the
# dependency graph — tenant-db references tenant-runtime for its types even though
# nothing is imported from it at runtime. Copying a subset makes the build fail with
# a confusing TS5083 about a missing tsconfig.
COPY packages packages
COPY apps/ingress apps/ingress

# --frozen-lockfile makes an out-of-date lockfile a build failure rather than a
# silently different dependency tree.
RUN pnpm install --frozen-lockfile --filter @bmscore/ingress...
RUN pnpm exec tsc -b apps/ingress
# Strip dev dependencies from the tree that ships.
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/ingress...

# ---- runtime ----------------------------------------------------------------
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/ingress/dist ./apps/ingress/dist
COPY --from=build /app/apps/ingress/node_modules ./apps/ingress/node_modules
COPY --from=build /app/apps/ingress/package.json ./apps/ingress/package.json

# Never run as root.
USER node
EXPOSE 3000

# Run node directly, not through a shell or pnpm, so the process receives SIGTERM
# as PID 1 and the graceful shutdown in index.ts actually fires.
CMD ["node", "apps/ingress/dist/index.js"]
