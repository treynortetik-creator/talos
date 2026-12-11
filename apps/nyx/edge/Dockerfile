# The edge image: stock Caddy, pinned by version and digest (the multi-arch index). Update both together. Build context: the repository root.
FROM caddy:2.10.0@sha256:133b5eb7ef9d42e34756ba206b06d84f4e3eb308044e268e182c2747083f09de
# Only the production config: the local-development config and the stand-in for the web app are not in this image.
COPY edge/Caddyfile edge/routes.caddy /etc/caddy/
# The edge's /healthz says which config it runs: one sha256 over Caddyfile then routes.caddy, as built (no newline; read by nyx_edge_health). The
# core's EDGE_ROUTES_HASH (src/edge.ts, routesHash) is the same hash of the same bytes, so an edge built from any other config says a different one.
RUN cat /etc/caddy/Caddyfile /etc/caddy/routes.caddy | sha256sum | cut -d' ' -f1 | tr -d '\n' > /etc/caddy/routes.sha256 && grep -qxE '[0-9a-f]{64}' /etc/caddy/routes.sha256
# A copy of the binary has no file capabilities (the original can bind low ports; this one cannot, and does not need to: PORT is above 1024).
RUN cp /usr/bin/caddy /usr/local/bin/caddy-nonroot
ENV XDG_CONFIG_HOME=/tmp/caddy-config XDG_DATA_HOME=/tmp/caddy-data
USER 65532:65532
EXPOSE 8080
CMD ["caddy-nonroot", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
