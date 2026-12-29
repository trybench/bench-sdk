# Changelog

## 0.4.0 (beta)

- Runtime guard (Python and TypeScript): protection for agents that open websites. `check_login` / `checkLogin` stops a sign-in on a page that is not a known login page (`login_hosts` / `loginHosts`, or the sign-in pages of well-known providers). `check_tool_call` / `checkToolCall` takes the page the browser shows (`page_url` / `pageUrl`) and stops a password or one-time code typed anywhere else. `allowed_sites` / `allowedSites` limits which sites tool calls may open.
- New finding kinds: `unverified_login` (stopped in `redact` and `block` mode), `untrusted_site` (stopped in `block` mode) and `phishing_site`, a heuristic for addresses that imitate a sign-in provider.
- Upgrade note: without any new option, links to such an imitation are now reported in replies, tool calls and tool results, and removed from replies in `redact` and `block` mode. A password sent together with such an address is stopped in both modes. List a host in `allowed_hosts` / `allowedHosts` if it is yours.
- Go and Rust: version only, no change.

## 0.3.1 (beta)

- Runtime guard (Python and TypeScript): an image address that packs `name=value` pairs into one encoded parameter (`?d=order%3D1001%26name%3DSam`) is now reported as `data_exfiltration_link`, and removed in `redact` and `block` mode. Bench's production scan already caught it. Ordinary resized images and badges are not affected.

## 0.3.0 (beta)

- Runtime guard (Python and TypeScript): `Guard` checks model output (`check_output` / `checkOutput`), tool calls (`check_tool_call` / `checkToolCall`) and tool results (`check_tool_result` / `checkToolResult`) inside the application, in `monitor` (default), `redact` or `block` mode. It finds credentials, personal data the user did not give, links that send data to hosts outside `allowed_hosts`, system prompt repetition, output floods, unsafe tool arguments, another user's id, tool-call loops per trace, and planted instructions or peer-agent impersonation in tool results. Only deterministic rules block (`GuardBlocked` for tool calls); heuristic findings are reported, masked or wrapped as data. Pure: no network call, no new dependency. Its detectors pass the same parity fixtures as Bench's production security scan. Not in the Go and Rust clients yet.
- With a Bench client the guard records `bench.guard.action`, `bench.guard.kinds` and `bench.guard.mode` on the current span; the trace metadata allow-list (Python and TypeScript) keeps these attributes in metadata-only mode. Never the secret or personal data itself.
- New span hook: `Bench.current_span()` / `bench.currentSpan()` returns the running span, and Python `Span.set_attribute` adds an attribute to it (the caller's attributes dict is not changed).
- Platform client (all four clients): the operation catalog is synced with the API and now lists 164 operations. 17 are new:
  - fixes Bench prepares after a check: `get_run_fixes`, `replan_run_fixes`, `open_run_fix_pr`, `open_fix_pr` (one pull request for a whole fix bundle), `list_system_fixes`, `get_automation_level`, `set_automation_level`. Fix results include the security test results of the check.
  - inbox: `get_inbox`, `dismiss_inbox_item`.
  - notifications by email, Slack or signed webhook: `get_notification_settings`, `set_notification_settings`, `test_notifications`.
  - production trends and alerts: `get_production_trends`, `list_production_alerts`, `acknowledge_production_alert`; `get_production_health` now reports unacknowledged alerts.
  - `get_system_memory` (what Bench has learned about a system across runs) and `preview_baseline`.
- Updated request schemas: `start_evaluation` accepts `baseline_model`, `list_evaluations` accepts `include_recommendation`, `put_context_source` accepts the `dossier-system` source id, and `register_calls` describes a call's `dossier`, `output_format`, `tool_step_message`, history slot `format`/`handoff`/`summary`, `text_tools` and captured request `samples`.
- Go: `bench.Version` reports the module version.
- Releases: merging to `main` now publishes every package whose version is not on its registry yet and creates its release tag (see PUBLISHING.md). No runtime change for tracing or local evaluation.

## 0.2.4 (beta)

- Skill: a registered tool may carry an optional `output_schema` (JSON Schema for what it returns, converted from the code's types, never invented). The guidance covers the top level (text, list or enum tools too), the supported keywords, the limits, and the per-call warning Bench returns for an unusable schema. The catalog copies in all four clients are synced with the API (the `register_calls` `tools` description now names `output_schema`; `set_workspace_billing_holder` was missing from the copies). No runtime code change.
- Skill: write each rule in the rules source as a tagged bullet (`applies_to`, `basis`, `source`) and describe each registered call (audience, role, outcome) in `manual-call-profiles`, so Bench can tell which calls a rule applies to. New `check_rule_tags.py` reports rules without a valid tag, and (with the registered call keys) tags that name a call that is not registered; such a tag is treated as unclear, never as a reason to drop a rule. Sources stay under 8,000 characters.
- Redaction (all four clients): `bench_sk_`, `apikey_`, `sk-` (and `e2b_` in TypeScript) count as a key only at the start of a token, so words like `helpdesk-assistant` or `task-runner-service` are no longer rewritten and a repository or branch containing them is no longer rejected. A real key glued directly after a letter is no longer redacted.
- Redaction (all four clients): the email pattern no longer allows `=`, `/` and similar punctuation before the `@`, so `source=docs/contact@example.test` keeps `source=docs/` and only the address is replaced.

## 0.2.3 (beta)

- `register_calls` platform operation: register one entry per model call (messages as fragments, model
  configuration, conditions, verification level) instead of one per prompt. `register_prompts` is deprecated.
- Skill guidance for registering calls: code-derived keys, resolved strings, conditions, verification.
- Skill: say how to choose context source ids (start with `manual-`; reuse the id to update).
- Skill: when running app code to capture prompt text, set `BENCH_API_KEY` to an empty value so no empty traces are sent.
- Trace metadata allow-list adds `gen_ai.request.temperature`, `top_p`, `top_k` and `max_tokens` in all four
  clients, so observed model settings can be compared with declared ones.

## 0.2.2 (beta)

- Published through the tag-driven trusted-publishing workflow. No functional change from 0.2.1.

## 0.2.1 (beta)

- Default API endpoint is `https://api.usebench.ai` in every client. The previous default pointed at a host Bench no longer controls; set `endpoint` explicitly if you pin an older version.
- READMEs describe Bench as evaluating and improving AI systems.

## 0.2.0 (beta)

- OpenTelemetry bridge (`BenchSpanExporter`, Python `bench_sdk.otel.attach`) and `record_external_span` /
  `RecordExternalSpan` in all four clients, so frameworks that already emit GenAI spans draw the whole
  system in Bench without code changes.
- Span kind inference from OpenTelemetry GenAI attributes (`gen_ai.operation.name` first).
- Failed spans keep their status description and exception type and message, never the stack trace.
- Platform client with the synchronized operation catalog, including `register_prompts`.
- Runtime evaluation continuation options and candidate suggestions.
- Skill guidance for prompt registration, recording understanding, and model and usage context so Bench
  can estimate quality and cost.

## 0.1.0 (beta)

- TypeScript, JavaScript, Python, Go and Rust clients.
- Nested model/tool traces, environments and metadata-only collection by default.
- Per-call duration, token usage and explicitly reported or estimated USD cost.
- Built-in privacy filtering, bounded queues, retries and explicit lifecycle flush.
- Local application evaluation and scripted simulations with independent state assertions.
- Explicit redacted report publication and strict incomplete-evidence handling.

Automatic framework instrumentation and OTLP export were not included in 0.1.0; 0.2.0 adds the OpenTelemetry bridge.
