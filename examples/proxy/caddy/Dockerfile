# Caddy with the Cloudflare DNS plugin, for DNS-01 certificates (no inbound port 80 needed for ACME).
# Another DNS provider: replace the module with its caddy-dns package (https://github.com/caddy-dns), at a release of
# its own, and change `acme_dns` in the Caddyfile to match.
# Everything is pinned, so the same build gives the same Caddy: the images by digest, the plugin by version. The builder
# image names the Caddy version it builds, and Go checks every module against its public checksum database.
# To update, change the two image lines together, and the plugin to a newer release.
FROM caddy:2.10-builder@sha256:01668408cc26e2e00c9d067c30cb43b2ba14ad1f2808beda55503cb2a31f59dc AS build
RUN xcaddy build --with github.com/caddy-dns/cloudflare@v0.2.4

FROM caddy:2.10@sha256:c3d7ee5d2b11f9dc54f947f68a734c84e9c9666c92c88a7f30b9cba5da182adb
COPY --from=build /usr/bin/caddy /usr/bin/caddy
