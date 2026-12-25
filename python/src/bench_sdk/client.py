from __future__ import annotations

import contextvars
import ipaddress
import json
import math
import random
import re
import secrets
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Iterator
from urllib.parse import urlsplit

_SENSITIVE = re.compile(r"authorization|cookie|password|secret|token|api.?key|email|phone|address|user.?id|(?:first|last|full).?name|card.?number", re.I)
_METADATA = re.compile(r"^(code\.(filepath|lineno)|gen_ai\.(system|provider\.name|operation\.name|agent\.name|request\.(model|temperature|top_p|top_k|max_tokens)|response\.model|tool\.(name|type|call\.id)|usage\.(input_tokens|output_tokens))|bench\.(component_id|environment|prompt_version|duration_ms|cost\.(usd|source|pricing_version)|guard\.(action|kinds|mode)))$")
_SECRETS = re.compile(r"(?<![A-Za-z])(?:bench_sk_|apikey_|sk-)[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._~+/-]+", re.I)
_EMAIL = re.compile(r"(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+", re.I)
_PHONE = re.compile(r"\+\d[\d ()-]{8,}\d")
_IP = re.compile(r"\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b")
_CARD = re.compile(r"\b(?:[0-9]{4}(?:[ -][0-9]{4}){3}[ -][0-9]{3}|[0-9]{4}(?:[ -][0-9]{4}){3}|[0-9]{4}[ -][0-9]{6}[ -][0-9]{5}|[0-9]{13,19})\b")
_KINDS = {"LLM", "TOOL", "CHAIN", "RETRIEVER", "AGENT", "EMBEDDING"}
_HEX_TRACE = re.compile(r"^[0-9a-f]{32}$")
_HEX_SPAN = re.compile(r"^[0-9a-f]{16}$")
def infer_span_kind(attributes: dict | None) -> str:
    """Map OpenTelemetry GenAI semantic conventions to a Bench span kind.

    Every framework that emits GenAI spans (OpenAI Agents, Strands, LangChain,
    Pydantic AI, CrewAI, LlamaIndex, ADK, AutoGen, ...) uses these attributes,
    so discovery does not depend on the framework or on Bench-specific kinds.
    """
    attrs = attributes or {}
    def text(*keys: str) -> str:
        for key in keys:
            value = attrs.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip().lower()
        return ""
    # The operation name is authoritative: frameworks such as Pydantic AI stamp
    # gen_ai.agent.name on every span of a run, including model calls and tools.
    operation = text("gen_ai.operation.name")
    if operation in ("chat", "text_completion", "generate_content"):
        return "LLM"
    if operation == "execute_tool":
        return "TOOL"
    if operation == "embeddings":
        return "EMBEDDING"
    if operation in ("invoke_agent", "create_agent"):
        return "AGENT"
    if text("gen_ai.tool.name"):
        return "TOOL"
    if text("gen_ai.request.model"):
        return "LLM"
    if text("gen_ai.agent.name"):
        return "AGENT"
    return "UNKNOWN"


def _ip(match: re.Match) -> str:
    try:
        ipaddress.IPv4Address(match[0])
        return "[REDACTED_IP]"
    except ValueError:
        return match[0]


def _card(match: re.Match) -> str:
    digits = "".join(c for c in match[0] if c.isdigit())
    candidates = [digits]
    if len(digits) == 19 and len(match[0]) > 19:
        candidates.append(digits[:16])
    for candidate in candidates:
        total = sum(n if i % 2 == 0 else n * 2 - (9 if n > 4 else 0) for i, n in enumerate(map(int, reversed(candidate))))
        if total > 0 and total % 10 == 0:
            return "[REDACTED_PAYMENT_NUMBER]"
    return match[0]


