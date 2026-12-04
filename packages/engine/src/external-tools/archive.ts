import { createHash } from "node:crypto";
import { mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

export interface UnpackSpec {
  kind: "raw" | "zip" | "tar.gz";
  /** Program file name (or archive-relative path). */
  program: string;
  /** Other files that must sit next to the program. */
  keep: string[];
  /** Licence files kept from the archive when present. */
  licenceFiles: string[];
}

export const MAX_ENTRY_BYTES = 512 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

/**
 * IEEE CRC-32 (polynomial 0xEDB88320), matching the ZIP entry checksum.
 * Implemented locally so ZIP verification works throughout the declared
 * Node >=20 range without relying on `zlib.crc32`.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function wanted(spec: UnpackSpec): Set<string> {
  const names = new Set<string>();
  for (const name of [spec.program, ...spec.keep, ...spec.licenceFiles]) {
    names.add(name.split(/[/\\]/).join("/"));
  }
  return names;
}

/**
 * Split an entry name on `/` and `\`. Refused when empty, absolute, holding a
 * drive letter, `:`, NUL or a `..` part, or when it resolves outside `dir`.
 */
function safeRelative(name: string, dir: string): string | undefined {
  if (name === "" || name.includes("\0")) return undefined;
  const unified = name.split("\\").join("/");
  if (unified === "" || unified.startsWith("/") || /^[A-Za-z]:(\/|$)/.test(unified)) return undefined;
  if (unified.includes(":")) return undefined;
  const parts = unified.split("/");
  if (parts.some((p) => p === "..")) return undefined;
  // Drop trailing empty parts (folder entries); a name of only slashes is empty.
  const trimmed = unified.replace(/\/+$/, "");
  if (trimmed === "") return undefined;
  const resolved = path.resolve(dir, ...trimmed.split("/"));
  const base = path.resolve(dir);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) return undefined;
  return trimmed;
}

