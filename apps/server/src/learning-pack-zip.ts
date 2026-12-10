import { promisify } from 'node:util';
import zlib from 'node:zlib';

const deflateRawAsync = promisify(zlib.deflateRaw);

export interface LearningPackZipEntry {
  readonly path: string;
  readonly bytes: Buffer;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC32_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function assertPortablePath(entryPath: string): void {
  const segments = entryPath.split('/');
  if (
    entryPath.length === 0 ||
    entryPath.startsWith('/') ||
    entryPath.includes('\\') ||
    /^[a-zA-Z]:/.test(entryPath) ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new Error(`ZIP entry path is not portable: ${entryPath}`);
  }
}

function dosDateTime(iso: string): { readonly date: number; readonly time: number } {
  const parsed = new Date(iso);
  const value = Number.isNaN(parsed.getTime()) ? new Date('1980-01-01T00:00:00.000Z') : parsed;
  const year = Math.min(2107, Math.max(1980, value.getUTCFullYear()));
  const month = value.getUTCMonth() + 1;
  const day = value.getUTCDate();
  const hours = value.getUTCHours();
  const minutes = value.getUTCMinutes();
  const seconds = Math.floor(value.getUTCSeconds() / 2);
  return {
    date: ((year - 1980) << 9) | (month << 5) | day,
    time: (hours << 11) | (minutes << 5) | seconds,
  };
}

function appendZipRecord(
  state: {
    readonly localParts: Buffer[];
    readonly centralParts: Buffer[];
    localOffset: number;
    readonly stamp: { readonly date: number; readonly time: number };
  },
  name: Buffer,
  uncompressedBytes: Buffer,
  compressed: Buffer,
): void {
  const checksum = crc32(uncompressedBytes);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt16LE(state.stamp.time, 10);
  localHeader.writeUInt16LE(state.stamp.date, 12);
  localHeader.writeUInt32LE(checksum, 14);
  localHeader.writeUInt32LE(compressed.byteLength, 18);
  localHeader.writeUInt32LE(uncompressedBytes.byteLength, 22);
  localHeader.writeUInt16LE(name.byteLength, 26);
  localHeader.writeUInt16LE(0, 28);
  state.localParts.push(localHeader, name, compressed);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0x0800, 8);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt16LE(state.stamp.time, 12);
  centralHeader.writeUInt16LE(state.stamp.date, 14);
  centralHeader.writeUInt32LE(checksum, 16);
  centralHeader.writeUInt32LE(compressed.byteLength, 20);
  centralHeader.writeUInt32LE(uncompressedBytes.byteLength, 24);
  centralHeader.writeUInt16LE(name.byteLength, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(state.localOffset, 42);
  state.centralParts.push(centralHeader, name);

  state.localOffset += localHeader.byteLength + name.byteLength + compressed.byteLength;
}

function finalizeZipArchive(
  entryCount: number,
  state: {
    readonly localParts: readonly Buffer[];
    readonly centralParts: readonly Buffer[];
    readonly localOffset: number;
  },
): Buffer {
  const centralDirectory = Buffer.concat(state.centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entryCount, 8);
  end.writeUInt16LE(entryCount, 10);
  end.writeUInt32LE(centralDirectory.byteLength, 12);
  end.writeUInt32LE(state.localOffset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...state.localParts, centralDirectory, end]);
}

function prepareZipEntryName(seen: Set<string>, entryPath: string): Buffer {
  assertPortablePath(entryPath);
  if (seen.has(entryPath)) throw new Error(`Duplicate ZIP entry path: ${entryPath}`);
  seen.add(entryPath);
  const name = Buffer.from(entryPath, 'utf8');
  if (name.byteLength > 0xffff) throw new Error(`ZIP entry path is too long: ${entryPath}`);
  return name;
}

/** Builds a deterministic, UTF-8, non-ZIP64 archive using synchronous raw DEFLATE entries. */
export function createLearningPackZip(
  entries: readonly LearningPackZipEntry[],
  generatedAt: string,
): Buffer {
  if (entries.length > 0xffff) {
    throw new Error('ZIP entry count exceeds the non-ZIP64 limit.');
  }
  const seen = new Set<string>();
  const state = {
    localParts: [] as Buffer[],
    centralParts: [] as Buffer[],
    localOffset: 0,
    stamp: dosDateTime(generatedAt),
  };
  for (const entry of entries) {
    const name = prepareZipEntryName(seen, entry.path);
    const compressed = zlib.deflateRawSync(entry.bytes, { level: 6 });
    appendZipRecord(state, name, entry.bytes, compressed);
  }
  return finalizeZipArchive(entries.length, state);
}

/** Builds an identical deterministic ZIP archive asynchronously using libuv thread-pool DEFLATE. */
export async function createLearningPackZipAsync(
  entries: readonly LearningPackZipEntry[],
  generatedAt: string,
): Promise<Buffer> {
  if (entries.length > 0xffff) {
    throw new Error('ZIP entry count exceeds the non-ZIP64 limit.');
  }
  const seen = new Set<string>();
  const state = {
    localParts: [] as Buffer[],
    centralParts: [] as Buffer[],
    localOffset: 0,
    stamp: dosDateTime(generatedAt),
  };
  for (const entry of entries) {
    const name = prepareZipEntryName(seen, entry.path);
    const compressed = await deflateRawAsync(entry.bytes, { level: 6 });
    appendZipRecord(state, name, entry.bytes, compressed);
  }
  return finalizeZipArchive(entries.length, state);
}
