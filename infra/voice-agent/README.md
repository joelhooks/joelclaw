# joelclaw Voice Agent

Bidirectional voice conversations with system tool access. ADR-0043 + ADR-0178.

## Source of truth

This runtime now lives in the monorepo:
- `infra/voice-agent/main.py`
- `infra/voice-agent/run.sh`
- `infra/voice-agent/config.default.yaml`

## Config (PII-safe)

Runtime config path (default):
- `~/.config/joelclaw/voice-agent.yaml`

Repo file `config.default.yaml` is safe to commit and contains no caller PII.

Add your allowlist locally:

```yaml
security:
  allowed_callers:
    - "+18176756031"
```

Caller matching is normalized and fail-closed.

## FaceTime trust

LiveKit room admission is the security boundary. The agent checks the bridge's participant SID, but the pinned SDK can only scope audio subscriptions by identity.
A replacement admitted under the same identity can receive audio during the signalling delay before the agent mutes and revokes the grant. Keep LiveKit token-minting credentials restricted to trusted services.

### When FaceTime greets

A valid bridge hint of `speech` opens after session startup. An exact `chime` hint waits for three consecutive seconds of decoded quiet audio from the bridge's microphone, before noise cancellation. RMS above about −48 dBFS or a gap in received frames resets the count. A transcribed word can also open the call after six seconds from the bridge join, or immediately if that quiet stream fails or ends. Steady ringing is not quiet, but a four-second gap between rings can meet the quiet threshold. Without either hint, a transcribed word opens the call. If the gate never opens, the call leaves silently after the configured budget (60 seconds by default, including startup).

The FaceTime opener can play without waiting for LiveKit to call the line silent a second time. The FaceTime session keeps passing caller audio to transcription during the non-interruptible opener; SIP keeps LiveKit's default silence substitution. Transcripts from the opening utterance are drained to prevent a duplicate reply. After that drain, transcripts that arrive before the opener finishes playing are held for the normal, interruptible turn path. Returning audio from the bridge mic can be transcribed as caller speech, so the receiver smoke checks for echo as well as a caller speaking over the opener.

## Run

```bash
cd ~/Code/joelhooks/joelclaw/infra/voice-agent
./run.sh dev
./run.sh start
```

## launchd

`com.joel.voice-agent` executes:
- `/Users/joel/Code/joelhooks/joelclaw/infra/voice-agent/start.sh`

## Secrets required

Leased via `agent-secrets` in `run.sh`:
- `livekit_api_key`, `livekit_api_secret`
- `openrouter_api_key`
- `deepgram_api_key`
- `elevenlabs_api_key`
- `gog_keyring_password`

## Call tracking must never block

`call_tracker.py` posts live-call telemetry to Convex over plain HTTP with a 1 s
timeout, from a background thread. Never use the native `convex.ConvexClient` in the
worker: its mutation blocks while holding the GIL, so an unreachable backend froze the
whole agent process and every answered call went silent (2026-12-11).
`tests/test_call_tracker_freeze.py` guards this.

## Answered guest-call canary

```bash
./canary-guest-call.sh               # prints the plan, places no call
./canary-guest-call.sh --place-call  # dials our own number as a guest call
```

It dials only our own Telnyx number into a `call-outbound-guest-canary-*` room, listens
as a hidden participant, and passes only when the agent's audio track carries speech.
The JSON line names the worker host that took the room and the agent identity
(`agent-<job id>`, greppable in that worker's log). One short call, capped at 120 s.
It never runs on a timer.