async function writeEntry(staging: string, relative: string, data: Buffer, executable: boolean): Promise<void> {
  const target = path.join(staging, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  const handle = await open(target, "wx", executable && process.platform !== "win32" ? 0o755 : 0o644);
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
  if (executable && process.platform !== "win32") {
    const { chmod } = await import("node:fs/promises");
    await chmod(target, 0o755);
  }
}

/** Move a raw program file into the staging folder. */
async function unpackRaw(file: string, spec: UnpackSpec, staging: string): Promise<void> {
  const relative = safeRelative(spec.program, staging);
  if (relative === undefined) throw new Error(`the archive program path is not safe: ${spec.program}`);
  const target = path.join(staging, ...relative.split("/"));
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await rename(file, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const { copyFile, unlink } = await import("node:fs/promises");
    await copyFile(file, target);
    await unlink(file);
  }
  if (process.platform !== "win32") {
    const { chmod } = await import("node:fs/promises");
    await chmod(target, 0o755);
  }
}

interface ZipEntry {
  name: string;
  method: number;
  encrypted: boolean;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function readU16(buf: Buffer, off: number): number {
  return buf.readUInt16LE(off);
}

function readU32(buf: Buffer, off: number): number {
  return buf.readUInt32LE(off);
}

function parseZip(buf: Buffer): ZipEntry[] {
  // The end-of-central-directory record is in the last 65,557 + 22 bytes.
  const tailSize = Math.min(buf.length, 65557 + 22);
  const tailStart = buf.length - tailSize;
  let eocd = -1;
  for (let i = buf.length - 22; i >= tailStart; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("the zip archive has no end-of-central-directory record");
  const entries = readU16(buf, eocd + 10);
  const centralSize = readU32(buf, eocd + 12);
  const centralOffset = readU32(buf, eocd + 16);
  void centralSize;
  if (entries === 0xffff || centralOffset === 0xffffffff) {
    throw new Error("the zip archive uses zip64, which is not supported");
  }
  const list: ZipEntry[] = [];
  let off = centralOffset;
  for (let i = 0; i < entries; i++) {
    if (readU32(buf, off) !== 0x02014b50) throw new Error("the zip archive central directory is corrupt");
    const flags = readU16(buf, off + 8);
    const method = readU16(buf, off + 10);
    const crc = readU32(buf, off + 16);
    const compressedSize = readU32(buf, off + 20);
    const uncompressedSize = readU32(buf, off + 24);
    const nameLen = readU16(buf, off + 28);
    const extraLen = readU16(buf, off + 30);
    const commentLen = readU16(buf, off + 32);
    const localHeaderOffset = readU32(buf, off + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error("the zip archive uses zip64, which is not supported");
    }
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
    list.push({
      name,
      method,
      encrypted: (flags & 0x1) !== 0,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return list;
}

async function unpackZip(buf: Buffer, spec: UnpackSpec, staging: string): Promise<void> {
  const entries = parseZip(buf);
  const keep = wanted(spec);
  // Validate every entry before writing any: a refused archive writes nothing.
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    if (safeRelative(entry.name, staging) === undefined) {
      throw new Error("the archive holds an unsafe entry name and was refused");
    }
    if (entry.encrypted) throw new Error("the archive holds an encrypted entry and was refused");
    if (entry.method !== 0 && entry.method !== 8) {
      throw new Error("the archive holds an entry with an unsupported method and was refused");
    }
    if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error("the archive holds an entry above the size limit and was refused");
    }
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    const relative = safeRelative(entry.name, staging);
    if (relative === undefined || !keep.has(relative)) continue;
    total += entry.uncompressedSize;
    if (total > MAX_TOTAL_BYTES) throw new Error("the archive is above the size limit and was refused");
    // Data starts after the local header.
    const lh = entry.localHeaderOffset;
    if (readU32(buf, lh) !== 0x04034b50) throw new Error("the zip archive local header is corrupt");
    const nameLen = readU16(buf, lh + 26);
    const extraLen = readU16(buf, lh + 28);
    const dataStart = lh + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buf.length) throw new Error("the zip archive is truncated");
    const compressed = buf.subarray(dataStart, dataEnd);
    const data = entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
    if (data.length !== entry.uncompressedSize) throw new Error("the zip archive entry size does not match and was refused");
    if ((crc32(data) >>> 0) !== (entry.crc >>> 0)) {
      throw new Error("the zip archive entry checksum does not match and was refused");
    }
    await writeEntry(staging, relative, data, relative === spec.program.split(/[/\\]/).join("/"));
  }
}

interface TarEntry {
  name: string;
  type: string;
  size: number;
  offset: number;
}

function parseOctal(buf: Buffer, off: number, len: number): number {
  const text = buf.subarray(off, off + len).toString("ascii").replace(/\0.*$/, "").trim();
  if (!/^[0-7]*$/.test(text) || text === "") return NaN;
  return parseInt(text, 8);
}

function parseTar(data: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let off = 0;
  let pendingLongName: string | undefined;
  let pendingPaxPath: string | undefined;
  while (off + 512 <= data.length) {
    const header = data.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const nameRaw = header.subarray(0, 100).toString("ascii").replace(/\0.*$/, "");
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const magic = header.subarray(257, 265).toString("ascii");
    const prefix = magic === "ustar\x00" || magic.startsWith("ustar ") ? header.subarray(345, 500).toString("ascii").replace(/\0.*$/, "") : "";
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("the tar archive has a bad entry size and was refused");
    const blocks = Math.ceil(size / 512);
    const dataStart = off + 512;
    const dataEnd = dataStart + blocks * 512;
    if (dataEnd > data.length) throw new Error("the tar archive is truncated");
    const content = data.subarray(dataStart, dataStart + size);
    off = dataEnd;
    if (type === "x") {
      // pax extended header: "len key=value\n" records; only `path` matters.
      const text = content.toString("utf8");
      for (const line of text.split("\n")) {
        const m = /^(\d+) path=(.*)$/.exec(line);
        if (m) pendingPaxPath = m[2];
      }
      continue;
    }
    if (type === "L") {
      pendingLongName = content.toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    const name = pendingLongName ?? (pendingPaxPath !== undefined ? pendingPaxPath : prefix !== "" ? `${prefix}/${nameRaw}` : nameRaw);
    pendingLongName = undefined;
    pendingPaxPath = undefined;
    if (type === "5") {
      // Folders only matter as parents of written files; still validate the name.
      entries.push({ name: name === "" ? "" : name, type, size: 0, offset: -1 });
      continue;
    }
    if (type === "0" || type === "\0") {
      entries.push({ name, type, size, offset: dataStart });
      continue;
    }
    throw new Error("the archive holds a link or device entry and was refused");
  }
  return entries;
}

async function unpackTarGz(buf: Buffer, spec: UnpackSpec, staging: string): Promise<void> {
  let data: Buffer;
  try {
    data = gunzipSync(buf, { maxOutputLength: MAX_TOTAL_BYTES + 1024 });
  } catch {
    throw new Error("the archive is not a valid tar.gz file and was refused");
  }
  if (data.length > MAX_TOTAL_BYTES + 512 * 1024) {
    throw new Error("the archive is above the size limit and was refused");
  }
  const entries = parseTar(data);
  const keep = wanted(spec);
  // Validate every entry before writing any: a refused archive writes nothing.
  for (const entry of entries) {
    if (safeRelative(entry.name, staging) === undefined) {
      throw new Error("the archive holds an unsafe entry name and was refused");
    }
    if (entry.type !== "5" && entry.size > MAX_ENTRY_BYTES) {
      throw new Error("the archive holds an entry above the size limit and was refused");
    }
  }
  let total = 0;
  for (const entry of entries) {
    const relative = safeRelative(entry.name, staging);
    if (relative === undefined) continue;
    if (entry.type === "5") continue;
    if (!keep.has(relative)) continue;
    total += entry.size;
    if (total > MAX_TOTAL_BYTES) throw new Error("the archive is above the size limit and was refused");
    const content = Buffer.from(data.subarray(entry.offset, entry.offset + entry.size));
    await writeEntry(staging, relative, content, relative === spec.program.split(/[/\\]/).join("/"));
  }
}

/**
 * Unpack `file` into `staging` (created when missing), keeping only the
 * program, `keep` and `licenceFiles` entries. Anything hostile (absolute or
 * `..` names, links, devices, encrypted or zip64 entries) refuses the whole
 * archive with an error and writes nothing outside the staging folder. `raw`
 * moves the file to `<staging>/<program>`.
 */
export async function unpack(file: string, spec: UnpackSpec, staging: string): Promise<void> {
  await mkdir(staging, { recursive: true });
  if (spec.kind === "raw") {
    await unpackRaw(file, spec, staging);
    return;
  }
  const st = await stat(file);
  if (st.size > MAX_TOTAL_BYTES + 64 * 1024) {
    throw new Error("the archive is above the size limit and was refused");
  }
  const handle = await open(file, "r");
  let buf: Buffer;
  try {
    buf = Buffer.alloc(st.size);
    await handle.read(buf, 0, st.size, 0);
  } finally {
    await handle.close();
  }
  if (spec.kind === "zip") {
    await unpackZip(buf, spec, staging);
    return;
  }
  await unpackTarGz(buf, spec, staging);
}

/** SHA-256 of a file (used for the installed program check). */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(file, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/** Remove a failed install's leftovers (staging folders, `.part` files). */
export async function removeInstallLeftovers(toolDir: string): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  let names: string[];
  try {
    names = await readdir(toolDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(".staging-") || (name.startsWith(".download-") && name.endsWith(".part"))) {
      await rm(path.join(toolDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
