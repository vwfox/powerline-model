
## Portal

As an application of the portal (package `powerline` in vwfox/portal-catalog): `./build-image.sh`
builds `ghcr.io/vwfox/powerline-bridge:<version>` for amd64 and arm64 (`--push` pushes it). In the
portal the bridge runs in the portal's network; SSH to the router and the ping probes go out like
any connection of a pod. The key comes from the secret `plc_ssh_key` (`PLC_SSH_KEY`); the bridge
copies it into a private file with its line breaks restored (`src/runtime/key.ts`). It registers
with the portal's registry with a token of the application's own client (`DDSR_TOKEN_URI`,
`DDSR_CLIENT_ID`, `DDSR_SECRET_FILE`, see `src/runtime/portal.ts`) and names the gateway's address
(`DDSR_ADVERTISE`) and a `BearerTokenScheme` (`DDSR_ISSUER`, `DDSR_AUDIENCE`) in every
implementation. Without `DDSR_TOKEN_URI` it registers as before, without a token.
