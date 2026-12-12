#!/usr/bin/env bun

import { Command, Options } from "@effect/cli";
import { BunContext, BunRuntime } from "@effect/platform-bun";
import { GATEWAY_ALLOWED_MODELS as ALLOWED_MODELS } from "@joelclaw/inference-router";
import { Console, Effect } from "effect";
import { agentCmd } from "./commands/agent";
import { approvalsCmd } from "./commands/approvals";
import { briefingCmd } from "./commands/briefing";
import { callCmd } from "./commands/call";
import { capabilitiesCmd } from "./commands/capabilities";
import { contentCmd } from "./commands/content";
import { deployCmd } from "./commands/deploy";
import { discoverCmd } from "./commands/discover";
import { docsCmd } from "./commands/docs";
import { emailCmd } from "./commands/email";
import { eventCmd } from "./commands/event";
import { eventsCmd } from "./commands/events";
import { fleetCmd } from "./commands/fleet";
import { gatewayCmd } from "./commands/gateway";
import { healCmd } from "./commands/heal";
import { inngestCmd } from "./commands/inngest";
import { jobsCmd } from "./commands/jobs";
import { knowledgeCmd } from "./commands/knowledge";
import { logsCmd } from "./commands/logs";
import { loopCmd } from "./commands/loop";
import { mailCmd } from "./commands/mail";
import { memoryCmd } from "./commands/memory";
import { messagesCmd } from "./commands/messages";
import { nasCmd } from "./commands/nas";
import { noteCmd } from "./commands/note";
import { notifyCmd } from "./commands/notify";
import { o11yCmd } from "./commands/o11y";
import { observationsCmd } from "./commands/observations";
import { observerCmd } from "./commands/observer";
import { otelCmd } from "./commands/otel";
import { pdsCmd } from "./commands/pds";
import { queueCmd } from "./commands/queue";
import { recallCmd } from "./commands/recall";
import { recallCompareCmd } from "./commands/recall-compare";
import { recoverCmd } from "./commands/recover";
import { refresh } from "./commands/refresh";
import { restateCmd } from "./commands/restate";
import { retroCmd } from "./commands/retro";
import { reviewCmd } from "./commands/review";
import { runCmd, runsCmd } from "./commands/runs";
import { satelliteCmd } from "./commands/satellite";
import { schemaCmd } from "./commands/schema";
import { search } from "./commands/search";
import { secretsCmd } from "./commands/secrets";
import { sendCmd } from "./commands/send";
import { sessionCmd, sessionsCmd } from "./commands/sessions";
import { skillsCmd } from "./commands/skills";
import { sleepCmd, wakeCmd } from "./commands/sleep";
import { functionsCmd, statusCmd } from "./commands/status";
import { subscribeCmd } from "./commands/subscribe";
import { summaryCmd } from "./commands/summary";
import { tuiCmd } from "./commands/tui";
import { usageCmd } from "./commands/usage";
import { vaultCmd } from "./commands/vault";
import { videoCmd } from "./commands/video";
import { watchCmd } from "./commands/watch";
import { webhookCmd } from "./commands/webhook";
import { workloadCmd } from "./commands/workload";
import { Inngest } from "./inngest";
import { respond } from "./response";

// ── Root ─────────────────────────────────────────────────────────────

const modelsList = Options.boolean("list").pipe(
  Options.withDefault(false),
  Options.withDescription("List allowed gateway model IDs"),
);

const modelsPlain = Options.boolean("plain").pipe(
  Options.withDefault(false),
  Options.withDescription("Emit newline-delimited model IDs for shell scripts"),
);

const modelsCmd = Command.make(
  "models",
  { list: modelsList, plain: modelsPlain },
  ({ list, plain }) =>
    Effect.gen(function* () {
      const shouldList = list || plain;
      const models = [...ALLOWED_MODELS];

      if (!shouldList) {
        yield* Console.log(
          respond(
            "models",
            { description: "Use --list to show allowed gateway model IDs" },
            [
              {
                command: "joelclaw models --list",
                description: "List allowed gateway model IDs",
              },
              {
                command: "joelclaw models --list --plain",
                description: "Emit newline-delimited model IDs for scripts",
              },
            ],
            true,
          ),
        );
        return;
      }

      if (plain) {
        yield* Console.log(models.join("\n"));
        return;
      }

      yield* Console.log(
        respond(
          "models --list",
          { count: models.length, models },
          [
            {
              command: "joelclaw models --list --plain",
              description: "Emit newline-delimited model IDs for scripts",
            },
          ],
          true,
        ),
      );
    }),
).pipe(
  Command.withDescription("List allowed gateway model IDs from gateway config"),
);

