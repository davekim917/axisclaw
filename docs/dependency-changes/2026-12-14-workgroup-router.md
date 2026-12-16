# Workgroup router initial runtime

This is the first image. Each pin starts a separate dependency history from the agent image.

## docker:router-base none → alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc

Source: https://hub.docker.com/_/alpine

- New isolated Alpine runtime · not covered: image builds require the approved infrastructure trial

## docker:router-ca-certificates none → 20261020-r0

Source: https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/ca-certificates

- Root certificates for the HTTPS source check · not covered: live chain validation belongs to cutover

## docker:router-curl none → 8.23.0-r0

Source: https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/curl

- HTTPS check bound to the tunnel · not covered: requires the VPN exit and a trusted server response

## docker:router-nftables none → 1.1.7-r1

Source: https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/nftables

- Router namespace forwarding and source NAT through WireGuard · not covered: kernel enforcement requires the operator-approved isolated trial

## docker:router-iproute2 none → 7.3.0-r0

Source: https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/iproute2

- A tunnel default route and peer exception with an unreachable default · not covered: the isolated router needs network administration privileges

## docker:router-wireguard-tools-wg none → 1.0.20260223-r1

Source: https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/wireguard-tools-wg

- Kernel peer setup from a mounted file · not covered: only the operator supplies the private key at cutover