def _redact(value: Any, depth: int = 0, max_items: int = 100) -> Any:
    if depth > 12:
        return "[DEPTH_LIMIT]"
    if isinstance(value, str):
        if len(value) > 16000:
            return "[CONTENT_LIMIT]"
        # Encoded JSON must receive the same field filtering as an object.
        if value.lstrip().startswith(("{", "[")):
            try:
                return json.dumps(_redact(json.loads(value), depth + 1, max_items), ensure_ascii=False)[:16000]
            except (ValueError, RecursionError):
                pass
        value = _SECRETS.sub("[REDACTED_SECRET]", value)
        value = _EMAIL.sub("[REDACTED_EMAIL]", value)
        value = _CARD.sub(_card, _IP.sub(_ip, value))
        return _PHONE.sub("[REDACTED_PHONE]", value)[:16000]
    if isinstance(value, dict):
        return {_redact(str(k), depth + 1, max_items): "[REDACTED]" if _SENSITIVE.search(str(k)) and not (_METADATA.fullmatch(str(k)) and str(k).startswith("gen_ai.usage.") and isinstance(v, (int, float))) else _redact(v, depth + 1, max_items) for k, v in list(value.items())[:max_items]}
    if isinstance(value, (list, tuple)):
        return [_redact(v, depth + 1, max_items) for v in value[:max_items]]
    if not isinstance(value, bool) and (isinstance(value, int) or (isinstance(value, float) and math.isfinite(value) and value.is_integer())):
        normalized = str(int(value))
        if 13 <= len(normalized) <= 19:
            filtered = _CARD.sub(_card, normalized)
            return filtered if filtered != normalized else value
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    return None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Span:
    """Use set_output for a request's final value; model errors are not captured."""
    def __init__(self, name: str, kind: str, input: Any, attributes: dict | None, model: str | None, component_id: int | None):
        self.name, self.kind, self.input = name, kind, input
        self.attributes, self.model, self.component_id = attributes or {}, model, component_id
        self.output: Any = None
        self.trace_id: str | None = None
        self.span_id: str | None = None
        self._own_attributes = False

    def set_output(self, value: Any) -> None:
        self.output = value

    def set_attribute(self, key: str, value: Any) -> None:
        """Add an attribute, recorded when the span ends (metadata-only capture keeps allow-listed keys only).

        The caller's attributes dict is copied first, so a dict reused across spans is never changed.
        """
        if not self._own_attributes:
            self.attributes = dict(self.attributes)
            self._own_attributes = True
        self.attributes[key] = value


