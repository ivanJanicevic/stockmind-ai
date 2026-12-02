// Gives the synthetic bank accounts valid control digits (ISO 7064 MOD 97-10,
// see packages/domain/src/validation.ts). Only the last 2 digits change; bank
// code and account number stay. Patches the supplier master, the extracted text
// and the account printed in every invoice / delivery-note PDF (same technique
// as scripts/make-corrected-invoice.ts: decode the page's content stream, edit
// the text, re-encode with the same filters, rebuild the xref).
// Accounts that are already valid are left alone, so re-running changes nothing.
// Run: npx tsx scripts/fix-account-check-digits.ts

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';

const ACCOUNT = /\b(\d{3})-(\d{13})-(\d{2})\b/g;
const control = (bank: string, number: string) => String(98 - Number((BigInt(bank + number) * 100n) % 97n)).padStart(2, '0');
const mapping = new Map<string, string>();

function fixAccounts(text: string): string {
  return text.replace(ACCOUNT, (old, bank: string, number: string) => {
    const fixed = `${bank}-${number}-${control(bank, number)}`;
    if (fixed !== old) mapping.set(old, fixed);
    return fixed;
  });
}

function ascii85Decode(text: string): Buffer {
  const clean = text.replace(/\s/g, '').replace(/~>$/, '');
  const out: number[] = [];
  let group: number[] = [];
  const flush = (n: number) => {
    let v = 0;
    for (const d of group) v = v * 85 + d;
    out.push(...[v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].slice(0, n));
  };
  for (const ch of clean) {
    if (ch === 'z' && !group.length) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      flush(4);
      group = [];
    }
  }
  if (group.length) {
    const n = group.length - 1;
    while (group.length < 5) group.push(84);
    flush(n);
  }
  return Buffer.from(out);
}

function ascii85Encode(data: Buffer): string {
  let out = '';
  for (let i = 0; i < data.length; i += 4) {
    const chunk = data.subarray(i, i + 4);
    const n = chunk.length;
    let v = 0;
    for (let j = 0; j < 4; j++) v = v * 256 + (chunk[j] ?? 0);
    if (n === 4 && v === 0) {
      out += 'z';
      continue;
    }
    const digits: string[] = [];
    for (let j = 0; j < 5; j++) {
      digits.unshift(String.fromCharCode((v % 85) + 33));
      v = Math.floor(v / 85);
    }
    out += digits.slice(0, n + 1).join('');
  }
  return out.replace(/(.{64})/g, '$1\n') + '~>';
}

function patchPdf(path: string): boolean {
  const pdf = readFileSync(path);
  const s = pdf.toString('latin1');
  const objects = [...s.matchAll(/(\d+) 0 obj\b/g)].map((m) => ({ id: Number(m[1]), start: m.index!, end: s.indexOf('endobj', m.index!) + 'endobj'.length }));
  const contentsId = Number(/\/Contents (\d+) 0 R/.exec(s)![1]);
  const contents = objects.find((o) => o.id === contentsId)!;
  const body = s.slice(contents.start, contents.end);
  const a85 = /\/ASCII85Decode/.test(body.slice(0, body.indexOf('stream')));
  const head = /stream\r?\n/.exec(body)!;
  const raw = body.slice(head.index + head[0].length, body.lastIndexOf('endstream')).replace(/\r?\n$/, '');
  const text = inflateSync(a85 ? ascii85Decode(raw) : Buffer.from(raw, 'latin1')).toString('latin1');
  const fixed = fixAccounts(text);
  if (fixed === text) return false;

  const deflated = deflateSync(Buffer.from(fixed, 'latin1'));
  const stream = a85 ? Buffer.from(ascii85Encode(deflated), 'latin1') : deflated;
  const filter = a85 ? '[ /ASCII85Decode /FlateDecode ]' : '/FlateDecode';
  const parts: Buffer[] = [pdf.subarray(0, objects[0]!.start)];
  const offsets = new Map<number, number>();
  let size = parts[0]!.length;
  for (const o of objects) {
    offsets.set(o.id, size);
    const chunk =
      o.id === contentsId
        ? Buffer.concat([Buffer.from(`${o.id} 0 obj\n<< /Filter ${filter} /Length ${stream.length} >>\nstream\n`, 'latin1'), stream, Buffer.from('\nendstream\nendobj', 'latin1')])
        : pdf.subarray(o.start, o.end);
    parts.push(chunk, Buffer.from('\n'));
    size += chunk.length + 1;
  }
  const maxId = Math.max(...objects.map((o) => o.id));
  const xref = ['xref', `0 ${maxId + 1}`, '0000000000 65535 f ', ...Array.from({ length: maxId }, (_, i) => `${String(offsets.get(i + 1) ?? 0).padStart(10, '0')} 00000 n `)];
  const trailer = /trailer\s*<<([\s\S]*?)>>\s*startxref/.exec(s)![1]!.replace(/\/Size \d+/, `/Size ${maxId + 1}`).replace(/\/Prev \d+/, '');
  parts.push(Buffer.from(`${xref.join('\n')}\ntrailer\n<<${trailer}>>\nstartxref\n${size}\n%%EOF\n`, 'latin1'));
  writeFileSync(path, Buffer.concat(parts));
  return true;
}

function patchText(path: string): boolean {
  const text = readFileSync(path, 'utf8');
  const fixed = fixAccounts(text);
  if (fixed !== text) writeFileSync(path, fixed);
  return fixed !== text;
}

const files = (dir: string, ext: string) => readdirSync(dir).filter((f) => f.endsWith(ext)).sort().map((f) => `${dir}/${f}`);
for (const path of [...files('data/fakture', '.pdf'), ...files('data/otpremnice', '.pdf'), ...files('data/korekcije', '.pdf')]) {
  console.log(`${patchPdf(path) ? 'patched' : 'unchanged'} ${path}`);
}
for (const path of ['data/dobavljaci.json', ...files('data/text', '.txt')]) {
  console.log(`${patchText(path) ? 'patched' : 'unchanged'} ${path}`);
}
for (const [old, fixed] of mapping) console.log(`${old} -> ${fixed}`);
