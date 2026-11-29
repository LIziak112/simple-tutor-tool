import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { ATTACHMENT_MAX_UPLOAD_BYTES, type AttachmentFormat } from '@tutor/contract';

export class HostAttachmentError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500) { super(message); }
}
function unsupported(): never { throw new HostAttachmentError('ATTACHMENT_UNSUPPORTED_TYPE', '只支持有效的 PDF / docx 原件；文件结构或解析预算不满足要求。', 415); }
const MAX_DOCX_ENTRIES = 2048;
const MAX_DOCX_EXPANDED_BYTES = 40 * 1024 * 1024;
const MAX_XML_ELEMENTS = 250_000;
const MAX_XML_DEPTH = 128;
const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const RELATIONSHIP_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const WORD_NAMESPACES = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const OFFICE_RELATIONS = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument', 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument']);
const DOCUMENT_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';

function validPdf(bytes: Buffer): boolean {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.subarray(0, 16).toString('latin1'))) return false;
  const end = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(bytes.subarray(Math.max(0, bytes.length - 4096)).toString('latin1'));
  if (!end) return false;
  const offset = Number(end[1]);
  if (!Number.isSafeInteger(offset) || offset < 8 || offset >= bytes.length) return false;
  const start = bytes.subarray(offset, Math.min(offset + 128, bytes.length)).toString('latin1');
  return /^xref\s/.test(start) || /^\d+\s+\d+\s+obj\s*<</.test(start);
}

function xml(bytes: Buffer, onTag: (tag: SaxesTagNS, depth: number) => void): void {
  let text: string;
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch { return unsupported(); }
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0; let elements = 0;
  parser.on('doctype', () => unsupported());
  parser.on('error', () => unsupported());
  parser.on('opentag', tag => {
    depth += 1; elements += 1;
    if (depth > MAX_XML_DEPTH || elements > MAX_XML_ELEMENTS || Object.keys(tag.attributes).length > 128) unsupported();
    onTag(tag, depth);
  });
  parser.on('closetag', () => { depth -= 1; });
  // Feeding bounded chunks avoids retaining unbounded text or attribute tokens in the parser.
  for (let offset = 0; offset < text.length; offset += 8192) parser.write(text.slice(offset, offset + 8192));
  parser.close();
}
function attribute(tag: SaxesTagNS, name: string): string | undefined {
  const value = tag.attributes[name];
  return value?.uri === '' ? value.value : undefined;
}
function portableEntry(name: string): boolean {
  if (name.length > 512 || name.includes('\\') || /[\x00-\x1f\x7f:]/.test(name)) return false;
  const parts = name.replace(/\/$/, '').split('/');
  return parts.length <= 16 && parts.every(part => part.length > 0 && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

async function validDocx(bytes: Buffer): Promise<void> {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true });
  const names = new Set<string>(); let total = 0; let count = 0;
  let documentType = false; let relationship = false; let document = false;
  try {
    if (zip.entryCount > MAX_DOCX_ENTRIES) unsupported();
    for await (const entry of zip.eachEntry()) {
      count += 1;
      const name = entry.fileName; const key = name.replace(/\/$/, '').toLowerCase();
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      const directory = name.endsWith('/');
      if (count > MAX_DOCX_ENTRIES || !portableEntry(name) || names.has(key) || entry.isEncrypted()
        || (entry.compressionMethod !== 0 && entry.compressionMethod !== 8)
        || (mode !== 0 && mode !== (directory ? 0x4000 : 0x8000))
        || /(?:^|\/)(?:vbaproject\.bin|activex|embeddings)(?:\/|$)/i.test(name)) unsupported();
      names.add(key);
      total += entry.uncompressedSize;
      if (entry.uncompressedSize > ATTACHMENT_MAX_UPLOAD_BYTES || total > MAX_DOCX_EXPANDED_BYTES || (directory && entry.uncompressedSize !== 0)) unsupported();
      const stream = await zip.openReadStreamPromise(entry);
      let size = 0; let checksum = 0; const parts: Buffer[] = [];
      const isXml = /\.(?:xml|rels)$/i.test(name);
      try {
        for await (const chunk of stream) {
          if (!Buffer.isBuffer(chunk)) unsupported();
          size += chunk.length;
          if (size > entry.uncompressedSize || size > ATTACHMENT_MAX_UPLOAD_BYTES) unsupported();
          checksum = crc32(chunk, checksum);
          if (isXml) parts.push(chunk);
        }
      } finally { stream.destroy(); }
      if (size !== entry.uncompressedSize || checksum !== entry.crc32) unsupported();
      if (!isXml) continue;
      xml(Buffer.concat(parts), (tag, depth) => {
        if (name === '[Content_Types].xml') {
          if (depth === 1 && (tag.local !== 'Types' || tag.uri !== CONTENT_NS)) unsupported();
          if (tag.local === 'Override' && tag.uri === CONTENT_NS && attribute(tag, 'PartName') === '/word/document.xml' && attribute(tag, 'ContentType') === DOCUMENT_CONTENT_TYPE) documentType = true;
          if (attribute(tag, 'ContentType')?.toLowerCase().includes('macroenabled')) unsupported();
        } else if (name === '_rels/.rels') {
          if (depth === 1 && (tag.local !== 'Relationships' || tag.uri !== RELATIONSHIP_NS)) unsupported();
          if (tag.local === 'Relationship' && tag.uri === RELATIONSHIP_NS && OFFICE_RELATIONS.has(attribute(tag, 'Type') ?? '')) {
            if (!['word/document.xml', '/word/document.xml'].includes(attribute(tag, 'Target') ?? '') || attribute(tag, 'TargetMode') === 'External') unsupported();
            relationship = true;
          }
        } else if (name === 'word/document.xml' && depth === 1) {
          if (tag.local !== 'document' || !WORD_NAMESPACES.has(tag.uri)) unsupported();
          document = true;
        }
      });
    }
    if (!documentType || !relationship || !document) unsupported();
  } finally { zip.close(); }
}

