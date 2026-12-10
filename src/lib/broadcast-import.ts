/**
 * Smart CSV and XLSX lead import, case-/punctuation-insensitive header
 * detection, mapping persistence, phone cleaning, and deduplication.
 *
 * Pure module (zero external npm dependencies): XLSX decompression uses
 * the Web/Node standard `DecompressionStream('deflate-raw')` API so this
 * works identically in Next.js client bundles and Vitest Node tests.
 */

import {
  cleanBroadcastPhone,
  type CleanPhoneOptions,
  type PhoneInvalidReason,
} from '@/lib/broadcast-phone';
import type { CsvAudienceRow } from '@/lib/broadcast-audience';

export interface ParsedSpreadsheet {
  headers: string[];
  /** Each row mapped by exact header string -> trimmed cell value. */
  rows: Array<Record<string, string>>;
  fileType: 'csv' | 'xlsx';
}

export interface ColumnMapping {
  phoneColumn: string | null;
  nameColumn: string | null;
  companyColumn: string | null;
  messageColumn: string | null;
}

export interface ExcludedImportRow {
  rowNumber: number;
  rawPhone: string;
  normalizedPhone: string;
  name: string;
  company?: string;
  reasonCode: PhoneInvalidReason | 'duplicate' | 'missing_phone';
  reason: string;
  excludedAsNonWhatsApp: boolean;
  rawRow: Record<string, string>;
}

export interface ProcessedImportResult {
  mapping: ColumnMapping;
  headers: string[];
  /** Variable keys available as `{variable}` placeholders (one per column). */
  variableKeys: Array<{ header: string; key: string }>;
  /** Ready-to-send deduplicated leads with cleaned E.164 phones. */
  contacts: CsvAudienceRow[];
  /** Flagged non-WhatsApp numbers (UAE/India landlines, toll-free, invalid E.164). */
  excludedRows: ExcludedImportRow[];
  totalRows: number;
  duplicates: number;
  invalid: number;
  nonWhatsAppCount: number;
}

const STORAGE_KEY = 'wattomation:bulk_column_mapping:v1';

// ---------------------------------------------------------------------------
// Header normalization & smart detection
// ---------------------------------------------------------------------------

/** Strip case, spaces, underscores, and punctuation for loose matching. */
export function normalizeHeaderToken(header: string): string {
  return header.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Convert an arbitrary column header into a safe `{variable_name}` key. */
export function toVariableKey(header: string): string {
  const cleaned = header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'column';
}

const PHONE_PRIORITY: readonly string[] = [
  'whatsapp',
  'whatsappnumber',
  'whatsappno',
  'wa',
  'wanumber',
  'mobile',
  'mobileno',
  'mobilenumber',
  'phone',
  'phonenumber',
  'contactnumber',
  'contactno',
  'number',
];

const NAME_PRIORITY: readonly string[] = [
  'contact',
  'name',
  'contactname',
  'fullname',
  'firstname',
  'owner',
  'person',
];

const COMPANY_PRIORITY: readonly string[] = [
  'company',
  'companyname',
  'business',
  'businessname',
  'clinic',
  'clinicname',
  'organisation',
  'organization',
  'brand',
];

const MESSAGE_PRIORITY: readonly string[] = [
  'message',
  'whatsappmessage',
  'draftwhatsapp',
  'msg',
  'text',
];

function pickBestHeader(
  headers: string[],
  priorityTokens: readonly string[],
  used: Set<string>,
): string | null {
  const candidates: Array<{ header: string; rank: number }> = [];
  for (const header of headers) {
    if (used.has(header)) continue;
    const token = normalizeHeaderToken(header);
    if (!token) continue;
    const rank = priorityTokens.indexOf(token);
    if (rank !== -1) {
      candidates.push({ header, rank });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);
  return candidates[0]?.header ?? null;
}

/**
 * Automatically detect the best phone, name, company, and message columns
 * from arbitrary spreadsheet headers.
 *
 * Preference for phone when multiple exist: whatsapp > mobile > phone.
 */
export function detectColumnMapping(headers: string[]): ColumnMapping {
  const used = new Set<string>();

  // Detect message FIRST only when clearly a message column if substring overlaps exist;
  // exact priority tokens have zero overlap so order doesn't collide, and phone is
  // strictly whatsapp > mobile > phone.
  const phoneColumn = pickBestHeader(headers, PHONE_PRIORITY, used);
  if (phoneColumn) used.add(phoneColumn);

  const nameColumn = pickBestHeader(headers, NAME_PRIORITY, used);
  if (nameColumn) used.add(nameColumn);

  const companyColumn = pickBestHeader(headers, COMPANY_PRIORITY, used);
  if (companyColumn) used.add(companyColumn);

  const messageColumn = pickBestHeader(headers, MESSAGE_PRIORITY, used);
  if (messageColumn) used.add(messageColumn);

  return {
    phoneColumn,
    nameColumn,
    companyColumn,
    messageColumn,
  };
}

/**
 * Persist the last-used column mapping in localStorage, indexed by the exact
 * normalized header signature (with a generic token fallback).
 */
export function saveColumnMapping(headers: string[], mapping: ColumnMapping): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const store = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const signature = headers.map(normalizeHeaderToken).join('|');
    const serialized = {
      phoneToken: mapping.phoneColumn ? normalizeHeaderToken(mapping.phoneColumn) : null,
      nameToken: mapping.nameColumn ? normalizeHeaderToken(mapping.nameColumn) : null,
      companyToken: mapping.companyColumn ? normalizeHeaderToken(mapping.companyColumn) : null,
      messageToken: mapping.messageColumn ? normalizeHeaderToken(mapping.messageColumn) : null,
    };
    const bySignature =
      typeof store.bySignature === 'object' && store.bySignature !== null
        ? (store.bySignature as Record<string, unknown>)
        : {};
    bySignature[signature] = serialized;
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        last: serialized,
        bySignature,
      }),
    );
  } catch {
    // Storage quota / private mode: ignore silently.
  }
}

