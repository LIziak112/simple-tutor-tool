import { crc32, deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_STUB_DIM = 4096;
const STUB_INSTALLED_SYMBOL = Symbol.for('ownclass.jsdomCanvasPngStubInstalled');

const NAMED_COLORS: Readonly<Record<string, readonly [number, number, number, number]>> = {
  transparent: [0, 0, 0, 0],
  white: [255, 255, 255, 1],
  black: [0, 0, 0, 1],
  red: [220, 38, 38, 1],
  blue: [37, 99, 235, 1],
  green: [22, 163, 74, 1],
};

function writeU32BE(out: Uint8Array, offset: number, val: number): void {
  out[offset] = (val >>> 24) & 0xff;
  out[offset + 1] = (val >>> 16) & 0xff;
  out[offset + 2] = (val >>> 8) & 0xff;
  out[offset + 3] = val & 0xff;
}

function makePngChunk(typeAscii: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + payload.byteLength);
  writeU32BE(chunk, 0, payload.byteLength);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = typeAscii.charCodeAt(i) & 0xff;
  }
  chunk.set(payload, 8);
  const crcVal = crc32(chunk.subarray(4, 8 + payload.byteLength)) >>> 0;
  writeU32BE(chunk, 8 + payload.byteLength, crcVal);
  return chunk;
}

export function uint8ToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function encodeFilteredRgbScanlinesToPng(
  filteredScanlines: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const compressed = deflateSync(filteredScanlines, { level: 6 });
  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', compressed);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const total = PNG_SIGNATURE.byteLength + ihdrChunk.byteLength + idatChunk.byteLength + iendChunk.byteLength;
  const png = Buffer.allocUnsafe(total);
  let pos = 0;
  png.set(PNG_SIGNATURE, pos);
  pos += PNG_SIGNATURE.byteLength;
  png.set(ihdrChunk, pos);
  pos += ihdrChunk.byteLength;
  png.set(idatChunk, pos);
  pos += idatChunk.byteLength;
  png.set(iendChunk, pos);
  return png;
}

export function encodeRgbPixelsToPng(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const filteredScanlines = Buffer.allocUnsafe(height * stride);
  if (height > 0 && rowBytes > 0) {
    filteredScanlines[0] = 0;
    filteredScanlines.set(rgb.subarray(0, rowBytes), 1);
    for (let y = 1; y < height; y += 1) {
      const dst = y * stride + 1;
      const src = y * rowBytes;
      const prev = src - rowBytes;
      filteredScanlines[dst - 1] = 2;
      for (let x = 0; x < rowBytes; x += 1) {
        filteredScanlines[dst + x] = (rgb[src + x]! - rgb[prev + x]!) & 0xff;
      }
    }
  }
  return encodeFilteredRgbScanlinesToPng(filteredScanlines, width, height);
}

export function decodeStubPngRgb(pngBytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly rgb: Uint8Array;
} {
  const view = Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  const width = view.readUInt32BE(16);
  const height = view.readUInt32BE(20);
  const idatParts: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= view.length) {
    const size = view.readUInt32BE(offset);
    const type = view.toString('latin1', offset + 4, offset + 8);
    if (type === 'IDAT') {
      idatParts.push(view.subarray(offset + 8, offset + 8 + size));
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + size;
  }
  const inflated = inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * stride] ?? 0;
    const src = y * stride + 1;
    const dst = y * rowBytes;
    const prev = dst - rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[src + x] ?? 0;
      const pred = filter === 2 && y > 0 ? (rgb[prev + x] ?? 0) : filter === 1 && x >= 3 ? (rgb[dst + x - 3] ?? 0) : 0;
      rgb[dst + x] = (raw + pred) & 0xff;
    }
  }
  return { width, height, rgb };
}

function parseCssRgba(raw: unknown): readonly [number, number, number, number] {
  if (typeof raw !== 'string') return [31, 35, 40, 1];
  const s = raw.trim().toLowerCase();
  const named = NAMED_COLORS[s];
  if (named) return named;

  const hex = /^#([0-9a-f]{3,8})$/.exec(s)?.[1];
  if (hex) {
    if (hex.length === 3 || hex.length === 4) {
      return [
        Number.parseInt(hex[0]!, 16) * 17,
        Number.parseInt(hex[1]!, 16) * 17,
        Number.parseInt(hex[2]!, 16) * 17,
        hex.length === 4 ? (Number.parseInt(hex[3]!, 16) * 17) / 255 : 1,
      ];
    }
    if (hex.length === 6 || hex.length === 8) {
      return [
        Number.parseInt(hex.slice(0, 2), 16),
        Number.parseInt(hex.slice(2, 4), 16),
        Number.parseInt(hex.slice(4, 6), 16),
        hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
      ];
    }
  }

  const rgbMatch =
    /^rgba?\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*[,/]\s*([+-]?\d+(?:\.\d+)?))?\s*\)$/.exec(
      s,
    );
  if (rgbMatch) {
    const clampByte = (v: string) => Math.max(0, Math.min(255, Math.round(Number(v))));
    const a = rgbMatch[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(rgbMatch[4])));
    return [clampByte(rgbMatch[1]!), clampByte(rgbMatch[2]!), clampByte(rgbMatch[3]!), a];
  }
  return [31, 35, 40, 1];
}

