import { simulateSystem, type SimulationOptions } from './simulation.js';
export type { SimulationOptions, SimulationSession, SimulationInput } from './simulation.js';
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { scoreSystemCase, systemReport, validateSystemOptions, type SystemEvaluationOptions, type SystemEvaluationReport } from './system-evaluation.js';
export * from './system-evaluation.js';

export type SpanKind = "LLM" | "TOOL" | "CHAIN" | "RETRIEVER" | "AGENT" | "EMBEDDING";
export interface SpanInput {
 name: string;
 kind?: SpanKind;
 componentId?: number;
 model?: string;
 input?: unknown;
 output?: unknown;
 attributes?: Record<string, unknown>;
}
export interface BenchOptions {
 apiKey: string;
 repository: string;
 branch: string;
 systemName?: string;
 environment?: string;
 endpoint?: string;
 captureContent?: boolean;
 sampleRate?: number;
 maxQueueSize?: number;
 flushIntervalMs?: number;
 timeoutMs?: number;
 redact?: (value: unknown) => unknown;
 onError?: (error: Error) => void;
 fetch?: typeof globalThis.fetch;
}
export interface Span {
 span_id: string; parent_span_id?: string; name: string; kind: SpanKind;
 started_at: string; ended_at: string; status: string;
 attributes: Record<string, unknown>; input_value?: string; output_value?: string; model_name?: string;
}
interface Trace { trace_id: string; source: "bench_sdk"; spans: Span[] }
/** A finished span produced by another tracer (OpenTelemetry, a framework callback). */
export interface ExternalSpanInput {
 traceId: string; spanId: string; parentSpanId?: string; name: string;
 kind?: SpanKind | "UNKNOWN"; startedAt: string | number | Date; endedAt: string | number | Date;
 status?: "ok" | "error"; attributes?: Record<string, unknown>; model?: string; input?: unknown; output?: unknown;
}
/** Map OpenTelemetry GenAI semantic conventions to a Bench span kind. Every
 * supported framework that emits GenAI spans (OpenAI Agents, Vercel AI SDK,
 * Mastra, LangChain, Strands, ...) uses these attributes, so discovery does
 * not depend on the framework. */
