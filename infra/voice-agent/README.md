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

The FaceTime opener can play without waiting for LiveKit to call the line silent a second time. The FaceTime session keeps passing caller audio to transcription from the start of the non-interruptible opener. Only FaceTime skips LiveKit's first-playout AEC warmup mute and non-interruptible speech mute; SIP keeps the SDK defaults. Transcripts from the opening utterance are drained to prevent a duplicate reply. After that drain, transcripts that arrive before the opener finishes playing are held for the normal, interruptible turn path. Returning audio from the bridge mic can be transcribed as caller speech. The receiver smoke checks for echo and for caller speech over both the start and tail of the opener.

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

It dials only our own Telnyx number into a `call-outbound-guest-canary-*` room and listens
as a hidden participant. After the exact canary opener, the own-number answering leg says one
fixed reply. The observer reports `first_audio_result` and waits up to 20 s for that reply's
final transcription on the SIP caller's audio track. Both sides accept the exact words across
consecutive finals, so a recognizer pause does not fail the check. No match means the canary
fails, even if the opener was audible. A match sets `caller_turn_heard`; the observer gives
the turn a short time to commit, then deletes the room. The call is capped at 120 s.

The JSON names the room, worker host and agent identity (`agent-<job id>`). On a timeout,
use `outbound_action_log_regex` to find the decision for that room in the outbound job's log.
`action=voicemail` or `action=hangup` means the guest opener was never selected;
`action=opener` means it was selected and the handshake did not finish.

The deploy executor also verifies exactly one `Guest transcript outcome` line in that log:
`outcome=saved` with `caller_turns` at least one, no skip or error, and exactly one file with
matching room metadata. The observer does not read the worker's journal or transcripts.

## Temporary Santa guest mode

Nothing is armed by deployment. In the worker's environment, as the service user:

```sh
uv run --frozen python santa_window.py status
uv run --frozen python santa_window.py arm facetime          # 30 minutes by default
uv run --frozen python santa_window.py arm sip --minutes 30  # hidden prompt, not a shell arg
uv run --frozen python santa_window.py disarm facetime
uv run --frozen python santa_window.py disarm sip
```

FaceTime admits verified inbound guest calls during the window; it is not a reservation
for a particular family. SIP admits one non-allowlisted inbound caller matching the
number entered at the prompt. Caller ID is not authentication: Santa can only talk.
Neither branch changes outbound calls or private authorization. Maximum arm time is
120 minutes. Calls stay in their admission mode and still have the 10-minute guest
cap. `status` or the next eligible admission prunes expired state and logs expiration;
there is no timer process and no auto-renew. The SIP number is stored only in the
service user's private state file, and removed on consume, disarm or expiry pruning.
`arm` and `status` report the host and require its `voice-agent.service` to be active.
This is a local check, not a count of LiveKit registrations. `disarm` can run with the
service stopped. The desk must verify one dispatch worker before arming: a different
worker can otherwise pick up on the normal recorded guest path.

Read every spoken line in `santa_script.py`. This path has no model, tools, or memory.
It never repeats names or wishes or claims to have written them down. A quiet handoff
after a wish gets one goodbye; the call ends after it plays. It uses Deepgram
with `mip_opt_out=true`; the loopback WebSocket test observes that flag and actual PCM
on the wire. Deepgram still processes caller audio and words and retains usage metadata.
The worker reduces returned words to turn signals before SDK history and tracing.
ElevenLabs Pro can retain the fixed reply text and rendered audio. It never receives
caller speech, a transcript, or any text derived from caller words. LiveKit session
recording and room text I/O are disabled; the worker starts no tracker or transcript
save. On exit it writes a duration-only receipt: `Santa call happened duration_minutes=…`.
Transport metadata is separate from this receipt.

**Before a family call:** The desk rechecks the fleet worker inventory immediately
before arming. During the window, run about eight synthetic inbound calls on the
intended route. For each, require the expected `joelclaw.worker_host` on the LiveKit
agent participant and the Santa opener. For SIP, each synthetic call needs a separate
explicit one-use arm. If any call goes to another host or the normal path, don't proceed.
Also confirm two replies, the opt-out request, one duration receipt per opened call,
and no transcript, audio recording, call tracker, join-back or memory write.
Check LiveKit/egress, SIP recording, and the FaceTime bridge separately; `record=False`
and checking that the room is not already recording do not control those systems.
Do not run in LiveKit's recording console. A grown-up should keep the kids off-mic
until they hear the Santa-hat opener. If it isn't Santa, hang up without speaking.
