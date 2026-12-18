// Where a number comes from. Every check, analytics row, planning row and
// finding carries at least one SourceRef, so the UI can open the exact spot:
// a UBL element, a text-layer line, an OCR box, a database row or a human edit.

export type SourceRef = {
  documentId?: string; // stored document (invoice, note, POS export…)
  sha256?: string; // hash of the exact bytes cited
  locator:
    | { kind: 'ubl'; xpath: string }
    | { kind: 'line'; n: number } // text layer line, 1-based (0: the line isn't known, the document as a whole)
    // bbox is [x0, y0, x1, y1] normalised to 0–1, relative to the page, so a
    // change of OCR vendor doesn't break stored refs.
    | { kind: 'ocr'; page: number; line: number; bbox: [number, number, number, number] }
    | { kind: 'row'; table: string; id: string; version?: number } // id '' cites the whole table
    | { kind: 'user'; userId: string; at: string };
  quote?: string; // the printed text, when there is one
};

// How a reference is printed in reports, CSVs, agent messages and the
// dashboard. For the synthetic dataset this is the old string form:
// "nabavne_cene.csv:45", "dobavljaci.json", 'text/otpremnica-03-….txt: "…"'.
export function formatRef(ref: SourceRef): string {
  const s = where(ref);
  return ref.quote !== undefined ? `${s}: "${ref.quote}"` : s;
}

function where({ documentId: doc = '', locator: l }: SourceRef): string {
  switch (l.kind) {
    case 'row':
      return `${l.table}${l.id ? `:${l.id}` : ''}${l.version !== undefined ? `@v${l.version}` : ''}`;
    case 'line':
      return l.n ? `${doc}:${l.n}` : doc;
    case 'ubl':
      return `${doc}#${l.xpath}`;
    case 'ocr':
      return `${doc} p${l.page} l${l.line}`;
    case 'user':
      return `edited by ${l.userId} at ${l.at}`;
  }
}

export function isSourceRef(value: unknown): value is SourceRef {
  const locator = (value as { locator?: { kind?: unknown } } | null)?.locator;
  return typeof value === 'object' && value !== null && typeof locator === 'object' && locator !== null && typeof locator.kind === 'string';
}

// JSON.stringify replacer that prints every SourceRef as formatRef does, so
// agents, the dashboard and the figure guard see the same text as before.
export const refsAsText = (_key: string, value: unknown): unknown => (isSourceRef(value) ? formatRef(value) : value);

// Drops repeated references (same printed form), keeping the first.
export function uniqueRefs(refs: SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = formatRef(r);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// One citation for many rows, built from the rows' own sources:
// "promet_….csv:12..980 (55 rows, code 106)" = first and last row in the order
// given (callers pass rows sorted), the row count and an optional note.
// Rows from different tables or documents can't share a span, so there is one
// span per table (same documentId and table), in order of first appearance.
// Sources that aren't table rows (document lines, OCR boxes, edits) can't be
// spanned either and are cited one by one, without repeats. No rows → [].
export function spanRef(rows: readonly { source: SourceRef }[], note?: string): SourceRef[] {
  const groups = new Map<string, SourceRef[]>();
  for (const { source } of rows) {
    const l = source.locator;
    const key = l.kind === 'row' ? `row|${source.documentId ?? ''}|${l.table}` : `ref|${formatRef(source)}`;
    const group = groups.get(key);
    if (group) group.push(source);
    else groups.set(key, [source]);
  }
  return [...groups.values()].map((refs): SourceRef => {
    const first = refs[0]!;
    const last = refs.at(-1)!;
    if (first.locator.kind !== 'row' || last.locator.kind !== 'row') return first;
    const id = `${first.locator.id}..${last.locator.id} (${refs.length} rows${note ? `, ${note}` : ''})`;
    return { ...(first.documentId !== undefined ? { documentId: first.documentId } : {}), locator: { kind: 'row', table: first.locator.table, id } };
  });
}
