// -----------------------------------------------------------------------------
// A static GTFS archive, read without any dependency: a minimal ZIP reader
// (central directory + raw inflate, both in node:zlib's reach) and a CSV
// parser that handles the quoted fields of GTFS.
//
// Used by `npm run update-stops` (the stop table shipped with the image) and
// at run time by src/api/routeTable.js, which reads routes.txt and trips.txt
// of the HSR archive (the HSR numbers its route_ids and trip_ids anew at
// every service change). At run time the archive comes from the network: every
// offset is checked against the buffer and every inflated file is bounded, so
// a broken or hostile archive is refused, never read out of bounds. At run
// time a file is never inflated whole: `readCsvColumns` inflates it as a
// stream, keeps only the columns asked for, and stops at its own bounds
// (inflated bytes, rows), so a small archive inflating to gigabytes, or to
// millions of rows, costs a few megabytes before it is refused (review r1, I2).
// -----------------------------------------------------------------------------

import { createInflateRaw, inflateRawSync } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';

/** No GTFS file the integration reads is near this once inflated. */
export const MAX_INFLATED_BYTES = 32 * 1024 * 1024;

/** The central directory of a GTFS archive lists a few dozen files. */
const MAX_ENTRIES = 1024;

export class ZipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipError';
  }
}

/**
 * The files of a ZIP archive, by name, read on demand.
 * @param {Buffer} zip
 * @param {{ maxInflatedBytes?: number }} [options]
 * @returns {Map<string, () => Buffer>}
 */
export function zipEntries(zip, { maxInflatedBytes = MAX_INFLATED_BYTES } = {}) {
  const raw = rawEntries(zip);
  const entries = new Map();
  for (const [name, locate] of raw) {
    entries.set(name, () => {
      const { method, data } = locate();
      if (method === 0) {
        if (data.length > maxInflatedBytes) throw new ZipError(`${name}: too large`);
        return data;
      }
      try {
        return inflateRawSync(data, { maxOutputLength: maxInflatedBytes });
      } catch (err) {
        throw new ZipError(`${name}: ${err.code ?? err.message}`);
      }
    });
  }
  return entries;
}

/**
 * The files of a ZIP archive, by name, located on demand: their compression
 * method (0 stored, 8 deflated, anything else refused) and their bytes as
 * stored, every offset checked.
 * @param {Buffer} zip
 * @returns {Map<string, () => { method: number, data: Buffer }>}
 */
function rawEntries(zip) {
  const need = (pos, length) => {
    if (!Number.isInteger(pos) || pos < 0 || pos + length > zip.length) {
      throw new ZipError('Corrupt ZIP archive (offset out of bounds)');
    }
  };
  // The End Of Central Directory record closes the archive; a comment (up to
  // 64 KB) may follow it, hence the backward scan.
  let eocd = -1;
  for (let pos = zip.length - 22; pos >= Math.max(0, zip.length - 22 - 65_535); pos -= 1) {
    if (zip.readUInt32LE(pos) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd === -1) throw new ZipError('Not a ZIP archive (no end of central directory)');
  const count = zip.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new ZipError(`Too many files in the archive (${count})`);
  let pos = zip.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    need(pos, 46);
    if (zip.readUInt32LE(pos) !== 0x02014b50) throw new ZipError('Corrupt central directory');
    const method = zip.readUInt16LE(pos + 10);
    const compressedSize = zip.readUInt32LE(pos + 20);
    const nameLength = zip.readUInt16LE(pos + 28);
    const extraLength = zip.readUInt16LE(pos + 30);
    const commentLength = zip.readUInt16LE(pos + 32);
    const localOffset = zip.readUInt32LE(pos + 42);
    need(pos + 46, nameLength);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLength);
    entries.set(name, () => {
      need(localOffset, 30);
      if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new ZipError(`${name}: bad header`);
      const dataStart =
        localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
      need(dataStart, compressedSize);
      if (method !== 0 && method !== 8) {
        throw new ZipError(`${name}: unsupported ZIP compression method ${method}`);
      }
      return { method, data: zip.subarray(dataStart, dataStart + compressedSize) };
    });
    pos += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Rows of a CSV file as objects keyed by the header. Handles quoted fields,
 * doubled quotes and a UTF-8 byte order mark. Linear in the text.
 * @param {string} text
 * @returns {Record<string, string>[]}
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }
  row.push(field);
  if (row.some((value) => value !== '')) rows.push(row);
  const [header = [], ...data] = rows;
  const keys = header.map((key) => key.trim());
  // Plain objects without a prototype: a column named "__proto__" stays data.
  return data.map((values) => {
    const out = Object.create(null);
    keys.forEach((key, index) => {
      out[key] = (values[index] ?? '').trim();
    });
    return out;
  });
}

/** A kept field longer than this is cut: no GTFS id is near it. */
const MAX_KEPT_FIELD = 256;

/**
 * A CSV parser fed by chunks of text, keeping only some columns: the memory
 * it holds is the row being read (its kept fields, each cut at
 * MAX_KEPT_FIELD characters), never the file. Same rules as `parseCsv`.
 */
