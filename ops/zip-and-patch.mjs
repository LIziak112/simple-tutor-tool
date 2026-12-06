/**
 * Zero-External-Dependency Incremental Update Engine (`.patch` / `.diff` + `.zip` + Atomic Rollback)
 *
 * Designed specifically so users without Git or CLI tools installed on Windows/macOS/Linux
 * can preview, apply, and 1-click roll back `.patch` (`git format-patch` / `git diff`)
 * and incremental `.zip` packages directly from the Visual Ops Control Panel.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// Precomputed IEEE 802.3 CRC32 table (works on Node 18+ without requiring zlib.crc32)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buf(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const PROTECTED_TOP_DIRS = new Set([
  'node_modules',
  '.git',
  'ops-data',
  'ops',
  'locked_manifest.sha256',
  'data',
  'data-v3',
]);

function sanitizeRelPath(rawPath) {
  const normalized = String(rawPath || '')
    .replace(/\\/g, '/')
    .trim();
  if (!normalized || normalized.includes('\0')) return null;
  const parts = normalized.split('/');
  for (const seg of parts) {
    if (!seg || /[\x00-\x1f:*?"<>|\[\]]|[. ]$/.test(seg) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(seg) || seg.toLowerCase() === '.git') return null;
  }
  if (PROTECTED_TOP_DIRS.has(parts[0].toLowerCase())) return null;
  return parts.join('/');
}

function checkUpdatePaths(projectRoot, paths) {
  const manifest = fs.readFileSync(path.join(projectRoot, 'LOCKED_MANIFEST.sha256'), 'utf8');
  const locked = new Set(manifest.trim().split(/\r?\n/).map(line => {
    const entry = /^[a-f0-9]{64}  (.+)$/.exec(line);
    if (!entry) throw new Error('内核锁定清单无效。');
    return entry[1].toLowerCase();
  }));
  for (const rel of paths) {
    if (!sanitizeRelPath(rel) || locked.has(rel.toLowerCase())) throw new Error('更新包涉及受保护路径 ' + rel);
    let current = projectRoot;
    for (const part of rel.split('/')) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) throw new Error('更新路径包含文件链接 ' + rel);
    }
  }
}

/**
 * Pure Node.js PKZIP reader (Central Directory driven; supports Stored=0 and Deflate=8).
 */
