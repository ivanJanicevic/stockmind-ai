# ADR 005: OCR for delivery-note photos and scanned invoices

**Status:** proposed, decided after the bake-off in [E09-T1](../epics/E09-receiving-capture.md) · **Epic:** [E09](../epics/E09-receiving-capture.md)

## Context
Delivery notes arrive on paper, often thermal and crumpled, sometimes handwritten, in Serbian Latin or Cyrillic. `src/pdf.ts` only handles text PDFs. The OCR output must provide lines with positions (page, line, bounding box), so `verifyNote` can check every extracted value against it and the UI can highlight the source region.

## Options
1. **A cloud document-OCR service** with Serbian support. Line and box output, cheap per page. Support for Serbian, especially Cyrillic, is **verify** per vendor.
2. **Vision-LLM transcription** into lines. Robust on messy photos, but it may "fix" text, and a quote check against its own transcription is weaker.
3. **Self-hosted open-source OCR.** No data leaves our cloud, more ops work, and accuracy on thermal paper is uncertain.

## Decision process
- Run a bake-off on about 200 real, consented photos from the pilot cafés ([E14-T2](../epics/E14-pilot-program.md)).
- Measure:
  - character accuracy on quantities, codes and dates;
  - verification pass rate;
  - cost per page;
  - latency;
  - EU processing terms.
- If no single option wins, combine them: OCR for the text layer, and an LLM only for structuring that text.

## Consequences
- The chosen vendor goes on the sub-processor list.
- `document_text` stays vendor-neutral, so the vendor can be swapped later.
