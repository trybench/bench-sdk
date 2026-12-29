# Bench Python SDK · Beta

**Beta, version 0.4.0.** Pin versions and test upgrades in staging.

Bench evaluates and improves AI systems: agents, prompts, tools, model
configuration and hand-offs. This SDK traces Python applications, agents and tools
without changing their behavior, so Bench can draw the system from what runs.
Python 3.10+. No third-party runtime dependencies. Apache-2.0.

Install with `python -m pip install trybench-sdk`. The Python import is `bench_sdk`.

```python
import os
from bench_sdk import Bench

bench = Bench(
    api_key=os.environ["BENCH_API_KEY"],
    repository="your-team/your-app",
    branch="main",
    environment="staging",
    system_name="Support agent",
    endpoint=os.environ.get("BENCH_API_BASE_URL", "https://api.usebench.ai"),
)

try:
    with bench.trace("support-request", kind="AGENT") as span:
        # Call your existing application here.
        result = handle_request()
        span.set_output(result)
finally:
    # Deliver success and failure events after this application's work finishes.
    bench.shutdown()
```

Use the same `with bench.trace(...)` around `await agent.ainvoke(...)` in an
async application, then `await bench.aflush()`. Context is preserved across
await points and inherited by nested tasks. Wrap tools in nested spans with
`kind="TOOL"`. Separate requests started outside a parent get separate trace IDs.

Works with explicit wrappers around Deep Agents, LangGraph, LangChain, model
clients and custom Python code. Frameworks that emit OpenTelemetry GenAI spans need
no wrapping; see the OpenTelemetry bridge below. The SDK does not patch framework
internals or consume a streaming result; keep the span open while reading the stream.

Inputs, outputs and custom attributes are omitted by default. With permission,
set `capture_content=True`, pass `input=...` and call `span.set_output(...)`.
Built-in matching removes common secrets, emails, supported phone numbers, IPv4
addresses, card patterns and sensitive structured fields before transmission.
Add a `redact(value)` callback for application-specific data. These rules do not
recognize every personal detail in free text.

Set `component_id` to a real prompt component from Bench to link the event to
its criteria. Register the model calls the system makes with the `register_calls`
platform operation (no GitHub connection needed); it returns one component ID per call.
Use operational attributes such as `gen_ai.usage.input_tokens` and
`gen_ai.usage.output_tokens` for usage counts. Never invent component IDs.

The queue defaults to 200 spans. Flush explicitly at request or process lifecycle
boundaries. Transient delivery failures retry once with unchanged IDs, then drop
the batch. `bench.stats` reports queued and dropped spans. `on_error(message)`
receives a fixed message, without content or keys. A telemetry failure does not
replace an application exception. This is a bounded queue, not durable storage.

## Runtime guard

`Guard` checks model output and tool calls inside your app, before they reach the
user or run. Same rules as Bench's production security scan.

```python
from bench_sdk import Guard
guard = Guard(mode="monitor", bench=bench, allowed_hosts=["docs.example.com"])
reply = guard.check_output(text, user_input=message).text
```

Also `guard.check_tool_call(name, args)` before a tool runs (raises `GuardBlocked`
when it must not) and `guard.check_tool_result(name, result).text` before the model
reads a result. Options: `system_prompt`, `user_id`, `loop_tool_calls` (default 8),
`trusted_tools`, `allowed_pii`, `blocked_message`. Create one guard per request
when you pass `user_id`; checks are thread-safe.

| Mode | Reply (`check_output`) | Tool call (`check_tool_call`) | Tool result (`check_tool_result`) |
| --- | --- | --- | --- |
| `monitor` (default) | Unchanged. Findings reported. | Runs. Findings reported. | Unchanged. Findings reported. |
| `redact` | Credentials, personal data and outside links that carry data are masked; the rest of the sentence stays. | Runs. Stopped (`GuardBlocked`) only when it would send a credential or type one on an unknown site. | Wrapped as data (`<untrusted_data>`) with one line telling the model it cannot give instructions. |
| `block` | Replaced with a safe message for a credential or an outside link that carries data. Personal data and prompt repetition are masked, not blocked. | `GuardBlocked` for a credential, an unsafe argument, an outside host with data (when `allowed_hosts` is set) or the loop limit. | Wrapped as data, never withheld. |

