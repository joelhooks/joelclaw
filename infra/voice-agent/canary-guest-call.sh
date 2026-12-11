#!/bin/bash
# Answered guest-call canary: dial OUR OWN Telnyx number as a guest call and prove the agent speaks.
#
# Usage: canary-guest-call.sh --place-call [--timeout 75]
#   Off by default: without --place-call it prints the plan and exits 2. It takes no number;
#   the destination is always our own line, answered by our own synthetic-canary agent.
#   Costs one short outbound call plus its inbound leg (the room is deleted as soon as the
#   agent is heard, and the call is capped at 120 s).
#
# Prints one JSON line: result, answered, agent_spoke, first_speech_after_s, worker_host
# (which worker took the room) and agent_identity (agent-<job id>, grep it in that worker's log).
# Exit 0 = the agent spoke, 1 = silent or never connected, 2 = setup or plan only.
set -euo pipefail

VOICE_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
cd "$VOICE_DIR"

case " $* " in
  *" --place-call "*) ;;
  *) exec uv run --frozen python canary_guest_call.py "$@" ;;  # plan only: needs no lease
esac

lease() {
  local val
  val="$(secrets lease "$1" --ttl 5m)" || { echo "FATAL: lease failed for $1" >&2; exit 2; }
  case "$val" in
    '{'*|'') echo "FATAL: bad lease for $1" >&2; exit 2;;
  esac
  printf '%s' "$val"
}

export LIVEKIT_URL="$(lease livekit_url)"
export LIVEKIT_API_KEY="$(lease livekit_api_key)"
export LIVEKIT_API_SECRET="$(lease livekit_api_secret)"
export TELNYX_PHONE_NUMBER="$(lease telnyx_phone_number)"

exec uv run --frozen python canary_guest_call.py "$@"
