import { describe, expect, it } from 'vitest';
import {
  detectColumnMapping,
  parseCsvGrid,
  parseSpreadsheetFile,
  processSpreadsheetRows,
} from './broadcast-import';

/** Build a minimal stored-entry ZIP buffer (.xlsx) for tests without external deps. */
function buildMinimalXlsxBuffer(rows: string[][]): Uint8Array {
  const esc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const colName = (idx: number): string => {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const sheetRows = rows
    .map((cells, rIdx) => {
      const rowNum = rIdx + 1;
      const cellXml = cells
        .map((val, cIdx) => {
          const ref = `${colName(cIdx)}${rowNum}`;
          return `<c r="${ref}" t="inlineStr"><is><t>${esc(val)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${cellXml}</row>`;
    })
    .join('');

  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Leads" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;

  const files: Array<{ name: string; data: Uint8Array }> = [
    { name: 'xl/workbook.xml', data: new TextEncoder().encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: new TextEncoder().encode(relsXml) },
    { name: 'xl/worksheets/sheet1.xml', data: new TextEncoder().encode(sheetXml) },
  ];

  const chunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let offset = 0;

  const u16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
  const u32 = (v: number) => [
    v & 0xff,
    (v >> 8) & 0xff,
    (v >> 16) & 0xff,
    (v >> 24) & 0xff,
  ];

  for (const file of files) {
    const nameBytes = new TextEncoder().encode(file.name);
    const localHeader = new Uint8Array([
      0x50, 0x4b, 0x03, 0x04,
      20, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0,
      ...u32(file.data.length),
      ...u32(file.data.length),
      ...u16(nameBytes.length),
      0, 0,
      ...nameBytes,
    ]);
    chunks.push(localHeader, file.data);

    const cd = new Uint8Array([
      0x50, 0x4b, 0x01, 0x02,
      20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0,
      ...u32(file.data.length),
      ...u32(file.data.length),
      ...u16(nameBytes.length),
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0,
      ...u32(offset),
      ...nameBytes,
    ]);
    cdChunks.push(cd);
    offset += localHeader.length + file.data.length;
  }

  const cdSize = cdChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array([
    0x50, 0x4b, 0x05, 0x06,
    0, 0, 0, 0,
    ...u16(files.length),
    ...u16(files.length),
    ...u32(cdSize),
    ...u32(offset),
    0, 0,
  ]);

  const totalLen = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of [...chunks, ...cdChunks, eocd]) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

describe('detectColumnMapping', () => {
  it('detects contact / phone headers', () => {
    expect(detectColumnMapping(['contact', 'phone'])).toEqual({
      phoneColumn: 'phone',
      nameColumn: 'contact',
      companyColumn: null,
      messageColumn: null,
    });
  });

  it('detects name / whatsapp_number headers', () => {
    expect(detectColumnMapping(['name', 'whatsapp_number', 'city'])).toEqual({
      phoneColumn: 'whatsapp_number',
      nameColumn: 'name',
      companyColumn: null,
      messageColumn: null,
    });
  });

  it('detects Company / Mobile No. headers ignoring case, spaces, and punctuation', () => {
    expect(
      detectColumnMapping(['Company', 'Mobile No.', 'Draft_WhatsApp']),
    ).toEqual({
      phoneColumn: 'Mobile No.',
      nameColumn: null,
      companyColumn: 'Company',
      messageColumn: 'Draft_WhatsApp',
    });
  });

  it('prefers whatsapp > mobile > phone when multiple phone columns exist', () => {
    expect(
      detectColumnMapping(['Phone', 'Mobile No.', 'WhatsApp']),
    ).toMatchObject({ phoneColumn: 'WhatsApp' });

    expect(
      detectColumnMapping(['Phone Number', 'Mobile', 'Name']),
    ).toMatchObject({ phoneColumn: 'Mobile', nameColumn: 'Name' });
  });
});

describe('processSpreadsheetRows', () => {
  it('cleans numbers, falls back Name -> Company -> "there", keeps extra vars, and dedupes', () => {
    const grid = parseCsvGrid(
      [
        'Company,Mobile No.,Owner,City,Draft_WhatsApp',
        'Apex Clinic,050 123 4567,Dr. Sara,Dubai,',
        'Smile Dental,052-999-8888,,Abu Dhabi,Custom row note',
        'Unknown Co,+971501234567,,,Duplicate',
        'Landline Co,04 333 4444,John,Dubai,',
        'Anonymous,0551112233,,Sharjah,',
      ].join('\n'),
    );

    const sheet = {
      headers: grid[0],
      rows: grid.slice(1).map((cells) => ({
        Company: cells[0] ?? '',
        'Mobile No.': cells[1] ?? '',
        Owner: cells[2] ?? '',
        City: cells[3] ?? '',
        Draft_WhatsApp: cells[4] ?? '',
      })),
      fileType: 'csv' as const,
    };

    const result = processSpreadsheetRows(sheet, { defaultCountryCode: '971' });

    expect(result.contacts).toHaveLength(3);
    expect(result.duplicates).toBe(1);
    expect(result.nonWhatsAppCount).toBe(1);
    expect(result.contacts[0]).toMatchObject({
      phone: '+971501234567',
      name: 'Dr. Sara',
      company: 'Apex Clinic',
      variables: expect.objectContaining({
        city: 'Dubai',
        owner: 'Dr. Sara',
        company: 'Apex Clinic',
      }),
    });
    expect(result.contacts[1]).toMatchObject({
      phone: '+971529998888',
      name: 'Smile Dental',
      company: 'Smile Dental',
      message: 'Custom row note',
    });
    expect(result.contacts[2]).toMatchObject({
      phone: '+971551112233',
      name: 'Anonymous',
    });
  });

  it('uses "there" when both Name and Company are missing', () => {
    const result = processSpreadsheetRows(
      {
        headers: ['phone', 'notes'],
        rows: [{ phone: '+971501234567', notes: 'VIP' }],
        fileType: 'csv',
      },
      { defaultCountryCode: '971' },
    );

    expect(result.contacts[0]).toMatchObject({
      phone: '+971501234567',
      name: 'there',
      variables: expect.objectContaining({ notes: 'VIP', name: 'there' }),
    });
  });

  it('parses XLSX files end-to-end without external libraries', async () => {
    const buffer = buildMinimalXlsxBuffer([
      ['Company', 'Mobile No.', 'Service'],
      ['Glow Med', '09876543210', 'Dental'],
      ['Landline Desk', '011-23456789', 'Audit'],
    ]);

    const sheet = await parseSpreadsheetFile({
      fileName: 'leads.xlsx',
      buffer,
    });
    const processed = processSpreadsheetRows(sheet, {
      defaultCountryCode: '91',
    });

    expect(sheet.fileType).toBe('xlsx');
    expect(processed.contacts).toHaveLength(1);
    expect(processed.contacts[0]).toMatchObject({
      phone: '+919876543210',
      name: 'Glow Med',
      variables: expect.objectContaining({ service: 'Dental' }),
    });
    expect(processed.nonWhatsAppCount).toBe(1);
  });
});
