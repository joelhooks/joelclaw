---
name: email-triage
displayName: Email Triage
description: "Triage Joel's email inboxes in Front through the front-desk MCP. Scan, categorize, archive noise, surface actionable items, and draft replies. Use when: 'check my email', 'scan inbox', 'triage email', 'what needs a reply', 'clean up inbox', 'archive junk', 'email summary', 'anything important in email', or any request involving email inbox review or cleanup."
version: 3.0.0
author: Joel Hooks
tags: [joelclaw, email, triage, inbox, front]
disable-model-invocation: true
---

# Email Triage

Scan Joel's email inboxes (Front), triage conversations by importance, archive noise, and surface items needing attention. All Front operations go through the front-desk MCP.

## Canonical Email Interface

- **Front is canonical** for all email triage in joelclaw.
- **Never use `gog gmail` for triage** — `bricks@aihero.dev`, VIP threads, and all inboxes are in Front.
- Use `gog` for Google Workspace operations (Calendar, Drive, Docs, etc.), not email triage.

## Front Search API Reference

The search endpoint is `GET /conversations/search/{url_encoded_query}`.
Results sorted by last activity date (not configurable).

### Valid `is:` statuses
`open`, `archived`, `assigned`, `unassigned`, `snoozed`, `trashed`, `unreplied`, `waiting`, `resolved`

**There is NO `is:unread`.** Use `is:unreplied` for conversations where the last message was inbound.

Status conflicts (cannot combine):
- `archived` ↔ `open` ↔ `trashed` ↔ `snoozed` (mutually exclusive)
- `assigned` ↔ `unassigned` (mutually exclusive)

### Date filters — UNIX TIMESTAMPS ONLY
- `before:<unix_seconds>` — messages/comments created before this timestamp
- `after:<unix_seconds>` — messages/comments created after this timestamp
- `during:<unix_seconds>` — messages/comments on same day as timestamp

**Front does NOT accept `before:YYYY-MM-DD`** — always convert to unix seconds.
Convert `YYYY-MM-DD` dates yourself before building a query.

### Recipient filters
- `from:<handle>` — sender (email, social handle)
- `to:<handle>` — recipient (includes to/cc/bcc)
- `cc:<handle>`, `bcc:<handle>` — specific fields
- `recipient:<handle>` — any role (from, to, cc, bcc)
- Multiple same-type filters use **OR** logic: `from:a@x.com from:b@x.com` → either
- Different filter types use **AND** logic: `from:a@x.com to:b@x.com` → both

### Entity filters (use IDs, not names)
- `inbox:<inbox_id>` — e.g. `inbox:inb_41w25`
- `tag:<tag_id>` — e.g. `tag:tag_13o8r1`
- `assignee:<teammate_id>` — e.g. `assignee:tea_hjx3`
- `participant:<teammate_id>`, `author:<teammate_id>`, `mention:<teammate_id>`, `commenter:<teammate_id>`
- `contact:<contact_id>`, `link:<link_id>`
- `custom_field:"<name>=<value>"`

### Free text
Bare words search subject + body. Phrases in quotes: `"exact phrase"`.

### No negation
Front search has **no negation** — no `-from:`, no `NOT`, no exclusion operators.

### Max 15 filters per query.

## Tool path: front-desk MCP

`joelclaw email` is retired; every subcommand now exits with `EMAIL_RETIRED`. Front triage goes through the **front-desk MCP**: find, read, send, snooze and archive conversations there. Dry-run every send and archive first, check the preview, then execute.

Use the Front search syntax above when finding conversations. A conversation read returns its subject, status, sender, tags and messages (sender, date, inbound flag, body, attachments).

## Triage Workflow

### 1. Load inbox state

Find open conversations through the front-desk MCP (`is:open`, about 50 at a time). Each conversation has an id, subject, sender, date, status and tags.

Useful follow-up queries:
```text
is:open is:unreplied                   # awaiting reply
is:open before:<unix_seconds>          # old stuff to clean
is:open from:notifications@github.com  # CI noise check
```

