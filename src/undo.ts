// История отмены операций со страницами без целых копий документа. Байты каждой версии режем на куски
// по содержимому (граница — там, где скользящий хэш последних байтов даёт нужный узор), поэтому одинаковые
// участки соседних версий режутся одинаково, даже если перед ними что-то вставили или удалили. Каждый
// кусок хранится один раз на все шаги и все вкладки. pdf.js при записи пометок дописывает изменения в конец
// файла, pdf-lib переписывает только изменённые объекты — так что шаг отмены стоит примерно столько,
// сколько в нём изменилось, а не весь документ.

const MIN = 2 * 1024, MAX = 64 * 1024, MASK = 8 * 1024 - 1; // куски 2–64 КБ, в среднем ~10 КБ

// таблица скользящего хэша (gear): случайные, но одинаковые при каждом запуске числа
const GEAR = new Uint32Array(256);
for (let i = 0, x = 0x9e3779b9; i < 256; i++) {
  x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
  GEAR[i] = x >>> 0;
}

/** Где кончаются куски: конец каждого куска (не включительно). */
export function cut(d: Uint8Array): number[] {
  const ends: number[] = [];
  let start = 0, h = 0;
  for (let i = 0; i < d.length; i++) {
    h = ((h << 1) + GEAR[d[i]]) >>> 0;
    const len = i + 1 - start;
    if ((len >= MIN && (h & MASK) === 0) || len >= MAX) {
      ends.push(i + 1);
      start = i + 1;
      h = 0;
    }
  }
  if (start < d.length) ends.push(d.length);
  return ends;
}

/** Два независимых 32-битных хэша куска: совпадение по ним ещё проверяем побайтно. */
function key(d: Uint8Array) {
  let a = 0x811c9dc5, b = 0x1b873593;
  for (let i = 0; i < d.length; i++) {
    a = Math.imul(a ^ d[i], 0x01000193);
    b = Math.imul(b ^ d[i], 0x5bd1e995) ^ (b >>> 15);
  }
  return `${d.length}:${a >>> 0}:${b >>> 0}`;
}

const same = (x: Uint8Array, y: Uint8Array) => {
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
};

type Chunk = { data: Uint8Array; refs: number; key: string };

/** Общее хранилище кусков: все шаги отмены всех вкладок. */
class Store {
  private chunks = new Map<string, Chunk[]>();
  /** Сколько байт занимают все хранимые куски. */
  bytes = 0;

  put(d: Uint8Array): Chunk {
    const k = key(d);
    const list = this.chunks.get(k) ?? [];
    const found = list.find((c) => same(c.data, d));
    if (found) { found.refs++; return found; }
    const c = { data: d.slice(), refs: 1, key: k }; // своя копия: не держим весь буфер документа ради куска
    list.push(c);
    this.chunks.set(k, list);
    this.bytes += c.data.length;
    return c;
  }

  release(c: Chunk) {
    if (--c.refs > 0) return;
    const list = (this.chunks.get(c.key) ?? []).filter((x) => x !== c);
    if (list.length) this.chunks.set(c.key, list);
    else this.chunks.delete(c.key);
    this.bytes -= c.data.length;
  }
}

export const store = new Store();

type Entry = { chunks: Chunk[]; size: number; page: number; label: string };
export type Step = { bytes: Uint8Array; page: number; label: string };

/** История одной вкладки. */
export class UndoHistory {
  private items: Entry[] = [];

  get length() { return this.items.length; }
  get lastLabel() { return this.items.at(-1)?.label; }

  push(bytes: Uint8Array, page: number, label: string) {
    let start = 0;
    const chunks = cut(bytes).map((end) => { const c = store.put(bytes.subarray(start, end)); start = end; return c; });
    this.items.push({ chunks, size: bytes.length, page, label });
  }

  /** Самый старый шаг — долой. */
  shift() {
    const e = this.items.shift();
    if (e) for (const c of e.chunks) store.release(c);
  }

  pop(): Step | undefined {
    const e = this.items.pop();
    if (!e) return undefined;
    const bytes = new Uint8Array(e.size);
    let at = 0;
    for (const c of e.chunks) { bytes.set(c.data, at); at += c.data.length; store.release(c); }
    return { bytes, page: e.page, label: e.label };
  }

  clear() { while (this.items.length) this.shift(); }

  /** Держим не больше steps шагов и не больше budget байт во всём хранилище, но хотя бы один шаг. */
  trim(steps: number, budget: number) {
    while (this.items.length > steps || (this.items.length > 1 && store.bytes > budget)) this.shift();
  }
}