/**
 * Restore a previously saved mapping when every mapped column is present in
 * `headers`, falling back cleanly to smart detection.
 */
export function loadSavedColumnMapping(headers: string[]): ColumnMapping | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw) as {
      last?: Record<string, string | null>;
      bySignature?: Record<string, Record<string, string | null>>;
    };
    const signature = headers.map(normalizeHeaderToken).join('|');
    const saved = store.bySignature?.[signature] ?? store.last;
    if (!saved) return null;

    const findByToken = (token: string | null | undefined): string | null => {
      if (!token) return null;
      return headers.find((h) => normalizeHeaderToken(h) === token) ?? null;
    };

    const detected = detectColumnMapping(headers);
    const resolved: ColumnMapping = {
      phoneColumn: findByToken(saved.phoneToken) ?? detected.phoneColumn,
      nameColumn: findByToken(saved.nameToken) ?? detected.nameColumn,
      companyColumn: findByToken(saved.companyToken) ?? detected.companyColumn,
      messageColumn: findByToken(saved.messageToken) ?? detected.messageColumn,
    };
    return resolved.phoneColumn ? resolved : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// CSV parser (RFC-4180)
// ---------------------------------------------------------------------------

/** Parse RFC-4180 CSV text (supporting quoted fields, newlines, and BOM) into a 2D grid. */
export function parseCsvGrid(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
  const grid: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      grid.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      grid.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    grid.push(row);
  }

  return grid.filter((r) => r.some((v) => v.trim().length > 0));
}

// ---------------------------------------------------------------------------
// Pure-TS XLSX parser (ZIP Central Directory + deflate-raw DecompressionStream)
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  localHeaderOffset: number;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function parseZipCentralDirectory(bytes: Uint8Array): Map<string, ZipEntry> {
  // Search backwards for End of Central Directory signature (0x06054b50)
  const minOffset = Math.max(0, bytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid XLSX file: ZIP directory not found');
  }

  const totalEntries = readU16LE(bytes, eocdOffset + 10);
  const cdOffset = readU32LE(bytes, eocdOffset + 16);
  const entries = new Map<string, ZipEntry>();
  const decoder = new TextDecoder('utf-8');

  let cursor = cdOffset;
  for (let idx = 0; idx < totalEntries && cursor + 46 <= bytes.length; idx++) {
    if (readU32LE(bytes, cursor) !== 0x02014b50) break;
    const compressionMethod = readU16LE(bytes, cursor + 10);
    const compressedSize = readU32LE(bytes, cursor + 20);
    const fileNameLen = readU16LE(bytes, cursor + 28);
    const extraLen = readU16LE(bytes, cursor + 30);
    const commentLen = readU16LE(bytes, cursor + 32);
    const localHeaderOffset = readU32LE(bytes, cursor + 42);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + fileNameLen));
    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      localHeaderOffset,
    });
    cursor += 46 + fileNameLen + extraLen + commentLen;
  }
  return entries;
}

