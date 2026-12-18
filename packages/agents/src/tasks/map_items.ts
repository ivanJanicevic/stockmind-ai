// Item mapper: proposes one of our items for supplier lines that code could not
// map (no supplier code seen before). It only proposes: every proposal is
// stored with its agent_call_id and applied only when a person confirms it
// (packages/db repositories/items.ts). It never creates items; "" means no
// item fits.

import { extractJson, isObject, isString, quoteInSource, type Parsed } from '../../../domain/src/parsing.js';
import type { AgentTask } from '../runtime.js';
import { obj, str } from './shared.js';

export interface MapItemsInput {
  supplier: string; // the supplier's name, as on file
  items: readonly { code: string; name: string; unit: string; recipeUnit: string }[]; // our items
  // Lines to map. text is the whole printed line (a verified quote from the
  // invoice or delivery note); id is ours.
  lines: readonly { id: string; code: string; name: string; unit: string; text: string }[];
}

export type Confidence = 'high' | 'medium' | 'low';
const CONFIDENCE: readonly Confidence[] = ['high', 'medium', 'low'];

export interface ItemProposal {
  line: string; // input line id
  item: string; // our item code
  confidence: Confidence;
  quote: string; // copied from the line's printed text
}

export interface MapItemsOutput {
  proposals: ItemProposal[];
}

export const ITEM_MAPPER = `
You help a bookkeeper set up the master data of a small Serbian café.

INPUT
- <items>: the café's own items, each with "code", "name", "unit" (as counted) and "recipeUnit".
- <lines>: supplier lines that are not linked to an item yet, each with "id", the supplier's "code" ("" if none was printed), "name", "unit" and "text" (the whole printed line).

TASK
For each line, pick the one item in <items> that is the same goods. Pack size and brand may differ from the item name; the goods must be the same.

OUTPUT
{ "proposals": [ { "line": the line "id", "item": an item "code" or "" if none fits, "confidence": "high" | "medium" | "low", "quote": the part of the line "text" that shows it is this item } ] }

RULES
- One proposal per line, for every line. Use only codes from <items>; never invent an item. If nothing fits, "item" is "".
- "quote" is copied character for character from that line's "text".
- "high" only when the line clearly names the same goods; "low" when you are guessing.
- A person confirms every proposal. Return only the JSON object, no prose, no code fences.`;

export const MAP_ITEMS_SCHEMA = obj({
  proposals: {
    type: 'array',
    items: obj({ line: str, item: str, confidence: { type: 'string', enum: [...CONFIDENCE] }, quote: str }),
  },
});

export const mapItemsMessage = (input: MapItemsInput) =>
  [
    `<supplier>${input.supplier}</supplier>`,
    `<items>\n${JSON.stringify(input.items, null, 1)}\n</items>`,
    `<lines>\n${JSON.stringify(input.lines, null, 1)}\n</lines>`,
  ].join('\n\n');

// Shape only; references and quotes are checked by verifyItemProposals.
// Proposals with item "" (nothing fits) are dropped: the line stays open.
export function parseItemProposals(raw: string): Parsed<MapItemsOutput> {
  try {
    const json = extractJson(raw);
    if (!isObject(json) || !Array.isArray(json.proposals)) throw new Error('answer must be { proposals: [...] }');
    const proposals: ItemProposal[] = [];
    for (const [i, p] of json.proposals.entries()) {
      if (!isObject(p) || !isString(p.line) || typeof p.item !== 'string' || typeof p.quote !== 'string' || !CONFIDENCE.includes(p.confidence as Confidence)) {
        throw new Error(`proposals[${i}] must be { line, item, confidence: high | medium | low, quote }`);
      }
      if (p.item.trim() === '') continue;
      proposals.push({ line: p.line, item: p.item.trim(), confidence: p.confidence as Confidence, quote: p.quote });
    }
    return { ok: true, value: { proposals } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Splits the proposals into the ones that may be stored and the problems with
// the rest: an unknown line or item, a second proposal for a line, or a quote
// that is not on the line.
export function verifyItemProposals(out: MapItemsOutput, input: MapItemsInput): { accepted: ItemProposal[]; problems: string[] } {
  const lines = new Map(input.lines.map((l) => [l.id, l]));
  const items = new Set(input.items.map((it) => it.code));
  const seen = new Set<string>();
  const accepted: ItemProposal[] = [];
  const problems: string[] = [];
  for (const p of out.proposals) {
    const line = lines.get(p.line);
    if (!line) problems.push(`line ${p.line}: not in the input`);
    else if (seen.has(p.line)) problems.push(`line ${p.line}: more than one proposal`);
    else if (!items.has(p.item)) problems.push(`line ${p.line}: item ${p.item} is not one of our items`);
    else if (!quoteInSource(p.quote, line.text)) problems.push(`line ${p.line}: quote "${p.quote}" is not on the line`);
    else accepted.push(p);
    seen.add(p.line);
  }
  return { accepted, problems };
}

export const mapItems: AgentTask<MapItemsInput, MapItemsOutput> = {
  name: 'map_items',
  version: 'map_items@1',
  route: 'cheap_text',
  render: (input) => ({ system: ITEM_MAPPER, user: mapItemsMessage(input) }),
  schema: MAP_ITEMS_SCHEMA,
  parse: (raw) => parseItemProposals(raw),
  verify: (out, input) => verifyItemProposals(out, input).problems,
};
