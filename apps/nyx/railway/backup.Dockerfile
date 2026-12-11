# The nightly backup job (cron service) and the restore tool. Base: the same Postgres major as the database (pg_dump must not be older than the server),
# pinned by digest. Node is copied in from the node image (same Debian release). Build context: the repository root.
FROM node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68 AS node

FROM postgres:16.15-bookworm@sha256:5264710be20f409750ac6dc4e5706dcef929c87e241605463f0f9aefa932a8d9
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# node needs libatomic (the node image has it; this one does not)
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY railway/backup ./railway/backup
# Starts as root to make the volume writable, then drops to the postgres user (gosu ships in this base image): see railway/backup/entrypoint.sh
ENTRYPOINT ["/app/railway/backup/entrypoint.sh"]
CMD ["node", "/app/railway/backup/backup.mjs"]