async function readZipEntryText(bytes: Uint8Array, entry: ZipEntry): Promise<string> {
  const lh = entry.localHeaderOffset;
  if (readU32LE(bytes, lh) !== 0x04034b50) {
    throw new Error(`Invalid XLSX entry header: ${entry.name}`);
  }
  const fileNameLen = readU16LE(bytes, lh + 26);
  const extraLen = readU16LE(bytes, lh + 28);
  const dataStart = lh + 30 + fileNameLen + extraLen;
  const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);

  const decoder = new TextDecoder('utf-8');
  if (entry.compressionMethod === 0) {
    return decoder.decode(compressed);
  }
  if (entry.compressionMethod === 8) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    const copy = new Uint8Array(compressed.byteLength);
    copy.set(compressed);
    void writer.write(copy).then(() => writer.close());
    const buf = await new Response(ds.readable).arrayBuffer();
    return decoder.decode(buf);
  }
  throw new Error(`Unsupported XLSX compression method ${entry.compressionMethod}`);
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/\d+$/, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRegex = /<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g;
  const tRegex = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const inner = siMatch[1];
    let text = '';
    tRegex.lastIndex = 0;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRegex.exec(inner)) !== null) {
      text += decodeXmlEntities(tMatch[1]);
    }
    strings.push(text);
  }
  return strings;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): string[][] {
  const grid: string[][] = [];
  const rowRegex = /<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g;
  const cellRegex = /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRegex.exec(xml)) !== null) {
    const rowContent = rowMatch[1];
    const rowCells: string[] = [];
    let fallbackCol = 0;

    cellRegex.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRegex.exec(rowContent)) !== null) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2] ?? '';
      const rAttr = /\br="([A-Za-z]+\d+)"/.exec(attrs)?.[1];
      const tAttr = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? '';
      const colIndex = rAttr ? colRefToIndex(rAttr) : fallbackCol;
      fallbackCol = colIndex + 1;

      while (rowCells.length <= colIndex) rowCells.push('');

      if (tAttr === 'inlineStr') {
        const inlineMatch = /<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g;
        let combined = '';
        let m: RegExpExecArray | null;
        while ((m = inlineMatch.exec(inner)) !== null) {
          combined += decodeXmlEntities(m[1]);
        }
        rowCells[colIndex] = combined;
        continue;
      }

      const vMatch = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner);
      if (!vMatch) continue;
      const rawVal = decodeXmlEntities(vMatch[1]);

      if (tAttr === 's') {
        const idx = Number(rawVal);
        rowCells[colIndex] = Number.isInteger(idx) ? (sharedStrings[idx] ?? '') : '';
      } else if (tAttr === 'b') {
        rowCells[colIndex] = rawVal === '1' ? 'TRUE' : 'FALSE';
      } else if (/^\d+(?:\.\d+)?[eE]\+?\d+$/.test(rawVal.trim())) {
        // Expand Excel scientific notation on phone numbers safely when integer-valued
        const num = Number(rawVal);
        rowCells[colIndex] = Number.isFinite(num) && Number.isSafeInteger(Math.round(num))
          ? String(Math.round(num))
          : rawVal;
      } else {
        rowCells[colIndex] = rawVal;
      }
    }

    if (rowCells.some((c) => c.trim().length > 0)) {
      grid.push(rowCells);
    }
  }
  return grid;
}

