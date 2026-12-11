# The core (the Nyx server) and the one-off migrate step: ONE production image, two start commands.
# Base pinned by digest (the multi-arch index of node:26.13.0-bookworm-slim). Update the tag and the digest together.
FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY migrations ./migrations
COPY src ./src
COPY data ./data
# Where uploaded folders and zips wait for a decision (NYX_IMPORT_DIR overrides it): the one place under the app the node user may write.
RUN mkdir -p data/imports && chown node:node data/imports && chmod 700 data/imports
# The local-development token issuer and sign-in shortcut live in src/dev-routes.ts and src/auth.ts. .dockerignore keeps them out of the build
# context, so they are in no layer at all (test/images.test.ts extracts every layer to prove it).
ENV NODE_ENV=production
ENV NYX_HOST=0.0.0.0
USER node
EXPOSE 3939
CMD ["node", "src/server.ts"]
