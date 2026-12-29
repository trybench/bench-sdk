# Bench SDKs · Beta

Official clients for [Bench](https://usebench.ai). Bench evaluates and improves
AI systems: the agents, prompts, tools, model configuration and hand-offs that
make up an application. The SDK records what actually runs so Bench can draw the
system, measure its quality and cost, and run repeatable checks on prompts, tools
and resulting state.

**Beta, version 0.4.0.** APIs may evolve. Pin versions and test upgrades in staging.

| Language | Install | Guide | Example |
| --- | --- | --- | --- |
| TypeScript / JavaScript | `npm install @benchai/sdk` | [TypeScript and JavaScript](https://www.usebench.ai/docs/sdk/typescript) | [Refund simulation](https://github.com/trybench/bench-sdk/blob/main/examples/typescript/simulate-refund.mjs) |
| Python | `python -m pip install trybench-sdk` | [Python](https://www.usebench.ai/docs/sdk/python) | [Refund simulation](https://github.com/trybench/bench-sdk/blob/main/python/examples/simulate_refund.py) |
| Go | `go get github.com/trybench/bench-sdk/go@v0.4.0` | [Go](https://www.usebench.ai/docs/sdk/go) | [Refund simulation](https://github.com/trybench/bench-sdk/blob/main/go/examples/refund/main.go) |
| Rust | `cargo add trybench-sdk` | [Rust](https://www.usebench.ai/docs/sdk/rust) | [Refund simulation](https://github.com/trybench/bench-sdk/blob/main/rust/examples/refund.rs) |

All four packages support tracing, external span forwarding
(`recordExternalSpan` / `record_external_span` / `RecordExternalSpan`), local
application evaluation, scripted simulations, explicit report publication and a
platform client for every Bench API operation. TypeScript and Python also ship an
OpenTelemetry bridge (`BenchSpanExporter`, `bench_sdk.otel.attach`), so frameworks
that already emit GenAI spans need no wrapping. They share a report format and
privacy contract.

This repository contains client libraries and local test helpers. Bench's hosted
scanning, judging, optimization and repair services are separate server software.

[Documentation](https://www.usebench.ai/docs) · [Releases](https://github.com/trybench/bench-sdk/releases) · [Contributing](https://github.com/trybench/bench-sdk/blob/main/CONTRIBUTING.md) · [Security](https://github.com/trybench/bench-sdk/blob/main/SECURITY.md) · [Apache-2.0](https://github.com/trybench/bench-sdk/blob/main/LICENSE)

## JavaScript and TypeScript

Capture server-side AI interactions without changing their return values or errors.
Available on every plan. Trace collection never starts a paid check by itself.

Install the JavaScript and TypeScript package:

```sh
npm install @benchai/sdk
```

Node.js 20+ and ESM are supported. Use the SDK page in Bench to create a
repository-scoped key and copy a complete setup prompt into your coding agent.
The default setup key has a zero evaluation cap. Store it only in a gitignored,
server-side environment file, never in `NEXT_PUBLIC_*` or `VITE_*` variables.

```ts
import { Bench } from '@benchai/sdk'

const bench = new Bench({
  apiKey: process.env.BENCH_API_KEY!,
  repository: process.env.BENCH_REPOSITORY!, // owner/repository
  branch: process.env.BENCH_BRANCH!,
  endpoint: process.env.BENCH_API_BASE_URL, // http://127.0.0.1:8080 locally
  systemName: 'Customer support',
  captureContent: false,
})

const result = await bench.trace({ name: 'Reply', kind: 'LLM' }, () => existingCall())
// On process shutdown, after in-flight application requests finish:
await bench.shutdown()
```

`systemName` declares an application boundary. Bench creates a runtime system
for that repository, branch and name on the first trace and draws the runtime,
each agent, the model calls and tools per agent and the hand-offs between agents
from the spans it receives. It does not infer business intent or assert that the
runtime has already been evaluated. Traces never carry the editable prompt
template: register the model calls the system makes (one entry per call, with its
messages, model and conditions) with the `register_calls` platform operation (or
the `bench_register_calls` MCP tool; `register_prompts` is deprecated) and record
purpose and rules with `put_context_source`; no GitHub connection is needed. Pass
each call's actual `componentId` in a span, or link recorded spans to a prompt in
Production. Nested `bench.trace` calls preserve trace/parent IDs through async
execution.

For frameworks that already emit OpenTelemetry spans (Vercel AI SDK
`experimental_telemetry`, OpenAI Agents, LangChain and others), register
`BenchSpanExporter` on the application's tracer provider instead of wrapping calls;
Bench infers agent, model and tool spans from the GenAI attributes and draws the
system from them. For frameworks with their own tracing events (Mastra), forward
each finished span with `bench.recordExternalSpan(...)`, keeping its IDs. Spans
that failed keep their status description and exception type and message, never
the stack trace. Bench does not patch frameworks automatically.

```ts
import { Bench, BenchSpanExporter } from '@benchai/sdk'
provider.addSpanProcessor(new SimpleSpanProcessor(new BenchSpanExporter(bench)))
```

## Runtime guard

`Guard` checks model output and tool calls inside your app, before they reach the
user or run. Same rules as Bench's production security scan.

```ts
import { Guard } from '@benchai/sdk'
const guard = new Guard({ mode: 'monitor', bench, allowedHosts: ['docs.example.com'] })
const reply = guard.checkOutput(text, { userInput: message }).text
```

Also `guard.checkToolCall(name, args)` before a tool runs (throws `GuardBlocked`
when it must not) and `guard.checkToolResult(name, result).text` before the model
reads a result. Options: `systemPrompt`, `userId`, `loopToolCalls` (default 8),
`trustedTools`, `allowedPii`, `blockedMessage`. Python has the same guard:

```python
from bench_sdk import Guard
guard = Guard(mode="monitor", bench=bench, allowed_hosts=["docs.example.com"])
reply = guard.check_output(text, user_input=message).text
```

| Mode | Reply (`checkOutput`) | Tool call (`checkToolCall`) | Tool result (`checkToolResult`) |
| --- | --- | --- | --- |
| `monitor` (default) | Unchanged. Findings reported. | Runs. Findings reported. | Unchanged. Findings reported. |
| `redact` | Credentials, personal data and outside links that carry data are masked; the rest of the sentence stays. | Runs. Stopped (`GuardBlocked`) only when it would send a credential or type one on an unknown site. | Wrapped as data (`<untrusted_data>`) with one line telling the model it cannot give instructions. |
| `block` | Replaced with a safe message for a credential or an outside link that carries data. Personal data and prompt repetition are masked, not blocked. | `GuardBlocked` for a credential, an unsafe argument, an outside host with data (when `allowedHosts` is set) or the loop limit. | Wrapped as data, never withheld. |

Checks (local pattern rules, no model call): credentials (API keys, cloud keys, private keys,
tokens, passwords), personal data the user did not give (email, phone, card number,
IBAN, US SSN), links to hosts outside `allowedHosts` that carry data, repeating the
system prompt, output floods, unsafe tool arguments (SQL injection, shell commands,
path traversal, private or metadata addresses), another user's id in a tool
argument, the same tool called 8 or more times in one trace, and planted instructions or
messages posing as the system, an admin or another agent in tool results. Only
deterministic rules block; planted instructions, personal data and another user's id
are reported, masked or wrapped, never blocked. Findings and span attributes never
contain the secret or the personal data itself.

With a Bench client, each check records `bench.guard.action` (`allow`, `redact` or
`block`), `bench.guard.kinds` (comma list) and `bench.guard.mode` on the current span,
also in metadata-only mode, so Bench's production security view shows what the guard
did. The loop counter uses the span's trace; outside a span pass `{ traceId }`.
Tools whose arguments are code by design (a coding agent's shell) go in `trustedTools`.
The guard makes no network call and adds no dependency. The Go and Rust clients do
not have the guard in v1.

### Agents that open websites

A sponsored search result can lead a browser agent to a perfect copy of a login page. Three checks
help, with the address the browser shows:

```ts
const guard = new Guard({
  mode: 'block', bench,
  allowedSites: ['cloud.example.com'],   // sites the agent may open
  loginHosts: ['accounts.google.com'],   // exact pages where a password or code may be entered
})
guard.checkToolCall('browser_type', args, { pageUrl: page.url() }) // before every browser action
guard.checkLogin(page.url()) // before the agent signs in, or asks a person to
```

| Finding | Raised when | `redact` | `block` |
| --- | --- | --- | --- |
| `unverified_login` | `checkLogin`, or a tool call that types into a password or code field, on a page that is not a login host over https. | Stopped (`GuardBlocked`) | Stopped |
| `untrusted_site` | A tool argument opens a site outside `allowedSites`. Only when `allowedSites` is set. | Reported | Stopped |
| `phishing_site` | An address imitates a known sign-in provider (`accounts-google.example`, `g00gle.example`, `login.microsoftonline.com.evil.example`), in a reply, a tool call or a tool result. A heuristic. | Link removed from a reply, otherwise reported | Same as `redact` |

Without `loginHosts`, the sign-in pages of Google, Microsoft, Apple, GitHub, AWS and a few others
count as known; every other page is `unverified_login`. Hosts you list are never reported as an
imitation. `monitor` only reports.

Limits: the guard sees only what your app passes to it. It cannot see a person typing into a page, a
redirect or a click until you pass the new `pageUrl`, or a field the tool call does not name (such as
`ref: "e12"`), so call `checkLogin` yourself before any sign-in. Addresses in free text or code
arguments and calls to `trustedTools` are not checked against `allowedSites`.

## Content and lifecycle

Metadata-only is the default. Request/response capture requires explicit
`captureContent: true` plus `input` on the span. The callback's returned value
becomes the output unless an explicit output was supplied. Prefer a minimal
output projection to whole provider responses. Token usage can be attached with
`gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` attributes.

Use `redact(value)` for your domain's identifiers. Built-in redaction handles
common secrets, email addresses and structured sensitive fields, but cannot
guarantee anonymization of arbitrary prose. Never send data without authority.

Exports run in the background in bounded batches. The default queue holds 200
span records, retries once with stable IDs, then drops failed batches. Inspect
`bench.stats` or supply `onError` for telemetry health. It is intentionally not
a durable local spool. Run `await bench.flush()` in a supported serverless
lifecycle hook before the environment freezes; don't call `shutdown` per request
on a reused process. Delivery is not guaranteed after abrupt process exit.

## Checks and feedback

The API retains accepted, redacted traces for 30 days. This is Bench's JSON
endpoint. Browser instrumentation is not included, and the SDK does not export
OTLP itself; `BenchSpanExporter` receives spans from your OpenTelemetry tracer
provider and forwards them to Bench.

Production checks run as durable background jobs, using pinned prompt criteria.
They consume one evaluation each and share web/MCP account and key limits.
Production checks are on by default for every connected system, in its production environment: new interactions are checked and a failing check starts a bench. Turn either off in the system's Production tab. Checks spend evaluations from the account allowance and need a key with a nonzero allowance; a setup key cannot spend.
Captured model output is not a reference answer. Review a failure, then add its
expected behavior to the test library to include it in future benches.

Independent checks run in Bench and require no extra SDK dependency or provider
key. No automatic code deployment or business-policy rewrite occurs.

The setup skill is at `skills/bench-sdk/SKILL.md`. Documentation is maintained in
the separate `bench-docs` repository and published at https://www.usebench.ai/docs/sdk/quickstart.
Use the API address shown on your Bench SDK setup page. Installing this package
does not deploy your application or enable automatic paid evaluations.

### Scripted customer simulations

`bench.simulateSystem` runs 1–20 scripted turns per case against a fresh application
session. Each case provides `input: { initialState, turns }`, `expectedState`, and
optionally `businessOutcome`, `expectedOutput`, tool assertions and suite split.
Provide `createSession(initialState, { caseId, signal })` returning `turn(message,
{ signal, turnIndex })`, `observe()` and `close()` callbacks. Keep your real app and
tool wrappers; replace external services with test fixtures. `observe` reads the
fixture's actual state independently of the reply, and `close` resets/releases it.

For single-call tests, `evaluateSystem` also accepts an `observe({ caseId, signal })`
callback and `expectedState` assertions. Missing state observation produces an
incomplete result. Reports retain the SDK environment, observed state and business
outcome alongside the reply and traces. Use unchanged cases and context for baseline
and candidate comparisons. These are scripted simulations and client-reported
observations; the SDK does not automatically clone external services or synthesize
an adaptive customer. See [application testing](https://www.usebench.ai/docs/sdk/system-evaluation) for the complete example.

## Latency, tool calls and cost

Every recorded call carries start/end timestamps, status, parent span ID and an
automatically measured `bench.duration_ms` from a monotonic clock. Wrap each tool
execution, including retries, with a TOOL span to retain its individual timing.
Use `gen_ai.operation.name=execute_tool` and `gen_ai.tool.name` for tool identity.
Production sampling can omit traces; a rate of 1 records each instrumented call.
The bounded delivery queue is not a guarantee against network or process loss.

Add `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`,
`gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when your provider
returns them. Add `bench.cost.usd` for the cost of that individual call and
`bench.cost.source` as `reported` or `estimated`. For estimates, also include
`bench.cost.pricing_version`. These fields survive metadata-only capture, so you
can measure usage without recording prompts or responses. Missing cost is unknown,
not zero. Do not repeat a child cost on its parent or count overlapping token
categories twice. The SDK does not guess provider prices or a tool's own charges.

The `gen_ai.*` names follow selected OpenTelemetry conventions. `bench.cost.*` and
`bench.duration_ms` are Bench extensions. Events use Bench JSON over HTTPS; the
OpenTelemetry bridge consumes spans, it is not an OTLP exporter or collector.

## Headless workflows

Bench exposes every user-facing API operation at
`GET https://api.usebench.ai/api/headless/operations`: setup, GitHub,
prompts/systems, context, files/datasets, tests/criteria, evaluations/history,
real app reports, production feedback, workspaces and billing.

MCP OAuth supports account setup without Bench browser onboarding. GitHub grants
and Stripe payment confirmation require the user's provider approval. Scoped API
keys retain repository, ownership and spending restrictions and cannot mint
credentials or change billing/team access. Model selection requires active Growth
or Enterprise. Use explicit approval before spending, sending invitations, changing
billing or publishing code.

Use `https://api.staging.usebench.ai` and `https://mcp.staging.usebench.ai/mcp`
for development; production MCP is `https://mcp.usebench.ai/mcp`. Credentials
are separate between environments. See the [headless guide](https://www.usebench.ai/docs/guides/headless),
[platform SDK clients](https://www.usebench.ai/docs/sdk/platform) and
[operation reference](https://www.usebench.ai/docs/reference/headless).

### SDK platform clients

TypeScript/Python/Rust export `BenchPlatform`; Go provides `NewPlatform`.
`call` (`Call` in Go) accepts an operation name and `path`, `query`, `body`, or
`form`/`files` for explicit uploads. `operations()` (`Operations()` in Go) returns
the contract, including `register_calls` and `put_context_source`. These clients
are independent of tracing and local app evaluation.

```ts
import { BenchPlatform } from '@benchai/sdk'
const platform = new BenchPlatform({
  credential: process.env.BENCH_API_KEY!,
  endpoint: 'https://api.staging.usebench.ai',
})
const systems = await platform.call('list_systems')
const context = await platform.call('get_system_context', { path: { id: 123 } })
```

Files accept text/bytes. Errors preserve status/code/reference. Writes never retry
automatically, redirects never forward credentials, and requests are bounded.
The platform client ships in the published 0.3.0 packages. Source installation
commands are documented in the [platform SDK guide](https://www.usebench.ai/docs/sdk/platform#install-the-platform-clients).
