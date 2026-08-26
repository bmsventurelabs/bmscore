# Next.js built with `output: 'standalone'`; runs as a server tier behind the ALB.
FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

FROM base AS build
ENV CI=true
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# The workspace manifest globs packages/*; they must exist for pnpm to resolve the
# workspace even though the web app imports none of them.
COPY packages packages
COPY apps/web apps/web
RUN pnpm install --frozen-lockfile --filter @bmscore/web...
RUN pnpm --filter @bmscore/web build

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
# The standalone server binds 127.0.0.1 unless told otherwise, which in awsvpc
# networking means the ALB health check connects to nothing and every task is
# killed as unhealthy. Bind all interfaces.
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
WORKDIR /app

# `output: 'standalone'` already traced every runtime dependency into
# .next/standalone, including its own pruned node_modules — so unlike the previous
# adapter-node image there is no pnpm symlink farm to reproduce here. What tracing
# deliberately leaves out is static assets, which the server reads from disk at
# request time rather than importing; they have to be copied in alongside.
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public

USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
