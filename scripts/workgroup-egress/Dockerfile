FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
RUN apk add --no-cache ca-certificates=20261020-r0 curl=8.23.0-r0 \
    nftables=1.1.7-r1 iproute2=7.3.0-r0 wireguard-tools-wg=1.0.20260223-r1
COPY --chmod=0555 start probe /
COPY tunnel.nft /
ENTRYPOINT ["/start"]
