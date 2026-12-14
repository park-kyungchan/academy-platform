import { readFileSync } from 'node:fs';
import { DRAFT_SCHEMA, validateDraftChanges, type DailyRecordDraft } from './dailyrecord-g3.ts';
import {
  DAILYRECORD_FIELDS,
  DAILYRECORD_RULES,
  TEXT_FIELDS,
  isTextField,
  parseTeacherNotes,
  summarize,
  unknownFieldViolation,
  validateRecord,
  type DailyRecordField,
  type TextField,
  type ValidationReport,
} from './dailyrecord-rules.ts';
import { refuse } from './types.ts';

/**
 * edu-ops dailyrecord check --file <f> [--field f] [--notes f] [--original f] (specs/edu-ops/dailyrecord-g3.md R2): the validators
 * of the draft for any text. The file is a draft plan (its change set), a JSON object of fields, or the plain text of one field
 * (--field, default progress; one final line feed of the file is not part of the text). --notes checks the teacher lines and facts
 * of a notes file; --original checks an alignment against the original text (no fact dropped, none added). No LMS, no cache.
 */
export interface CheckInput {
  file?: string;
  field?: string;
  notes?: string;
  original?: string;
}
export interface CheckAnswer extends ValidationReport {
  input: { kind: 'draft' | 'fields' | 'text'; fields: string[] };
  rulesChecked: number;
}

const readText = (path: string, what: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // The path is input: only the flag is named (specs/edu-ops/cli-and-cache.md R12).
    return refuse('invalid_input', 'check_file_unreadable', [what], 'The file cannot be read.');
  }
};
const stripFinalLf = (s: string): string => (s.endsWith('\n') ? s.slice(0, -1) : s);

const isField = (f: unknown): f is DailyRecordField => typeof f === 'string' && (DAILYRECORD_FIELDS as readonly string[]).includes(f);

function fieldsOf(raw: string, field: TextField): { kind: 'fields' | 'text' | 'draft'; fields: Partial<Record<DailyRecordField, string>>; draft?: DailyRecordDraft; unknownFields: number } {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{')) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return refuse('invalid_input', 'check_file_invalid', ['--file'], 'A file that starts with "{" must be JSON: a draft plan or an object of fields.');
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return refuse('invalid_input', 'check_file_invalid', ['--file'], 'The JSON must be an object.');
    if (obj.schema === DRAFT_SCHEMA) {
      const d = obj as unknown as DailyRecordDraft;
      if (!Array.isArray(d.changes) || !d.before || typeof d.before !== 'object') return refuse('invalid_input', 'check_file_invalid', ['--file'], 'The draft has no change set or no before-state.');
      // Only changes of the six fields are checked; any other field name is counted, never echoed.
      const known = d.changes.filter((c) => c && isField(c.field) && typeof c.after === 'string');
      return { kind: 'draft', fields: {}, draft: { ...d, changes: known }, unknownFields: d.changes.length - known.length };
    }
    const fields: Partial<Record<DailyRecordField, string>> = {};
    for (const f of DAILYRECORD_FIELDS) if (typeof obj[f] === 'string') fields[f] = obj[f] as string;
    const unknownFields = Object.keys(obj).filter((k) => !isField(k)).length;
    if (!Object.keys(fields).length && !unknownFields) refuse('invalid_input', 'check_file_invalid', ['--file'], 'The JSON names none of the six fields.');
    return { kind: 'fields', fields, unknownFields };
  }
  return { kind: 'text', fields: { [field]: stripFinalLf(raw) }, unknownFields: 0 };
}

export function runDailyRecordCheck(input: CheckInput): CheckAnswer {
  if (!input.file) refuse('invalid_input', 'check_file_required', ['--file'], 'Pass --file <draft plan | fields JSON | text of one field>.');
  const field = input.field ?? 'progress';
  if (!isTextField(field)) refuse('invalid_input', 'check_field_invalid', ['--field'], 'Use --field progress|homework|lessonMemo.');
  const parsed = fieldsOf(readText(input.file!, '--file'), field as TextField);
  const notes = input.notes ? parseTeacherNotes(readText(input.notes, '--notes')) : null;
  if (notes?.problems.length) refuse('invalid_input', 'teacher_notes_invalid', notes.problems.slice(0, 5), 'Fix the notes file sections.');
  let original: Partial<Record<TextField, string>> | null = null;
  if (input.original) {
    const o = fieldsOf(readText(input.original, '--original'), field as TextField);
    original = {};
    for (const f of TEXT_FIELDS) if (typeof o.fields[f] === 'string') original[f] = o.fields[f];
  }
  let report: ValidationReport;
  let names: string[];
  if (parsed.kind === 'draft') {
    const d = parsed.draft!;
    const base = validateDraftChanges(notes ? { ...d, notes } : d);
    const extra = original
      ? validateRecord({ fields: Object.fromEntries(TEXT_FIELDS.map((f) => [f, d.changes.find((c) => c.field === f)?.after ?? d.before[f] ?? ''])), original }).violations.filter((x) => x.rule === 'fact_dropped' || x.rule === 'fact_added' || x.rule === 'empty_field_changed')
      : [];
    report = summarize([...base.violations, ...extra, ...Array.from({ length: parsed.unknownFields }, unknownFieldViolation)]);
    names = d.changes.map((c) => c.field);
  } else {
    const r = validateRecord({ fields: parsed.fields, notes, original });
    report = summarize([...r.violations, ...Array.from({ length: parsed.unknownFields }, unknownFieldViolation)]);
    names = Object.keys(parsed.fields);
  }
  // Every member of the answer is from a fixed vocabulary: rule codes, rule IDs, the six field names, counts and offsets.
  return { ...report, input: { kind: parsed.kind, fields: names.filter(isField) }, rulesChecked: DAILYRECORD_RULES.length };
}
