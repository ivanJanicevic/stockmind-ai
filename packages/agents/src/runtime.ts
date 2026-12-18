// The contract between the orchestrator (deterministic code) and agents.
// A task turns an input into a prompt, and a raw answer back into checked
// data; a runtime runs a task on some provider. Agents return data, code decides.

import type { Parsed } from '../../domain/src/parsing.js';

export type TaskName =
  | 'extract_invoice'
  | 'extract_note'
  | 'classify_document'
  | 'extract_price_list'
  | 'map_items'
  | 'map_columns'
  | 'draft_claim'
  | 'explain_hold'
  | 'analyst_stock'
  | 'analyst_sales'
  | 'analyst_margin'
  | 'planner'
  | 'digest';

// Routing class, not a model id.
export type Route = 'vision_extract' | 'cheap_text' | 'writer';

// Strict: every property required, no additional ones, no nullables.
export type JsonSchema = Record<string, unknown>;

export interface AgentTask<I, O> {
  name: TaskName;
  version: string; // e.g. "extract_note@1"
  route: Route;
  render(input: I): { system: string; user: string; images?: Buffer[] };
  schema: JsonSchema;
  // Some answers are checked against the input while parsing (cited row ids).
  parse(raw: string, input: I): Parsed<O>;
  verify?(out: O, input: I): string[];
}

export interface AgentRunContext {
  orgId: string;
  companyId: string;
  subjectId: string; // case or snapshot id
  idempotencyKey: string; // task:subject:version:inputHash
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export type AgentErrorKind =
  | 'rate_limited'
  | 'provider_unavailable'
  | 'quota'
  | 'invalid_output'
  | 'verification_failed'
  | 'budget_exceeded'
  | 'timeout'
  | 'content_refused';

export type AgentResult<O> =
  | { ok: true; output: O; callId: string; model: string; usage: Usage; costMicros: number }
  | { ok: false; callId: string; error: { kind: AgentErrorKind; retryable: boolean; detail: string } };

export interface AgentRuntime {
  run<I, O>(task: AgentTask<I, O>, input: I, ctx: AgentRunContext): Promise<AgentResult<O>>;
}