function resolveFirstSheetPath(
  entries: Map<string, ZipEntry>,
  workbookXml?: string,
  relsXml?: string,
): string {
  if (workbookXml && relsXml) {
    const ridMatch = /<(?:\w+:)?sheet\b[^>]*\b(?:\w+:)?id="([^"]+)"/.exec(workbookXml);
    if (ridMatch) {
      const targetRegex = new RegExp(
        `<Relationship[^>]*\\bId="${ridMatch[1]}"[^>]*\\bTarget="([^"]+)"`,
      );
      const targetMatch = targetRegex.exec(relsXml);
      if (targetMatch) {
        const clean = targetMatch[1].replace(/^\/+/, '');
        const fullPath = clean.startsWith('xl/') ? clean : `xl/${clean}`;
        if (entries.has(fullPath)) return fullPath;
      }
    }
  }
  if (entries.has('xl/worksheets/sheet1.xml')) return 'xl/worksheets/sheet1.xml';
  for (const key of entries.keys()) {
    if (key.startsWith('xl/worksheets/sheet') && key.endsWith('.xml')) return key;
  }
  throw new Error('Invalid XLSX file: no worksheet XML found');
}

/** Parse an `.xlsx` byte array into a 2D cell grid using Web/Node native deflate. */
export async function parseXlsxGrid(buffer: ArrayBuffer | Uint8Array): Promise<string[][]> {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const entries = parseZipCentralDirectory(bytes);

  const sharedEntry = entries.get('xl/sharedStrings.xml');
  const workbookEntry = entries.get('xl/workbook.xml');
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');

  const [sharedXml, workbookXml, relsXml] = await Promise.all([
    sharedEntry ? readZipEntryText(bytes, sharedEntry) : Promise.resolve(''),
    workbookEntry ? readZipEntryText(bytes, workbookEntry) : Promise.resolve(''),
    relsEntry ? readZipEntryText(bytes, relsEntry) : Promise.resolve(''),
  ]);

  const sheetPath = resolveFirstSheetPath(entries, workbookXml, relsXml);
  const sheetEntry = entries.get(sheetPath);
  if (!sheetEntry) {
    throw new Error('Invalid XLSX file: worksheet missing');
  }

  const sheetXml = await readZipEntryText(bytes, sheetEntry);
  const sharedStrings = sharedXml ? parseSharedStringsXml(sharedXml) : [];
  return parseWorksheetXml(sheetXml, sharedStrings);
}

// ---------------------------------------------------------------------------
// Sheet construction & row processing
// ---------------------------------------------------------------------------

/** Convert a 2D grid (first row = headers) into trimmed, unique header + row records. */
export function gridToSpreadsheet(
  grid: string[][],
  fileType: 'csv' | 'xlsx',
): ParsedSpreadsheet {
  if (grid.length === 0) {
    return { headers: [], rows: [], fileType };
  }

  const rawHeaders = grid[0].map((h, i) => {
    const trimmed = h.trim();
    return trimmed || `Column ${i + 1}`;
  });

  // Ensure header names are unique while keeping readable labels
  const seen = new Map<string, number>();
  const headers = rawHeaders.map((h) => {
    const count = seen.get(h) ?? 0;
    seen.set(h, count + 1);
    return count === 0 ? h : `${h} (${count + 1})`;
  });

  const rows: Array<Record<string, string>> = [];
  for (let r = 1; r < grid.length; r++) {
    const cells = grid[r];
    if (!cells.some((c) => c.trim().length > 0)) continue;
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      record[headers[c]] = (cells[c] ?? '').trim();
    }
    rows.push(record);
  }

  return { headers, rows, fileType };
}

/** Parse either a `.csv` text/bytes or `.xlsx` buffer into a uniform `ParsedSpreadsheet`. */
export async function parseSpreadsheetFile(input: {
  fileName: string;
  buffer?: ArrayBuffer | Uint8Array;
  text?: string;
}): Promise<ParsedSpreadsheet> {
  const lower = input.fileName.toLowerCase();
  if (lower.endsWith('.xlsx')) {
    if (!input.buffer) {
      throw new Error('XLSX parsing requires binary file buffer');
    }
    const grid = await parseXlsxGrid(input.buffer);
    return gridToSpreadsheet(grid, 'xlsx');
  }

  const text =
    input.text ??
    (input.buffer ? new TextDecoder('utf-8').decode(input.buffer) : '');
  const grid = parseCsvGrid(text);
  return gridToSpreadsheet(grid, 'csv');
}

/** Build stable, collision-free `{variable_key}` mappings for every column. */
export function buildVariableKeys(headers: string[]): Array<{ header: string; key: string }> {
  const used = new Map<string, number>();
  return headers.map((header) => {
    const base = toVariableKey(header);
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const key = count === 0 ? base : `${base}_${count + 1}`;
    return { header, key };
  });
}

