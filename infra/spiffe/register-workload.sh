#!/usr/bin/env bash
set -euo pipefail

# Register one workload for a containerized MyMuse service or guest-side Agent.
# The production image or Linux host must mount the SPIRE Workload API socket and
# provide the resulting certificate paths through SERVICE_TLS_*.
workload="${1:?usage: register-workload.sh <agent-id|runtime/api|runtime/infra> <container-id>}"
container_id="${2:?usage: register-workload.sh <agent-id|runtime/api|runtime/infra> <container-id>}"
spire_socket="${SPIRE_SERVER_SOCKET:-/run/spire/server/server.sock}"
parent_id="${SPIRE_PARENT_ID:?SPIRE_PARENT_ID is required}"

case "$workload" in
  runtime/api|runtime/infra) path="$workload" ;;
  *)
    [[ "$workload" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]] || {
      printf '%s\n' "Invalid agent identity" >&2
      exit 2
    }
    path="agent/$workload"
    ;;
esac

spire-server entry create \
  -socketPath "$spire_socket" \
  -parentID "$parent_id" \
  -spiffeID "spiffe://mymuse.local/$path" \
  -selector "docker:container-id:${container_id}" \
  -x509SVIDTTL 3600