function readZipEntries(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('无效的 ZIP 压缩包（文件过小或已损坏）。');
  }
  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards from end
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('未找到 ZIP 目录索引（EOCD），请确认上传的是标准 .zip 压缩包而非分卷 .z01/.rar/.7z。');
  }

  const MAX_ZIP_ENTRIES = 5000;
  const MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
  const MAX_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 条目数量超过安全上限 (${MAX_ZIP_ENTRIES})。`);
  }
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > zipBuf.length) {
    throw new Error('ZIP 中央目录偏移超出文件大小（可能是未合并的分卷压缩包）。');
  }

  const rawEntries = [];
  let totalUncompressedBytes = 0;
  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > zipBuf.length || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`ZIP 中央目录第 ${idx + 1} 项签名异常。`);
    }
    const flags = zipBuf.readUInt16LE(ptr + 8);
    const method = zipBuf.readUInt16LE(ptr + 10);
    const expectedCrc = zipBuf.readUInt32LE(ptr + 16);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const extAttrs = zipBuf.readUInt32LE(ptr + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);

    const rawName = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) {
      throw new Error(`ZIP 包含加密文件 (${rawName})，不支持密码加密的压缩包。`);
    }
    const unixMode = (extAttrs >>> 16) & 0xffff;
    const isSymlink = (unixMode & 0xf000) === 0xa000;
    if (isSymlink) continue;
    if (rawName.endsWith('/') || rawName.includes('__MACOSX/') || path.posix.basename(rawName) === '.DS_Store') {
      continue;
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏 (${rawName})。`);
    }
    const lNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > zipBuf.length) {
      throw new Error(`ZIP 条目数据偏移超出文件大小 (${rawName})。`);
    }
    if (uncompSize > MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 单文件解压大小超过 64 MB 上限 (${rawName})。`);
    }
    if (totalUncompressedBytes + uncompSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP 累计解压大小超过 256 MB 上限。');
    }
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice, { maxOutputLength: MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 method=${method} (${rawName})。`);
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压长度校验不匹配 (${rawName})。`);
    }
    totalUncompressedBytes += data.length;
    if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP 累计解压大小超过 256 MB 上限。');
    }
    if (crc32Buf(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败 (${rawName})。`);
    }
    const executable = (unixMode & 0o111) !== 0 || rawName.endsWith('.sh') || rawName.endsWith('.command');
    rawEntries.push({ rawName, data, executable });
  }

  // Detect if all files share a single wrapper folder (e.g. `ownclass-update/apps/...`) where that wrapper doesn't exist in project root
  const firstSegments = new Set(rawEntries.map((e) => e.rawName.split('/')[0]));
  const knownRootEntries = new Set([
    'apps',
    'packages',
    'extensions',
    'scripts',
    'ops',
    'specs',
    'baselines',
    'examples',
    'docs',
    'samples',
    'tests',
    'package.json',
    '启动可视化控制台.bat',
    '启动可视化控制台.command',
    'ops.sh',
  ]);
  let stripSingleRoot = false;
  if (firstSegments.size === 1 && rawEntries.every((e) => e.rawName.includes('/'))) {
    const onlyRoot = [...firstSegments][0];
    if (!knownRootEntries.has(onlyRoot.toLowerCase()) && !PROTECTED_TOP_DIRS.has(onlyRoot.toLowerCase())) {
      stripSingleRoot = true;
    }
  }

  const normalized = [];
  for (const entry of rawEntries) {
    const candidate = stripSingleRoot ? entry.rawName.slice(entry.rawName.indexOf('/') + 1) : entry.rawName;
    const safePath = sanitizeRelPath(candidate);
    if (!safePath) throw new Error('更新包涉及受保护或无效路径 ' + candidate);
    normalized.push({ relPath: safePath, data: entry.data, executable: entry.executable });
  }
  return normalized;
}

