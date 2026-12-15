#!/usr/bin/env bash
set -euo pipefail

agent_id="${1:?usage: issue-agent-join-token.sh <agent-id>}"
spire_socket="${SPIRE_SERVER_SOCKET:-/run/spire/server/server.sock}"
if [[ ! "$agent_id" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ ]]; then
    printf '%s\n' "Invalid agent identity" >&2
    exit 2
fi

spire-server token generate \
  -socketPath "$spire_socket" \
  -spiffeID "spiffe://mymuse.local/node/agent/${agent_id}" \
  -ttl 600
