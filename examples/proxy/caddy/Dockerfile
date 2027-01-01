# Caddy with the Cloudflare DNS plugin, for DNS-01 certificates (no inbound port 80 needed for ACME).
# Another DNS provider: replace the module with its caddy-dns package (https://github.com/caddy-dns), at a release of
# its own, and change `acme_dns` in the Caddyfile to match.
# Everything is pinned, so the same build gives the same Caddy: the images by digest, the plugin by version. The builder
# image names the Caddy version it builds, and Go checks every module against its public checksum database.
# To update, change the two image lines together, and the plugin to a newer release.
FROM caddy:2.11-builder@sha256:409a9e515de42fb07fda78ac23b0c37f75d6a039858c399cad3de5c1c97eeeeb AS build
RUN xcaddy build --with github.com/caddy-dns/cloudflare@v0.2.4

FROM caddy:2.11@sha256:ba5419d52b77fc3e52d78418342ed27f009d9d36dbae790d12a5dfbbde1b4ab7
COPY --from=build /usr/bin/caddy /usr/bin/caddy