/**
 * Pure Node.js PKZIP writer (`entries`: Array<{ relPath: string, data: Buffer, executable?: boolean }>).
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const item of entries) {
    const rel = item.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(rel, 'utf8');
    const rawBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const crc = crc32Buf(rawBuf);

    // Avoid re-compressing already compressed media formats (.mp4, .png, .jpg, .woff2, .zip)
    const skipCompress = /\.(png|jpe?g|gif|webp|mp4|mp3|woff2?|zip|gz)$/i.test(rel) || rawBuf.length < 128;
    const compBuf = skipCompress ? rawBuf : zlib.deflateRawSync(rawBuf, { level: 6 });
    const useStore = skipCompress || compBuf.length >= rawBuf.length;
    const payload = useStore ? rawBuf : compBuf;
    const method = useStore ? 0 : 8;

    const lhdr = Buffer.alloc(30);
    lhdr.writeUInt32LE(0x04034b50, 0);
    lhdr.writeUInt16LE(20, 4);
    lhdr.writeUInt16LE(0x0800, 6); // UTF-8 filename bit
    lhdr.writeUInt16LE(method, 8);
    lhdr.writeUInt16LE(dosTime, 10);
    lhdr.writeUInt16LE(dosDate, 12);
    lhdr.writeUInt32LE(crc, 14);
    lhdr.writeUInt32LE(payload.length, 18);
    lhdr.writeUInt32LE(rawBuf.length, 22);
    lhdr.writeUInt16LE(nameBuf.length, 26);
    lhdr.writeUInt16LE(0, 28);

    localParts.push(lhdr, nameBuf, payload);

    const unixMode = item.executable ? 0o100755 : 0o100644;
    const chdr = Buffer.alloc(46);
    chdr.writeUInt32LE(0x02014b50, 0);
    chdr.writeUInt16LE(0x031e, 4); // Unix creator
    chdr.writeUInt16LE(20, 6);
    chdr.writeUInt16LE(0x0800, 8);
    chdr.writeUInt16LE(method, 10);
    chdr.writeUInt16LE(dosTime, 12);
    chdr.writeUInt16LE(dosDate, 14);
    chdr.writeUInt32LE(crc, 16);
    chdr.writeUInt32LE(payload.length, 20);
    chdr.writeUInt32LE(rawBuf.length, 24);
    chdr.writeUInt16LE(nameBuf.length, 28);
    chdr.writeUInt16LE(0, 30);
    chdr.writeUInt16LE(0, 32);
    chdr.writeUInt16LE(0, 34);
    chdr.writeUInt16LE(0, 36);
    chdr.writeUInt32LE((unixMode << 16) >>> 0, 38);
    chdr.writeUInt32LE(offset, 42);

    centralParts.push(chdr, nameBuf);
    offset += 30 + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function unquoteGitPath(raw) {
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1);
    // Decode octal escapes (\xxx) used by git for UTF-8 Chinese filenames!
    const bytes = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '\\' && i + 3 < s.length && /^[0-7]{3}$/.test(s.slice(i + 1, i + 4))) {
        bytes.push(parseInt(s.slice(i + 1, i + 4), 8));
        i += 3;
      } else if (s[i] === '\\' && i + 1 < s.length) {
        const esc = s[i + 1];
        bytes.push(...Buffer.from(esc === 'n' ? '\n' : esc === 't' ? '\t' : esc, 'utf8'));
        i += 1;
      } else {
        bytes.push(...Buffer.from(s[i], 'utf8'));
      }
    }
    s = Buffer.from(bytes).toString('utf8');
  }
  if (s === '/dev/null') return null;
  if (s.startsWith('a/') || s.startsWith('b/')) return s.slice(2);
  return s;
}

/**
 * Parses `git format-patch` or `git diff` text into structured file operations & hunks.
 */
