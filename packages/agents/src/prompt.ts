// Prompt versioning and replay (E02-T4).
//
// promptHash is the sha256 of exactly what a provider is sent for a task and
// an input: the rendered system and user messages, the images (by their
// sha256) and the strict schema. It is the agent_call input_hash, and
// test/prompt-versions.test.ts pins it per task version for a fixed input, so
// a prompt can't change without a version bump.

import { createHash } from 'node:crypto';

import type { AgentTask } from './runtime.js';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function promptHash<I, O>(task: AgentTask<I, O>, input: I): string {
  const { system, user, images = [] } = task.render(input);
  return sha256(JSON.stringify({ system, user, images: images.map((image) => sha256(image)), schema: task.schema }));
}

export type Replayed<O> = { ok: true; value: O; problems: string[] } | { ok: false; error: string };

// Runs a stored raw answer (openAgentOutput) through the task's parser and
// verifier again, for the input it was given. The input must render the
// recorded prompt (the agent_call input_hash), otherwise the answer belongs to
// another prompt and replaying it says nothing.
export function replay<I, O>(task: AgentTask<I, O>, input: I, call: { inputHash: string; raw: string }): Replayed<O> {
  const hash = promptHash(task, input);
  if (hash !== call.inputHash) return { ok: false, error: `the input renders prompt ${hash}, but the answer was given to prompt ${call.inputHash}` };
  const parsed = task.parse(call.raw, input);
  if (!parsed.ok) return parsed;
  return { ok: true, value: parsed.value, problems: task.verify?.(parsed.value, input) ?? [] };
}
