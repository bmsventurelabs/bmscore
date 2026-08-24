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
COPY apps/provisioning-task apps/provisioning-task

# --frozen-lockfile makes an out-of-date lockfile a build failure rather than a
# silently different dependency tree.
RUN pnpm install --frozen-lockfile --filter @bmscore/provisioning-task...
RUN pnpm exec tsc -b apps/provisioning-task
# Strip dev dependencies from the tree that ships.
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/provisioning-task...

# ---- runtime ----------------------------------------------------------------
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# `migrate-tenant.ts` shells out to pg_dump/pg_restore to move a tenant between
# clusters. There is no usable pure-JS equivalent: a hand-rolled copier would have to
# reproduce pg_dump's dependency ordering, and the tenant schema is generated at runtime
# (plan.md §13), so its shape is not known ahead of time.
#
# The client major version must be >= the server's or pg_dump refuses to run. Alpine's
# postgresql-client tracks a recent major; Aurora's version is discovered at
# provisioning time and can move ahead of it, which is a real upgrade coupling — if a
# migration fails with a server-version error, this line is why.
RUN apk add --no-cache postgresql17-client

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/provisioning-task/dist ./apps/provisioning-task/dist
COPY --from=build /app/apps/provisioning-task/node_modules ./apps/provisioning-task/node_modules
COPY --from=build /app/apps/provisioning-task/package.json ./apps/provisioning-task/package.json

# Never run as root.
USER node

# One-shot task: runs to completion and exits. A non-zero exit is what tells Step
# Functions the provisioning step failed.
CMD ["node", "apps/provisioning-task/dist/index.js"]