function parseUnifiedDiff(patchText) {
  const normalized = patchText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let subject = '';
  for (const l of lines.slice(0, 30)) {
    if (l.startsWith('Subject: ')) {
      subject = l.slice('Subject: '.length).replace(/^\[PATCH[^\]]*\]\s*/, '').trim();
      break;
    }
  }

  const filePatches = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith('diff --git ')) {
      i++;
      continue;
    }
    // Extract a/... b/... from `diff --git a/foo b/foo`
    const headerMatch = line.match(/^diff --git\s+("a\/[^"]+"|a\/\S+)\s+("b\/[^"]+"|b\/\S+)$/);
    let oldPath = headerMatch ? unquoteGitPath(headerMatch[1]) : null;
    let newPath = headerMatch ? unquoteGitPath(headerMatch[2]) : null;
    let isNew = false;
    let isDeleted = false;
    let newMode = null;
    const hunks = [];
    i++;

    while (i < lines.length && !lines[i].startsWith('diff --git ') && !lines[i].startsWith('-- \n')) {
      const cur = lines[i];
      if (cur === '-- ' && i + 1 < lines.length && /^\d+\.\d+/.test(lines[i + 1])) {
        // git format-patch footer signature (`-- \n2.43.0`)
        i = lines.length;
        break;
      }
      if (cur.startsWith('new file mode ')) {
        isNew = true;
        newMode = cur.slice('new file mode '.length).trim();
        i++;
      } else if (cur.startsWith('deleted file mode ')) {
        isDeleted = true;
        i++;
      } else if (cur.startsWith('rename from ')) {
        oldPath = unquoteGitPath(cur.slice('rename from '.length));
        i++;
      } else if (cur.startsWith('rename to ')) {
        newPath = unquoteGitPath(cur.slice('rename to '.length));
        i++;
      } else if (cur.startsWith('--- ')) {
        const p = unquoteGitPath(cur.slice(4));
        if (p === null) isNew = true;
        else oldPath = p;
        i++;
      } else if (cur.startsWith('+++ ')) {
        const p = unquoteGitPath(cur.slice(4));
        if (p === null) isDeleted = true;
        else newPath = p;
        i++;
      } else if (cur.startsWith('@@ ')) {
        const m = cur.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
        if (!m) throw new Error(`补丁块头格式无法解析: ${cur}`);
        const oldStart = parseInt(m[1], 10);
        const oldLines = m[2] !== undefined ? parseInt(m[2], 10) : 1;
        const newStart = parseInt(m[3], 10);
        const newLines = m[4] !== undefined ? parseInt(m[4], 10) : 1;
        i++;
        const ops = [];
        let remOld = oldLines;
        let remNew = newLines;
        while (i < lines.length && (remOld > 0 || remNew > 0)) {
          const hl = lines[i];
          if (hl.startsWith('\\ No newline at end of file')) {
            if (ops.length > 0) ops[ops.length - 1].noNewline = true;
            i++;
            continue;
          }
          const prefix = hl[0];
          const text = hl.slice(1);
          if (prefix === ' ') {
            ops.push({ type: 'context', text });
            remOld--;
            remNew--;
            i++;
          } else if (prefix === '-') {
            ops.push({ type: 'del', text });
            remOld--;
            i++;
          } else if (prefix === '+') {
            ops.push({ type: 'add', text });
            remNew--;
            i++;
          } else if (hl === '' && remOld > 0 && remNew > 0) {
            // Unprefixed blank context line stripped by mail client
            ops.push({ type: 'context', text: '' });
            remOld--;
            remNew--;
            i++;
          } else {
            break;
          }
        }
        // Check trailing `\ No newline at end of file` right after hunk
        if (i < lines.length && lines[i].startsWith('\\ No newline at end of file')) {
          if (ops.length > 0) ops[ops.length - 1].noNewline = true;
          i++;
        }
        hunks.push({ oldStart, oldLines, newStart, newLines, ops });
      } else if (cur.startsWith('GIT binary patch') || cur.startsWith('Binary files ')) {
        throw new Error(`文件 ${newPath || oldPath} 包含二进制补丁块；二进制更新请直接导入 .zip 增量包。`);
      } else {
        i++;
      }
    }

    const effectiveOld = oldPath ? sanitizeRelPath(oldPath) : null;
    const effectiveNew = newPath ? sanitizeRelPath(newPath) : null;
    if ((!effectiveOld && !effectiveNew) || (oldPath && !effectiveOld) || (newPath && !effectiveNew)) {
      throw new Error(`补丁包含受保护或非法的路径: ${oldPath || newPath}`);
    }
    filePatches.push({
      oldPath: effectiveOld,
      newPath: effectiveNew,
      isNew,
      isDeleted,
      executable: newMode === '100755',
      hunks,
    });
  }

  if (filePatches.length === 0) {
    throw new Error('未在文件中识别到任何有效的 diff --git 补丁内容。');
  }
  return { subject, filePatches };
}

function splitContentLines(content) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const normalized = content.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const rawLines = normalized === '' ? [] : (hasTrailingNewline ? normalized.slice(0, -1).split('\n') : normalized.split('\n'));
  return { lines: rawLines, eol, hasTrailingNewline };
}

function matchSubsequenceAt(haystack, needle, pos) {
  if (pos < 0 || pos + needle.length > haystack.length) return false;
  for (let k = 0; k < needle.length; k++) {
    if (haystack[pos + k] !== needle[k]) return false;
  }
  return true;
}

