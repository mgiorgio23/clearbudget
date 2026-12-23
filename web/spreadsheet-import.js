/* ClearBudget Spreadsheet Importer — Zero-dependency pure JS (.xlsx, .csv, .tsv) */
(function (global) {
  'use strict';

  class ImportUserError extends Error {
    constructor(message) {
      super(message);
      this.name = 'ImportUserError';
    }
  }

  function decodeUtf8(bytes) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  function hasMagic(bytes, sig) {
    if (bytes.length < sig.length) return false;
    for (let i = 0; i < sig.length; i++) {
      if (bytes[i] !== sig[i]) return false;
    }
    return true;
  }

  function readUint16LE(view, off) { return view.getUint16(off, true); }
  function readUint32LE(view, off) { return view.getUint32(off, true); }

  async function inflateRaw(compressedBytes) {
    if (typeof DecompressionStream === 'undefined') {
      throw new ImportUserError(
        'Your browser is too old to unpack .xlsx files directly. Export the sheet as CSV and upload that instead.'
      );
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([compressedBytes]).stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  function parseZipDirectory(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Find End of Central Directory (PK\x05\x06) scanning backwards
    const minPos = Math.max(0, bytes.length - 65557);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (
        bytes[i] === 0x50 && bytes[i + 1] === 0x4b &&
        bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06
      ) {
        eocd = i;
        break;
      }
    }
    if (eocd === -1) {
      throw new ImportUserError('This file does not appear to be a valid .xlsx spreadsheet.');
    }

    const totalEntries = readUint16LE(view, eocd + 10);
    const cdOffset = readUint32LE(view, eocd + 16);
    const entries = new Map();

    let pos = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > bytes.length || readUint32LE(view, pos) !== 0x02014b50) break;
      const method = readUint16LE(view, pos + 10);
      const compSize = readUint32LE(view, pos + 20);
      const nameLen = readUint16LE(view, pos + 28);
      const extraLen = readUint16LE(view, pos + 30);
      const commentLen = readUint16LE(view, pos + 32);
      const localOffset = readUint32LE(view, pos + 42);
      const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
      const name = decodeUtf8(nameBytes);
      entries.set(name, { name, method, compSize, localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function extractZipEntry(bytes, entry) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const off = entry.localOffset;
    if (off + 30 > bytes.length || readUint32LE(view, off) !== 0x04034b50) {
      throw new ImportUserError(`Could not read "${entry.name}" inside the spreadsheet.`);
    }
    const nameLen = readUint16LE(view, off + 26);
    const extraLen = readUint16LE(view, off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    const compData = bytes.subarray(dataStart, dataStart + entry.compSize);

    if (entry.method === 0) return compData;
    if (entry.method === 8) return inflateRaw(compData);
    throw new ImportUserError(`Unsupported ZIP compression method (${entry.method}) inside this spreadsheet.`);
  }

  function parseXml(xmlText) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) {
      throw new ImportUserError('Could not parse spreadsheet XML.');
    }
    return doc;
  }

  function byLocalName(parent, localName) {
    const out = [];
    const nodes = parent.getElementsByTagName('*');
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].localName === localName) out.push(nodes[i]);
    }
    return out;
  }

  function colLettersToIndex(letters) {
    let col = 0;
    const up = letters.toUpperCase();
    for (let i = 0; i < up.length; i++) {
      const code = up.charCodeAt(i);
      if (code < 65 || code > 90) break;
      col = col * 26 + (code - 64);
    }
    return Math.max(0, col - 1);
  }

  function normalizeZipPath(target) {
    let p = String(target || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!p.startsWith('xl/')) p = 'xl/' + p.replace(/^\.\//, '');
    // Collapse any ../
    const parts = [];
    for (const seg of p.split('/')) {
      if (seg === '..') parts.pop();
      else if (seg && seg !== '.') parts.push(seg);
    }
    return parts.join('/');
  }

  function extractTextFromRichNode(node) {
    const ts = byLocalName(node, 't');
    return ts.map(t => t.textContent || '').join('');
  }

  async function parseXLSX(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const entries = parseZipDirectory(bytes);

    // Detect Apple Numbers bundle mistakenly saved/selected with .xlsx check
    for (const name of entries.keys()) {
      if (name.startsWith('Index/Tables/') || name === 'Index/Document.iwa') {
        throw new ImportUserError(
          'Apple Numbers (.numbers) files use a proprietary format that browsers cannot read directly. In Numbers, tap ⋯ → Export → Excel (.xlsx) or CSV, then upload that file here.'
        );
      }
    }

    // Shared strings table (optional)
    const sharedStrings = [];
    const sstEntry = entries.get('xl/sharedStrings.xml');
    if (sstEntry) {
      const xml = decodeUtf8(await extractZipEntry(bytes, sstEntry));
      const doc = parseXml(xml);
      for (const si of byLocalName(doc, 'si')) {
        sharedStrings.push(extractTextFromRichNode(si));
      }
    }

    // Workbook relationships
    const relsMap = new Map();
    const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
    if (relsEntry) {
      const xml = decodeUtf8(await extractZipEntry(bytes, relsEntry));
      const doc = parseXml(xml);
      for (const rel of byLocalName(doc, 'Relationship')) {
        const id = rel.getAttribute('Id');
        const target = rel.getAttribute('Target');
        if (id && target) relsMap.set(id, normalizeZipPath(target));
      }
    }

    // Sheet list
    const sheetDefs = [];
    const wbEntry = entries.get('xl/workbook.xml');
    if (wbEntry) {
      const xml = decodeUtf8(await extractZipEntry(bytes, wbEntry));
      const doc = parseXml(xml);
      for (const s of byLocalName(doc, 'sheet')) {
        const name = s.getAttribute('name') || 'Sheet';
        const rId = s.getAttribute('r:id') || s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
        const path = (rId && relsMap.get(rId)) || null;
        if (path && entries.has(path)) {
          sheetDefs.push({ name, path });
        }
      }
    }

    // Fallback: scan xl/worksheets/sheet*.xml
    if (sheetDefs.length === 0) {
      const wsPaths = [...entries.keys()]
        .filter(n => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
        .sort();
      wsPaths.forEach((path, i) => sheetDefs.push({ name: `Sheet ${i + 1}`, path }));
    }

    if (sheetDefs.length === 0) {
      throw new ImportUserError('No readable worksheets were found inside this Excel file.');
    }

    const sheets = [];
    for (const def of sheetDefs) {
      const entry = entries.get(def.path);
      if (!entry) continue;
      const xml = decodeUtf8(await extractZipEntry(bytes, entry));
      const doc = parseXml(xml);
      const rowNodes = byLocalName(doc, 'row');
      const rows = [];
      let maxCols = 0;

      for (const rNode of rowNodes) {
        const cellNodes = byLocalName(rNode, 'c');
        if (cellNodes.length === 0) continue;
        const rowArr = [];
        let cursor = 0;
        for (const cNode of cellNodes) {
          const ref = cNode.getAttribute('r');
          let colIdx = cursor;
          if (ref) {
            const m = ref.match(/^([A-Za-z]+)/);
            if (m) colIdx = colLettersToIndex(m[1]);
          }
          cursor = colIdx + 1;

          const type = cNode.getAttribute('t') || '';
          let value = '';
          if (type === 's') {
            const vNode = byLocalName(cNode, 'v')[0];
            const idx = vNode ? parseInt(vNode.textContent || '', 10) : NaN;
            value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
          } else if (type === 'inlineStr') {
            const isNode = byLocalName(cNode, 'is')[0];
            value = isNode ? extractTextFromRichNode(isNode) : '';
          } else if (type === 'b') {
            const vNode = byLocalName(cNode, 'v')[0];
            value = vNode && vNode.textContent === '1' ? 'TRUE' : 'FALSE';
          } else {
            const vNode = byLocalName(cNode, 'v')[0];
            value = vNode ? (vNode.textContent || '') : '';
          }
          rowArr[colIdx] = String(value).trim();
          if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
        }
        // Normalize sparse holes to ''
        for (let c = 0; c < rowArr.length; c++) {
          if (rowArr[c] === undefined) rowArr[c] = '';
        }
        if (rowArr.some(v => v !== '')) rows.push(rowArr);
      }

      // Pad rows to uniform width
      for (const r of rows) {
        while (r.length < maxCols) r.push('');
      }
      if (rows.length > 0) sheets.push({ name: def.name, rows });
    }

    if (sheets.length === 0) {
      throw new ImportUserError('All sheets in this Excel file appear to be empty.');
    }
    return { format: 'xlsx', sheets };
  }

  function detectDelimiter(text) {
    const sample = text.split(/\r?\n/).filter(l => l.trim()).slice(0, 5);
    const counts = { ',': 0, '\t': 0, ';': 0 };
    for (const line of sample) {
      let inQuote = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuote = !inQuote;
        else if (!inQuote && counts[ch] !== undefined) counts[ch]++;
      }
    }
    if (counts['\t'] > counts[','] && counts['\t'] >= counts[';']) return '\t';
    if (counts[';'] > counts[',']) return ';';
    return ',';
  }

  function parseCSV(rawText) {
    const text = String(rawText || '').replace(/^\uFEFF/, '');
    if (!text.trim()) {
      throw new ImportUserError('This CSV file is empty.');
    }
    const delim = detectDelimiter(text);
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];
      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === delim) {
          row.push(field.trim());
          field = '';
        } else if (ch === '\r' && next === '\n') {
          row.push(field.trim());
          if (row.some(v => v !== '')) rows.push(row);
          row = [];
          field = '';
          i++;
        } else if (ch === '\n' || ch === '\r') {
          row.push(field.trim());
          if (row.some(v => v !== '')) rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field.trim());
      if (row.some(v => v !== '')) rows.push(row);
    }

    const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    for (const r of rows) {
      while (r.length < maxCols) r.push('');
    }
    if (rows.length === 0) {
      throw new ImportUserError('No rows were found in this CSV file.');
    }
    return { format: 'csv', sheets: [{ name: 'Sheet 1', rows }] };
  }

  async function parseSpreadsheetFile(file) {
    if (!file) throw new ImportUserError('No file selected.');
    const name = String(file.name || '').toLowerCase();

    if (name.endsWith('.numbers')) {
      throw new ImportUserError(
        'Apple Numbers (.numbers) files use a proprietary format. In Numbers on iPhone, tap ⋯ → Export → Excel (.xlsx) or CSV, then upload that file here.'
      );
    }

    const ab = await file.arrayBuffer();
    const bytes = new Uint8Array(ab);

    // Legacy OLE2 .xls binary file
    if (hasMagic(bytes, [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])) {
      throw new ImportUserError(
        'Legacy Excel (.xls) format is not supported. Save or export it as .xlsx or .csv and upload that file here.'
      );
    }

    // ZIP signature -> .xlsx (or misnamed .numbers)
    if (hasMagic(bytes, [0x50, 0x4B, 0x03, 0x04])) {
      return parseXLSX(ab);
    }

    if (name.endsWith('.xlsx')) {
      throw new ImportUserError('This .xlsx file appears to be corrupted or password-protected.');
    }

    return parseCSV(decodeUtf8(bytes));
  }

  function parseCurrencyNumber(raw) {
    let s = String(raw ?? '').trim();
    if (!s) return NaN;
    let negative = false;
    // Accounting format: ($123.45) or (123.45)
    if (/^\(.*\)$/.test(s)) {
      negative = true;
      s = s.slice(1, -1);
    }
    // Unicode minus sign
    s = s.replace(/[−–—]/g, '-');
    // Remove currency symbols and spaces
    s = s.replace(/[$€£¥\s]/g, '').replace(/CA|AU|US/gi, '');
    // Handle European decimal comma (e.g. 1.234,56 or 45,50)
    if (/^\-?\d{1,3}(\.\d{3})*,\d{1,2}$/.test(s)) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else if (/^\-?\d+,\d{1,2}$/.test(s)) {
      s = s.replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
    const n = parseFloat(s);
    if (!Number.isFinite(n)) return NaN;
    const val = negative ? -Math.abs(n) : n;
    return Math.round(val * 100) / 100;
  }

  function detectColumns(rows) {
    const headerKeywords = [
      'item', 'name', 'category', 'amount', 'total', 'cost', 'price', 'value',
      'type', 'income', 'expense', 'description', 'note', 'notes', 'memo',
      'budget', 'actual', 'spent', 'date', 'merchant', 'vendor', 'detail'
    ];

    let headerRow = 0;
    let bestScore = -1;
    const scanLimit = Math.min(rows.length, 10);
    for (let r = 0; r < scanLimit; r++) {
      let score = 0;
      for (const cell of rows[r]) {
        const low = String(cell || '').toLowerCase().trim();
        if (!low) continue;
        if (headerKeywords.some(kw => low === kw || low.includes(kw))) score += 2;
        if (Number.isNaN(parseCurrencyNumber(low))) score += 0.2;
      }
      if (score > bestScore) { bestScore = score; headerRow = r; }
    }

    const headers = rows[headerRow].map(h => String(h || '').toLowerCase().trim());
    const findCol = (pats, exclude = []) => {
      for (const p of pats) {
        const idx = headers.findIndex((h, i) => !exclude.includes(i) && h && (h === p || h.includes(p)));
        if (idx !== -1) return idx;
      }
      return -1;
    };

    let nameCol = findCol(['item', 'line item', 'name', 'title', 'label', 'account', 'merchant', 'vendor']);
    let amountCol = findCol(['amount', 'actual', 'spent', 'total', 'cost', 'price', 'value', 'budgeted', 'budget', 'sum', 'balance']);
    const typeCol = findCol(['type', 'kind', 'flow', 'direction', 'in/out', 'income/expense']);
    const categoryCol = findCol(['category', 'group', 'bucket', 'tag', 'class'], nameCol >= 0 ? [nameCol] : []);
    let descCol = findCol(['sub-item', 'subitem', 'description', 'desc', 'detail', 'memo', 'note', 'notes', 'comment', 'merchant', 'vendor'], nameCol >= 0 ? [nameCol] : []);

    // Fallback: if category column exists and nameCol missing, use category as name
    if (nameCol === -1 && categoryCol !== -1) nameCol = categoryCol;
    // Fallback: if descCol exists and nameCol missing, promote descCol
    if (nameCol === -1 && descCol !== -1) { nameCol = descCol; descCol = -1; }
    // Fallback: pick first text column for name
    if (nameCol === -1 && headers.length > 0) nameCol = 0;

    // Fallback: pick column with most numeric values for amount
    if (amountCol === -1 && rows.length > headerRow + 1) {
      let bestAmtCol = -1;
      let bestAmtCount = 0;
      for (let c = 0; c < headers.length; c++) {
        if (c === nameCol) continue;
        let cnt = 0;
        for (let r = headerRow + 1; r < Math.min(rows.length, headerRow + 25); r++) {
          if (!Number.isNaN(parseCurrencyNumber(rows[r][c]))) cnt++;
        }
        if (cnt > bestAmtCount) { bestAmtCount = cnt; bestAmtCol = c; }
      }
      amountCol = bestAmtCol;
    }

    // Check if headerRow is actually a data row (e.g. headerless CSV like "Rent,1800")
    const looksLikeHeader = bestScore >= 2;
    return {
      hasHeader: looksLikeHeader,
      headerRow: looksLikeHeader ? headerRow : -1,
      nameCol,
      amountCol,
      typeCol,
      categoryCol,
      descCol,
    };
  }

  function mapCategory(raw, type) {
    if (type === 'income') return 'income';
    const s = String(raw || '').toLowerCase();
    if (!s) return 'other';
    if (/inc|salary|paycheck|wage|bonus|refund|dividend|side/.test(s)) return 'income';
    if (/hous|rent|mortgag|home|apt|hoa|property/.test(s)) return 'housing';
    if (/food|grocer|dining|restaurant|coffee|lunch|dinner|eat|snack/.test(s)) return 'food';
    if (/bill|util|electric|water|gas bill|internet|wifi|phone|cell|subscri|netflix|spotify|insur/.test(s)) return 'bills';
    if (/trans|car|auto|fuel|uber|lyft|transit|train|bus|park|toll|flight/.test(s)) return 'transport';
    if (/fun|entertain|movie|game|hobby|travel|vacation|shop|cloth|gym/.test(s)) return 'fun';
    if (/sav|invest|401k|ira|roth|retire|emergency|fund/.test(s)) return 'savings';
    return 'other';
  }

  function inferType(rawType, rawName, rawAmountNum, defaultType) {
    const t = String(rawType || '').toLowerCase().trim();
    if (t) {
      if (/^(inc|in|\+|credit|deposit|salary|pay|earning|refund)/.test(t) || t.includes('income')) return 'income';
      if (/^(exp|out|\-|−|debit|spend|cost|bill|withdraw)/.test(t) || t.includes('expense')) return 'expense';
    }
    if (defaultType === 'income' || defaultType === 'expense') return defaultType;
    // Auto mode
    if (rawAmountNum < 0) return 'expense';
    if (/\b(paycheck|salary|income|bonus|dividend|deposit|refund|payday|earnings|freelance)\b/i.test(rawName)) {
      return 'income';
    }
    return 'expense';
  }

  function buildItemsFromRows(rows, mapping, options, makeId) {
    const startRow = mapping.hasHeader ? mapping.headerRow + 1 : 0;
    const defaultType = options?.defaultType || 'auto';
    const groupDuplicates = options?.groupDuplicates !== false;
    const nowIso = new Date().toISOString();

    const items = [];
    const indexMap = new Map();

    for (let r = startRow; r < rows.length; r++) {
      const row = rows[r];
      const rawName = mapping.nameCol >= 0 ? String(row[mapping.nameCol] || '').trim() : '';
      const rawDesc = mapping.descCol >= 0 ? String(row[mapping.descCol] || '').trim() : '';
      const rawCat = mapping.categoryCol >= 0 ? String(row[mapping.categoryCol] || '').trim() : '';
      const rawType = mapping.typeCol >= 0 ? String(row[mapping.typeCol] || '').trim() : '';
      const rawAmt = mapping.amountCol >= 0 ? row[mapping.amountCol] : '';

      const num = parseCurrencyNumber(rawAmt);
      const name = rawName || rawDesc;
      if (!name) continue;
      // Skip obvious "Total" summary rows
      if (/^(grand\s+)?total\b/i.test(name) && !rawDesc) continue;
      const amount = Number.isNaN(num) ? 0 : Math.round(Math.abs(num) * 100) / 100;
      const type = inferType(rawType, `${name} ${rawCat}`, Number.isNaN(num) ? 0 : num, defaultType);
      const category = mapCategory(rawCat || name, type);

      const groupKey = `${type}::${name.toLowerCase()}`;
      if (groupDuplicates && indexMap.has(groupKey)) {
        const existing = indexMap.get(groupKey);
        existing.amount = Math.round((existing.amount + amount) * 100) / 100;
        if (!Array.isArray(existing.subItems)) existing.subItems = [];
        existing.subItems.push({
          id: makeId(),
          description: rawDesc || `${name} entry`,
          amount,
          at: nowIso,
        });
      } else {
        const newItem = {
          id: makeId(),
          name,
          type,
          category,
          amount,
          history: [],
          subItems: rawDesc
            ? [{ id: makeId(), description: rawDesc, amount, at: nowIso }]
            : [],
        };
        items.push(newItem);
        indexMap.set(groupKey, newItem);
      }
    }
    return items;
  }

  global.ClearBudgetImport = {
    ImportUserError,
    parseSpreadsheetFile,
    parseCSV,
    parseXLSX,
    parseCurrencyNumber,
    detectColumns,
    mapCategory,
    buildItemsFromRows,
  };
})(window);