class CsvColumns {
  /**
   * @param {string[]} columns the columns kept
   * @param {(row: Record<string, string>) => void} onRow
   * @param {{ name: string, maxRows: number }} bounds
   */
  constructor(columns, onRow, { name, maxRows }) {
    this.columns = columns;
    this.onRow = onRow;
    this.name = name;
    this.maxRows = maxRows;
    this.rows = 0;
    /** @type {Map<number, string> | null} column index → name, once the header is read */
    this.kept = null;
    this.header = [];
    this.headerField = '';
    this.values = new Map();
    this.field = '';
    this.column = 0;
    this.quoted = false;
    this.quotePending = false;
    this.crPending = false;
    this.started = false;
    this.nonEmpty = false;
  }

  /** @param {string} text */
  push(text) {
    let start = 0;
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) start = 1;
    }
    for (let i = start; i < text.length; i += 1) {
      const char = text[i];
      if (this.crPending) {
        this.crPending = false;
        if (char === '\n') continue;
      }
      if (this.quotePending) {
        // A quote inside a quoted field: doubled, or the end of the quoting.
        this.quotePending = false;
        if (char === '"') {
          this.append('"');
          continue;
        }
        this.quoted = false;
      }
      if (this.quoted) {
        if (char === '"') this.quotePending = true;
        else this.append(char);
      } else if (char === '"') {
        this.quoted = true;
      } else if (char === ',') {
        this.endField();
      } else if (char === '\n' || char === '\r') {
        if (char === '\r') this.crPending = true;
        this.endRow();
      } else {
        this.append(char);
      }
    }
  }

  /** The end of the text. */
  end() {
    if (this.quotePending) this.quoted = false;
    this.endRow();
  }

  append(char) {
    this.nonEmpty = true;
    if (this.kept === null) {
      if (this.headerField.length < MAX_KEPT_FIELD) this.headerField += char;
    } else if (this.kept.has(this.column) && this.field.length < MAX_KEPT_FIELD) {
      this.field += char;
    }
  }

  endField() {
    if (this.kept === null) {
      this.header.push(this.headerField.trim());
      this.headerField = '';
    } else if (this.kept.has(this.column)) {
      this.values.set(this.column, this.field.trim());
    }
    this.field = '';
    this.column += 1;
  }

  endRow() {
    this.endField();
    const nonEmpty = this.nonEmpty;
    this.nonEmpty = false;
    this.column = 0;
    if (this.kept === null) {
      const header = this.header;
      this.header = [];
      if (!nonEmpty) return;
      this.kept = new Map();
      header.forEach((key, index) => {
        if (this.columns.includes(key)) this.kept.set(index, key);
      });
      return;
    }
    const values = this.values;
    this.values = new Map();
    if (!nonEmpty) return;
    this.rows += 1;
    if (this.rows > this.maxRows) {
      throw new ZipError(`${this.name}: more than ${this.maxRows} rows`);
    }
    const row = Object.create(null);
    for (const [index, key] of this.kept) row[key] = values.get(index) ?? '';
    this.onRow(row);
  }
}

/**
 * Read some columns of a CSV file of an archive, row by row, without ever
 * holding the file inflated: it is inflated as a stream and refused (ZipError)
 * past `maxInflatedBytes` or `maxRows`, after a few chunks of memory at most.
 *
 * @param {Buffer} zip
 * @param {string} name
 * @param {string[]} columns
 * @param {(row: Record<string, string>) => void} onRow
 * @param {{ maxInflatedBytes: number, maxRows: number }} bounds
 * @returns {Promise<void>}
 */
export async function readCsvColumns(zip, name, columns, onRow, { maxInflatedBytes, maxRows }) {
  const locate = rawEntries(zip).get(name);
  if (!locate) throw new ZipError(`${name} missing from the archive`);
  const { method, data } = locate();
  const parser = new CsvColumns(columns, onRow, { name, maxRows });
  const decoder = new StringDecoder('utf8');
  const tooLarge = () => new ZipError(`${name}: over ${maxInflatedBytes} bytes once inflated`);
  if (method === 0) {
    if (data.length > maxInflatedBytes) throw tooLarge();
    parser.push(decoder.write(data));
    parser.push(decoder.end());
    parser.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
    let size = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      inflate.destroy();
      reject(err instanceof ZipError ? err : new ZipError(`${name}: ${err.code ?? err.message}`));
    };
    inflate.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      // Stopped at the first chunk past the bound: nothing more is inflated.
      if (size > maxInflatedBytes) return fail(tooLarge());
      try {
        parser.push(decoder.write(chunk));
      } catch (err) {
        fail(err);
      }
    });
    inflate.on('error', fail);
    inflate.on('end', () => {
      if (done) return;
      try {
        parser.push(decoder.end());
        parser.end();
        done = true;
        resolve();
      } catch (err) {
        fail(err);
      }
    });
    inflate.end(data);
  });
}