function findSequenceNear(haystack, needle, hintIndex, maxDrift = 250) {
  if (needle.length === 0) return Math.min(Math.max(0, hintIndex), haystack.length);
  const clamped = Math.min(Math.max(0, hintIndex), Math.max(0, haystack.length - needle.length));
  if (matchSubsequenceAt(haystack, needle, clamped)) return clamped;
  for (let delta = 1; delta <= maxDrift; delta++) {
    if (clamped - delta >= 0 && matchSubsequenceAt(haystack, needle, clamped - delta)) return clamped - delta;
    if (clamped + delta + needle.length <= haystack.length && matchSubsequenceAt(haystack, needle, clamped + delta)) {
      return clamped + delta;
    }
  }
  return -1;
}

/**
 * Pure-JS simulation & application of a single file patch.
 * Returns `{ status: 'ready' | 'already_applied' | 'conflict', resultContent?: string, message?: string }`.
 */
function simulateFilePatch(projectRoot, fp) {
  const targetRel = fp.newPath || fp.oldPath;
  const sourceRel = fp.oldPath || fp.newPath;
  const sourceAbs = path.join(projectRoot, sourceRel);
  const targetAbs = path.join(projectRoot, targetRel);

  if (fp.isNew) {
    const newBodyLines = [];
    let endNoNewline = false;
    for (const h of fp.hunks) {
      for (const op of h.ops) {
        if (op.type === 'add' || op.type === 'context') {
          newBodyLines.push(op.text);
          endNoNewline = Boolean(op.noNewline);
        }
      }
    }
    const built = newBodyLines.join('\n') + (newBodyLines.length > 0 && !endNoNewline ? '\n' : '');
    if (fs.existsSync(targetAbs)) {
      const existing = fs.readFileSync(targetAbs, 'utf8').replace(/\r\n/g, '\n');
      if (existing === built) return { status: 'already_applied', resultContent: existing };
      return { status: 'conflict', message: `新增文件 ${targetRel} 已存在且内容不同。` };
    }
    return { status: 'ready', resultContent: built };
  }

  if (fp.isDeleted) {
    if (!fs.existsSync(sourceAbs)) return { status: 'already_applied' };
    return { status: 'ready', resultContent: null };
  }

  if (!fs.existsSync(sourceAbs)) {
    return { status: 'conflict', message: `待修改的目标文件不存在: ${sourceRel}` };
  }

  const rawText = fs.readFileSync(sourceAbs, 'utf8');
  const { lines: curLines, eol, hasTrailingNewline } = splitContentLines(rawText);
  const working = [...curLines];
  let lineDelta = 0;
  let appliedHunks = 0;
  let alreadyAppliedHunks = 0;
  let trailingNewline = hasTrailingNewline;

  for (let hi = 0; hi < fp.hunks.length; hi++) {
    const h = fp.hunks[hi];
    const preSeq = h.ops.filter((o) => o.type === 'context' || o.type === 'del').map((o) => o.text);
    const postSeq = h.ops.filter((o) => o.type === 'context' || o.type === 'add').map((o) => o.text);
    const hint = Math.max(0, h.oldStart - 1 + lineDelta);

    const foundAt = findSequenceNear(working, preSeq, hint);
    if (foundAt >= 0) {
      working.splice(foundAt, preSeq.length, ...postSeq);
      lineDelta += postSeq.length - preSeq.length;
      appliedHunks++;
      const lastRelevant = [...h.ops].reverse().find((o) => o.type === 'add' || o.type === 'context');
      if (lastRelevant && foundAt + postSeq.length === working.length) {
        trailingNewline = !lastRelevant.noNewline;
      }
      continue;
    }

    // Check if this hunk was ALREADY applied cleanly
    const postHint = Math.max(0, h.newStart - 1);
    const alreadyAt = findSequenceNear(working, postSeq, postHint);
    if (alreadyAt >= 0) {
      alreadyAppliedHunks++;
      continue;
    }

    return {
      status: 'conflict',
      message: `文件 ${sourceRel} 第 ${hi + 1} 处修改块（约第 ${h.oldStart} 行）与本地当前代码不一致。`,
    };
  }

  if (appliedHunks === 0 && alreadyAppliedHunks === fp.hunks.length) {
    return { status: 'already_applied', resultContent: rawText };
  }

  const finalStr = working.join(eol) + (working.length > 0 && trailingNewline ? eol : '');
  return { status: 'ready', resultContent: finalStr };
}

