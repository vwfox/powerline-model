# Runtime image for the powerline bridge. Official Node image; Node 24 has no armv7 build (Pi 3).
# Node runs TypeScript via --experimental-strip-types. openssh-client: plctool runs on
# the router, iputils-ping: 10 ms load probes. Code and node_modules are baked in.
FROM node:22-alpine
RUN apk add --no-cache openssh-client iputils-ping
WORKDIR /opt/powerline-model
COPY package.json ./
COPY node_modules ./node_modules
COPY model ./model
COPY config ./config
COPY bin ./bin
COPY src ./src
ENTRYPOINT ["node", "--experimental-strip-types", "--no-warnings", "src/runtime/main.ts"]