function parseFontPx(font: string): number {
  const m = /(\d+(?:\.\d+)?)px/i.exec(font);
  const px = m ? Number(m[1]) : 14;
  return Number.isFinite(px) && px > 0 ? px : 14;
}

interface DrawStateSnapshot {
  readonly fillStyle: string;
  readonly strokeStyle: string;
  readonly lineWidth: number;
  readonly lineCap: CanvasLineCap;
  readonly lineJoin: CanvasLineJoin;
  readonly globalAlpha: number;
  readonly globalCompositeOperation: GlobalCompositeOperation;
  readonly font: string;
  readonly textBaseline: CanvasTextBaseline;
  readonly textAlign: CanvasTextAlign;
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly clipX0: number;
  readonly clipY0: number;
  readonly clipX1: number;
  readonly clipY1: number;
}

interface Point2D {
  readonly x: number;
  readonly y: number;
}

class JsdomStub2dContext {
  readonly canvas: HTMLCanvasElement;
  fillStyle = '#000000';
  strokeStyle = '#000000';
  lineWidth = 1;
  lineCap: CanvasLineCap = 'butt';
  lineJoin: CanvasLineJoin = 'miter';
  miterLimit = 10;
  globalAlpha = 1;
  globalCompositeOperation: GlobalCompositeOperation = 'source-over';
  font = '10px sans-serif';
  textBaseline: CanvasTextBaseline = 'alphabetic';
  textAlign: CanvasTextAlign = 'start';
  imageSmoothingEnabled = true;

  private a = 1;
  private b = 0;
  private c = 0;
  private d = 1;
  private e = 0;
  private f = 0;

  private clipX0 = 0;
  private clipY0 = 0;
  private clipX1 = MAX_STUB_DIM;
  private clipY1 = MAX_STUB_DIM;

  private readonly stack: DrawStateSnapshot[] = [];
  private subpaths: Point2D[][] = [];
  private currentSubpath: Point2D[] | null = null;

  private bufW = 0;
  private bufH = 0;
  private rgba: Uint8Array | null = null;
  private rgba32: Uint32Array | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  private targetDims(): { readonly w: number; readonly h: number } | null {
    const rawW = Math.floor(Number(this.canvas.width) || 0);
    const rawH = Math.floor(Number(this.canvas.height) || 0);
    if (rawW <= 0 || rawH <= 0) return null;
    return {
      w: Math.min(MAX_STUB_DIM, rawW),
      h: Math.min(MAX_STUB_DIM, rawH),
    };
  }

  private ensureBuffer(): { readonly w: number; readonly h: number; readonly rgba: Uint8Array; readonly rgba32: Uint32Array } | null {
    const dims = this.targetDims();
    if (!dims) {
      this.rgba = null;
      this.rgba32 = null;
      this.bufW = 0;
      this.bufH = 0;
      return null;
    }
    if (!this.rgba || !this.rgba32 || this.bufW !== dims.w || this.bufH !== dims.h) {
      this.bufW = dims.w;
      this.bufH = dims.h;
      this.rgba = new Uint8Array(dims.w * dims.h * 4);
      this.rgba32 = new Uint32Array(this.rgba.buffer);
    }
    return { w: dims.w, h: dims.h, rgba: this.rgba, rgba32: this.rgba32 };
  }

  private tx(x: number, y: number): Point2D {
    return {
      x: this.a * x + this.c * y + this.e,
      y: this.b * x + this.d * y + this.f,
    };
  }

  private effectiveScale(): number {
    const sx = Math.hypot(this.a, this.b);
    const sy = Math.hypot(this.c, this.d);
    return Math.max(0.01, (sx + sy) * 0.5);
  }

