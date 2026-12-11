import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

/**
 * OwnClass 应用图标生成脚本（零第三方依赖，确定性 4×4 超采样矢量光栅化）：
 * - 视觉主题：皇家钴蓝渐变底（呼应 --brand #3b5bdb）+ 暖象牙白立体学士帽 + 琥珀金流苏穗；
 * - 自适应 PNG 行预测过滤（None / Sub / Up / Paeth），确保平滑渐变在 180×180 下仍 < 15 KB；
 * - 产物（apps/web/public/icons/）：
 *   icon-192.png / icon-512.png（purpose=any，圆角透明底 + 微高光内描边）、
 *   maskable-192.png / maskable-512.png（全出血背景 + 80% 安全区内容）、
 *   apple-touch-icon.png（180×180，iOS/iPadOS 主屏幕方形不透明满幅图标）。
 */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) {
    c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function encodePng(size, pixel) {
  const stride = size * 4;
  const rgba = new Uint8Array(size * stride);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel((x + 0.5) / size, (y + 0.5) / size);
      const o = y * stride + x * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = a;
    }
  }

  const raw = Buffer.alloc(size * (stride + 1));
  const candidates = [
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
    new Uint8Array(stride),
  ];

  for (let y = 0; y < size; y++) {
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    const scores = [0, 0, 0, 0];

    for (let i = 0; i < stride; i++) {
      const cur = rgba[rowOff + i];
      const left = i >= 4 ? rgba[rowOff + i - 4] : 0;
      const up = y > 0 ? rgba[prevOff + i] : 0;
      const upLeft = y > 0 && i >= 4 ? rgba[prevOff + i - 4] : 0;

      const f0 = cur;
      const f1 = (cur - left) & 0xff;
      const f2 = (cur - up) & 0xff;
      const f4 = (cur - paethPredictor(left, up, upLeft)) & 0xff;

      candidates[0][i] = f0;
      candidates[1][i] = f1;
      candidates[2][i] = f2;
      candidates[3][i] = f4;

      scores[0] += f0 < 128 ? f0 : 256 - f0;
      scores[1] += f1 < 128 ? f1 : 256 - f1;
      scores[2] += f2 < 128 ? f2 : 256 - f2;
      scores[3] += f4 < 128 ? f4 : 256 - f4;
    }

    let bestIdx = 0;
    for (let k = 1; k < 4; k++) {
      if (scores[k] < scores[bestIdx]) bestIdx = k;
    }
    const filterTypes = [0, 1, 2, 4];
    const outOff = y * (stride + 1);
    raw[outOff] = filterTypes[bestIdx];
    raw.set(candidates[bestIdx], outOff + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function mixRgb(c1, c2, t) {
  const u = clamp01(t);
  return [
    c1[0] + (c2[0] - c1[0]) * u,
    c1[1] + (c2[1] - c1[1]) * u,
    c1[2] + (c2[2] - c1[2]) * u,
  ];
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? clamp01((wx * vx + wy * vy) / len2) : 0;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}

function inRoundedSquare(x, y, radius) {
  const dx = Math.max(radius - x, 0, x - (1 - radius));
  const dy = Math.max(radius - y, 0, y - (1 - radius));
  return dx * dx + dy * dy <= radius * radius;
}

function roundedSquareEdgeDist(x, y, radius) {
  const dx = Math.max(radius - x, 0, x - (1 - radius));
  const dy = Math.max(radius - y, 0, y - (1 - radius));
  if (dx > 0 && dy > 0) {
    return radius - Math.hypot(dx, dy);
  }
  return Math.min(x, 1 - x, y, 1 - y);
}

function inDiamond(x, y, cx, cy, hw, hh) {
  return Math.abs(x - cx) / hw + Math.abs(y - cy) / hh <= 1;
}

/** 学士帽立体圆弧底座（顺滑柱面 + 半椭圆底弧，零折角缺口） */
function inSkullcap(x, y, cx, yTop, yMid, archDrop, halfWidth) {
  const dx = Math.abs(x - cx);
  if (y < yTop || dx > halfWidth) return false;
  const normX = dx / halfWidth;
  const yBottom = yMid + archDrop * Math.sqrt(Math.max(0, 1 - normX * normX));
  return y <= yBottom;
}

/** 琥珀金流苏穗（斜挂绳 + 右侧垂绳 + 底部圆润钟形穗头） */
function inTassel(x, y) {
  const dSlant = distToSegment(x, y, 0.5, 0.39, 0.745, 0.435);
  if (dSlant <= 0.0135) return true;
  const dDrop = distToSegment(x, y, 0.745, 0.435, 0.745, 0.595);
  if (dDrop <= 0.013) return true;
  const dKnot = Math.hypot(x - 0.745, y - 0.595);
  if (dKnot <= 0.022) return true;
  if (y >= 0.595 && y <= 0.672) {
    const t = (y - 0.595) / 0.077;
    const hw = 0.014 + 0.019 * t;
    const bottomCurve = 0.664 + 0.008 * Math.cos((Math.min(hw, Math.abs(x - 0.745)) / hw) * (Math.PI / 2));
    if (Math.abs(x - 0.745) <= hw && y <= bottomCurve) return true;
  }
  return false;
}

const BG_TOP_LEFT = [62, 104, 238]; // 明亮钴蓝高光 #3e68ee
const BG_MID = [41, 74, 194]; // 主品牌深钴蓝 #294ac2
const BG_BOTTOM_RIGHT = [22, 42, 114]; // 皇家深蓝底 #162a72
const GLOW_SKY = [110, 152, 255]; // 顶部柔和天青光泽

const CAP_LIGHT = [255, 253, 248]; // 暖象牙白高光 #fffdf8
const CAP_SHADE = [238, 233, 222]; // 暖纸暗部 #eee9de
const SKULL_LIGHT = [226, 235, 255]; // 冰蓝象牙帽身 #e2ebff
const SKULL_SHADE = [170, 194, 248]; // 立体蓝灰帽沿 #aac2f8

const GOLD_LIGHT = [253, 224, 71]; // 明亮琥珀金 #fde047
const GOLD_DEEP = [245, 158, 11]; // 浓郁暖金 #f59e0b

function shadeSubpixel(px, py, contentScale, rounded) {
  if (rounded && !inRoundedSquare(px, py, 0.225)) {
    return null;
  }

  const diag = clamp01((px * 0.58 + py * 0.72) / 1.3);
  let rgb =
    diag < 0.5
      ? mixRgb(BG_TOP_LEFT, BG_MID, diag * 2)
      : mixRgb(BG_MID, BG_BOTTOM_RIGHT, (diag - 0.5) * 2);

  const glowDist = Math.hypot(px - 0.26, py - 0.18);
  const glow = Math.max(0, 1 - glowDist / 0.58);
  rgb = mixRgb(rgb, GLOW_SKY, glow * glow * 0.28);

  if (rounded) {
    const edge = roundedSquareEdgeDist(px, py, 0.225);
    if (edge >= 0 && edge < 0.016) {
      const rim = (1 - edge / 0.016) * (px + py < 1 ? 0.22 : 0.08);
      rgb = mixRgb(rgb, [255, 255, 255], rim);
    }
  }

  const cx = 0.5 + (px - 0.5) / contentScale;
  const cy = 0.5 + (py - 0.5) / contentScale;

  const shadowHit =
    inSkullcap(cx, cy - 0.026, 0.5, 0.45, 0.612, 0.066, 0.178) ||
    inDiamond(cx, cy - 0.024, 0.5, 0.39, 0.335, 0.158) ||
    inTassel(cx - 0.006, cy - 0.02);
  if (shadowHit) {
    rgb = mixRgb(rgb, [10, 18, 52], 0.32);
  }

  if (inSkullcap(cx, cy, 0.5, 0.45, 0.612, 0.066, 0.178)) {
    const cylT = clamp01((cx - 0.322) / 0.356 * 0.72 + (cy - 0.48) * 1.15);
    rgb = mixRgb(SKULL_LIGHT, SKULL_SHADE, cylT);
    const yBrimLower = 0.39 + 0.158 * (1 - Math.abs(cx - 0.5) / 0.335);
    const distBelowBrim = cy - yBrimLower;
    if (distBelowBrim >= 0 && distBelowBrim < 0.042) {
      const ao = (1 - distBelowBrim / 0.042) ** 1.6;
      rgb = mixRgb(rgb, [112, 142, 218], ao * 0.42);
    }
  }

  if (inDiamond(cx, cy, 0.5, 0.39, 0.335, 0.158)) {
    const capT = clamp01((cx - 0.22) * 0.72 + (cy - 0.26) * 1.3);
    rgb = mixRgb(CAP_LIGHT, CAP_SHADE, capT);
  }

  if (inTassel(cx, cy) || Math.hypot(cx - 0.5, (cy - 0.39) * 1.45) <= 0.024) {
    const goldT = clamp01((cy - 0.38) * 3.1 + (cx - 0.5) * 0.75);
    rgb = mixRgb(GOLD_LIGHT, GOLD_DEEP, goldT);
  }

  return rgb;
}

function samplePixel(x, y, size, contentScale, rounded, samples = 4) {
  let r = 0;
  let g = 0;
  let b = 0;
  let hits = 0;
  for (let sy = 0; sy < samples; sy++) {
    for (let sx = 0; sx < samples; sx++) {
      const px = x + ((sx + 0.5) / samples - 0.5) / size;
      const py = y + ((sy + 0.5) / samples - 0.5) / size;
      const rgb = shadeSubpixel(px, py, contentScale, rounded);
      if (!rgb) continue;
      r += rgb[0];
      g += rgb[1];
      b += rgb[2];
      hits += 1;
    }
  }
  if (hits === 0) return [0, 0, 0, 0];
  const total = samples * samples;
  return [
    Math.round(r / hits),
    Math.round(g / hits),
    Math.round(b / hits),
    Math.round((hits * 255) / total),
  ];
}

const outDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "public",
  "icons",
);
mkdirSync(outDir, { recursive: true });

const outputs = [
  { file: "icon-192.png", size: 192, contentScale: 1, rounded: true },
  { file: "icon-512.png", size: 512, contentScale: 1, rounded: true },
  { file: "maskable-192.png", size: 192, contentScale: 0.8, rounded: false },
  { file: "maskable-512.png", size: 512, contentScale: 0.8, rounded: false },
  { file: "apple-touch-icon.png", size: 180, contentScale: 1, rounded: false },
];

for (const { file, size, contentScale, rounded } of outputs) {
  const png = encodePng(size, (x, y) =>
    samplePixel(x, y, size, contentScale, rounded),
  );
  writeFileSync(join(outDir, file), png);
  console.log(`已生成 ${file}（${size}x${size}，${png.length} 字节）`);
}
