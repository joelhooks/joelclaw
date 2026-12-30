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

## Temporary Santa guest mode (FaceTime only)

While armed, Santa replaces the normal path for verified FaceTime guests in
`facetime-<10 decimal digits>` rooms, inbound or outbound. Joel's locally trusted
handles, smoke/canary rooms, and all SIP calls keep their existing routes. There is
no SIP Santa arm. A window is not a reservation for a particular family. It defaults
to 30 minutes, can be as short as one minute, and cannot renew or exceed 120 minutes.
Calls keep the mode chosen at admission. `status` or the next eligible admission
prunes expired state. A signed guest claim with an unsupported handle or a malformed
`facetime-` room is refused while armed rather than sent to the normal guest path.
The configured normal allowlist keeps its existing route too.

Install `santa-state.conf` as the `voice-agent.service.d/santa-state.conf` drop-in:

```ini
[Service]
StateDirectory=voice-agent/santa
StateDirectoryMode=0700
```

On restart, systemd provisions `/var/lib/voice-agent/santa` for the service user.
The CLI and job use that exact path, regardless of `HOME`. Nothing is armed by deploy.
Run the CLI as the configured service user, in the deployed code directory:

```sh
uv run --frozen python santa_window.py status
uv run --frozen python santa_window.py arm --minutes 10
uv run --frozen python santa_window.py disarm
```

`arm` and `status` require the local service to be active and verify its user and
private `StateDirectory`. `disarm` also works with the service stopped or a corrupt window file. Each command
reports one JSON object. This is not a count
of LiveKit registrations. The desk inventories dispatch workers before arming:
a worker outside this window could otherwise pick up on the normal recorded path.

All spoken lines are in `santa_script.py`. No LLM, tools, tracker, recording, transcript,
join-back or memory. The Deepgram request opts out of model improvement
(`mip_opt_out=true`); Deepgram still processes caller audio/words and retains usage
metadata. The worker reduces results to turn signals before conversation history or
tracing. The ElevenLabs ShitRat voice already speaks to verified FaceTime guests.
ElevenLabs Pro can retain the fixed reply text and rendered audio, but receives no
caller words. The worker disables LiveKit session recording and room text I/O;
it refuses preexisting room recording and stops if LiveKit signals recording mid-call.
Santa emits content-free refusal/error lines and one duration receipt per opened call,
without SDK room/participant log context. Transport metadata is separate.

After a wish, the next child has 30 seconds to take over. Earlier in the script,
Santa nudges once per question and resets the nudge for each child. Santa caps the
call at 480 seconds from job entry, before the Mini's 600-second cap from dial.
The goodbye measured 4.703 seconds in the shipped FaceTime voice; the worker
reserves that plus three seconds. After playout (or the backstop), the worker deletes
the LiveKit room to stop provider audio. The Mini
bridge does not turn that into a FaceTime hang-up; the goodbye asks the grown-up
to hang up.

**Before a family call:** Recheck the single worker and run about eight synthetic
bridge calls through the intended route in the same armed window. From an authorized
operator environment with the usual LiveKit credentials, read each room without joining:

```sh
uv run --frozen python santa_observer.py "facetime-$ROOM_EPOCH" --worker-host "$EXPECTED_WORKER_HOST"
```

The observer uses the server APIs, not a second media participant. It checks the
reported host, agent state, and `joelclaw.mode=santa`. It watches until the room
ends and fails if it sees another agent. Separately hear the Santa opener,
replies and goodbye. Require the expected worker on every call, opt-out on the request,
one duration receipt per opened call, and no retained call content or side effects.
Audit LiveKit egress, provider account settings and bridge recording separately.
Do not use LiveKit's recording console. A grown-up keeps the kids off-mic until the
Santa-hat opener. If it isn't Santa, hang up without speaking.
