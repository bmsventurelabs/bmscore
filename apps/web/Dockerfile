# SvelteKit built with adapter-node; runs as a server tier behind the ALB.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS build
# pnpm refuses to remove a modules directory non-interactively without this, which is
# what the --prod prune below does.
ENV CI=true
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# The workspace manifest globs packages/*; they must exist for pnpm to resolve the
# workspace even though the web app imports none of them.
COPY packages packages
COPY apps/web apps/web
RUN pnpm install --frozen-lockfile --filter @bmscore/web...
RUN pnpm --filter @bmscore/web build
RUN pnpm install --frozen-lockfile --prod --filter @bmscore/web...

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# The directory layout must match the build stage exactly. pnpm's node_modules is a
# symlink farm pointing into the root .pnpm store, so copying only
# apps/web/node_modules — or relocating it — leaves dangling symlinks and the server
# fails at request time with ERR_MODULE_NOT_FOUND for anything adapter-node left
# external (e.g. the Cognito SDK). Root store first, then the app's link farm.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=build /app/apps/web/build ./apps/web/build
COPY --from=build /app/apps/web/package.json ./apps/web/package.json

USER node
EXPOSE 3000
CMD ["node", "apps/web/build/index.js"]
