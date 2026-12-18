// The map_items agent job (E07-T4), wired with an injected provider only:
// there is no provider adapter yet (E02-T2). Orchestrator code enqueues it for
// one supplier with open item_mapping_proposal rows (enqueueMapItems); the
// handler re-verifies the output against the rows still open and stores the
// proposals that pass, with the agent_call_id. It sends no follow-up job and
// applies nothing: a person confirms the proposals (E11-T4 screen,
// confirmItemProposals).
//
// The provider gets the AgentCallSpec, not the input: until E02-T2, the
// injected provider builds the input itself from the subject (the supplier,
// loadMapItemsInput) and renders mapItems with it.

import { createHash } from 'node:crypto';

import { mapItems, verifyItemProposals, type MapItemsInput, type MapItemsOutput } from '../../../packages/agents/src/tasks/map_items.js';
import { loadMapItemsInput, recordItemProposals } from '../../../packages/db/src/repositories/items.js';
import type { Tx } from '../../../packages/db/src/tx.js';
import { defineAgentJob, type Provider } from './agentCall.js';
import type { JobDef, JobPayload } from './defineJob.js';

export interface MapItemsPayload extends JobPayload {
  companyId: string;
  supplierId: string;
  date: string; // YYYY-MM-DD: items valid on this day are offered
  inputHash: string; // of the rendered prompt
}

export function parseMapItemsPayload(data: unknown): MapItemsPayload {
  const d = (data ?? {}) as Record<string, unknown>;
  for (const key of ['orgId', 'companyId', 'supplierId', 'date', 'inputHash']) {
    if (typeof d[key] !== 'string') throw new TypeError('expected { orgId, companyId, supplierId, date, inputHash }');
  }
  return { orgId: d.orgId as string, companyId: d.companyId as string, supplierId: d.supplierId as string, date: d.date as string, inputHash: d.inputHash as string };
}

// Hash of exactly what the model sees, so the same open rows are never sent twice.
export const mapItemsInputHash = (input: MapItemsInput) => {
  const { system, user } = mapItems.render(input);
  return createHash('sha256').update(`${mapItems.version}\n${system}\n${user}`).digest('hex');
};

export interface MapItemsJobOptions {
  provider: Provider<MapItemsOutput>;
  providerName: string; // stored on agent_call
  model: string;
}

export const mapItemsJob = ({ provider, providerName, model }: MapItemsJobOptions): JobDef<MapItemsPayload> =>
  defineAgentJob<MapItemsPayload, MapItemsOutput>({
    name: 'agent.map_items',
    parse: parseMapItemsPayload,
    key: (p) => `${p.supplierId}:${p.inputHash}`,
    retry: { limit: 3, backoff: { delaySeconds: 30, maxSeconds: 600 } },
    expireInSeconds: 300,
    deadLetter: 'agent.map_items.dead',
    agent: (p) => ({
      companyId: p.companyId,
      task: mapItems.name,
      subjectType: 'supplier',
      subjectId: p.supplierId,
      subjectVersion: null,
      promptVersion: mapItems.version,
      provider: providerName,
      model,
      inputHash: p.inputHash,
    }),
    provider,
    handler: async (trx, p, output, { callId }) => {
      const input = await loadMapItemsInput(trx, p.supplierId, p.date);
      if (!input) return; // every row was decided or proposed for meanwhile
      const { accepted } = verifyItemProposals(output, input);
      await recordItemProposals(trx, callId, p.supplierId, accepted);
    },
  });

// Orchestrator side, inside the transaction that opened the rows (after
// mapSupplierLines). null when the supplier has nothing open for the agent.
export async function enqueueMapItems(
  trx: Tx,
  job: JobDef<MapItemsPayload>,
  scope: { orgId: string; companyId: string; supplierId: string; date: string }
): Promise<string | null> {
  const input = await loadMapItemsInput(trx, scope.supplierId, scope.date);
  if (!input) return null;
  return job.send(trx, { ...scope, inputHash: mapItemsInputHash(input) });
}