export interface ProcessSpreadsheetOptions extends CleanPhoneOptions {
  /** Override auto-detected column mapping. */
  mapping?: ColumnMapping;
}

/**
 * Clean phones, apply Name -> Company -> "there" fallback, attach all columns as
 * variables + original row data, exclude UAE/India landlines & invalid phones,
 * and deduplicate by normalized E.164 number.
 */
export function processSpreadsheetRows(
  sheet: ParsedSpreadsheet,
  options: ProcessSpreadsheetOptions = {},
): ProcessedImportResult {
  const mapping = options.mapping ?? detectColumnMapping(sheet.headers);
  const variableKeys = buildVariableKeys(sheet.headers);
  const contacts: CsvAudienceRow[] = [];
  const excludedRows: ExcludedImportRow[] = [];
  const seenPhones = new Set<string>();

  let duplicates = 0;
  let invalid = 0;
  let nonWhatsAppCount = 0;

  for (let i = 0; i < sheet.rows.length; i++) {
    const row = sheet.rows[i];
    const rowNumber = i + 2; // 1-indexed with header on row 1

    const rawPhone = mapping.phoneColumn ? (row[mapping.phoneColumn] ?? '').trim() : '';
    const rawName = mapping.nameColumn ? (row[mapping.nameColumn] ?? '').trim() : '';
    const rawCompany = mapping.companyColumn ? (row[mapping.companyColumn] ?? '').trim() : '';
    const rawMessage = mapping.messageColumn ? (row[mapping.messageColumn] ?? '').trim() : '';

    // Name fallback: contact/name -> company -> "there"
    const resolvedName = rawName || rawCompany || 'there';

    if (!mapping.phoneColumn || !rawPhone) {
      invalid++;
      excludedRows.push({
        rowNumber,
        rawPhone,
        normalizedPhone: '',
        name: resolvedName,
        company: rawCompany || undefined,
        reasonCode: 'missing_phone',
        reason: mapping.phoneColumn ? 'Empty phone number' : 'No phone column selected',
        excludedAsNonWhatsApp: false,
        rawRow: row,
      });
      continue;
    }

    const cleaned = cleanBroadcastPhone(rawPhone, {
      defaultCountryCode: options.defaultCountryCode,
      allowLandlines: options.allowLandlines,
    });

    if (!cleaned.usable) {
      invalid++;
      if (cleaned.excludedAsNonWhatsApp) nonWhatsAppCount++;
      excludedRows.push({
        rowNumber,
        rawPhone,
        normalizedPhone: cleaned.normalized,
        name: resolvedName,
        company: rawCompany || undefined,
        reasonCode: cleaned.reasonCode ?? 'invalid_format',
        reason: cleaned.reason ?? 'Invalid phone number',
        excludedAsNonWhatsApp: cleaned.excludedAsNonWhatsApp,
        rawRow: row,
      });
      continue;
    }

    if (seenPhones.has(cleaned.normalized)) {
      duplicates++;
      excludedRows.push({
        rowNumber,
        rawPhone,
        normalizedPhone: cleaned.normalized,
        name: resolvedName,
        company: rawCompany || undefined,
        reasonCode: 'duplicate',
        reason: `Duplicate phone number (${cleaned.normalized})`,
        excludedAsNonWhatsApp: false,
        rawRow: row,
      });
      continue;
    }

    seenPhones.add(cleaned.normalized);

    const variables: Record<string, string> = {};
    for (const { header, key } of variableKeys) {
      variables[key] = (row[header] ?? '').trim();
    }
    // Always populate standard aliases cleanly for downstream templates & UI
    if (!variables.name) variables.name = resolvedName;
    if (!variables.first_name) {
      variables.first_name = resolvedName.split(/\s+/)[0] || 'there';
    }
    if (rawCompany && !variables.company) variables.company = rawCompany;

    contacts.push({
      phone: cleaned.normalized,
      name: resolvedName,
      company: rawCompany || undefined,
      message: rawMessage || undefined,
      variables,
      rawRow: row,
    });
  }

  return {
    mapping,
    headers: sheet.headers,
    variableKeys,
    contacts,
    excludedRows,
    totalRows: sheet.rows.length,
    duplicates,
    invalid,
    nonWhatsAppCount,
  };
}
