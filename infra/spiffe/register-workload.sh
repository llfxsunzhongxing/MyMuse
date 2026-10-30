#!/usr/bin/env bash
set -euo pipefail

# Register one workload for a containerized MyMuse service or guest-side Agent.
# The production image or Linux host must mount the SPIRE Workload API socket and
# provide the resulting certificate paths through SERVICE_TLS_*.
agent_id="${1:?usage: register-workload.sh <agent-id>}"
container_id="${2:?usage: register-workload.sh <agent-id> <container-id>}"
spire_socket="${SPIRE_SERVER_SOCKET:-/run/spire/server/server.sock}"
parent_id="${SPIRE_PARENT_ID:?SPIRE_PARENT_ID is required}"

spire-server entry create \
  -socketPath "$spire_socket" \
  -parentID "$parent_id" \
  -spiffeID "spiffe://mymuse.local/agent/${agent_id}" \
  -selector "docker:container-id:${container_id}" \
  -x509SVIDTTL 3600