function detectBackendOrWebChanges(relPaths) {
  const needsBackendBuild = relPaths.some(
    (p) =>
      p.startsWith('apps/server/') ||
      p.startsWith('packages/') ||
      p.startsWith('extensions/') ||
      p.startsWith('apps/authoring-studio/'),
  );
  const needsWebBuild = relPaths.some(
    (p) => p.startsWith('apps/web/') || p.startsWith('packages/ownclass-web-sdk/') || p.startsWith('packages/kits/') || p.startsWith('packages/workspace-shell/'),
  );
  return { needsBackendBuild, needsWebBuild };
}

/**
 * Dry-run preview of either a `.patch`/`.diff` or `.zip` buffer before applying.
 */
export function previewUpdatePackage(projectRoot, filename, fileBuf) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.zip')) {
    const entries = readZipEntries(fileBuf);
    if (entries.length === 0) {
      throw new Error('ZIP 压缩包中没有可导入的项目文件（注意：请勿在此上传旧数据库分卷包，旧数据迁移请前往“数据迁移”标签页）。');
    }
    checkUpdatePaths(projectRoot, entries.map(entry => entry.relPath));
    const files = entries.map((e) => {
      const abs = path.join(projectRoot, e.relPath);
      const exists = fs.existsSync(abs);
      let status = exists ? 'modify' : 'add';
      if (exists) {
        const curBuf = fs.readFileSync(abs);
        if (curBuf.equals(e.data)) status = 'unchanged';
      }
      return { path: e.relPath, action: status, bytes: e.data.length };
    });
    const changedPaths = files.filter((f) => f.action !== 'unchanged').map((f) => f.path);
    return {
      kind: 'zip',
      filename,
      subject: `增量压缩包 (${entries.length} 个文件)`,
      canApply: true,
      allAlreadyApplied: changedPaths.length === 0,
      files,
      ...detectBackendOrWebChanges(changedPaths),
    };
  }

  if (lower.endsWith('.patch') || lower.endsWith('.diff')) {
    const text = fileBuf.toString('utf8');
    const parsed = parseUnifiedDiff(text);
    const paths = parsed.filePatches.flatMap(fp => [fp.oldPath, fp.newPath].filter(Boolean));
    checkUpdatePaths(projectRoot, paths);
    const files = [];
    const conflicts = [];
    for (const fp of parsed.filePatches) {
      const sim = simulateFilePatch(projectRoot, fp);
      const rel = fp.newPath || fp.oldPath;
      const action = fp.isNew ? 'add' : fp.isDeleted ? 'delete' : 'modify';
      files.push({
        path: rel,
        action: sim.status === 'already_applied' ? 'already_applied' : action,
        status: sim.status,
        hunks: fp.hunks.length,
        message: sim.message || null,
      });
      if (sim.status === 'conflict') conflicts.push(sim.message);
    }

    // If pure-JS detected conflicts AND git + .git exist, check if `git apply --check --3way` can 3-way merge it!
    let canUseGit3Way = false;
    if (conflicts.length > 0 && fs.existsSync(path.join(projectRoot, '.git'))) {
      const tmpPatch = path.join(projectRoot, 'ops-data', `.tmp-check-${Date.now()}.patch`);
      fs.mkdirSync(path.dirname(tmpPatch), { recursive: true });
      fs.writeFileSync(tmpPatch, fileBuf);
      try {
        execFileSync('git', ['apply', '--check', '--3way', ...new Set(paths.map(p => '--include=' + p)), tmpPatch], { cwd: projectRoot, stdio: 'pipe' });
        canUseGit3Way = true;
      } catch {
        canUseGit3Way = false;
      } finally {
        fs.rmSync(tmpPatch, { force: true });
      }
    }

    const activePaths = files.filter((f) => f.status === 'ready').map((f) => f.path);
    return {
      kind: 'patch',
      filename,
      subject: parsed.subject || `Git 补丁 (${files.length} 个文件)`,
      canApply: conflicts.length === 0 || canUseGit3Way,
      usedGit3WayFallback: canUseGit3Way,
      allAlreadyApplied: conflicts.length === 0 && activePaths.length === 0,
      conflicts: canUseGit3Way ? [] : conflicts,
      files,
      ...detectBackendOrWebChanges(files.map((f) => f.path)),
    };
  }

  throw new Error('仅支持导入 .patch、.diff 或 .zip 格式的增量更新包。');
}

