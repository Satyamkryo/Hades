import { deflateRawSync, gzipSync } from "node:zlib";

export interface TestArchiveEntry {
  name: string;
  data: Buffer;
  /** zip only: 0 stored, 8 deflate. tar ignores it. */
  method?: 0 | 8;
}

function crc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

const TABLE = crc32Table();

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const b of data) c = TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n, 0);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

/** Build a minimal zip (stored or deflate entries) in memory for tests. */
export function makeZip(entries: TestArchiveEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const method = entry.method ?? 8;
    const compressed = method === 0 ? entry.data : deflateRawSync(entry.data);
    const name = Buffer.from(entry.name, "utf8");
    const local = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0x0800),
      u16(method),
      u16(0),
      u16(0),
      u32(crc32(entry.data)),
      u32(compressed.length),
      u32(entry.data.length),
      u16(name.length),
      u16(0),
      name,
    ]);
    chunks.push(local, compressed);
    central.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0x0800),
        u16(method),
        u16(0),
        u16(0),
        u32(crc32(entry.data)),
        u32(compressed.length),
        u32(entry.data.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        name,
      ]),
    );
    offset += local.length + compressed.length;
  }
  const centralDir = Buffer.concat(central);
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(centralDir.length),
    u32(offset),
    u16(0),
  ]);
  return Buffer.concat([...chunks, centralDir, eocd]);
}

function tarHeader(name: string, size: number, type: "0" | "5"): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  if (nameBuf.length > 100) throw new Error("test helper: name too long, use longName()");
  nameBuf.copy(header, 0);
  Buffer.from(size.toString(8).padStart(11, "0"), "ascii").copy(header, 124);
  header[156] = type.charCodeAt(0);
  Buffer.from("ustar\x00", "ascii").copy(header, 257);
  Buffer.from("        ", "ascii").copy(header, 148);
  let sum = 0;
  for (const b of header) sum += b;
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);
  return header;
}

/** Build a tar.gz in memory for tests (files plus explicit folders). */
export function makeTarGz(entries: (TestArchiveEntry & { type?: "0" | "5" })[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? "0";
    chunks.push(tarHeader(entry.name, type === "5" ? 0 : entry.data.length, type));
    if (type !== "5") {
      chunks.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}
