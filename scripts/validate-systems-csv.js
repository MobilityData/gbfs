#!/usr/bin/env node
'use strict';
//
// Validate the structural integrity of systems.csv.
//
// Checks:
//   1. The header row exactly matches the expected GBFS systems schema (order + names).
//   2. Every data row parses to exactly 10 correctly-quoted fields (catches missing
//      values, extra commas, a quote inside an unquoted value, text after a closing
//      quote, and broken/unterminated quoting).
//   3. Required columns must be non-empty -> ERROR (fails the build).
//        Country Code, Name, Location, System ID, URL, Auto-Discovery URL
//   4. "Supported Versions" empty -> WARNING (surfaced to author/reviewers, non-fatal).
//   5. The last 3 Authentication columns are optional and may be empty.
//
// A value containing only whitespace counts as empty. Fully blank lines (such as a trailing newline) are ignored.
// A line containing only whitespace is not blank: it is reported as an error.
// Line endings must be all LF or all CRLF. A carriage return (CR) not followed by a
// line feed (LF) is reported as an error.
//
// Emits GitHub Actions annotations (::error / ::warning) so issues appear inline on the PR.
//
// Usage: node scripts/validate-systems-csv.js [path-to-csv]   (default: systems.csv)
//
// Exit codes:
//   0  no errors (warnings may still be reported)
//   1  one or more errors, or the file is empty
//   2  file cannot be read
//
const fs = require('fs');

const FILE = process.argv[2] || 'systems.csv';

const EXPECTED_HEADER = [
  'Country Code',
  'Name',
  'Location',
  'System ID',
  'URL',
  'Auto-Discovery URL',
  'Supported Versions',
  'Authentication Info URL',
  'Authentication Type',
  'Authentication Parameter Name',
];

// Columns that may legitimately be empty (no error, no warning).
const OPTIONAL = new Set([
  'Authentication Info URL',
  'Authentication Type',
  'Authentication Parameter Name',
]);

// Columns whose emptiness is only a warning.
const WARN_IF_EMPTY = new Set(['Supported Versions']);

// Escape a GitHub Actions workflow-command message so newlines, carriage
// returns, and percent signs survive intact instead of truncating the
// annotation at the first newline.
function ghEscapeData(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

// Parse CSV into records, tracking the 1-based source line where each record starts.
// Returns { records: [{ fields, line }], errors: [{ line, message }] }.
function parseCSV(text) {
  const records = [];
  const errors = [];
  let field = '';
  let fields = [];
  let inQuotes = false;
  let line = 1; // current line number in the source
  let recordStartLine = 1;
  let started = false; // whether the current record has any content
  let quoteErrorInRecord = false; // report malformed quoting at most once per record
  let eolStyle = null; // 'LF' or 'CRLF', set by the first line break outside quotes
  let mixedEolReported = false;
  let strayCrReported = false;
  let i = 0;

  const pushField = () => { fields.push(field); field = ''; };
  const pushRecord = () => {
    records.push({ fields, line: recordStartLine });
    fields = [];
    started = false;
    quoteErrorInRecord = false;
  };

  while (i < text.length) {
    const c = text[i];

    if (!started && !inQuotes) {
      recordStartLine = line;
      started = true;
    }

    // A carriage return is only valid as the first half of a CRLF line break.
    if (c === '\r' && text[i + 1] !== '\n') {
      if (!strayCrReported) {
        errors.push({
          line,
          message: 'Carriage return (CR) not followed by a line feed (LF). Use LF or CRLF line endings.',
        });
        strayCrReported = true;
      }
      i++;
      continue;
    }

    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++;
        // A closing quote must be followed by a comma, a line break, or the end of
        // the file. Anything else (such as "Montreal"x) is malformed quoting.
        // A CR here is either part of a CRLF or reported above as a stray CR.
        const next = text[i];
        const atLineBreak = next === '\n' || next === '\r';
        if (next !== undefined && next !== ',' && !atLineBreak && !quoteErrorInRecord) {
          errors.push({
            line,
            message:
              'Unexpected character after a closing quote (broken CSV quoting). ' +
              'A closing quote must be followed by a comma or the end of the line.',
          });
          quoteErrorInRecord = true;
        }
        continue;
      }
      if (c === '\n') { field += '\n'; line++; i++; continue; }
      field += c; i++; continue;
    }

    if (c === '"') {
      // A quote may only open a field. Inside an unquoted value (such as Bi"xi) it
      // is malformed quoting; keep it as text so one mistake does not cascade.
      if (field !== '') {
        if (!quoteErrorInRecord) {
          errors.push({
            line,
            message:
              'Quote inside an unquoted value (broken CSV quoting). ' +
              'Wrap the whole value in quotes and double any quote inside it ("").',
          });
          quoteErrorInRecord = true;
        }
        field += c; i++; continue;
      }
      inQuotes = true; i++; continue;
    }
    if (c === ',') { pushField(); i++; continue; }
    if (c === '\r') { i++; continue; } // first half of a CRLF; the LF ends the record
    if (c === '\n') {
      const style = text[i - 1] === '\r' ? 'CRLF' : 'LF';
      if (eolStyle === null) {
        eolStyle = style;
      } else if (style !== eolStyle && !mixedEolReported) {
        errors.push({
          line,
          message: `Mixed line endings: this line ends with ${style} but earlier lines use ${eolStyle}.`,
        });
        mixedEolReported = true;
      }
      pushField();
      pushRecord();
      line++; i++;
      continue;
    }
    field += c; i++;
  }

  if (inQuotes) {
    errors.push({ line: recordStartLine, message: 'Unterminated quoted field (broken CSV quoting).' });
    return { records, errors };
  }

  // Flush trailing record if the file did not end with a newline and had content.
  if (started || field.length > 0 || fields.length > 0) {
    pushField();
    pushRecord();
  }

  return { records, errors };
}