class Bench:
    """Thread-safe, bounded telemetry with explicit flush at lifecycle boundaries.

    trace() is a context manager usable around sync code and across await points.
    Async tasks inherit their parent's context without sharing sibling span IDs.
    """
    def __init__(self, *, api_key: str, repository: str, branch: str, system_name: str | None = None,
                 environment: str | None = None, endpoint: str = "https://api.usebench.ai",
                 capture_content: bool = False, sample_rate: float = 1, max_queue_size: int = 200,
                 timeout: float = 5, redact: Callable[[Any], Any] | None = None,
                 on_error: Callable[[str], None] | None = None,
                 transport: Callable[[str, dict[str, str], bytes, float], int] | None = None):
        if not api_key.startswith("bench_sk_") or not repository or not branch:
            raise ValueError("A Bench key, repository and branch are required.")
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository) or any(len(v) > 200 or re.search(r"[\x00-\x1f\x7f]", v) or _redact(v) != v for v in (repository, branch)):
            raise ValueError("Use static repository and branch names without personal data or secrets.")
        parsed = urlsplit(endpoint)
        if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or not (parsed.scheme == "https" or (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1"))):
            raise ValueError("Use HTTPS or a loopback HTTP endpoint.")
        if environment is not None and not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", environment):
            raise ValueError("Use a short environment name.")
        if not 0 <= sample_rate <= 1 or type(max_queue_size) is not int or not 1 <= max_queue_size <= 2000 or not 0.1 <= timeout <= 30:
            raise ValueError("Sampling, queue size or timeout is out of range.")
        self._key, self._repository, self._branch = api_key, repository, branch
        self._system, self._environment = _redact(system_name or repository.rsplit("/", 1)[-1]), environment
        self._endpoint, self._capture, self._sample = endpoint.rstrip("/") + "/api/traces", capture_content, sample_rate
        self._max, self._timeout, self._redactor, self._on_error = max_queue_size, timeout, redact, on_error
        self._transport = transport or self._http
        self._context: contextvars.ContextVar = contextvars.ContextVar("bench_span", default=None)
        self._current: contextvars.ContextVar = contextvars.ContextVar("bench_current_span", default=None)
        self._evaluation: contextvars.ContextVar = contextvars.ContextVar("bench_evaluation", default=None)
        self._lock, self._flush_lock = threading.Lock(), threading.Lock()
        self._queue: list[dict] = []
        self._closed, self._dropped = False, 0

    def _safe(self, value: Any) -> Any:
        return _redact(self._redactor(value) if self._redactor else value)

    def _report(self, message: str) -> None:
        if self._on_error:
            try:
                self._on_error(message)
            except Exception:
                pass

    @contextmanager
    def trace(self, name: str, *, kind: str = "LLM", input: Any = None, model: str | None = None,
              attributes: dict | None = None, component_id: int | None = None) -> Iterator[Span]:
        if kind not in _KINDS:
            raise ValueError("Invalid span kind.")
        evaluation = self._evaluation.get()
        if evaluation is not None:
            evaluation.start()
        parent = self._context.get()
        trace_id = parent[0] if parent else secrets.token_hex(16)
        sampled = evaluation is not None or (parent[2] if parent else random.random() < self._sample)
        span_id, started, duration_start = secrets.token_hex(8), _now(), time.monotonic()
        token = self._context.set((trace_id, span_id, sampled))
        span, status = Span(name, kind, input, attributes, model, component_id), "error"
        span.trace_id, span.span_id = trace_id, span_id
        current = self._current.set(span)
        try:
            yield span
            status = "ok"
        finally:
            self._current.reset(current)
            self._context.reset(token)
            if sampled:
                self._record(span, trace_id, span_id, parent[1] if parent else None, started, status, evaluation, (time.monotonic() - duration_start) * 1000)

    def current_span(self) -> Span | None:
        """The span of the innermost running trace(), or None outside one."""
        context, span = self._context.get(), self._current.get()
        return span if context is not None and span is not None and span.span_id == context[1] else None

    def _record(self, span: Span, trace_id: str, span_id: str, parent: str | None, started: str, status: str, evaluation=None, duration_ms: float = 0) -> None:
        row = None
        try:
            attrs = {k: v for k, v in span.attributes.items() if self._capture or _METADATA.fullmatch(k)}
            attrs["bench.duration_ms"] = duration_ms
            if self._environment:
                attrs["bench.environment"] = self._environment
            if span.component_id is not None:
                attrs["bench.component_id"] = span.component_id
            row = {"span_id": span_id, "name": str(self._safe(span.name))[:200], "kind": span.kind,
                   "started_at": started, "ended_at": _now(), "status": status, "attributes": self._safe(attrs)}
            if parent:
                row["parent_span_id"] = parent
            if span.model:
                row["model_name"] = str(self._safe(span.model))[:200]
            if self._capture or evaluation is not None:
                row["input_value"] = json.dumps(self._safe(span.input), ensure_ascii=False, allow_nan=False)
                row["output_value"] = json.dumps(self._safe(span.output), ensure_ascii=False, allow_nan=False)
            if evaluation is not None:
                evaluation.finish(row)
                return
            self._enqueue(trace_id, row)
        except Exception:
            if evaluation is not None:
                evaluation.finish(None)
                return
            with self._lock:
                self._dropped += 1
            self._report("Trace could not be captured; dropped.")

    def _enqueue(self, trace_id: str, row: dict) -> None:
        trace = {"trace_id": trace_id, "source": "bench_sdk", "spans": [row]}
        if len(json.dumps(trace).encode()) > 200000:
            raise ValueError("Trace too large")
        with self._lock:
            if self._closed or len(self._queue) >= self._max:
                self._dropped += 1
            else:
                self._queue.append(trace)

    def record_external_span(self, *, trace_id: str, span_id: str, name: str, started_at: str, ended_at: str,
                             parent_span_id: str | None = None, kind: str | None = None, status: str = "ok",
                             attributes: dict | None = None, model: str | None = None,
                             input: Any = None, output: Any = None) -> None:
        """Queue a finished span produced by another tracer.

        This is the entry point for framework telemetry (see bench_sdk.otel):
        IDs, timing and parent links come from the original tracer, so Bench
        rebuilds the same agent/tool/model tree the framework executed. Kind is
        inferred from GenAI attributes when the tracer did not set a Bench kind.
        Metadata-only capture and redaction apply exactly as for trace().
        """
        try:
            trace_id, span_id = trace_id.lower(), span_id.lower()
            parent = parent_span_id.lower() if parent_span_id else None
            if not _HEX_TRACE.fullmatch(trace_id) or not _HEX_SPAN.fullmatch(span_id) or (parent and not _HEX_SPAN.fullmatch(parent)):
                raise ValueError("External spans need 32-hex trace and 16-hex span identifiers.")
            if self._sample < 1 and int(trace_id[:8], 16) / 0xFFFFFFFF >= self._sample:
                return
            attributes = dict(attributes or {})
            resolved = kind if kind in _KINDS else infer_span_kind(attributes)
            attrs = {k: v for k, v in attributes.items() if self._capture or _METADATA.fullmatch(str(k))}
            if self._environment:
                attrs["bench.environment"] = self._environment
            row = {"span_id": span_id, "name": str(self._safe(name))[:200], "kind": resolved,
                   "started_at": started_at, "ended_at": ended_at, "status": "error" if status == "error" else "ok",
                   "attributes": self._safe(attrs)}
            if parent:
                row["parent_span_id"] = parent
            if model:
                row["model_name"] = str(self._safe(model))[:200]
            if self._capture:
                row["input_value"] = json.dumps(self._safe(input), ensure_ascii=False, allow_nan=False)
                row["output_value"] = json.dumps(self._safe(output), ensure_ascii=False, allow_nan=False)
            self._enqueue(trace_id, row)
        except Exception:
            with self._lock:
                self._dropped += 1
            self._report("External span could not be captured; dropped.")

    async def evaluate_system(self, **options) -> dict:
        """Run application cases locally. Returns a redacted report; no implicit upload."""
        from .evaluation import evaluate
        return await evaluate(self, **options)

    async def simulate_system(self, **options) -> dict:
        """Replay customer turns against a fresh app session and independently observed state."""
        from .evaluation import simulate
        return await simulate(self, **options)

    async def publish_system_evaluation(self, system_id: int, report: dict) -> None:
        """Explicitly save a redacted report. Raises on failure; spends no evaluations."""
        import asyncio
        if type(system_id) is not int or not 1 <= system_id <= 9007199254740991:
            raise ValueError("Select a system.")
        raw = self._redactor(report) if self._redactor else report
        body = json.dumps(_redact(raw, max_items=300), allow_nan=False).encode()
        if len(body) > 500000:
            raise ValueError("Runtime report exceeds 500 KB. Retain it locally or split the suite.")
        url = self._endpoint.removesuffix("/api/traces") + f"/api/ai-systems/{system_id}/runtime-evaluations"
        status = await asyncio.to_thread(self._transport, url, {"Content-Type": "application/json", "Authorization": "Bearer " + self._key}, body, self._timeout)
        if not 200 <= status < 300:
            raise RuntimeError(f"Could not save application results (HTTP {status}). Local results remain available.")

    @staticmethod
    def _http(url: str, headers: dict[str, str], body: bytes, timeout: float) -> int:
        request = urllib.request.Request(url, body, headers, method="POST")
        try:
            with urllib.request.build_opener(_NoRedirect()).open(request, timeout=timeout) as response:
                return response.status
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            return status

    @property
    def stats(self) -> dict[str, int]:
        with self._lock:
            return {"queued": len(self._queue), "dropped": self._dropped}

    def flush(self) -> None:
        """Bounded network work. Delivery failures never raise into application code."""
        with self._flush_lock:
            with self._lock:
                pending, self._queue = self._queue, []
            while pending:
                batch, size = [], 0
                while pending and len(batch) < 20:
                    next_size = len(json.dumps(pending[0]).encode())
                    if size + next_size > 800000:
                        break
                    size += next_size
                    batch.append(pending.pop(0))
                body = json.dumps({"repo_full_name": self._repository, "branch": self._branch, "system_name": self._system, "capture_content": self._capture, "traces": batch}).encode()
                delivered = False
                for attempt in range(2):
                    try:
                        status = self._transport(self._endpoint, {"Content-Type": "application/json", "Authorization": "Bearer " + self._key}, body, self._timeout)
                        if 200 <= status < 300:
                            delivered = True
                            break
                        if status != 429 and status < 500:
                            break
                    except Exception:
                        pass
                    if attempt == 0:
                        time.sleep(0.25)
                if not delivered:
                    with self._lock:
                        self._dropped += len(batch)
                    self._report("Bench trace delivery failed; batch dropped.")

    async def aflush(self) -> None:
        """Flush without blocking an asyncio event loop."""
        import asyncio
        await asyncio.to_thread(self.flush)

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
        self.flush()

    def __enter__(self) -> Bench:
        return self

    def __exit__(self, *_: Any) -> None:
        self.shutdown()