function getRollbackRoot(projectRoot) {
  const dir = path.join(projectRoot, 'ops-data', 'rollback');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Applies a `.patch`/`.diff` or `.zip` package with an automatic pre-update rollback snapshot.
 */
export function applyUpdatePackage(projectRoot, filename, fileBuf) {
  const preview = previewUpdatePackage(projectRoot, filename, fileBuf);
  if (!preview.canApply) {
    throw new Error(`更新包存在冲突，无法自动应用：\n${(preview.conflicts || []).join('\n')}`);
  }
  if (preview.allAlreadyApplied) {
    return {
      applied: false,
      alreadyApplied: true,
      updateId: null,
      preview,
      message: '该更新包中的所有改动均已存在于当前项目中，无需重复导入。',
    };
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const updateId = `upd-${ts}-${crypto.randomBytes(3).toString('hex')}`;
  const snapDir = path.join(getRollbackRoot(projectRoot), updateId);
  const filesBackupDir = path.join(snapDir, 'before');
  fs.mkdirSync(filesBackupDir, { recursive: true });

  const touchedRecords = [];
  const snapshotBefore = (relPath) => {
    const abs = path.join(projectRoot, relPath);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const dst = path.join(filesBackupDir, relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(abs, dst);
      touchedRecords.push({ path: relPath, existedBefore: true, mode: fs.statSync(abs).mode });
    } else {
      touchedRecords.push({ path: relPath, existedBefore: false });
    }
  };

  let manifest;
  try {
    if (preview.kind === 'zip') {
      const entries = readZipEntries(fileBuf);
      for (const e of entries) {
        const abs = path.join(projectRoot, e.relPath);
        if (fs.existsSync(abs) && fs.readFileSync(abs).equals(e.data)) continue;
        snapshotBefore(e.relPath);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, e.data);
        if (e.executable && process.platform !== 'win32') {
          fs.chmodSync(abs, 0o755);
        }
      }
    } else {
      const parsed = parseUnifiedDiff(fileBuf.toString('utf8'));
      const allPaths = new Set();
      for (const fp of parsed.filePatches) {
        if (fp.oldPath) allPaths.add(fp.oldPath);
        if (fp.newPath) allPaths.add(fp.newPath);
      }
      for (const p of allPaths) snapshotBefore(p);

      if (preview.usedGit3WayFallback) {
        const tmpPatch = path.join(snapDir, 'incoming.patch');
        fs.writeFileSync(tmpPatch, fileBuf);
        execFileSync('git', ['apply', '--3way', ...[...allPaths].map(p => '--include=' + p), tmpPatch], { cwd: projectRoot, stdio: 'pipe' });
      } else {
        for (const fp of parsed.filePatches) {
          const sim = simulateFilePatch(projectRoot, fp);
          if (sim.status === 'already_applied') continue;
          if (sim.status !== 'ready') throw new Error(sim.message || '补丁应用失败');
          const oldAbs = fp.oldPath ? path.join(projectRoot, fp.oldPath) : null;
          const newAbs = fp.newPath ? path.join(projectRoot, fp.newPath) : null;
          if (fp.isDeleted && oldAbs) {
            fs.rmSync(oldAbs, { force: true });
          } else if (newAbs) {
            if (oldAbs && oldAbs !== newAbs && fs.existsSync(oldAbs)) {
              fs.rmSync(oldAbs, { force: true });
            }
            fs.mkdirSync(path.dirname(newAbs), { recursive: true });
            fs.writeFileSync(newAbs, sim.resultContent, 'utf8');
            if (fp.executable && process.platform !== 'win32') {
              fs.chmodSync(newAbs, 0o755);
            }
          }
        }
      }
    }

    manifest = {
      updateId,
      appliedAt: new Date().toISOString(),
      filename,
      kind: preview.kind,
      subject: preview.subject,
      rolledBackAt: null,
      needsBackendBuild: preview.needsBackendBuild,
      needsWebBuild: preview.needsWebBuild,
      touchedFiles: touchedRecords,
    };
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  } catch (applyErr) {
    try {
      for (let i = touchedRecords.length - 1; i >= 0; i -= 1) {
        const rec = touchedRecords[i];
        const targetAbs = path.join(projectRoot, rec.path);
        if (rec.existedBefore) {
          const backupSrc = path.join(filesBackupDir, rec.path);
          if (fs.existsSync(backupSrc)) {
            fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
            if (process.platform !== 'win32' && fs.existsSync(targetAbs)) {
              try { fs.chmodSync(targetAbs, 0o600); } catch {}
            }
            fs.copyFileSync(backupSrc, targetAbs);
            if (rec.mode !== undefined && process.platform !== 'win32') {
              try { fs.chmodSync(targetAbs, rec.mode & 0o777); } catch {}
            }
          }
        } else {
          fs.rmSync(targetAbs, { force: true });
        }
      }
    } finally {
      fs.rmSync(snapDir, { recursive: true, force: true });
    }
    throw applyErr;
  }

  return {
    applied: true,
    alreadyApplied: false,
    updateId,
    manifest,
    preview,
    message: `已成功导入 ${filename}（共更新 ${touchedRecords.length} 个文件，已自动创建回滚保护点）。`,
  };
}

export function listUpdateHistory(projectRoot) {
  const root = getRollbackRoot(projectRoot);
  const items = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const mfPath = path.join(root, ent.name, 'manifest.json');
    if (!fs.existsSync(mfPath)) continue;
    try {
      items.push(JSON.parse(fs.readFileSync(mfPath, 'utf8')));
    } catch {
      // ignore malformed
    }
  }
  return items.sort((a, b) => String(b.appliedAt).localeCompare(String(a.appliedAt)));
}