### 2. Categorize using inference

Read each conversation and **decide** its category based on sender, subject, and context. Do NOT use hardcoded domain lists. Use judgment:

- **Reply needed** — Real people expecting a response. Colleagues, collaborators, friends, business contacts with personal messages. Look for reply threads (`Re:`), questions, invitations to specific meetings, requests.
- **Read later** — Interesting content worth saving. Newsletters Joel subscribes to intentionally (The Information, Astral Codex Ten, Lenny's Newsletter), industry news, technical deep-dives.
- **Actionable** — Requires action but not a reply. Bills, security alerts, expiring trials, tax documents, delivery updates for real orders, calendar invites needing RSVP.
- **Archive** — No value. Marketing spam, promotional offers, cold outreach, duplicate notifications, resolved alerts, automated reports nobody reads, vendor upsells.

### 3. Present triage summary

Organize findings for Joel. Lead with what matters:

```
## 🔴 Reply needed (N)
- **Name** — Subject (why it needs a reply)

## ⚡ Actionable (N)
- **Sender** — Subject (what action)

## 📖 Read later (N)
- **Source** — Subject

## 🗑️ Archive candidates (N)
- Count by type (e.g., "14 marketing, 8 CI failures, 5 duplicate notifications")
```

### 4. Execute decisions

**Fastest path for noise:** scan a page, collect the noise conversation IDs, and archive them through the front-desk MCP. Dry-run first.

**For sender-based cleanup:** find with a `from:` filter (for example `is:open from:notifications@github.com`), check the dry-run count and sample, then archive.

**Rate limiting:** Front allows ~50 req/s. Very large archive batches (>200) can hit 429s; work in pages.

**Read before deciding:** read the conversation through the front-desk MCP.

## Key Context

- Joel has 8 Front inboxes across joel@egghead.io, joelhooks@gmail.com, joel@skillrecordings.com, joel@badass.dev, joel.hooks@vercel.com, LinkedIn, DMs, and Inngest
- Joel's teammate ID: `tea_hjx3`
- The front-desk MCP owns Front auth; never lease or handle the Front token yourself
- Draft-then-approve for replies — never send directly
- Front search results are eventually consistent — recently archived items may still appear in search for a few minutes
- Pagination: Front search results include a next-page token when more results exist
- `[aih]` subject prefix indicates AI Hero project threads via `bricks@aihero.dev` Google Group. Key participants: Alex Hillman (`alex@indyhall.org`), Matt Pocock (`mattpocockvoice@gmail.com`), Amy Hoy (`team@stackingthebricks.com`). Treat as VIP: always surface, never archive.

## Signals for "Reply Needed"

These are heuristics, not rules. Use judgment for each:

- `Re:` prefix + real person sender (not a bot/noreply)
- `[aih]` prefix — AI Hero collaboration via `bricks@aihero.dev` (Alex Hillman, Matt Pocock, Amy Hoy). VIP: always surface, never archive.
- Direct questions in subject line
- Meeting invitations from known contacts
- Threads where Joel was the last sender and someone replied
- Slack notification summaries (may indicate missed conversations worth checking)

## Signals for "Archive"

- `noreply@`, `no-reply@`, `notifications@` senders with no actionable content
- Marketing subject patterns: "LAST chance", "% off", "deal", "unlock", "limited time"
- Duplicate conversations (same subject from same sender — archive all but most recent)
- Resolved monitoring alerts (`RESOLVED` in subject)
- CI failure notifications older than 24h (stale — either fixed or won't be)
- Cold outreach from unknown senders with sales language

## Common Noise Senders (bulk-archive candidates)

These are historically high-volume, low-signal senders. Find them with a `from:` filter and archive in bulk:
```
notifications@github.com        — CI failures, dependabot, PR notifications
alerts@alerts.betterstack.com   — resolved uptime alerts
no-reply@is.email.nextdoor.com  — neighborhood spam
```
Always dry-run first to verify the query matches what you expect.