  private blendPixel(
    rgba: Uint8Array,
    rgba32: Uint32Array,
    idx: number,
    cr: number,
    cg: number,
    cb: number,
    alpha: number,
    packedOpaque32: number,
  ): void {
    if (alpha >= 0.996) {
      rgba32[idx] = packedOpaque32;
      return;
    }
    const p = idx * 4;
    const dstA = (rgba[p + 3] ?? 0) / 255;
    const inv = 1 - alpha;
    const outA = alpha + dstA * inv;
    if (outA <= 0) return;
    const dstR = rgba[p] ?? 255;
    const dstG = rgba[p + 1] ?? 255;
    const dstB = rgba[p + 2] ?? 255;
    rgba[p] = Math.round((cr * alpha + dstR * dstA * inv) / outA);
    rgba[p + 1] = Math.round((cg * alpha + dstG * dstA * inv) / outA);
    rgba[p + 2] = Math.round((cb * alpha + dstB * dstA * inv) / outA);
    rgba[p + 3] = Math.round(outA * 255);
  }

  save(): void {
    this.stack.push({
      fillStyle: String(this.fillStyle),
      strokeStyle: String(this.strokeStyle),
      lineWidth: this.lineWidth,
      lineCap: this.lineCap,
      lineJoin: this.lineJoin,
      globalAlpha: this.globalAlpha,
      globalCompositeOperation: this.globalCompositeOperation,
      font: this.font,
      textBaseline: this.textBaseline,
      textAlign: this.textAlign,
      a: this.a,
      b: this.b,
      c: this.c,
      d: this.d,
      e: this.e,
      f: this.f,
      clipX0: this.clipX0,
      clipY0: this.clipY0,
      clipX1: this.clipX1,
      clipY1: this.clipY1,
    });
  }

  restore(): void {
    const snap = this.stack.pop();
    if (!snap) return;
    this.fillStyle = snap.fillStyle;
    this.strokeStyle = snap.strokeStyle;
    this.lineWidth = snap.lineWidth;
    this.lineCap = snap.lineCap;
    this.lineJoin = snap.lineJoin;
    this.globalAlpha = snap.globalAlpha;
    this.globalCompositeOperation = snap.globalCompositeOperation;
    this.font = snap.font;
    this.textBaseline = snap.textBaseline;
    this.textAlign = snap.textAlign;
    this.a = snap.a;
    this.b = snap.b;
    this.c = snap.c;
    this.d = snap.d;
    this.e = snap.e;
    this.f = snap.f;
    this.clipX0 = snap.clipX0;
    this.clipY0 = snap.clipY0;
    this.clipX1 = snap.clipX1;
    this.clipY1 = snap.clipY1;
  }

  resetTransform(): void {
    this.a = 1;
    this.b = 0;
    this.c = 0;
    this.d = 1;
    this.e = 0;
    this.f = 0;
  }

  setTransform(
    aOrMatrix?: number | DOMMatrix2DInit,
    b = 0,
    c = 0,
    d = 1,
    e = 0,
    f = 0,
  ): void {
    if (aOrMatrix === undefined) {
      this.resetTransform();
      return;
    }
    if (typeof aOrMatrix === 'object' && aOrMatrix !== null) {
      this.a = aOrMatrix.a ?? aOrMatrix.m11 ?? 1;
      this.b = aOrMatrix.b ?? aOrMatrix.m12 ?? 0;
      this.c = aOrMatrix.c ?? aOrMatrix.m21 ?? 0;
      this.d = aOrMatrix.d ?? aOrMatrix.m22 ?? 1;
      this.e = aOrMatrix.e ?? aOrMatrix.m41 ?? 0;
      this.f = aOrMatrix.f ?? aOrMatrix.m42 ?? 0;
      return;
    }
    this.a = aOrMatrix;
    this.b = b;
    this.c = c;
    this.d = d;
    this.e = e;
    this.f = f;
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    const na = this.a * a + this.c * b;
    const nb = this.b * a + this.d * b;
    const nc = this.a * c + this.c * d;
    const nd = this.b * c + this.d * d;
    const ne = this.a * e + this.c * f + this.e;
    const nf = this.b * e + this.d * f + this.f;
    this.a = na;
    this.b = nb;
    this.c = nc;
    this.d = nd;
    this.e = ne;
    this.f = nf;
  }

  scale(sx: number, sy: number): void {
    this.transform(sx, 0, 0, sy, 0, 0);
  }

  translate(tx: number, ty: number): void {
    this.transform(1, 0, 0, 1, tx, ty);
  }