const root = Command.make("joelclaw", {}, () =>
  Effect.gen(function* () {
    const inngestClient = yield* Inngest;

    const checks = yield* inngestClient.health();
    const fns = yield* inngestClient.functions();
    const recent = yield* inngestClient.runs({ count: 5 });

    yield* Console.log(
      respond(
        "",
        {
          description:
            "joelclaw — Inngest CLI for agents (HATEOAS JSON, Effect)",
          health: checks,
          functions: fns.map((f) => ({
            name: f.name,
            triggers: f.triggers.map((t) => t.value),
          })),
          recent_runs: recent.map((r: any) => ({
            id: r.id,
            function: r.functionName,
            status: r.status,
            started: r.startedAt,
          })),
          commands: {
            briefing: "joelclaw briefing --repo <path> [--budget N] [--format json|text]",
            content: "joelclaw content {seed|verify|prune [--apply]}",
            send: "joelclaw send <event> [-d JSON]",
            runs: "joelclaw runs [--count N] [--status S] [--hours H]",
            run: "joelclaw run <run-id> [--cancel] [--wait-ms 3000]",
            event: "joelclaw event <event-id>",
            events: "joelclaw events [--prefix P] [--hours H] [--count N]",
            functions: "joelclaw functions",
            status: "joelclaw status [--agent-dispatch-canary]",
            summary: "joelclaw summary [--hours N] [--format json|text]",
            capabilities: "joelclaw capabilities",
            recover: "joelclaw recover <error-code> [--phase fix] [--execute]",
            deploy:
              "joelclaw deploy worker [--restart] [--execute] [--wait-ms 1500] [--force]",
            heal: "joelclaw heal {list|run}",
            logs: "joelclaw logs [worker|errors|server|analyze] [-n lines] [--grep text]",
            loop: "joelclaw loop {start|status|list|cancel|restart|nuke}",
            watch: "joelclaw watch [LOOP_ID] [-i 15]",
            discover: "joelclaw discover <url> [-c context]",
            note: "joelclaw note <text> [--source source] [--tags a,b,c]",
            gateway:
              "joelclaw gateway {doctor [--live]|status|events|push|drain|test|restart|stream|diagnose|review|known-issues|mute|unmute}",
            notify:
              "joelclaw notify send <message> [--kind memory|alert|digest|ask|receipt] [--priority <deprecated>] [--context <json>]",
            secrets: "joelclaw secrets {status|lease|revoke|audit|env}",
            sleep:
              "joelclaw sleep [--for <duration>] [--reason <reason>] | joelclaw sleep status",
            wake: "joelclaw wake",
            tui: "joelclaw tui [--url ws://127.0.0.1:3018] [--observe]",
            review: "joelclaw review {list|approve|reject|approve-all|expire}",
            approvals:
              "joelclaw approvals {list|approve|deny|categories|history|reset}",
            call: "joelclaw call <message> [--to <phone>]",
            recall:
              "joelclaw recall <query> [--project P --workstream W] [--limit N] | joelclaw recall --request-file -",
            memory:
              "joelclaw memory {write <text> [--category ops|rules|arch|projects|prefs|people|memory] [--tags a,b]|search <query>|recent}",
            retro: "joelclaw retro <brief-path> [--session-id <id>] [--repo <path>]",
            search:
              "joelclaw search <query> [-c collection] [-n limit] [-f filter] [--semantic]",
            satellite:
              "joelclaw satellite {health|repair-request} [--notify] [--central-ssh <ssh-target>]",
            observations: "joelclaw observations index [--rebuild]",
            observer:
              "joelclaw observer {status|resolve [target]|cycle [--execute] [--no-rotate]}",
            sessions:
              "joelclaw sessions search <query> [--raw] [--source typesense|local|ssh|both] [--extract] [--machine host] [--ssh-target <ssh-target>]",
            session:
              "joelclaw session search <query> (alias for sessions)",
            docs: "joelclaw docs {add|search|context|list|show|status|enrich|reindex}",
            vault: "joelclaw vault {read|search|ls|tree|adr}",
            skills: "joelclaw skills audit [--deep]",
            email: "joelclaw email (retired: Front work moved to the front-desk MCP)",
            mail: "joelclaw mail {status|register|send|inbox|read|reserve|release|locks|search}",
            messages:
              "joelclaw messages {audit --since 24h [--channel <channel>] [--category <category>] [--direction <direction>] [--limit <limit>]|trace <message-id-or-flow-id>}",
            models: "joelclaw models --list [--plain]",
            queue: "joelclaw queue {emit|depth|list|inspect}",
            workload:
              "joelclaw workload plan <intent> [--kind <kind>] [--shape <shape>] [--autonomy <autonomy>] [--proof <proof>]",
            jobs: "joelclaw jobs status [--hours N] [--count N]",
            nas: "joelclaw nas {status|runs|review}",
            restate: "joelclaw restate {status|deployments|smoke}",
            pds: "joelclaw pds {health|describe|collections|records|write|delete|session}",
            otel: "joelclaw otel {list|search|stats|emit}",
            o11y: "joelclaw o11y {session|system}",
            usage: "joelclaw usage [--hours 24] [--component <c>] [--model <m>] [--machine <id>] [--limit 500] [--json]",
            video: "joelclaw video trace <resourceId|slug> [--hours N] [--limit N]",
            subscribe: "joelclaw subscribe {list|add|remove|check|summary}",
            webhook: "joelclaw webhook {subscribe|unsubscribe|list|stream}",
            knowledge: "joelclaw knowledge {sync|search|note|clear-failed}",
            inngest:
              "joelclaw inngest {status|workers|register|restart-worker|reconcile|memory-e2e|memory-weekly|memory-gate|memory-schema-reconcile|memory-health}",
            schema: "joelclaw schema",
            refresh: "joelclaw refresh",
          },
        },
        [
          {
            command: "joelclaw status [--agent-dispatch-canary]",
            description: "Health check all components, optionally including the deterministic agent-dispatch timeout canary",
          },
          {
            command: "joelclaw jobs status",
            description:
              "Unified runtime workload snapshot across queue, Restate, Dkron, and Inngest",
          },
          {
            command: "joelclaw observer resolve observer",
            description:
              "Resolve the canonical Observer target before scheduling or waking it",
          },
          {
            command:
              'joelclaw workload plan "groom ADR-0217 truth and docs" --kind repo.docs',
            description:
              "Plan repo/coding work with the ADR-0217 workload schema",
          },
          {
            command: "joelclaw capabilities",
            description: "Discover goal-oriented command flows",
          },
          {
            command: "joelclaw recover list",
            description: "List deterministic recovery runbooks",
          },
          {
            command: "joelclaw deploy worker",
            description: "Preview worker deploy sync (dry-run)",
          },
          {
            command: "joelclaw heal list",
            description: "List deterministic heal runbooks",
          },
          {
            command: "joelclaw loop status",
            description: "Active loop status (Redis)",
          },
          { command: "joelclaw runs", description: "List recent runs" },
          {
            command: "joelclaw secrets status",
            description: "Check secrets backend capability health",
          },
          {
            command:
              'joelclaw notify send "System check complete" --kind receipt',
            description: "Send canonical gateway notification",
          },
          {
            command: "joelclaw schema",
            description: "Event types and payloads",
          },
          {
            command: "joelclaw skills audit",
            description: "Run on-demand skill garden audit",
          },
        ],
        Object.values(checks).every((c) => c.ok),
      ),
    );
  }),
).pipe(
  Command.withSubcommands([
    agentCmd,
    contentCmd,
    briefingCmd,
    discoverCmd,
    noteCmd,
    sendCmd,
    runsCmd,
    runCmd,
    eventCmd,
    eventsCmd,
    functionsCmd,
    statusCmd,
    summaryCmd,
    capabilitiesCmd,
    recoverCmd,
    deployCmd,
    healCmd,
    logsCmd,
    secretsCmd,
    notifyCmd,
    schemaCmd,
    loopCmd,
    watchCmd,
    refresh,
    gatewayCmd,
    sleepCmd,
    wakeCmd,
    tuiCmd,
    reviewCmd,
    approvalsCmd,
    recallCmd,
    recallCompareCmd,
    memoryCmd,
    retroCmd,
    vaultCmd,
    skillsCmd,
    docsCmd,
    emailCmd,
    mailCmd,
    messagesCmd,
    callCmd,
    search,
    satelliteCmd,
    fleetCmd,
    sessionsCmd,
    sessionCmd,
    modelsCmd,
    queueCmd,
    workloadCmd,
    jobsCmd,
    nasCmd,
    restateCmd,
    pdsCmd,
    otelCmd,
    o11yCmd,
    observationsCmd,
    observerCmd,
    usageCmd,
    videoCmd,
    inngestCmd,
    subscribeCmd,
    webhookCmd,
    knowledgeCmd,
  ]),
);

const cli = Command.run(root, {
  name: "joelclaw",
  version: "0.2.0",
});

// Backward-compatibility no-op flags: --json/--toon.
// CLI now always emits JSON envelopes; these are ignored to avoid breaking older callers.
const argv = process.argv.filter((a) => a !== "--toon" && a !== "--json");

cli(argv).pipe(
  Effect.provide(Inngest.Default),
  Effect.provide(BunContext.layer),
  BunRuntime.runMain,
);