export function rollbackUpdate(projectRoot, updateId) {
  if (!/^upd-[A-Za-z0-9_-]+$/.test(updateId)) {
    throw new Error('非法的更新记录 ID。');
  }
  const snapDir = path.join(getRollbackRoot(projectRoot), updateId);
  const mfPath = path.join(snapDir, 'manifest.json');
  if (!fs.existsSync(mfPath)) {
    throw new Error(`未找到回滚点 ${updateId}。`);
  }
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  if (mf.rolledBackAt) {
    throw new Error('该次更新已经执行过回滚。');
  }
  checkUpdatePaths(projectRoot, mf.touchedFiles.map(item => item.path));
  const beforeDir = path.join(snapDir, 'before');
  for (const item of [...mf.touchedFiles].reverse()) {
    const safeRel = sanitizeRelPath(item.path);
    if (!safeRel) continue;
    const targetAbs = path.join(projectRoot, safeRel);
    if (item.existedBefore) {
      const backupAbs = path.join(beforeDir, safeRel);
      if (fs.existsSync(backupAbs)) {
        fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
        fs.copyFileSync(backupAbs, targetAbs);
        if (item.mode && process.platform !== 'win32') {
          try {
            fs.chmodSync(targetAbs, item.mode);
          } catch {
            // ignore
          }
        }
      }
    } else {
      fs.rmSync(targetAbs, { force: true });
    }
  }
  mf.rolledBackAt = new Date().toISOString();
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2), 'utf8');
  return mf;
}
