// E02-T4: a prompt can't change without a version bump. Each task renders a
// fixed input; its promptHash (rendered messages plus schema) must equal the
// hash pinned for the task's current version. Old versions keep their pins,
// so a version number is never reused for another prompt.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { minor } from '../../domain/src/money.js';
import { extractNote, promptHash, replay, TASKS, type AgentTask } from '../src/index.js';

const NOTE = `PIB: 100000050
OTPREMNICA br. OPT-2026-11-0931
Datum otpremnice: 26.11.2026
1 OPT-CC-025 Coca-Cola 0,25 l staklo kom 96 30.06.2027 4 gajbe x 24`;

const INVOICE = `Osvežavajuća Pića Trade d.o.o.
PIB: 100000050
Račun broj: R-2026-1
1. OPT-CC-025 Coca-Cola 0,25 l staklo 96 kom 79,00 0% 20 9.100,80
Za uplatu RSD: 9.100,80`;

const PRICE_LIST = `Osvežavajuća Pića Trade d.o.o.
CENOVNIK br. C-2027-1
Važi od 01.01.2027
OPT-CC-025 Coca-Cola 0,25 l staklo kom 75,00 20%`;

const rows = { rows: [{ id: 'ROW-1', item: 'Mleko 1 l', oversold: true, shortfall: 140 }] };

type Inputs = { [K in keyof typeof TASKS]: Parameters<(typeof TASKS)[K]['render']>[0] };

// Fixed inputs. Changing one changes every pinned hash of its task, so don't.
const FIXTURES: Inputs = {
  extract_invoice: { file: 'r1.pdf', text: INVOICE },
  extract_note: { file: 'n1.pdf', text: NOTE },
  extract_price_list: { file: 'c1.pdf', text: PRICE_LIST },
  map_items: {
    supplier: 'Osvežavajuća Pića Trade d.o.o.',
    items: [{ code: 'coca_cola_025', name: 'Coca-Cola 0,25 l', unit: 'kom', recipeUnit: 'kom' }],
    lines: [{ id: 'L-1', code: 'OPT-CC-025', name: 'Coca-Cola 0,25 l staklo', unit: 'kom', text: '1. OPT-CC-025 Coca-Cola 0,25 l staklo 96 kom 79,00 0% 20 9.100,80' }],
  },
  analyst_stock: rows,
  analyst_sales: rows,
  analyst_margin: rows,
  planner: rows,
  draft_claim: {
    signature: 'Računovodstvo, Kafe Test',
    invoiceText: INVOICE,
    noteText: NOTE,
    failedChecks: [{ name: 'price', detail: 'OPT-CC-025 invoiced at 79,00, agreed 75,00', atStake: 384 }],
    supplier: { naziv: 'Osvežavajuća Pića Trade d.o.o.', email: 'prodaja@primer.rs' },
  },
  explain_hold: {
    invoiceNo: 'R-2026-1',
    supplier: 'Osvežavajuća Pića Trade d.o.o.',
    failedChecks: [{ name: 'price OPT-CC-025', detail: 'OPT-CC-025 invoiced at 79,00, agreed 75,00', impactRsd: minor(38400n) }],
  },
  digest: { items: new Map<string, unknown>([['F-1', { id: 'F-1', headline: 'Milk price up', rise: 120 }]]) },
};

// Placeholder for a version whose hash hasn't been computed yet: the test
// fails and prints the hash to paste in. Never commit it to main.
const UNPINNED = 'unpinned: run npm test and paste the printed hash';

