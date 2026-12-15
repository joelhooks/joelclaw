---
name: imsg
displayName: iMessage
description: "iMessage/SMS CLI for listing chats, reading message history, watching for new messages, and sending messages. Triggers on: check messages, read imessage, send text, imsg, message history, sms, who texted me."
version: 1.0.0
author: Joel Hooks
tags: [joelclaw, messaging, imessage, sms, communication]
---

# iMessage

For private addresses, accounts, ports, and host roles, see `.brain/resources/operator-network-context.svx` in the private dark-wizard repo and the `tailnet-topology` skill. Replace angle-bracket placeholders with the configured values before running commands.

Read and send iMessages and SMS from the terminal via the `imsg` CLI.

**Texts from ShitRat's own account carry no sign-off.** No "SR 🐀" or other signature, to Joel, his family or a group: the sender name already says who it is. Write like a person texting. Joel, 2026-12-15: "you dont need to sign Messages". On ShitRat's Mac mini, sends go through the `imessage/mini` bridge; see rat-king-infra `ops/mini/imessage/HANDOFF.md`.

## Setup (retired host)

- **Messages.app signed in as**: the agent Apple ID (see USER.md)
- **Joel's iMessage address**: see USER.md → `imessage`
- Full Disk Access must be granted to the terminal for **read** operations (`chats`, `history`, `watch`)
- Automation permission for Messages.app required for **send**
- `imsg send` returns `"sent"` optimistically — this means AppleScript fired, not delivery confirmed

## Commands

### List chats

```bash
imsg chats --limit 10 --json
```

### Read history

```bash
imsg history --chat-id <id> --limit 20 --attachments --json
```

### Watch for new messages

```bash
imsg watch --chat-id <id> --attachments
```

### Send

```bash
# By email (iMessage)
imsg send --to "user@example.com" --text "hello"

# By phone number (iMessage or SMS)
imsg send --to "+18005551234" --text "hello"

# With file attachment
imsg send --to "user@example.com" --text "see attached" --file /path/to/file.jpg
```

## Delivery Notes

- `"sent"` from CLI = AppleScript successfully handed off to Messages.app
- "Not delivered" in Messages.app = actual delivery failure (auth issue, recipient offline, etc.)
- Full Disk Access missing = read commands fail with `permissionDenied`; send still works via AppleScript
- Messages appear as coming from the agent Apple ID, not from Joel

## Sending to Joel

Joel's iMessage address is in USER.md (`imessage` field). Use it to notify him directly:

```bash
imsg send --to "<joel-imessage>" --text "your message"
```

## Safety

- Read-only by default — use `chats` and `history` before sending
- Always confirm recipient and message text before `imsg send`
- `--json` flag preferred for all read operations (deterministic parsing)

## Install

```bash
brew install steipete/tap/imsg
```

## Credit

CLI by [steipete](https://github.com/steipete/imsg). Adopted per ADR-0067.

## ShitRat's Mac mini: private-API mode on macOS 27

Tested 2026-12-14 on `shitrats-mac-mini` (macOS 27.0 build 26A425, imsg 0.22.0, Messages signed in as the agent Apple ID). Receipts: rat-king-infra `.brain/data/imessage-bridge/design.md`.

- Needs SIP off **and** library validation off (root: `defaults write /Library/Preferences/com.apple.security.libraryvalidation.plist DisableLibraryValidation -bool true`), then a restart. No boot-args. With SIP off but library validation on, `imsg launch` times out after 60 s and the helper never maps into Messages.
- After that, `imsg launch` injects and `imsg status --json` reports `advanced_features: true`, `v2_ready: true`, `bridge_version: 2`. Selectors false on 27: `editMessage`, `editMessageItem`, `deleteChat`, `leaveChat`, `sendMessageReason`, `stickerReplyTo`.
- Worked on a real thread: `imsg read --chat-guid`, `imsg typing --duration 6s`, `imsg tapback --chat --message --kind love`, and `imsg send-rich --chat --reply-to <guid> --text` (a threaded, delivered reply).
- Chat GUIDs on 27 look like `any;-;<handle>`, not `iMessage;-;<handle>`. Read the GUID from `chat.db`; never build it.
- A Messages restart drops the injection; run `imsg launch` again (or `imsg launch --install-agent`).
- **Plain `imsg send` hangs over SSH.** It goes through AppleScript, which waits on a macOS automation (AppleEvents) prompt nobody sees. Approving the prompt late fired the queued send and made a duplicate (mini desk, 2026-12-14). Treat a hung basic send as "may still fire later", never as "not sent". Use the private-API path (`imsg send-rich`, or RPC `send.tracked`), which delivered at once.
- **Read receipts** need Messages > Settings > iMessage > "Send read receipts" on (no per-chat override). On 2026-12-14 it was switched on through System Events UI scripting from SSH, then checked to read back as 1. `imsg read --chat-guid <guid>` then marks the chat read.
- The Rat King bridge on the mini (`imessage/mini`, LaunchAgent `sh.ratking.imessage-mini`) sends only through RPC `send.tracked`, with a GUID derived from the request id, and never through plain `send`. Agents send by mailing it a request, not by running imsg themselves; see rat-king-infra `ops/mini/imessage/HANDOFF.md`.

## central host: imsg via Executor

On central host, do not call `imsg` from a terminal for reads. Use Executor's saved connection, which runs a signed service that holds the Full Disk Access grant.

- Address: `tools.imsg.org.flaggImsg.<tool>`. Discover with `tools.search({ namespace: "imsg", query: "" })`.
- Tools: `imsg_status`, `imsg_chats`, `imsg_group`, `imsg_history`, `imsg_send`. Call `imsg_status` first.
- Service: LaunchAgent `com.joel.imsg-mcp` on `127.0.0.1:4793`, code in `packages/imsg-mcp`, bundle `/Applications/imsg-mcp.app`.
- `imsg_send` needs Joel's explicit approval for recipient and text. An org `require_approval` policy on it is expected in Executor; check the Tools tab. Attachments only from `~/.joelclaw/imsg-outbox` or `/tmp`. A killed send returns "outcome unknown", so check Messages.app before retrying.
- Health: `curl -s http://127.0.0.1:4793/healthz` and `launchctl print gui/501/com.joel.imsg-mcp`. Restart with `launchctl kickstart -k gui/501/com.joel.imsg-mcp`.
- Bearer: `imsg_mcp_bearer_token` in agent-secrets. Never print it.
- Joel-only grants: Full Disk Access for `/Applications/imsg-mcp.app` (re-toggle after any re-sign) and the Automation prompt for Messages.app on first send.

Full receipts: `~/Code/joelhooks/dark-wizard/.brain/projects/imsg-mcp-executor-2026-09.svx`.