export async function detectDocumentFormat(bytes: Buffer): Promise<AttachmentFormat> {
  if (bytes.length > ATTACHMENT_MAX_UPLOAD_BYTES) throw new HostAttachmentError('ATTACHMENT_TOO_LARGE', '资料不能超过 20 MB。', 413);
  if (validPdf(bytes)) return 'pdf';
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) return unsupported();
  try { await validDocx(bytes); return 'docx'; }
  catch (error) { if (error instanceof HostAttachmentError) throw error; return unsupported(); }
}

function png(bytes: Buffer): boolean {
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return false;
  let offset = 8; let imageData = false;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset); const end = offset + size + 12;
    if (end > bytes.length) return false;
    const kind = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    if (offset === 8) {
      if (kind !== 'IHDR' || size !== 13) return false;
      const width = bytes.readUInt32BE(offset + 8); const height = bytes.readUInt32BE(offset + 12);
      if (width === 0 || height === 0 || width * height > 40_000_000) return false;
    }
    if (kind === 'IDAT') imageData = true;
    if (kind === 'IEND') return size === 0 && imageData && end === bytes.length;
    offset = end;
  }
  return false;
}
function jpeg(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let offset = 2; let frame = false;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length) return false;
    if (marker === undefined || marker === 0xd9 || marker === 0x00) return false;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return false;
    if (marker === 0xda) return frame && size >= 6 && offset + size < bytes.length - 2;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (size < 8) return false;
      const height = bytes.readUInt16BE(offset + 3); const width = bytes.readUInt16BE(offset + 5);
      if (width === 0 || height === 0 || width * height > 40_000_000) return false;
      frame = true;
    }
    offset += size;
  }
  return false;
}
function webp(bytes: Buffer): boolean {
  if (bytes.length < 30 || bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let offset = 12; let data = false;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.subarray(offset, offset + 4).toString(); const size = bytes.readUInt32LE(offset + 4); const end = offset + 8 + size;
    if (end > bytes.length) return false;
    if (kind === 'VP8 ') {
      if (size < 10 || !bytes.subarray(offset + 11, offset + 14).equals(Buffer.from([157, 1, 42]))) return false;
      const width = bytes.readUInt16LE(offset + 14) & 0x3fff; const height = bytes.readUInt16LE(offset + 16) & 0x3fff;
      if (width === 0 || height === 0 || width * height > 40_000_000) return false;
      data = true;
    } else if (kind === 'VP8L') {
      if (size < 5 || bytes[offset + 8] !== 0x2f) return false;
      const dimensions = bytes.readUInt32LE(offset + 9); const width = (dimensions & 0x3fff) + 1; const height = ((dimensions >>> 14) & 0x3fff) + 1;
      if (width * height > 40_000_000) return false;
      data = true;
    }
    offset = end + (size % 2);
  }
  return data && offset === bytes.length;
}

export async function validateLegacyAttachmentBytes(bytes: Buffer, mimeType: string): Promise<void> {
  let valid = false;
  switch (mimeType) {
    case 'application/pdf': valid = validPdf(bytes); break;
    case 'image/png': valid = png(bytes); break;
    case 'image/jpeg': valid = jpeg(bytes); break;
    case 'image/webp': valid = webp(bytes); break;
    case 'text/plain':
    case 'text/markdown':
      try { valid = !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\0'); } catch { valid = false; }
      break;
  }
  if (!valid) throw new HostAttachmentError('VALIDATION_ERROR', '附件内容与声明类型不符或文件结构无效。', 400);
}