  rotate(angle: number): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    this.transform(cos, sin, -sin, cos, 0, 0);
  }

  private fillDeviceRect(x0f: number, y0f: number, x1f: number, y1f: number, style: unknown): void {
    const buf = this.ensureBuffer();
    if (!buf) return;
    const [cr, cg, cb, ca] = parseCssRgba(style);
    const alpha = Math.max(0, Math.min(1, ca * this.globalAlpha));
    if (alpha <= 0) return;

    const minX = Math.max(0, this.clipX0, Math.floor(Math.min(x0f, x1f)));
    const maxX = Math.min(buf.w, this.clipX1, Math.ceil(Math.max(x0f, x1f)));
    const minY = Math.max(0, this.clipY0, Math.floor(Math.min(y0f, y1f)));
    const maxY = Math.min(buf.h, this.clipY1, Math.ceil(Math.max(y0f, y1f)));
    if (minX >= maxX || minY >= maxY) return;

    const packed32 = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;
    if (alpha >= 0.996) {
      if (minX === 0 && maxX === buf.w) {
        buf.rgba32.fill(packed32, minY * buf.w, maxY * buf.w);
      } else {
        for (let y = minY; y < maxY; y += 1) {
          const row = y * buf.w;
          buf.rgba32.fill(packed32, row + minX, row + maxX);
        }
      }
      return;
    }

    for (let y = minY; y < maxY; y += 1) {
      const row = y * buf.w;
      for (let x = minX; x < maxX; x += 1) {
        this.blendPixel(buf.rgba, buf.rgba32, row + x, cr, cg, cb, alpha, packed32);
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    if (!Number.isFinite(x + y + w + h) || w === 0 || h === 0) return;
    const p0 = this.tx(x, y);
    const p1 = this.tx(x + w, y + h);
    this.fillDeviceRect(p0.x, p0.y, p1.x, p1.y, this.fillStyle);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    const dims = this.targetDims();
    if (!dims || !this.rgba || !this.rgba32 || this.bufW !== dims.w || this.bufH !== dims.h) {
      return;
    }
    const p0 = this.tx(x, y);
    const p1 = this.tx(x + w, y + h);
    const minX = Math.max(0, this.clipX0, Math.floor(Math.min(p0.x, p1.x)));
    const maxX = Math.min(dims.w, this.clipX1, Math.ceil(Math.max(p0.x, p1.x)));
    const minY = Math.max(0, this.clipY0, Math.floor(Math.min(p0.y, p1.y)));
    const maxY = Math.min(dims.h, this.clipY1, Math.ceil(Math.max(p0.y, p1.y)));
    if (minX >= maxX || minY >= maxY) return;
    for (let yIdx = minY; yIdx < maxY; yIdx += 1) {
      const row = yIdx * dims.w;
      this.rgba32.fill(0, row + minX, row + maxX);
    }
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    this.beginPath();
    this.rect(x, y, w, h);
    this.stroke();
  }

  beginPath(): void {
    this.subpaths = [];
    this.currentSubpath = null;
  }

  moveTo(x: number, y: number): void {
    if (!Number.isFinite(x + y)) return;
    const sub: Point2D[] = [this.tx(x, y)];
    this.subpaths.push(sub);
    this.currentSubpath = sub;
  }

  lineTo(x: number, y: number): void {
    if (!Number.isFinite(x + y)) return;
    if (!this.currentSubpath) {
      this.moveTo(x, y);
      return;
    }
    this.currentSubpath.push(this.tx(x, y));
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    if (!Number.isFinite(cpx + cpy + x + y)) return;
    if (!this.currentSubpath || this.currentSubpath.length === 0) {
      this.moveTo(cpx, cpy);
    }
    const sub = this.currentSubpath!;
    const p0 = sub[sub.length - 1]!;
    const cp = this.tx(cpx, cpy);
    const p2 = this.tx(x, y);
    const steps = 6;
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const mt = 1 - t;
      sub.push({
        x: mt * mt * p0.x + 2 * mt * t * cp.x + t * t * p2.x,
        y: mt * mt * p0.y + 2 * mt * t * cp.y + t * t * p2.y,
      });
    }
  }

  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    if (!Number.isFinite(cp1x + cp1y + cp2x + cp2y + x + y)) return;
    if (!this.currentSubpath || this.currentSubpath.length === 0) {
      this.moveTo(cp1x, cp1y);
    }
    const sub = this.currentSubpath!;
    const p0 = sub[sub.length - 1]!;
    const c1 = this.tx(cp1x, cp1y);
    const c2 = this.tx(cp2x, cp2y);
    const p3 = this.tx(x, y);
    const steps = 8;
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const mt = 1 - t;
      sub.push({
        x: mt * mt * mt * p0.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t * t * t * p3.x,
        y: mt * mt * mt * p0.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t * t * t * p3.y,
      });
    }
  }

  arc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    if (!Number.isFinite(x + y + radius + startAngle + endAngle) || radius < 0) return;
    let delta = endAngle - startAngle;
    if (!counterclockwise && delta < 0) {
      delta = (delta % (Math.PI * 2)) + Math.PI * 2;
    } else if (counterclockwise && delta > 0) {
      delta = (delta % (Math.PI * 2)) - Math.PI * 2;
    }
    const steps = Math.max(8, Math.min(24, Math.ceil(Math.abs(delta) * 4)));
    for (let i = 0; i <= steps; i += 1) {
      const ang = startAngle + (delta * i) / steps;
      const px = x + Math.cos(ang) * radius;
      const py = y + Math.sin(ang) * radius;
      if (i === 0 && !this.currentSubpath) {
        this.moveTo(px, py);
      } else {
        this.lineTo(px, py);
      }
    }
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.moveTo(x, y);
    this.lineTo(x + w, y);
    this.lineTo(x + w, y + h);
    this.lineTo(x, y + h);
    this.closePath();
  }

  roundRect(x: number, y: number, w: number, h: number): void {
    this.rect(x, y, w, h);
  }

  closePath(): void {
    if (this.currentSubpath && this.currentSubpath.length > 1) {
      const first = this.currentSubpath[0]!;
      this.currentSubpath.push({ x: first.x, y: first.y });
    }
  }

  clip(): void {
    if (this.subpaths.length === 0) return;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const sub of this.subpaths) {
      for (const pt of sub) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
    }
    if (minX <= maxX && minY <= maxY) {
      this.clipX0 = Math.max(this.clipX0, Math.floor(minX));
      this.clipY0 = Math.max(this.clipY0, Math.floor(minY));
      this.clipX1 = Math.min(this.clipX1, Math.ceil(maxX));
      this.clipY1 = Math.min(this.clipY1, Math.ceil(maxY));
    }
  }

  stroke(): void {
    if (this.subpaths.length === 0) return;
    const buf = this.ensureBuffer();
    if (!buf) return;
    const [cr, cg, cb, ca] = parseCssRgba(this.strokeStyle);
    const alpha = Math.max(0, Math.min(1, ca * this.globalAlpha));
    if (alpha <= 0) return;

    const radius = Math.max(0.6, (this.lineWidth * this.effectiveScale()) * 0.5);
    const rSq = radius * radius;
    const stepSize = Math.max(1, radius * 0.9);
    const packed32 = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;
    const cMinX = Math.max(0, this.clipX0);
    const cMaxX = Math.min(buf.w - 1, this.clipX1 - 1);
    const cMinY = Math.max(0, this.clipY0);
    const cMaxY = Math.min(buf.h - 1, this.clipY1 - 1);
    if (cMinX > cMaxX || cMinY > cMaxY) return;

    const stampDisk = (cx: number, cy: number) => {
      const x0 = Math.max(cMinX, Math.floor(cx - radius));
      const x1 = Math.min(cMaxX, Math.ceil(cx + radius));
      const y0 = Math.max(cMinY, Math.floor(cy - radius));
      const y1 = Math.min(cMaxY, Math.ceil(cy + radius));
      for (let y = y0; y <= y1; y += 1) {
        const dy = y - cy;
        const dySq = dy * dy;
        const row = y * buf.w;
        for (let x = x0; x <= x1; x += 1) {
          const dx = x - cx;
          if (dx * dx + dySq <= rSq) {
            this.blendPixel(buf.rgba, buf.rgba32, row + x, cr, cg, cb, alpha, packed32);
          }
        }
      }
    };

    for (const sub of this.subpaths) {
      if (sub.length === 0) continue;
      if (sub.length === 1) {
        stampDisk(sub[0]!.x, sub[0]!.y);
        continue;
      }
      for (let i = 0; i < sub.length - 1; i += 1) {
        const p0 = sub[i]!;
        const p1 = sub[i + 1]!;
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const dist = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.ceil(dist / stepSize));
        for (let s = 0; s <= steps; s += 1) {
          const t = s / steps;
          stampDisk(p0.x + dx * t, p0.y + dy * t);
        }
      }
    }
  }

  fill(): void {
    if (this.subpaths.length === 0) return;
    const buf = this.ensureBuffer();
    if (!buf) return;
    const [cr, cg, cb, ca] = parseCssRgba(this.fillStyle);
    const alpha = Math.max(0, Math.min(1, ca * this.globalAlpha));
    if (alpha <= 0) return;
    const packed32 = ((255 << 24) | (cb << 16) | (cg << 8) | cr) >>> 0;

    for (const sub of this.subpaths) {
      if (sub.length < 3) continue;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const pt of sub) {
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      const y0 = Math.max(0, this.clipY0, Math.floor(minY));
      const y1 = Math.min(buf.h - 1, this.clipY1 - 1, Math.ceil(maxY));
      const cMinX = Math.max(0, this.clipX0);
      const cMaxX = Math.min(buf.w - 1, this.clipX1 - 1);
      if (y0 > y1 || cMinX > cMaxX) continue;

      const xHits: number[] = [];
      for (let y = y0; y <= y1; y += 1) {
        const py = y + 0.5;
        xHits.length = 0;
        for (let i = 0; i < sub.length; i += 1) {
          const a = sub[i]!;
          const b = sub[(i + 1) % sub.length]!;
          if ((a.y <= py && b.y > py) || (b.y <= py && a.y > py)) {
            xHits.push(a.x + ((py - a.y) * (b.x - a.x)) / (b.y - a.y));
          }
        }
        xHits.sort((u, v) => u - v);
        const row = y * buf.w;
        for (let k = 0; k + 1 < xHits.length; k += 2) {
          const sx0 = Math.max(cMinX, Math.floor(xHits[k]!));
          const sx1 = Math.min(cMaxX, Math.ceil(xHits[k + 1]!));
          for (let x = sx0; x <= sx1; x += 1) {
            this.blendPixel(buf.rgba, buf.rgba32, row + x, cr, cg, cb, alpha, packed32);
          }
        }
      }
    }
  }

  measureText(text: string): TextMetrics {
    const px = parseFontPx(this.font);
    let width = 0;
    for (const ch of String(text)) {
      width += ch.charCodeAt(0) > 255 ? px : px * 0.56;
    }
    return {
      width,
      actualBoundingBoxAscent: px * 0.8,
      actualBoundingBoxDescent: px * 0.2,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: width,
      fontBoundingBoxAscent: px * 0.85,
      fontBoundingBoxDescent: px * 0.2,
      emHeightAscent: px * 0.8,
      emHeightDescent: px * 0.2,
      hangingBaseline: px * 0.65,
      alphabeticBaseline: 0,
      ideographicBaseline: -px * 0.15,
    };
  }

  fillText(text: string, x: number, y: number): void {
    const str = String(text);
    if (!str.trim() || !Number.isFinite(x + y)) return;
    const px = parseFontPx(this.font);
    const totalW = this.measureText(str).width;
    let startX = x;
    if (this.textAlign === 'center') startX -= totalW * 0.5;
    else if (this.textAlign === 'right' || this.textAlign === 'end') startX -= totalW;

    let topY = y - px * 0.78;
    if (this.textBaseline === 'top' || this.textBaseline === 'hanging') topY = y;
    else if (this.textBaseline === 'middle') topY = y - px * 0.45;
    else if (this.textBaseline === 'bottom' || this.textBaseline === 'ideographic') topY = y - px * 0.95;

    const glyphH = Math.max(2, px * 0.72);
    let cursorX = startX;
    for (const ch of str) {
      const adv = ch.charCodeAt(0) > 255 ? px : px * 0.56;
      if (ch.trim().length > 0) {
        const glyphW = Math.max(1.5, adv * 0.72);
        const p0 = this.tx(cursorX, topY);
        const p1 = this.tx(cursorX + glyphW, topY + glyphH);
        this.fillDeviceRect(p0.x, p0.y, p1.x, p1.y, this.fillStyle);
      }
      cursorX += adv;
    }
  }

  strokeText(text: string, x: number, y: number): void {
    const prevFill = this.fillStyle;
    this.fillStyle = this.strokeStyle;
    this.fillText(text, x, y);
    this.fillStyle = prevFill;
  }

  drawImage(image: CanvasImageSource, dx: number, dy: number): void {
    if (typeof HTMLCanvasElement === 'undefined' || !(image instanceof HTMLCanvasElement)) return;
    const srcCtx = contextByCanvas.get(image);
    if (!srcCtx?.rgba || srcCtx.bufW <= 0 || srcCtx.bufH <= 0) return;
    const dstBuf = this.ensureBuffer();
    if (!dstBuf) return;
    const p0 = this.tx(dx, dy);
    const ox = Math.round(p0.x);
    const oy = Math.round(p0.y);
    for (let sy = 0; sy < srcCtx.bufH; sy += 1) {
      const ty = oy + sy;
      if (ty < 0 || ty >= dstBuf.h) continue;
      for (let sx = 0; sx < srcCtx.bufW; sx += 1) {
        const tx = ox + sx;
        if (tx < 0 || tx >= dstBuf.w) continue;
        const sp = (sy * srcCtx.bufW + sx) * 4;
        const sa = ((srcCtx.rgba[sp + 3] ?? 0) / 255) * this.globalAlpha;
        if (sa <= 0) continue;
        const sr = srcCtx.rgba[sp] ?? 0;
        const sg = srcCtx.rgba[sp + 1] ?? 0;
        const sb = srcCtx.rgba[sp + 2] ?? 0;
        const packed = ((255 << 24) | (sb << 16) | (sg << 8) | sr) >>> 0;
        this.blendPixel(dstBuf.rgba, dstBuf.rgba32, ty * dstBuf.w + tx, sr, sg, sb, sa, packed);
      }
    }
  }

  createImageData(sw: number, sh: number): ImageData {
    const w = Math.max(1, Math.floor(sw));
    const h = Math.max(1, Math.floor(sh));
    return {
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
      colorSpace: 'srgb',
    };
  }

  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData {
    const out = this.createImageData(sw, sh);
    const buf = this.ensureBuffer();
    if (!buf) return out;
    const x0 = Math.floor(sx);
    const y0 = Math.floor(sy);
    for (let y = 0; y < out.height; y += 1) {
      const py = y0 + y;
      if (py < 0 || py >= buf.h) continue;
      for (let x = 0; x < out.width; x += 1) {
        const px = x0 + x;
        if (px < 0 || px >= buf.w) continue;
        const sp = (py * buf.w + px) * 4;
        const dp = (y * out.width + x) * 4;
        out.data[dp] = buf.rgba[sp] ?? 0;
        out.data[dp + 1] = buf.rgba[sp + 1] ?? 0;
        out.data[dp + 2] = buf.rgba[sp + 2] ?? 0;
        out.data[dp + 3] = buf.rgba[sp + 3] ?? 0;
      }
    }
    return out;
  }

  putImageData(imageData: ImageData, dx: number, dy: number): void {
    const buf = this.ensureBuffer();
    if (!buf) return;
    const x0 = Math.floor(dx);
    const y0 = Math.floor(dy);
    for (let y = 0; y < imageData.height; y += 1) {
      const py = y0 + y;
      if (py < 0 || py >= buf.h) continue;
      for (let x = 0; x < imageData.width; x += 1) {
        const px = x0 + x;
        if (px < 0 || px >= buf.w) continue;
        const sp = (y * imageData.width + x) * 4;
        const dp = (py * buf.w + px) * 4;
        buf.rgba[dp] = imageData.data[sp] ?? 0;
        buf.rgba[dp + 1] = imageData.data[sp + 1] ?? 0;
        buf.rgba[dp + 2] = imageData.data[sp + 2] ?? 0;
        buf.rgba[dp + 3] = imageData.data[sp + 3] ?? 0;
      }
    }
  }

  setLineDash(): void {}
  getLineDash(): number[] {
    return [];
  }

  exportPngBytes(): Uint8Array | null {
    const dims = this.targetDims();
    if (!dims) return null;
    const { w, h } = dims;
    const rowBytes = w * 3;
    const stride = rowBytes + 1;
    if (!this.rgba || this.bufW !== w || this.bufH !== h) {
      const blankScanlines = Buffer.alloc(h * stride);
      blankScanlines[0] = 0;
      blankScanlines.fill(255, 1, stride);
      for (let y = 1; y < h; y += 1) {
        blankScanlines[y * stride] = 2;
      }
      return encodeFilteredRgbScanlinesToPng(blankScanlines, w, h);
    }

    const filteredScanlines = Buffer.allocUnsafe(h * stride);
    let prevRowRgb = Buffer.allocUnsafe(rowBytes);
    let curRowRgb = Buffer.allocUnsafe(rowBytes);
    const src = this.rgba;

    for (let y = 0; y < h; y += 1) {
      let sp = y * w * 4;
      const dstBase = y * stride;
      if (y === 0) {
        filteredScanlines[0] = 0;
        for (let dp = 0; dp < rowBytes; dp += 3, sp += 4) {
          const a = src[sp + 3]!;
          const r = a === 255 ? src[sp]! : a === 0 ? 255 : ((src[sp]! * a + 255 * (255 - a) + 127) / 255) | 0;
          const g = a === 255 ? src[sp + 1]! : a === 0 ? 255 : ((src[sp + 1]! * a + 255 * (255 - a) + 127) / 255) | 0;
          const b = a === 255 ? src[sp + 2]! : a === 0 ? 255 : ((src[sp + 2]! * a + 255 * (255 - a) + 127) / 255) | 0;
          curRowRgb[dp] = r;
          curRowRgb[dp + 1] = g;
          curRowRgb[dp + 2] = b;
          filteredScanlines[1 + dp] = r;
          filteredScanlines[2 + dp] = g;
          filteredScanlines[3 + dp] = b;
        }
      } else {
        filteredScanlines[dstBase] = 2;
        const dst = dstBase + 1;
        for (let dp = 0; dp < rowBytes; dp += 3, sp += 4) {
          const a = src[sp + 3]!;
          const r = a === 255 ? src[sp]! : a === 0 ? 255 : ((src[sp]! * a + 255 * (255 - a) + 127) / 255) | 0;
          const g = a === 255 ? src[sp + 1]! : a === 0 ? 255 : ((src[sp + 1]! * a + 255 * (255 - a) + 127) / 255) | 0;
          const b = a === 255 ? src[sp + 2]! : a === 0 ? 255 : ((src[sp + 2]! * a + 255 * (255 - a) + 127) / 255) | 0;
          curRowRgb[dp] = r;
          curRowRgb[dp + 1] = g;
          curRowRgb[dp + 2] = b;
          filteredScanlines[dst + dp] = (r - prevRowRgb[dp]!) & 0xff;
          filteredScanlines[dst + dp + 1] = (g - prevRowRgb[dp + 1]!) & 0xff;
          filteredScanlines[dst + dp + 2] = (b - prevRowRgb[dp + 2]!) & 0xff;
        }
      }
      const tmp = prevRowRgb;
      prevRowRgb = curRowRgb;
      curRowRgb = tmp;
    }
    return encodeFilteredRgbScanlinesToPng(filteredScanlines, w, h);
  }
}

