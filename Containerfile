# The powerline bridge as an image (ghcr.io/vwfox/powerline-bridge), built by build-image.sh for
# amd64 and arm64; deploy/Dockerfile stays the image of the Docker setup on the Pi. @emfts/core
# comes from npm: 0.3.0-next.6 is what ../EMFTs/emfts holds. openssh-client: plctool runs on the
# router (forced command, key from PLC_SSH_KEY); iputils-ping: the 10 ms load probes.
# Ping without root: podman drops NET_RAW, so Debian's ping with cap_net_raw as a file capability
# cannot even be started. A copy without it in /usr/local/bin (first in PATH) uses an ICMP datagram
# socket, which podman allows the group 0 (net.ipv4.ping_group_range=0 0): user node, group 0.
FROM docker.io/library/node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client iputils-ping \
    && rm -rf /var/lib/apt/lists/* && cp /bin/ping /usr/local/bin/ping
WORKDIR /app
RUN npm init -y >/dev/null && npm install --omit=dev --no-audit --no-fund --no-package-lock @emfts/core@0.3.0-next.6 \
    && npm cache clean --force
COPY model ./model
COPY config ./config
COPY bin ./bin
COPY src ./src
ENV NODE_ENV=production HTTP_PORT=8093
USER node:0
EXPOSE 8093
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/runtime/main.ts"]