// task version → promptHash of its fixture. Add a line for every new version;
// never edit or remove one.
const PINNED: Record<string, string> = {
  'extract_invoice@1': 'a98dbbd28a3de05c326ad287bda5087375ecf76c1872802e43fcfe776635374e',
  'extract_note@1': 'e8ed056c284ab5aaf9c6c55b8d0aaa43f1972bddf3a49421ada52328cdc22c99',
  'extract_price_list@1': UNPINNED, // TODO: no node_modules when this was added; replace with the hash the test prints
  'map_items@1': UNPINNED, // TODO: no node_modules when this was added; replace with the hash the test prints
  'analyst_stock@1': '47c7df51ba5692d8695da85b722aff221f56d980566fd55a2faf492c26d37b0a',
  'analyst_sales@1': '8da13ebf9a843de4ed4ece30bdbb2e72703e5d1cd12952069cd6e1753111b364',
  'analyst_margin@1': '840ead29c920048ede2d7ffcb87ca068fad7eb62e02e4160b16150cefc7c0777',
  'planner@1': 'c5f4f2533aee157f7d3547d57eff5b80f377e37a70474523fc5b06df0c6f8add',
  'draft_claim@1': '2ca63f2d0166eea4fa145925b928d5711c9810ad4a03a7fcac7a626c97337cb1',
  'explain_hold@1': UNPINNED, // TODO: no node_modules when this was added; replace with the hash the test prints
  'digest@1': '04ffbd88683bdd3aab038fd3dae4eccd2bb5811f13ad8496c3dab2a979c62d9e',
};

const nextVersion = (version: string) => version.replace(/@(\d+)$/, (_, n: string) => `@${Number(n) + 1}`);

for (const [name, task] of Object.entries(TASKS)) {
  test(`${name}: the prompt matches the hash pinned for ${task.version}`, () => {
    const input = FIXTURES[name as keyof Inputs];
    assert.ok(input, `${name} has no fixed input in FIXTURES`);
    const hash = promptHash(task as AgentTask<unknown, unknown>, input);
    const pinned = PINNED[task.version];
    assert.ok(pinned && pinned !== UNPINNED, `${task.version} has no pinned prompt hash: add '${task.version}': '${hash}' to PINNED in packages/agents/test/prompt-versions.test.ts`);
    assert.equal(
      hash,
      pinned,
      `The prompt of ${name} changed, but its version is still ${task.version}. Bump the version to ${nextVersion(task.version)} in the task module ` +
        `and add '${nextVersion(task.version)}': '${hash}' to PINNED (keep the old line). If the change was not meant, undo it.`
    );
  });
}

test('promptHash changes with one word of the prompt or a schema change', () => {
  const input = FIXTURES.extract_note;
  const base = promptHash(extractNote, input);
  const edited = { ...extractNote, render: (i: typeof input) => ({ ...extractNote.render(i), system: extractNote.render(i).system.replace('physically', 'actually') }) };
  assert.notEqual(promptHash(edited, input), base);
  assert.notEqual(promptHash({ ...extractNote, schema: { ...extractNote.schema, title: 'x' } }, input), base);
  assert.equal(promptHash(extractNote, { ...input }), base);
});

test('replay parses and verifies a stored answer for the input that rendered its prompt', () => {
  const input = FIXTURES.extract_note;
  const raw = JSON.stringify({
    noteNumber: { value: 'OPT-2026-11-0931', quote: 'OTPREMNICA br. OPT-2026-11-0931' },
    supplierPib: { value: '100000050', quote: 'PIB: 100000050' },
    deliveryDate: { value: '2026-11-26', quote: 'Datum otpremnice: 26.11.2026' },
    lines: [
      {
        code: 'OPT-CC-025',
        name: 'Coca-Cola 0,25 l staklo',
        unit: 'kom',
        quantity: 96,
        expiryDate: '2027-07-30',
        quote: '1 OPT-CC-025 Coca-Cola 0,25 l staklo kom 96 30.06.2027 4 gajbe x 24',
      },
    ],
  });
  const replayed = replay(extractNote, input, { inputHash: promptHash(extractNote, input), raw });
  assert.ok(replayed.ok);
  if (!replayed.ok) return;
  assert.equal(replayed.value.noteNumber.value, 'OPT-2026-11-0931');
  assert.equal(replayed.problems.length, 1); // the expiry read is not in the row

  assert.equal(replay(extractNote, input, { inputHash: promptHash(extractNote, input), raw: 'no answer' }).ok, false);
  const other = replay(extractNote, { ...input, text: `${NOTE}\n` }, { inputHash: promptHash(extractNote, input), raw });
  assert.ok(!other.ok && /answer was given to prompt/.test(other.error));
});