const contextByCanvas = new WeakMap<HTMLCanvasElement, JsdomStub2dContext>();

function getOrCreateStub2dContext(canvas: HTMLCanvasElement): JsdomStub2dContext {
  let ctx = contextByCanvas.get(canvas);
  if (!ctx) {
    ctx = new JsdomStub2dContext(canvas);
    contextByCanvas.set(canvas, ctx);
  }
  return ctx;
}

export function installJsdomCanvasPngStub(): void {
  if (
    typeof HTMLCanvasElement === 'undefined' ||
    typeof navigator === 'undefined' ||
    !/jsdom/i.test(navigator.userAgent)
  ) {
    return;
  }
  const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & {
    [STUB_INSTALLED_SYMBOL]?: boolean;
  };
  if (proto[STUB_INSTALLED_SYMBOL]) return;

  Object.defineProperty(proto, STUB_INSTALLED_SYMBOL, {
    value: true,
    configurable: true,
  });

  Object.defineProperty(proto, 'getContext', {
    configurable: true,
    writable: true,
    value: function stubGetContext(this: HTMLCanvasElement, contextId: string) {
      if (contextId !== '2d') return null;
      return getOrCreateStub2dContext(this) as unknown as CanvasRenderingContext2D;
    },
  });

  Object.defineProperty(proto, 'toBlob', {
    configurable: true,
    writable: true,
    value: function stubToBlob(
      this: HTMLCanvasElement,
      callback: BlobCallback,
      type?: string,
    ): void {
      const pngBytes = getOrCreateStub2dContext(this).exportPngBytes();
      if (!pngBytes) {
        callback(null);
        return;
      }
      const mime = typeof type === 'string' && type.trim() ? type : 'image/png';
      const copy = new Uint8Array(pngBytes.byteLength);
      copy.set(pngBytes);
      callback(new Blob([copy], { type: mime }));
    },
  });

  Object.defineProperty(proto, 'toDataURL', {
    configurable: true,
    writable: true,
    value: function stubToDataURL(this: HTMLCanvasElement, type?: string): string {
      const pngBytes = getOrCreateStub2dContext(this).exportPngBytes();
      if (!pngBytes) return 'data:,';
      const mime = typeof type === 'string' && type.trim() ? type : 'image/png';
      return `data:${mime};base64,${uint8ToBase64(pngBytes)}`;
    },
  });
}
