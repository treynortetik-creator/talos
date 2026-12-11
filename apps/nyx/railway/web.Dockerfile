# The web app (SvelteKit, node adapter). Built per public address: NYX_PUBLIC_URL is part of the build and must be passed as a build argument.
# Build context: the repository root.
FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68 AS build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --ignore-scripts
COPY web/ ./
ARG NYX_PUBLIC_URL
RUN test -n "$NYX_PUBLIC_URL" || { echo "build argument NYX_PUBLIC_URL is required (the one public address)"; exit 1; }
RUN NYX_PUBLIC_URL="$NYX_PUBLIC_URL" npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68
WORKDIR /app
COPY --from=build /app/web/package.json ./
COPY --from=build /app/web/node_modules ./node_modules
COPY --from=build /app/web/build ./build
COPY --from=build /app/web/server.js ./
# /healthz for the platform's check, answered before the app (the web app has no such page; see DEPLOY.md).
COPY railway/web-start.mjs ./
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
# The import upload (POST /import/upload, up to 200 MB) streams through this app; the adapter's default is 512 KB. The edge caps every other path at 1 MB.
ENV BODY_SIZE_LIMIT=210M
USER node
EXPOSE 3000
CMD ["node", "web-start.mjs"]