// A fully blank line: no characters at all.
function isBlankRecord(fields) {
  return fields.length === 1 && fields[0] === '';
}

// A line holding only spaces or tabs. Unlike a blank line, this is a malformed row.
function isWhitespaceOnlyRecord(fields) {
  return fields.length === 1 && fields[0] !== '' && fields[0].trim() === '';
}

function main() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (e) {
    console.error(`::error file=${FILE}::Cannot read ${FILE}: ${e.message}`);
    process.exit(2);
  }

  const { records, errors: parseErrors } = parseCSV(text);
  const errors = [...parseErrors];
  const warnings = [];

  if (records.length === 0) {
    console.error(`::error file=${FILE}::${FILE} is empty.`);
    process.exit(1);
  }

  // 1. Header check.
  const header = records[0].fields;
  const headerOk =
    header.length === EXPECTED_HEADER.length &&
    EXPECTED_HEADER.every((h, idx) => header[idx] === h);
  if (!headerOk) {
    errors.push({
      line: 1,
      message:
        `Header does not match the expected schema.\n` +
        `  expected: ${EXPECTED_HEADER.join(',')}\n` +
        `  found:    ${header.join(',')}`,
    });
  }

  const N = EXPECTED_HEADER.length;

  // 2 + 3 + 4. Per-row checks.
  for (let r = 1; r < records.length; r++) {
    const { fields, line } = records[r];

    // Ignore fully blank lines (e.g. a trailing newline at end of file).
    if (isBlankRecord(fields)) continue;

    if (isWhitespaceOnlyRecord(fields)) {
      errors.push({ line, message: 'Line contains only whitespace. Remove it.' });
      continue;
    }

    if (fields.length !== N) {
      errors.push({
        line,
        message: `Expected ${N} fields but found ${fields.length}. Check for missing values, stray commas, or unquoted commas.`,
      });
      // Field-count is wrong; skip per-column emptiness to avoid noise.
      continue;
    }

    for (let c = 0; c < N; c++) {
      const name = EXPECTED_HEADER[c];
      const empty = fields[c].trim() === '';
      if (!empty) continue;
      if (OPTIONAL.has(name)) continue;
      if (WARN_IF_EMPTY.has(name)) {
        warnings.push({ line, message: `Column "${name}" is empty.` });
      } else {
        errors.push({ line, message: `Required column "${name}" is empty.` });
      }
    }
  }

  for (const w of warnings) {
    console.log(`::warning file=${FILE},line=${w.line}::${ghEscapeData(w.message)}`);
  }
  for (const e of errors) {
    console.log(`::error file=${FILE},line=${e.line}::${ghEscapeData(e.message)}`);
  }

  const dataRows = records.length - 1;
  console.log(
    `\nsystems.csv structure check: ${dataRows} data rows, ` +
    `${errors.length} error(s), ${warnings.length} warning(s).`
  );

  process.exit(errors.length > 0 ? 1 : 0);
}

main();
