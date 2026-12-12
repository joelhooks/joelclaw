import { Args, Command, Options } from "@effect/cli"
import { Console, Effect } from "effect"
import { respondError } from "../response"

/**
 * `joelclaw email` — retired.
 *
 * Front reads and actions (find, read, send, snooze, archive) moved to the
 * front-desk MCP. The command and its subcommand names stay registered, and
 * still accept their old flags, so existing callers get a clear EMAIL_RETIRED
 * answer and a non-zero exit instead of "unknown command".
 */

export const EMAIL_RETIRED_CODE = "EMAIL_RETIRED"

export const EMAIL_SUBCOMMANDS = [
  "inboxes",
  "inbox",
  "read",
  "archive",
  "archive-ids",
  "archive-bulk",
] as const

const FRONT_DESK_NEXT_ACTION = {
  command: "front-desk MCP",
  description: "Find, read, send, snooze and archive Front conversations (dry-run first)",
} as const

export function emailRetiredResponse(subcommand?: string): string {
  const command = subcommand ? `email ${subcommand}` : "email"
  const envelope = JSON.parse(respondError(
    command,
    `joelclaw ${command} is retired. Front reads and actions (find, read, send, snooze, archive) moved to the front-desk MCP.`,
    EMAIL_RETIRED_CODE,
    "Use the front-desk MCP for Front work; dry-run sends and archives first.",
  )) as Record<string, unknown>
  // The front-desk MCP is not a joelclaw subcommand; respondError would prefix
  // it with "joelclaw", so the pointer goes in after the envelope is built.
  envelope.next_actions = [FRONT_DESK_NEXT_ACTION]
  return JSON.stringify(envelope, null, 2)
}

const retired = (subcommand?: string) =>
  Effect.gen(function* () {
    process.exitCode = 1
    yield* Console.log(emailRetiredResponse(subcommand))
  })

// Old flags stay declared (all optional) so callers reach the retirement
// message instead of a flag-parse error.
const inboxesCmd = Command.make("inboxes", {}, () => retired("inboxes"))

const inboxCmd = Command.make(
  "inbox",
  {
    limit: Options.integer("limit").pipe(Options.withAlias("n"), Options.optional),
    query: Options.text("query").pipe(Options.withAlias("q"), Options.optional),
    from: Options.text("from").pipe(Options.optional),
    before: Options.text("before").pipe(Options.optional),
    after: Options.text("after").pipe(Options.optional),
    pageToken: Options.text("page-token").pipe(Options.optional),
  },
  () => retired("inbox"),
)

const readCmd = Command.make(
  "read",
  {
    conversationId: Options.text("id").pipe(Options.withAlias("i"), Options.optional),
    refresh: Options.boolean("refresh").pipe(Options.withDefault(false)),
    cacheTtlMinutes: Options.integer("cache-ttl-minutes").pipe(Options.optional),
  },
  () => retired("read"),
)

const archiveCmd = Command.make(
  "archive",
  {
    conversationIdArg: Args.text({ name: "conversation-id" }).pipe(Args.optional),
    conversationId: Options.text("id").pipe(Options.withAlias("i"), Options.optional),
  },
  () => retired("archive"),
)

const archiveIdsCmd = Command.make(
  "archive-ids",
  { ids: Options.text("ids").pipe(Options.optional) },
  () => retired("archive-ids"),
)

const archiveBulkCmd = Command.make(
  "archive-bulk",
  {
    query: Options.text("query").pipe(Options.withAlias("q"), Options.optional),
    confirm: Options.boolean("confirm").pipe(Options.withDefault(false)),
    limit: Options.integer("limit").pipe(Options.optional),
  },
  () => retired("archive-bulk"),
)

export const emailCmd = Command.make("email", {}, () => retired()).pipe(
  Command.withSubcommands([inboxesCmd, inboxCmd, readCmd, archiveCmd, archiveIdsCmd, archiveBulkCmd]),
)
