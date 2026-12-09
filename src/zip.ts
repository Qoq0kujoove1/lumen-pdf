// Минимальный ZIP без сжатия (store): хватает для пачки PNG/JPG и для .docx. Без сторонних библиотек.
const table = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (d: Uint8Array) => {
  let c = ~0;
  for (let i = 0; i < d.length; i++) c = table[(c ^ d[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
};

export type ZipEntry = { name: string; data: Uint8Array | string };

// [смещение, значение, размер в байтах]
const fill = (size: number, fields: number[][]) => {
  const v = new DataView(new ArrayBuffer(size));
  for (const [o, val, s] of fields) s === 4 ? v.setUint32(o, val, true) : v.setUint16(o, val, true);
  return new Uint8Array(v.buffer);
};

export function zip(entries: ZipEntry[], mime = "application/zip"): Blob {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const e of entries) {
    const name = enc.encode(e.name);
    const data = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const crc = crc32(data);
    // флаг 0x0800 — имена в UTF-8 (кириллица в именах файлов)
    parts.push(fill(30, [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, data.length, 4], [22, data.length, 4], [26, name.length, 2], [28, 0, 2]]), name, data);
    central.push(fill(46, [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, data.length, 4], [24, data.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, offset, 4]]), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((s, c) => s + c.length, 0);
  const end = fill(22, [[0, 0x06054b50, 4], [4, 0, 2], [6, 0, 2], [8, entries.length, 2], [10, entries.length, 2], [12, size, 4], [16, offset, 4], [20, 0, 2]]);
  return new Blob([...parts, ...central, end] as BlobPart[], { type: mime });
}