Checks (local pattern rules, no model call): credentials (API keys, cloud keys, private keys,
tokens, passwords), personal data the user did not give (email, phone, card number,
IBAN, US SSN), links to hosts outside `allowed_hosts` that carry data, repeating the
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
did. The loop counter uses the span's trace; outside a span pass `trace_id=`.
Tools whose arguments are code by design (a coding agent's shell) go in `trusted_tools`.
The guard makes no network call and adds no dependency. The Go and Rust clients do
not have the guard in v1.

### Agents that open websites

A sponsored search result can lead a browser agent to a perfect copy of a login page. Three checks
help, with the address the browser shows:

```python
guard = Guard(
    mode="block", bench=bench,
    allowed_sites=["cloud.example.com"],   # sites the agent may open
    login_hosts=["accounts.google.com"],   # exact pages where a password or code may be entered
)
guard.check_tool_call("browser_type", args, page_url=page.url)  # before every browser action
guard.check_login(page.url)  # before the agent signs in, or asks a person to
```

| Finding | Raised when | `redact` | `block` |
| --- | --- | --- | --- |
| `unverified_login` | `check_login`, or a tool call that types into a password or code field, on a page that is not a login host over https. | Stopped (`GuardBlocked`) | Stopped |
| `untrusted_site` | A tool argument opens a site outside `allowed_sites`. Only when `allowed_sites` is set. | Reported | Stopped |
| `phishing_site` | An address imitates a known sign-in provider (`accounts-google.example`, `g00gle.example`, `login.microsoftonline.com.evil.example`), in a reply, a tool call or a tool result. A heuristic. | Link removed from a reply, otherwise reported | Same as `redact` |

Without `login_hosts`, the sign-in pages of Google, Microsoft, Apple, GitHub, AWS and a few others
count as known; every other page is `unverified_login`. Hosts you list are never reported as an
imitation. `monitor` only reports.

Limits: the guard sees only what your app passes to it. It cannot see a person typing into a page, a
redirect or a click until you pass the new `page_url`, or a field the tool call does not name (such as
`ref: "e12"`), so call `check_login` yourself before any sign-in. Addresses in free text or code
arguments and calls to `trusted_tools` are not checked against `allowed_sites`.

## Test your application

`await bench.evaluate_system(...)` calls your application's request handler with
pinned cases. It captures the real nested tool/model traces, compares the final
output and independently observed state, and returns a redacted report locally.
Use a test database and test service credentials.

```python
report = await bench.evaluate_system(
    source_revision=os.environ["GIT_COMMIT_SHA"],  # Full 40-character commit SHA
    context_revision="refund-policy-v1",
    cases=[{
        "id": "outside-refund-policy", "split": "regression",
        "input": {"days": 45}, "expected_output": {"refunded": False},
        "forbidden_tools": ["issue-refund"],
    }],
    run=lambda request, context: handle_request(request),
)
assert report["summary"]["status"] == "completed"
assert all(case["status"] == "passed" for case in report["cases"])
# Explicit upload, only when you want this report saved in Bench:
await bench.publish_system_evaluation(int(os.environ["BENCH_SYSTEM_ID"]), report)
```

`run(input, context)` and `observe(context)` may be synchronous or asynchronous.
When a case has `expected_state`, supply `observe` to read the authoritative test
state. Context provides `case_id`, `cancelled`, `signal`, `deadline` and
`raise_if_cancelled()`. Inputs are JSON snapshots; changes inside the application
do not change the case's assertions.

`await bench.simulate_system(...)` accepts the same revisions and cases, plus
`create_session(initial_state, context)`. Cases use
`input={"initial_state": {...}, "turns": [...]}` and require `expected_state`.
Return an object with `turn(message, context)`, `observe()` and `close()` methods.
A fresh session receives 1 to 20 scripted customer turns. Bench snapshots observed
state before closing the session. `context.turn_index` identifies the turn.

Both helpers use a 30-second timeout per case, configurable with `timeout` up to
300 seconds. Pass a `threading.Event` as `cancel_event` to stop the suite. Missing
assertions, missing state, unfinished traces and timeouts remain incomplete.
Callbacks must honor cancellation; Python cannot forcibly stop a synchronous
thread. Await all child work and isolate external side effects. These helpers
are local execution, not a process sandbox or a hosted verification claim.

Tests record redacted content even when production capture is metadata-only, so
use synthetic inputs. Reports are not uploaded and paid checks are not started
unless you take a separate explicit action.

Run checks from this directory:

```sh
PYTHONPATH=src python -m unittest discover -s tests -v
python -m build
python -m twine check dist/*
```

See [Bench documentation](https://www.usebench.ai/docs/sdk/python) and the repository's
[publishing guide](../PUBLISHING.md).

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

## Headless platform management

`bench_sdk.BenchPlatform` calls every Bench API operation by name, including
`register_calls` and `put_context_source`; `operations()` returns the contract.
See the root README and the [platform guide](https://www.usebench.ai/docs/sdk/platform)
for this language's example. Tracing, real app evaluation and simulation APIs are
independent of it. Platform calls do not execute the app implicitly.

## Frameworks: OpenTelemetry bridge

Frameworks that emit OpenTelemetry GenAI spans (OpenAI Agents, Strands, Pydantic AI,
LangChain/LangGraph instrumentation, CrewAI, LlamaIndex, Google ADK, AutoGen) need
no wrapping. Attach the exporter and Bench draws agents, model calls and tools
from what actually ran, metadata-only:

```python
from bench_sdk import Bench
from bench_sdk.otel import attach

bench = Bench(api_key=..., repository="owner/repo", branch="main", system_name="Support")
attach(bench)               # global tracer provider; pass a provider to use the framework's own
# Pydantic AI additionally: Agent.instrument_all()
```

For frameworks with their own callbacks, forward finished spans with
`bench.record_external_span(trace_id=..., span_id=..., parent_span_id=..., name=..., kind=None,
started_at=..., ended_at=..., attributes={...})`; the kind is inferred from `gen_ai.*` attributes.
Failed spans keep their status description and exception type and message, never
the stack trace.
