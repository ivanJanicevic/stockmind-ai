// Upload limits: which files may be stored as documents. The type comes from
// the bytes (magic bytes), never from a file name or a Content-Type header;
// anything else is rejected with a message the uploader can act on.
// Malware scanning is not built yet (OQ-42).

const MB = 1_000_000;

export interface FileType {
  mediaType: string;
  label: string;
  maxBytes: number;
}

// PDFs keep the prototype's 5 MB (src/dashboard.ts MAX_UPLOAD_BYTES); phone
// photos and exports get more.
export const FILE_TYPES = {
  pdf: { mediaType: 'application/pdf', label: 'PDF', maxBytes: 5 * MB },
  xml: { mediaType: 'application/xml', label: 'XML', maxBytes: 5 * MB },
  jpeg: { mediaType: 'image/jpeg', label: 'JPEG', maxBytes: 20 * MB },
  png: { mediaType: 'image/png', label: 'PNG', maxBytes: 20 * MB },
  heic: { mediaType: 'image/heic', label: 'HEIC', maxBytes: 20 * MB },
  csv: { mediaType: 'text/csv', label: 'CSV', maxBytes: 20 * MB },
  xlsx: { mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'XLSX', maxBytes: 20 * MB },
} as const satisfies Record<string, FileType>;

const ALLOWED = Object.values(FILE_TYPES)
  .map((t) => t.label)
  .join(', ');

export class UploadRejected extends Error {
  override name = 'UploadRejected';
}

const startsWith = (bytes: Uint8Array, magic: number[], at = 0) => magic.every((b, i) => bytes[at + i] === b);
const ascii = (bytes: Uint8Array, from: number, to: number) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1', from, to);

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']);

// Text: valid UTF-8 (an optional BOM) with no NUL bytes.
function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function detect(bytes: Uint8Array): FileType | undefined {
  if (ascii(bytes, 0, 5) === '%PDF-') return FILE_TYPES.pdf;
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return FILE_TYPES.jpeg;
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return FILE_TYPES.png;
  if (ascii(bytes, 4, 8) === 'ftyp' && HEIC_BRANDS.has(ascii(bytes, 8, 12))) return FILE_TYPES.heic;
  // A ZIP is an XLSX only if it has the workbook part (entry names are stored
  // uncompressed), so a .docx or any other ZIP is not accepted.
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).includes('xl/workbook.xml') ? FILE_TYPES.xlsx : undefined;
  if (!isText(bytes)) return undefined;
  const head = new TextDecoder().decode(bytes.subarray(0, 256)).replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('<') ? FILE_TYPES.xml : FILE_TYPES.csv;
}

// The file's type, or UploadRejected saying what is wrong.
export function checkUpload(bytes: Uint8Array): FileType {
  if (bytes.byteLength === 0) throw new UploadRejected('The file is empty.');
  const type = detect(bytes);
  if (!type) throw new UploadRejected(`This file type is not accepted. Allowed: ${ALLOWED}.`);
  if (bytes.byteLength > type.maxBytes) {
    throw new UploadRejected(`The ${type.label} file is too large: ${(bytes.byteLength / MB).toFixed(1)} MB, the limit is ${type.maxBytes / MB} MB.`);
  }
  return type;
}