export function inferSpanKind(attributes: Record<string, unknown> | undefined): SpanKind | "UNKNOWN" {
 const text = (...keys: string[]) => { for (const key of keys) { const value = attributes?.[key]; if (typeof value === "string" && value.trim()) return value.trim().toLowerCase() } return "" };
 // The operation name is authoritative: frameworks such as Pydantic AI stamp
 // gen_ai.agent.name on every span of a run, including model calls and tools.
 const operation = text("gen_ai.operation.name");
 if (operation === "chat" || operation === "text_completion" || operation === "generate_content") return "LLM";
 if (operation === "execute_tool") return "TOOL";
 if (operation === "embeddings") return "EMBEDDING";
 if (operation === "invoke_agent" || operation === "create_agent") return "AGENT";
 if (text("gen_ai.tool.name")) return "TOOL";
 if (text("gen_ai.request.model")) return "LLM";
 if (text("gen_ai.agent.name")) return "AGENT";
 return "UNKNOWN";
}
const spanKinds = new Set(["LLM", "TOOL", "CHAIN", "RETRIEVER", "AGENT", "EMBEDDING"]);
const sensitiveKey = /authorization|cookie|password|secret|token|api.?key|email|phone|address|user.?id|(?:first|last|full).?name|card.?number/i;
const allowedMetadata = /^(code\.(filepath|lineno)|gen_ai\.(system|provider\.name|operation\.name|agent\.name|request\.(model|temperature|top_p|top_k|max_tokens)|response\.model|tool\.(name|type|call\.id)|usage\.(input_tokens|output_tokens))|bench\.(component_id|environment|prompt_version|duration_ms|cost\.(usd|source|pricing_version)|guard\.(action|kinds|mode)))$/;
function cardChecksum(digits: string): boolean {
 const sum = [...digits].reverse().map(Number).reduce((sum,n,i) => sum + (i % 2 ? n * 2 - (n > 4 ? 9 : 0) : n), 0);
 return sum > 0 && sum % 10 === 0;
}
function redact(value: unknown, depth = 0, maxItems = 100): unknown {
 if (depth > 12) return "[DEPTH_LIMIT]";
 if (typeof value === "string") {
  if (value.length > 16000) return "[CONTENT_LIMIT]";
  if (/^[\s]*[\[{]/.test(value)) {
   try { return JSON.stringify(redact(JSON.parse(value), depth + 1, maxItems)).slice(0,16000) } catch { /* Plain text still receives pattern filtering. */ }
  }
  return value
  .replace(/(?<![a-z])(?:bench_sk_|apikey_|e2b_|sk-)[a-zA-Z0-9_-]{8,}|Bearer\s+[a-zA-Z0-9._~+\/-]+/gi,"[REDACTED_SECRET]")
  .replace(/(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi,"[REDACTED_EMAIL]")
  .replace(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/g, value => isIP(value) === 4 ? '[REDACTED_IP]' : value)
  .replace(/\b(?:[0-9]{4}(?:[ -][0-9]{4}){3}[ -][0-9]{3}|[0-9]{4}(?:[ -][0-9]{4}){3}|[0-9]{4}[ -][0-9]{6}[ -][0-9]{5}|[0-9]{13,19})\b/g, value => {
   const digits = value.replace(/[ -]/g, '');
   return cardChecksum(digits) || (digits.length === 19 && value.length > 19 && cardChecksum(digits.slice(0,16))) ? '[REDACTED_PAYMENT_NUMBER]' : value;
  }).replace(/\+\d[\d ()-]{8,}\d/g,"[REDACTED_PHONE]").slice(0,16000);
 }
 if (Array.isArray(value)) return value.slice(0,maxItems).map(v=>redact(v,depth+1,maxItems));
 if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0,maxItems).map(([k,v])=>[redact(k,depth+1,maxItems),sensitiveKey.test(k)&&!(/^gen_ai\.usage\.(input_tokens|output_tokens)$/.test(k)&&typeof v==="number")?"[REDACTED]":redact(v,depth+1,maxItems)]));
 if (typeof value === "number" && Number.isInteger(value) && /^[0-9]{13,19}$/.test(String(value)) && (!Number.isSafeInteger(value) || cardChecksum(String(value)))) return "[REDACTED_PAYMENT_NUMBER]";
 if (value === null || ["number","boolean"].includes(typeof value)) return value;
 return undefined;
}

/** Node/server only. No inference, model interception, or paid evaluation on capture. */
export class Bench {
 private readonly options: BenchOptions;
 private readonly endpoint: string;
 private readonly storage = new AsyncLocalStorage<{traceId:string;spanId:string;sampled:boolean; evaluation?: { spans: Span[]; active: boolean; limited: boolean; pending: number }; attributes?: Record<string, unknown>}>();
 private queue: Trace[] = [];
 private timer: ReturnType<typeof setInterval>;
 private flushing?: Promise<void>;
 private closed = false;
 private dropped = 0;
 constructor(options: BenchOptions) {
  if (typeof window !== "undefined") throw new Error("Bench API keys must stay on the server.");
  if (!options.apiKey.startsWith("bench_sk_")) throw new Error("A Bench API key is required.");
  if (!options.repository || !options.branch) throw new Error("repository and branch are required.");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository) || [options.repository,options.branch].some(value=>value.length>200 || /[\x00-\x1f\x7f]/.test(value) || redact(value)!==value)) throw new Error("Use static repository and branch names without personal data or secrets.");
  if (options.environment !== undefined && !/^[a-zA-Z0-9_.-]{1,64}$/.test(options.environment)) throw new Error("environment must be a short deployment name.");
  const endpoint = new URL(options.endpoint ?? "https://api.usebench.ai");
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(endpoint.hostname)))) throw new Error("Use HTTPS or a loopback HTTP endpoint.");
  for (const [name,value,min,max] of [["sampleRate",options.sampleRate??1,0,1],["maxQueueSize",options.maxQueueSize??200,1,2000],["flushIntervalMs",options.flushIntervalMs??2000,100,60000],["timeoutMs",options.timeoutMs??5000,100,30000]] as const) {
   if (!Number.isFinite(value)||value<min||value>max) throw new Error(name+" is out of range.");
  }
  this.endpoint=endpoint.toString().replace(/\/$/,"")+"/api/traces";
  this.options=options;
  this.timer=setInterval(()=>{void this.flush()},options.flushIntervalMs??2000);
  this.timer.unref();
 }
 private safe(value: unknown): unknown { return redact(this.options.redact ? this.options.redact(value) : value) }
 private report(message:string){try{this.options.onError?.(new Error(message))}catch{/* Telemetry callbacks cannot break the application. */}}
 private capture(input:SpanInput, traceId:string,spanId:string,parent:string|undefined,start:number,status:string,durationMs=0){
  if(this.closed)return;
  try {
   const attrs=Object.fromEntries(Object.entries(input.attributes??{}).filter(([key])=>this.options.captureContent||allowedMetadata.test(key)));
   attrs["bench.duration_ms"]=durationMs;
   if(input.componentId)attrs["bench.component_id"]=input.componentId;
   if(this.options.environment)attrs["bench.environment"]=this.options.environment;
   const content=(value:unknown)=>value===undefined?undefined:JSON.stringify(this.safe(value));
   const span:Span={span_id:spanId,parent_span_id:parent,name:String(this.safe(input.name)).slice(0,200),kind:input.kind??"LLM",started_at:new Date(start).toISOString(),ended_at:new Date().toISOString(),status,attributes:this.safe(attrs) as Record<string,unknown>,model_name:input.model?String(this.safe(input.model)).slice(0,200):undefined};
   const evaluation = this.storage.getStore()?.evaluation;
   if(this.options.captureContent || evaluation){span.input_value=content(input.input);span.output_value=content(input.output)}
   if(evaluation){
    if(!evaluation.active)return;
    if(evaluation.spans.length >= 100 || Buffer.byteLength(JSON.stringify([...evaluation.spans, span])) > 500000){evaluation.limited=true;return}
    evaluation.spans.push(span);
    return;
   }
   this.enqueue(traceId, span);
  }catch{const evaluation=this.storage.getStore()?.evaluation;if(evaluation)evaluation.limited=true;this.dropped++;this.report("Trace could not be serialized; dropped.")}
 }
 private enqueue(traceId:string, span:Span){
  const trace:Trace={trace_id:traceId,source:"bench_sdk",spans:[span]};
  if(Buffer.byteLength(JSON.stringify(trace))>200000){this.dropped++;this.report("Trace too large; dropped.");return}
  if(this.queue.length >= (this.options.maxQueueSize??200)){this.dropped++;return}
  this.queue.push(trace);
 }
 /** Queue a finished span from another tracer (see otel.ts). IDs, timing and
  * parent links come from that tracer, so Bench rebuilds the agent/tool/model
  * tree the framework actually executed. Kind is inferred from GenAI
  * attributes when none was set. Metadata-only capture and redaction apply
  * exactly as for trace(). Invalid input is dropped, never thrown. */
 recordExternalSpan(input:ExternalSpanInput):void{
  if(this.closed)return;
  try{
   const traceId=input.traceId.toLowerCase(),spanId=input.spanId.toLowerCase(),parent=input.parentSpanId?.toLowerCase();
   if(!/^[0-9a-f]{32}$/.test(traceId)||!/^[0-9a-f]{16}$/.test(spanId)||(parent!==undefined&&!/^[0-9a-f]{16}$/.test(parent)))throw new Error("External spans need 32-hex trace and 16-hex span identifiers.");
   const sampleRate=this.options.sampleRate??1;
   if(sampleRate<1&&parseInt(traceId.slice(0,8),16)/0xffffffff>=sampleRate)return;
   const attributes={...(input.attributes??{})};
   const kind=(input.kind&&spanKinds.has(input.kind)?input.kind:inferSpanKind(attributes)) as SpanKind;
   const attrs=Object.fromEntries(Object.entries(attributes).filter(([key])=>this.options.captureContent||allowedMetadata.test(key)));
   if(this.options.environment)attrs["bench.environment"]=this.options.environment;
   const iso=(value:string|number|Date)=>new Date(value).toISOString();
   const span:Span={span_id:spanId,parent_span_id:parent,name:String(this.safe(input.name)).slice(0,200),kind,started_at:iso(input.startedAt),ended_at:iso(input.endedAt),status:input.status==="error"?"error":"ok",attributes:this.safe(attrs) as Record<string,unknown>,model_name:input.model?String(this.safe(input.model)).slice(0,200):undefined};
   if(this.options.captureContent){const content=(value:unknown)=>value===undefined?undefined:JSON.stringify(this.safe(value));span.input_value=content(input.input);span.output_value=content(input.output)}
   this.enqueue(traceId,span);
  }catch{this.dropped++;this.report("External span could not be captured; dropped.")}
 }
 async trace<T>(input:SpanInput,fn:()=>T|Promise<T>):Promise<T>{
  const parent=this.storage.getStore();
  const traceId=parent?.traceId??randomBytes(16).toString("hex"),spanId=randomBytes(8).toString("hex");
  const sampled=parent?.sampled??Math.random()<(this.options.sampleRate??1),start=Date.now(),durationStart=performance.now();
  // Attributes added during the span (currentSpan().attributes, e.g. by Guard) are recorded when it ends.
  const added:Record<string,unknown>={};
  const withAdded=(value:SpanInput):SpanInput=>Object.keys(added).length?{...value,attributes:{...(value.attributes??{}),...added}}:value;
  return this.storage.run({traceId,spanId,sampled,evaluation:parent?.evaluation,attributes:added},async()=>{
   if(parent?.evaluation)parent.evaluation.pending++;
   try{const output=await fn();if(sampled)this.capture(withAdded({...input,output:input.output === undefined ? output : input.output}),traceId,spanId,parent?.spanId,start,"ok",performance.now()-durationStart);return output}
   catch(error){if(sampled)this.capture(withAdded(input),traceId,spanId,parent?.spanId,start,"error",performance.now()-durationStart);throw error}
   finally{if(parent?.evaluation)parent.evaluation.pending--}
  });
 }
 /** The span of the innermost running `trace()` call, or undefined outside one. Attributes set on
  * `attributes` are recorded when the span ends (metadata-only capture keeps allow-listed keys only). */
 currentSpan():{traceId:string;spanId:string;attributes:Record<string,unknown>}|undefined{
  const store=this.storage.getStore();
  return store?.attributes&&store.spanId?{traceId:store.traceId,spanId:store.spanId,attributes:store.attributes}:undefined;
 }
 record(input:SpanInput):void{
  const parent=this.storage.getStore();
  if(!(parent?.sampled??Math.random()<(this.options.sampleRate??1)))return;
  this.capture(input,parent?.traceId??randomBytes(16).toString("hex"),randomBytes(8).toString("hex"),parent?.spanId,Date.now(),"ok");
 }
 /** Execute the real application. Local reports are evidence, not server-verified results.
  * Captures redacted content for these test calls only. Does not upload or spend Bench credits.
  * Use a test tenant and sandboxed/mocked external side effects in your application adapter.
  */
 async evaluateSystem<Input, Output>(options: SystemEvaluationOptions<Input, Output>): Promise<SystemEvaluationReport> {
  if(this.closed)throw new Error('Bench is shut down.');
  validateSystemOptions(options);
  // Snapshot cases before application execution so runtime code cannot mutate the oracle.
  const pinned = {...options, cases: structuredClone(options.cases)};
  const results = [];
  for (const item of pinned.cases) {
   if(options.signal?.aborted)break;
   const evaluation = {spans: [] as Span[], active: true, limited: false, pending: 0};
   const controller = new AbortController();
   let timer: ReturnType<typeof setTimeout> | undefined;
   let output: unknown;
   let observedState: unknown;
   let failure: string | undefined;
   const aborted = () => controller.abort();
   options.signal?.addEventListener('abort', aborted, {once:true});
   try {
    const execution = await Promise.race([
     (async () => {
      let state: unknown;
      const value = await this.storage.run({traceId:randomBytes(16).toString('hex'),spanId:'',sampled:true,evaluation}, () => this.trace({name:'system-entrypoint',kind:'AGENT',input:structuredClone(item.input)}, async () => {
       const output = await options.run(structuredClone(item.input),{caseId:item.id,signal:controller.signal});
       if(controller.signal.aborted)throw new Error('Stopped');
       state = options.observe ? await options.observe({caseId:item.id,signal:controller.signal}) : undefined;
       return output;
      }));
      return {value,state};
     })(),
     new Promise<never>((_,reject) => {
      controller.signal.addEventListener('abort',()=>reject(new Error('Application evaluation stopped.')), {once:true});
      timer = setTimeout(()=>controller.abort(), options.timeoutMs ?? 30000);
     }),
    ]);
    output = execution.value;
    observedState = execution.state;
   } catch { failure = controller.signal.aborted ? 'Application timed out or was stopped. No complete score.' : 'Application execution failed. Inspect recorded spans.'; }
   finally { evaluation.active=false;clearTimeout(timer);options.signal?.removeEventListener('abort',aborted); }
   if(evaluation.limited)failure='Runtime evidence exceeded its limit or could not be captured. No complete score.';
   if(evaluation.pending){failure='Application returned with unfinished work. Await all tools and model calls before returning.';controller.abort()}
   const result = scoreSystemCase(item, output, evaluation.spans, failure, observedState);
   result.case_definition = this.safe(item) as typeof item;
   result.output = this.safe(result.output);
   if (result.observedState !== undefined) result.observedState = this.safe(result.observedState);
   results.push(result);
   // A callback cannot be forcibly killed inside Node. Never start more cases after timeout.
   if(controller.signal.aborted)break;
  }
  return {...systemReport(pinned,results), environment: this.options.environment ?? 'unspecified'};
 }
 /** Replay bounded customer turns against a fresh application session and fixture state. */
 async simulateSystem<State, Turn, Reply>(options: SimulationOptions<State, Turn, Reply>): Promise<SystemEvaluationReport> {
  return simulateSystem(options, (evaluation) => this.evaluateSystem(evaluation));
 }
 /** Explicit upload of redacted runtime evidence. Does not run a judge or spend Bench credits. */
 async publishSystemEvaluation(systemId: number, report: SystemEvaluationReport): Promise<{ evaluation: { id: number; ai_system_id: number } }> {
  if(!Number.isSafeInteger(systemId) || systemId<1)throw new Error('Select a system.');
  // Case content was redacted at capture. Preserve bounded structural arrays,
  // including failure checks; truncating them could change the stored verdict.
  const body=JSON.stringify(redact(this.options.redact ? this.options.redact(report) : report,0,300));
  if(Buffer.byteLength(body)>500000)throw new Error('Runtime report exceeds 500 KB. Retain it locally or split the suite.');
  const response=await(this.options.fetch??globalThis.fetch)(this.endpoint.replace(/\/api\/traces$/,`/api/ai-systems/${systemId}/runtime-evaluations`),{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+this.options.apiKey},body,signal:AbortSignal.timeout(this.options.timeoutMs??5000)});
  if(!response.ok)throw new Error(`Could not save runtime results (HTTP ${response.status}). Local results are still available.`);
  return response.json() as Promise<{evaluation:{id:number;ai_system_id:number}}>;
 }
 get stats(){return {queued:this.queue.length,dropped:this.dropped}}
 /** Flush on serverless shutdown. Network failures are reported, never thrown into app requests. */
 flush():Promise<void>{
  if(this.flushing)return this.flushing;
  this.flushing=this.send().finally(()=>{this.flushing=undefined});
  return this.flushing;
 }
 private async send(){
  while(this.queue.length){
   const batch:Trace[]=[];let bytes=0;
   while(this.queue.length&&batch.length<20){const size=Buffer.byteLength(JSON.stringify(this.queue[0]));if(bytes+size>800000)break;bytes+=size;batch.push(this.queue.shift()!)}
   const body=JSON.stringify({repo_full_name:this.options.repository,branch:this.options.branch,system_name:redact(this.options.systemName??this.options.repository.split('/').pop()),capture_content:this.options.captureContent??false,traces:batch});
   let delivered=false;
   for(let attempt=0;attempt<2;attempt++){
    try{
     const result=await(this.options.fetch??globalThis.fetch)(this.endpoint,{method:"POST",redirect:"error",headers:{"Content-Type":"application/json",Authorization:"Bearer "+this.options.apiKey},body,signal:AbortSignal.timeout(this.options.timeoutMs??5000)});
     if(result.ok){delivered=true;break}
     if(result.status!==429&&result.status<500)break;
    }catch{/* Retry once, with the same trace/span IDs. No payloads or credentials are logged. */}
    if(attempt===0)await new Promise(resolve=>setTimeout(resolve,250));
   }
   if(!delivered){this.dropped+=batch.length;this.report("Bench trace delivery failed; batch dropped.")}
  }
 }
 async shutdown(){this.closed=true;clearInterval(this.timer);await this.flush()}
}

export { EvaluationClient } from './evaluation-client.js';
export type { EvaluationPolicy, EvaluationSpec, EvaluationCase, EvaluationPlan, EvaluationResult, EvaluationRun, EvaluationDecision } from './evaluation-client.js';
export { RuntimeGateway } from './runtime-gateway.js';
export { BenchPlatform, PlatformError, operationCatalog } from './platform.js';
export type { OperationId, PlatformOptions, PlatformRequest, PlatformFile } from './platform.js';
export { BenchSpanExporter, spanToBench } from './otel.js';
export { Guard, GuardBlocked, spotlight, BLOCKING_KINDS } from './guard.js';
export type { GuardOptions, GuardResult, GuardFinding, GuardMode, GuardAction, GuardSeverity, GuardFindingKind, GuardSpanSource } from './guard.js';
export type { ReadableSpanLike } from './otel.js';
