import type { CsvValidationResult, ParsedCsvRow } from './types';

const MAX_CSV_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_CSV_ROWS = 50_000;
const EMAIL_REGEX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function sanitizeCell(raw: string): string {
  return String(raw || '').replace(/[\r\n\0]/g, '').trim();
}

/**
 * RFC 4180 compliant line splitter supporting quoted fields with commas/escaped quotes.
 */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Parses and validates a bulk mailbox mapping CSV.
 * Expected columns: source_email, target_email, [source_password], [wave]
 */
export function validateMigrationCsv(
  csvText: string,
  options?: {
    allowedTargetDomains?: string[];
    existingTargetEmails?: Set<string>;
    requirePassword?: boolean;
  }
): CsvValidationResult {
  const globalErrors: string[] = [];
  const raw = String(csvText || '');

  if (Buffer.byteLength(raw, 'utf8') > MAX_CSV_BYTES) {
    return {
      totalRows: 0,
      validRows: 0,
      invalidRows: 0,
      duplicateTargets: 0,
      rows: [],
      globalErrors: ['CSV file exceeds the 10 MB maximum size limit.'],
    };
  }

  // Strip UTF-8 BOM if present
  const normalized = raw.replace(/^\uFEFF/, '');
  const rawLines = normalized.split(/\r?\n/).filter((l) => l.trim().length > 0);

  if (rawLines.length === 0) {
    return {
      totalRows: 0,
      validRows: 0,
      invalidRows: 0,
      duplicateTargets: 0,
      rows: [],
      globalErrors: ['CSV file is empty.'],
    };
  }

  const headerCells = parseCsvLine(rawLines[0]).map((h) => sanitizeCell(h).toLowerCase());
  const srcIdx = headerCells.findIndex((h) => h === 'source_email' || h === 'source' || h === 'sourceemail');
  const dstIdx = headerCells.findIndex((h) => h === 'target_email' || h === 'target' || h === 'targetemail' || h === 'destination_email');
  const pwdIdx = headerCells.findIndex((h) => h === 'source_password' || h === 'password' || h === 'app_password');
  const waveIdx = headerCells.findIndex((h) => h === 'wave' || h === 'batch_wave');

  if (srcIdx === -1 || dstIdx === -1) {
    return {
      totalRows: 0,
      validRows: 0,
      invalidRows: 0,
      duplicateTargets: 0,
      rows: [],
      globalErrors: ['CSV header must include "source_email" and "target_email" columns.'],
    };
  }

  const dataLines = rawLines.slice(1);
  if (dataLines.length > MAX_CSV_ROWS) {
    globalErrors.push(`CSV exceeds maximum of ${MAX_CSV_ROWS.toLocaleString()} rows; only the first ${MAX_CSV_ROWS.toLocaleString()} rows were evaluated.`);
  }

  const allowedDomains = options?.allowedTargetDomains?.map((d) => d.toLowerCase().trim()) || [];
  const seenTargets = new Set<string>();
  const seenSources = new Set<string>();
  const rows: ParsedCsvRow[] = [];
  let validRows = 0;
  let invalidRows = 0;
  let duplicateTargets = 0;

  const limit = Math.min(dataLines.length, MAX_CSV_ROWS);
  for (let i = 0; i < limit; i++) {
    const cells = parseCsvLine(dataLines[i]);
    const sourceEmail = sanitizeCell(cells[srcIdx] || '').toLowerCase();
    const targetEmail = sanitizeCell(cells[dstIdx] || '').toLowerCase();
    const sourcePassword = pwdIdx >= 0 ? cells[pwdIdx] || '' : '';
    const wave = waveIdx >= 0 && sanitizeCell(cells[waveIdx] || '') ? sanitizeCell(cells[waveIdx]) : 'Wave 1';

    const errors: string[] = [];
    const warnings: string[] = [];

    if (/[\r\n\0]/.test(dataLines[i])) errors.push('Invalid control character in CSV row');
    if (cells.length !== headerCells.length) errors.push('Column count does not match the header');
    if (!EMAIL_REGEX.test(sourceEmail)) {
      errors.push('Invalid source_email');
    } else if (seenSources.has(sourceEmail)) {
      errors.push('Duplicate source_email in CSV');
    }
    seenSources.add(sourceEmail);

    if (!EMAIL_REGEX.test(targetEmail)) {
      errors.push('Invalid target_email');
    } else {
      if (seenTargets.has(targetEmail)) {
        errors.push('Duplicate target_email in CSV');
        duplicateTargets++;
      }
      seenTargets.add(targetEmail);

      const targetDomain = targetEmail.split('@')[1] || '';
      if (options?.allowedTargetDomains !== undefined && !allowedDomains.includes(targetDomain)) {
        errors.push(`Domain "${targetDomain}" is not an active/permitted domain on this account`);
      }

      if (options?.existingTargetEmails && !options.existingTargetEmails.has(targetEmail)) {
        warnings.push('Target mailbox does not exist yet (will auto-create if enabled)');
      }
    }

    if (options?.requirePassword && !sourcePassword) {
      errors.push('Missing source_password');
    }

    const valid = errors.length === 0;
    if (valid) validRows++;
    else invalidRows++;

    rows.push({
      rowNumber: i + 2,
      sourceEmail,
      targetEmail,
      hasPassword: Boolean(sourcePassword),
      ...(sourcePassword ? { sourcePassword } : {}),
      wave,
      valid,
      errors,
      warnings,
    });
  }

  return {
    totalRows: rows.length,
    validRows,
    invalidRows,
    duplicateTargets,
    rows,
    globalErrors,
  };
}
