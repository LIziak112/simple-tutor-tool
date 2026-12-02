import { crc32, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_SCANLINE_BYTES = 64 * 1024 * 1024;
const MAX_PIXELS = 32 * 1024 * 1024;
const MAX_DIMENSION = 32768;
const MAX_CHUNKS = 16384;

const COLOR_TYPES = new Map([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { channels: 3, depths: [8, 16] }],
  [3, { channels: 1, depths: [1, 2, 4, 8] }],
  [4, { channels: 2, depths: [8, 16] }],
  [6, { channels: 4, depths: [8, 16] }],
]);

const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;

function readHeader(data: Buffer) {
  if (data.length !== 13) return null;
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const depth = data.readUInt8(8);
  const color = data.readUInt8(9);
  const interlace = data.readUInt8(12);
  const format = COLOR_TYPES.get(color);
  if (!width || !height || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS
    || !format?.depths.includes(depth) || data[10] !== 0 || data[11] !== 0 || interlace > 1) return null;
  return { width, height, depth, color, channels: format.channels, interlace };
}

type PngHeader = NonNullable<ReturnType<typeof readHeader>>;

function paeth(left: number, above: number, corner: number): number {
  const prediction = left + above - corner;
  const dl = Math.abs(prediction - left);
  const da = Math.abs(prediction - above);
  const dc = Math.abs(prediction - corner);
  if (dl <= da && dl <= dc) return left;
  return da <= dc ? above : corner;
}

function decodeIndexedRow(row: Buffer, previous: Buffer | undefined, filter: number, width: number, depth: number, colors: number) {
  // For an indexed PNG, the filter operates on bytes even when indices are packed into sub-byte pixels.
  for (let offset = 0; filter !== 0 && offset < row.length; offset++) {
    const left = row[offset - 1] ?? 0;
    const above = previous?.[offset] ?? 0;
    const corner = previous?.[offset - 1] ?? 0;
    let predictor: number;
    switch (filter) {
      case 1: predictor = left; break;
      case 2: predictor = above; break;
      case 3: predictor = (left + above) >>> 1; break;
      default: predictor = paeth(left, above, corner); break;
    }
    row.writeUInt8((row.readUInt8(offset) + predictor) & 255, offset);
  }
  const mask = (1 << depth) - 1;
  for (let pixel = 0; pixel < width; pixel++) {
    const bit = pixel * depth;
    if (((row.readUInt8(bit >>> 3) >>> (8 - depth - (bit & 7))) & mask) >= colors) return false;
  }
  return true;
}

function hasCompleteImage(header: PngHeader, data: readonly Buffer[], paletteSize: number): boolean {
  const { width, height, interlace, depth, channels, color } = header;
  const geometry = interlace === 1 ? ADAM7 : [[0, 0, 1, 1]] as const;
  const passes = geometry.flatMap(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx);
    const rows = Math.ceil((height - y) / dy);
    return columns > 0 && rows > 0 ? [{ columns, rows, stride: Math.ceil(columns * channels * depth / 8) + 1 }] : [];
  });
  const byteCount = passes.reduce((total, pass) => total + pass.rows * pass.stride, 0);
  if (byteCount > MAX_SCANLINE_BYTES) return false;
  const compressed = Buffer.concat(data);
  let decoded: Buffer;
  try {
    // The Node types only describe the Buffer overload. Validate the info result at the boundary.
    const result: unknown = inflateSync(compressed, { maxOutputLength: byteCount, info: true });
    if (!result || typeof result !== 'object' || !('buffer' in result) || !Buffer.isBuffer(result.buffer)
      || !('engine' in result) || !result.engine || typeof result.engine !== 'object'
      || !('bytesWritten' in result.engine) || result.engine.bytesWritten !== compressed.length
      || result.buffer.length !== byteCount) return false;
    decoded = result.buffer;
  } catch (error) {
    if (error instanceof Error && 'code' in error && (
      error.code === 'Z_DATA_ERROR' || error.code === 'Z_BUF_ERROR' || error.code === 'Z_NEED_DICT'
      || error.code === 'ERR_BUFFER_TOO_LARGE'
    )) return false;
    throw error;
  }

  let offset = 0;
  for (const pass of passes) {
    let previous: Buffer | undefined;
    for (let n = 0; n < pass.rows; n++, offset += pass.stride) {
      const filter = decoded.readUInt8(offset);
      if (filter > 4) return false;
      // Every residual sample is legal for direct color. Indexed color also needs palette bounds checked.
      if (color === 3) {
        const row = decoded.subarray(offset + 1, offset + pass.stride);
        if (!decodeIndexedRow(row, previous, filter, pass.columns, depth, paletteSize)) return false;
        previous = row;
      }
    }
  }
  return true;
}

/** Check that original PNG pixels can be decoded without reallocating a full RGBA raster. */
export function readableInkPngSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length > MAX_FILE_BYTES || !bytes.subarray(0, 8).equals(SIGNATURE)) return null;
  let header: PngHeader | null = null;
  let paletteSize = 0;
  let imageEnded = false;
  const image: Buffer[] = [];
  let offset = SIGNATURE.length;
  for (let chunks = 0; chunks < MAX_CHUNKS && offset + 12 <= bytes.length; chunks++) {
    const size = bytes.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) return null;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)
      || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return null;
    const payload = bytes.subarray(offset + 8, end);
    offset = end + 4;

    if (!header) {
      if (type !== 'IHDR') return null;
      header = readHeader(payload);
      if (!header) return null;
      continue;
    }
    if (type === 'IDAT') {
      if (imageEnded || header.color === 3 && !paletteSize) return null;
      image.push(payload);
      continue;
    }
    if (image.length > 0) imageEnded = true;
    if (type === 'IEND') {
      if (size !== 0 || offset !== bytes.length || !imageEnded || !hasCompleteImage(header, image, paletteSize)) return null;
      return { width: header.width, height: header.height };
    }
    if (type === 'PLTE') {
      if (paletteSize || imageEnded || !size || size > 768 || size % 3 !== 0 || header.color === 0 || header.color === 4) return null;
      paletteSize = size / 3;
      if (header.color === 3 && paletteSize > 2 ** header.depth) return null;
    } else if (type.charCodeAt(0) < 97) {
      // An unknown critical chunk makes the image unsafe to interpret.
      return null;
    }
  }
  return null;
}
