#!/usr/bin/env bash
set -euo pipefail

workload="${1:?usage: register-unix-workload.sh <agent-id|runtime/api|runtime/infra> <uid>}"
uid="${2:?missing dedicated Linux uid}"
parent_id="${SPIRE_PARENT_ID:?set the attested SPIFFE node ID}"
socket="${SPIRE_SERVER_SOCKET:-/run/spire/server/server.sock}"
ttl="${SPIRE_WORKLOAD_TTL_SECONDS:-3600}"

if [[ ! "$uid" =~ ^[1-9][0-9]*$ || ! "$ttl" =~ ^[1-9][0-9]*$ ]]; then
    printf '%s\n' "Expected a non-root numeric uid and positive X.509 SVID TTL" >&2
    exit 2
fi

case "$workload" in
    runtime/api|runtime/infra)
        path="$workload"
        expected_parent="spiffe://mymuse.local/node/host"
        ;;
    *)
        if [[ ! "$workload" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]]; then
            printf '%s\n' "Invalid agent identity" >&2
            exit 2
        fi
        path="agent/$workload"
        expected_parent="spiffe://mymuse.local/node/agent/$workload"
        ;;
esac

if [[ "$parent_id" != "$expected_parent" ]]; then
    printf '%s\n' "The attested parent node does not match this workload" >&2
    exit 2
fi

exec spire-server entry create \
    -socketPath "$socket" \
    -parentID "$parent_id" \
    -spiffeID "spiffe://mymuse.local/$path" \
    -selector "unix:uid:$uid" \
    -x509SVIDTTL "$ttl"
