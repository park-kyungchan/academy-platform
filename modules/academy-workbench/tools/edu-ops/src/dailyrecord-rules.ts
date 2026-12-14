import { journalWireWidth } from '../../../../../apps/academy/dc-gang-a/src/lms/lessonJournalTemplates.ts';
import { loadDailyRecordStructure } from './dailyrecord-structure.ts';

/**
 * DailyRecord gate G3 validators (specs/edu-ops/dailyrecord-g3.md R2). Every rule of
 * content/skills/academy-dailyrecord-authoring/references/writing-rules.md that a program can decide is a rule code here;
 * the table "Validators" of writing-rules.md names the code of each rule, and this file names the rule ID of each code.
 * The rules read only the text given to them (and, for fact preservation, the teacher notes or the original text): no LMS, no
 * network, no file other than the pinned textbook structure (M12 unit keys).
 */

export const TEXT_FIELDS = ['progress', 'homework', 'lessonMemo'] as const;
export const CODE_FIELDS = ['attendance', 'dailyTestAssessment', 'previousHomeworkAssessment'] as const;
export const DAILYRECORD_FIELDS = [...TEXT_FIELDS, ...CODE_FIELDS] as const;
export type TextField = (typeof TEXT_FIELDS)[number];
export type CodeField = (typeof CODE_FIELDS)[number];
export type DailyRecordField = (typeof DAILYRECORD_FIELDS)[number];
export const isTextField = (f: string): f is TextField => (TEXT_FIELDS as readonly string[]).includes(f);
export const isCodeField = (f: string): f is CodeField => (CODE_FIELDS as readonly string[]).includes(f);

export type RuleSeverity = 'error' | 'warning';
export interface RuleDef {
  code: string;
  ruleId: string;
  severity: RuleSeverity;
  what: string;
}

/** The rule codes, each with the writing-rules.md rule it checks. Errors refuse a save; warnings are shown to the teacher. */
export const DAILYRECORD_RULES: readonly RuleDef[] = [
  { code: 'length_over_400', ruleId: 'F9', severity: 'error', what: 'more than 400 units in one text field (a character above U+007F counts 2)' },
  { code: 'line_prefix_missing', ruleId: 'F1', severity: 'error', what: 'a nonempty line that does not start with "- "' },
  { code: 'blank_line', ruleId: 'F1', severity: 'error', what: 'an empty line (also a trailing line feed)' },
  { code: 'carriage_return', ruleId: 'F1', severity: 'error', what: 'a CR character; lines are separated by one LF' },
  { code: 'fence_or_table', ruleId: 'F1', severity: 'error', what: 'a fence (three backticks or three quotes) or a table row' },
  { code: 'indented_or_numbered_line', ruleId: 'F1', severity: 'error', what: 'an indented sub-line or a numbered list line' },
  { code: 'literal_backslash_n', ruleId: 'F1/ERR-20261116-002', severity: 'error', what: 'the two characters backslash and n in place of a line feed' },
  { code: 'banned_word', ruleId: 'T4', severity: 'error', what: 'an internal word of the banned list' },
  { code: 'vocabulary_form', ruleId: 'M6', severity: 'error', what: 'a vocabulary form the rules replace (Daily Test, 백지테스트, 오답 풀이 ...)' },
  { code: 'count_unit', ruleId: 'M10', severity: 'error', what: 'N문제 or N정답 where the rules write N문항 / N문항 정답' },
  { code: 'old_date_form', ruleId: 'F7', severity: 'error', what: 'a date as "12월 3일(수)" instead of 요일(YYYY-MM-DD)' },
  { code: 'deadline_line_form', ruleId: 'F4', severity: 'error', what: 'a deadline line with more than "- YYYY-MM-DD까지" (a weekday or an entry on it)' },
  { code: 'deadline_order', ruleId: 'F5', severity: 'error', what: 'a deadline line repeated, or a deadline line without an entry after it' },
  { code: 'old_unit_form', ruleId: 'M5', severity: 'error', what: 'the short book and unit code form (가우스 중1-1-1, 2-4-4 ...) that M5 replaced' },
  { code: 'book_alone_line', ruleId: 'F2', severity: 'error', what: 'a line holding a book name only' },
  { code: 'slash_joiner', ruleId: 'F6', severity: 'error', what: 'levels or sections joined by "/" instead of "·"' },
  { code: 'asterisk', ruleId: 'M5', severity: 'error', what: '"*" where the rules write "×"' },
  { code: 'heading_line', ruleId: 'T5', severity: 'error', what: 'a heading or label line (ends with ":" or is a label such as 해당범위)' },
  { code: 'progress_mixed_forms', ruleId: 'T2', severity: 'error', what: 'one progress field mixing item lines and "~했습니다." lines' },
  { code: 'unit_repeated', ruleId: 'M12', severity: 'error', what: 'one unit written on two lines of one field' },
  { code: 'book_display_unknown', ruleId: 'M5', severity: 'error', what: 'a spelled-out book name (bookDisplay form) that no book of the textbook structure has' },
  { code: 'unit_label_unknown', ruleId: 'M5', severity: 'error', what: 'a unit label (대단원N. ...) that is not a recordLabel or groupText of the book the line names' },
  { code: 'field_unknown', ruleId: 'SKILL.md 1', severity: 'error', what: 'a field name that is not one of the six DailyRecord fields (the name itself is never echoed)' },
  { code: 'code_value_invalid', ruleId: 'SKILL.md 1', severity: 'error', what: 'a code field value outside its scale' },
  { code: 'code_change_without_teacher_word', ruleId: 'SKILL.md 1', severity: 'error', what: 'a code field change that no teacher word (notes [codes]) asks for' },
  { code: 'teacher_text_missing', ruleId: 'T6', severity: 'error', what: 'a teacher line of the notes file that the field does not hold verbatim' },
  { code: 'fact_dropped', ruleId: 'SKILL.md 3 / T6', severity: 'error', what: 'a date, number with its unit, paper code, clock time or phone number of the source that the new text lacks' },
  { code: 'fact_added', ruleId: 'SKILL.md 3 / T6', severity: 'error', what: 'an alignment (--original) that adds a date, number, code, time or phone number the original lacks' },
  { code: 'empty_field_changed', ruleId: 'SKILL.md 3.6', severity: 'warning', what: 'an alignment that fills an empty field or empties a filled one' },
  { code: 'list_number_period', ruleId: 'M5', severity: 'warning', what: 'a bare list number with its period ("7. 일차방정식")' },
  { code: 'book_name_form', ruleId: 'M3', severity: 'warning', what: 'a book name not in canonical form (초5-2 가우스, 가우스5-2-1, N권)' },
  { code: 'progress_line_end', ruleId: 'T2', severity: 'warning', what: 'a progress line that ends with neither a status nor a score' },
  { code: 'homework_line_end', ruleId: 'T2', severity: 'warning', what: 'a homework line that ends with neither a task nor a deadline' },
  { code: 'memo_sentence_end', ruleId: 'T3', severity: 'warning', what: 'a memo line that is not a whole sentence ending in "니다."' },
  { code: 'quoted_text', ruleId: 'T5', severity: 'warning', what: 'quotation marks around the record text' },
  { code: 'repeated_word', ruleId: 'T5', severity: 'warning', what: 'a word repeated next to itself' },
];
const RULE_BY_CODE = new Map(DAILYRECORD_RULES.map((r) => [r.code, r]));

/**
 * A violation names where, never what: the rule, the field, the 1-based line and the UTF-16 offsets [start, end) of the offending
 * part of that line, or the kind of a fact token, a note line number or a unit count. No input text is copied into it
 * (specs/edu-ops/cli-and-cache.md R12: an error payload holds no student name or parent text).
 */
export interface RuleViolation {
  rule: string;
  ruleId: string;
  severity: RuleSeverity;
  field: string;
  line?: number;
  start?: number;
  end?: number;
  /** fact rules: the kind of the fact (date, code, time, phone, count, page). */
  kind?: string;
  /** teacher_text_missing: the 1-based line among the notes lines of that field. */
  noteLine?: number;
  /** length_over_400: the units the field holds. */
  units?: number;
}

export interface ValidationReport {
  ok: boolean;
  errors: number;
  warnings: number;
  violations: RuleViolation[];
}

/** The raw line validateTextField is reading: a fragment is located in it as offsets, and the fragment itself is dropped. */
let currentLine: string | null = null;
const v = (rule: string, field: string, line?: number, fragment?: string, extra: Partial<RuleViolation> = {}): RuleViolation => {
  const def = RULE_BY_CODE.get(rule)!;
  const at = fragment !== undefined && currentLine !== null && line !== undefined ? currentLine.indexOf(fragment) : -1;
  return {
    rule,
    ruleId: def.ruleId,
    severity: def.severity,
    field,
    ...(line !== undefined ? { line } : {}),
    ...(at >= 0 ? { start: at, end: at + fragment!.length } : {}),
    ...extra,
  };
};

export const textUnits = (s: string): number => journalWireWidth(s);
export const DAILYRECORD_TEXT_LIMIT = 400;

const BANNED: readonly RegExp[] = [
  /채점/, /미실시/, /미완료/, /교사\s*확인/, /교사\s*검토/, /완료판정/, /시간\s*부족/, /확인\s*전/, /학원서버\s*프린트/, /어려운\s*시험지/, /22개정/,
  /버전\s*\d/, /(?<![A-Za-z])v\s?\d+(?![\d-])/i, /(?<![0-9A-Za-z])\d[A-Z]\d[A-Z](?![0-9A-Za-z])/,
];
// "(시리즈 N)" is part of every canonical bookDisplay (M5, teacher confirmed); any other 시리즈 with a number is T4.
const BOOK_DISPLAY_SERIES = /(초등학교|중학교|고등학교)\s*\d학년\s*\d학기\(시리즈 \d\)/g;
const VOCAB: readonly RegExp[] = [/Daily Test/i, /\[DailyTest\]/, /개념 백지테스트/, /(?<!개념)백지테스트/, /(?<![가-힣])Clinic/i, /오답\s*\/\s*유사\s*클리닉/, /대단원 총괄평가/, /대단원 총괄(?!평가)/, /Daily restudy/, /DailyRestudy/i, /오답 풀이/];
const BRANDS = '가우스플러스|가우스|다빈치|시그마|오일러|파스칼|개념연산';
const OLD_UNIT = new RegExp('(' + BRANDS + ')\\s*(중)?\\d-\\d(-\\d)?\\s*,\\s*\\d+-\\d+');
const SHORT_BOOK = new RegExp('^(?:' + BRANDS + ')\\s*(?:중)?\\d-\\d(?:-\\d)?$');
const DISPLAY_BOOK = new RegExp('^(?:' + BRANDS + ')\\s+(?:초등학교|중학교|고등학교)\\s*\\d학년\\s*\\d학기(?:\\(시리즈 \\d\\))?$');
const FENCE = new RegExp('^(\\x60\\x60\\x60|\\x27\\x27\\x27)');
const DEADLINE = /(\d{4}-\d{2}-\d{2})(?:\s*\([^)]*\))?\s*까지/;
const DEADLINE_LINE = /^- \d{4}-\d{2}-\d{2}까지$/;
const PROGRESS_END = /(완료|진행 중|진행|예정|미숙제|\d+점(\([^)]*\))?)$/;
const HOMEWORK_END = /(해오기|해 오기|업로드|풀이|\d+문항|까지|오기|하기|읽기|외우기|복습|준비)$/;

function bookLines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

let unitIndex: { labels: string[]; byDisplay: Map<string, string[]> | null } | null = null;
function loadUnitIndex(): { labels: string[]; byDisplay: Map<string, string[]> | null } {
  if (!unitIndex) {
    const labels = new Set<string>();
    let byDisplay: Map<string, string[]> | null = new Map();
    try {
      for (const rec of loadDailyRecordStructure().records) {
        const own = new Set<string>();
        for (const u of rec.units) {
          if (u.recordLabel?.text) own.add(u.recordLabel.text);
          if (u.recordLabel?.groupText) own.add(u.recordLabel.groupText);
        }
        for (const l of own) labels.add(l);
        const d = rec.bookDisplay?.text;
        if (d) byDisplay.set(d, [...new Set([...(byDisplay.get(d) ?? []), ...own])].sort((a, b) => b.length - a.length));
      }
    } catch {
      // Without the structure data M12 keys fall back to the label pattern of unitKeyOf, and M5 labels are not checked.
      byDisplay = null;
    }
    unitIndex = { labels: [...labels].sort((a, b) => b.length - a.length), byDisplay };
  }
  return unitIndex;
}
function unitLabels(): string[] {
  return loadUnitIndex().labels;
}
// A spelled-out book name of the catalog form, with or without "(시리즈 N)": used only to tell an unknown book name from other text.
const DISPLAY_LIKE = new RegExp('^((?:' + BRANDS + ')\\s+(?:초등학교|중학교|고등학교)\\s*\\d학년(?:\\s*\\d학기)?(?:\\(시리즈 \\d\\))?), ');
/**
 * M5: a line that starts with a book name of the catalog (every bookDisplay text of the textbook structure, longest first, with or
 * without "(시리즈 N)") names a unit label of that very book; a line that starts with a book name of that form which the catalog does
 * not have is book_display_unknown.
 */
function unitLabelViolation(raw: string, field: string, n: number): RuleViolation | null {
  const idx = loadUnitIndex().byDisplay;
  if (!idx) return null;
  const body = raw.replace(/^- /, '');
  const display = [...idx.keys()].sort((a, b) => b.length - a.length).find((d) => body.startsWith(d + ', '));
  if (!display) {
    const like = DISPLAY_LIKE.exec(body);
    return like ? v('book_display_unknown', field, n, like[1]!) : null;
  }
  const labels = idx.get(display)!;
  const rest = body.slice(display.length + 2);
  if (!/^대단원\d/.test(rest)) return null;
  if (labels.some((l) => rest === l || rest.startsWith(l + ' ') || rest.startsWith(l + ','))) return null;
  return v('unit_label_unknown', field, n, rest.split(' ')[0]!);
}

/** The unit a line names: "<book>, <longest known record label>" (M12), or null for a line without one. */
export function unitKeyOf(line: string): string | null {
  const body = line.replace(/^- /, '');
  const comma = body.indexOf(', ');
  if (comma < 0) return null;
  const book = body.slice(0, comma);
  const rest = body.slice(comma + 2);
  const label = unitLabels().find((l) => rest === l || rest.startsWith(l + ' '));
  if (label) return book + ', ' + label;
  const m = /^(대단원\S.*? > .*?)(?= (개념|기본|필수|유형|실력|Daily|오답|유사|풀이|대단원총괄|하브루타|예습|읽기|쓰기))/.exec(rest);
  return m ? book + ', ' + m[1] : null;
}

/** The format, tone and mapping rules of one text field. */
export function validateTextField(field: TextField, text: string): RuleViolation[] {
  const out: RuleViolation[] = [];
  if (textUnits(text) > DAILYRECORD_TEXT_LIMIT) out.push(v('length_over_400', field, undefined, undefined, { units: textUnits(text) }));
  if (text.includes('\\n')) out.push(v('literal_backslash_n', field));
  if (text.includes('\r')) out.push(v('carriage_return', field));
  const lines = bookLines(text.replace(/\r/g, ''));
  const units = new Map<string, number>();
  let itemForm = 0;
  let sentenceForm = 0;
  const deadlines = new Set<string>();
  let lastDeadlineIdx = -1;
  let seenDeadline = false;
  lines.forEach((raw, i) => {
    const n = i + 1;
    currentLine = raw;
    if (raw.trim() === '') {
      out.push(v('blank_line', field, n));
      return;
    }
    if (FENCE.test(raw.trim()) || /^\|.*\|$/.test(raw.trim())) out.push(v('fence_or_table', field, n, raw));
    if (/^\s+\S/.test(raw) || /^\s*\d+[.)]\s/.test(raw)) out.push(v('indented_or_numbered_line', field, n, raw));
    else if (!raw.startsWith('- ')) out.push(v('line_prefix_missing', field, n, raw));
    const line = raw.replace(/^\s*-\s?/, '');
    const scan = line.replace(BOOK_DISPLAY_SERIES, '');
    for (const re of BANNED) {
      const m = re.exec(scan);
      if (m) out.push(v('banned_word', field, n, m[0]));
    }
    const series = /시리즈\s*\d/.exec(scan);
    if (series) out.push(v('banned_word', field, n, series[0]));
    for (const re of VOCAB) {
      const m = re.exec(line);
      if (m) out.push(v('vocabulary_form', field, n, m[0]));
    }
    const cu = /\d+\s*문제|\d+\s*정답/.exec(line);
    if (cu) out.push(v('count_unit', field, n, cu[0]));
    const od = /\d{1,2}월\s*\d{1,2}일/.exec(line);
    if (od) out.push(v('old_date_form', field, n, od[0]));
    const ou = OLD_UNIT.exec(line);
    if (ou) out.push(v('old_unit_form', field, n, ou[0]));
    if (SHORT_BOOK.test(line.trim()) || DISPLAY_BOOK.test(line.trim())) out.push(v('book_alone_line', field, n, line));
    const sj = /(기본|발전|심화|개념예제|기본문제|필수예제|유형다지기|실력쌓기|실력다지기|실력올리기)\s*\/\s*(기본|발전|심화|개념예제|기본문제|필수예제|유형다지기|실력쌓기|실력다지기|실력올리기)/.exec(line);
    if (sj) out.push(v('slash_joiner', field, n, sj[0]));
    if (line.includes('*')) out.push(v('asterisk', field, n));
    if (/:\s*$/.test(line) || /^(해당범위|해당 범위|진도|숙제|메모|코멘트)$/.test(line.trim())) out.push(v('heading_line', field, n, line));
    const lp = /(?:^|[\s(])(\d+)\. (?=[가-힣])/.exec(line);
    if (lp) out.push(v('list_number_period', field, n, lp[0].trim()));
    const bn = /초\d-\d\s*(가우스|다빈치)|(가우스|다빈치)\d-\d|(가우스|다빈치|시그마)\s*(중)?\d-\d\s+\d권|중\d-\d\s+(가우스|다빈치)/.exec(line);
    if (bn) out.push(v('book_name_form', field, n, bn[0]));
    if (/["“”]/.test(line)) out.push(v('quoted_text', field, n));
    const words = line.split(/\s+/).filter(Boolean);
    for (let w = 1; w < words.length; w++) {
      if (words[w]!.length >= 2 && words[w] === words[w - 1]) {
        out.push(v('repeated_word', field, n, words[w]));
        break;
      }
    }
    const ul = unitLabelViolation(raw, field, n);
    if (ul) out.push(ul);
    const key = unitKeyOf(raw);
    if (key) {
      if (units.has(key)) out.push(v('unit_repeated', field, n, key));
      else units.set(key, n);
    }
    if (field === 'progress') {
      if (/했습니다\.$/.test(line)) sentenceForm++;
      else {
        itemForm++;
        if (!PROGRESS_END.test(line)) out.push(v('progress_line_end', field, n, line.slice(-20)));
      }
    }
    if (field === 'homework') {
      const dl = DEADLINE.exec(line);
      if (dl) {
        if (!DEADLINE_LINE.test(raw)) out.push(v('deadline_line_form', field, n, raw));
        if (deadlines.has(dl[1]!)) out.push(v('deadline_order', field, n, dl[0]));
        if (seenDeadline && lastDeadlineIdx === i - 1) out.push(v('deadline_order', field, n - 1, 'deadline without entry'));
        deadlines.add(dl[1]!);
        lastDeadlineIdx = i;
        seenDeadline = true;
      } else if (!HOMEWORK_END.test(line)) {
        out.push(v('homework_line_end', field, n, line.slice(-20)));
      }
    }
    if (field === 'lessonMemo' && !/니다\.$/.test(line)) out.push(v('memo_sentence_end', field, n, line.slice(-20)));
  });
  currentLine = null;
  if (field === 'homework' && seenDeadline && lastDeadlineIdx === lines.length - 1) out.push(v('deadline_order', field, lastDeadlineIdx + 1, 'deadline without entry'));
  if (field === 'progress' && itemForm > 0 && sentenceForm > 0) out.push(v('progress_mixed_forms', field));
  return out;
}

export const CODE_SCALES: Readonly<Record<CodeField, readonly string[]>> = {
  attendance: ['Y', 'L', 'N', ''],
  dailyTestAssessment: ['-1', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  previousHomeworkAssessment: ['-1', '0', '1', '2', '3', '4', '5'],
};

export function validateCodeField(field: CodeField, value: string): RuleViolation[] {
  return CODE_SCALES[field].includes(value) ? [] : [v('code_value_invalid', field, undefined, value)];
}

// ---- facts (SKILL.md section 3) ---------------------------------------------------------------------------

/** Every fact token of a text: dates as month-day, paper codes, clock times, phone numbers, numbers with their unit. */
export function factTokens(text: string): string[] {
  const out: string[] = [];
  const scrub = text.replace(/(대단원|중단원|소단원)\d+\./g, ' ');
  for (const m of scrub.matchAll(/(\d{4})-(\d{2})-(\d{2})/g)) out.push('date:' + m[1] + '-' + Number(m[2]) + '-' + Number(m[3]));
  for (const m of scrub.matchAll(/(\d{1,2})월\s*(\d{1,2})일/g)) out.push('date:' + Number(m[1]) + '-' + Number(m[2]));
  for (const m of scrub.matchAll(/#[0-9A-Za-z]{3,}/g)) out.push('code:' + m[0]);
  for (const m of scrub.matchAll(/(?<![\d:])\d{1,2}:\d{2}(?![\d:])/g)) out.push('time:' + m[0]);
  for (const m of scrub.matchAll(/(?<!\d)0\d{1,2}-?\d{3,4}-?\d{4}(?!\d)/g)) out.push('phone:' + m[0].replace(/-/g, ''));
  const noPhones = scrub.replace(/(?<!\d)0\d{1,2}-?\d{3,4}-?\d{4}(?!\d)/g, ' ');
  for (const m of noPhones.matchAll(/(\d+(?:\.\d+)?)\s*(점|문항|문제|정답|번|회차|쪽|분|개|%)/g)) out.push('count:' + m[1] + (m[2] === '문제' || m[2] === '정답' ? '문항' : m[2]));
  for (const m of noPhones.matchAll(/p\.\s*(\d+)/g)) out.push('page:' + m[1]);
  return out;
}

function multiset(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

/** Fact preservation: every fact token of the sources is in the new union; with noAdditions, no new token appears either. */
export function compareFacts(sourceText: string, newText: string, noAdditions: boolean, field = 'union'): RuleViolation[] {
  const out: RuleViolation[] = [];
  const src = multiset(factTokens(sourceText));
  const dst = multiset(factTokens(newText));
  // A date with its year (date:YYYY-M-D) must stay exactly; a date the source wrote without a year (date:M-D, the old 12월 3일 form)
  // is kept by the same month and day in any year, and a dated token that stands for it is not an addition.
  const yearless = (t: string) => /^date:\d{1,2}-\d{1,2}$/.test(t);
  const monthDay = (t: string) => (yearless(t) ? t : t.replace(/^date:\d{4}-/, 'date:'));
  const kind = (t: string) => ({ kind: t.split(':')[0]! });
  const take = (bag: Map<string, number>, t: string): boolean => {
    const n = bag.get(t) ?? 0;
    if (n <= 0) return false;
    bag.set(t, n - 1);
    return true;
  };
  const left = new Map(dst);
  const unmatchedSrc: string[] = [];
  for (const [t, n] of src) for (let i = 0; i < n; i++) if (!take(left, t)) unmatchedSrc.push(t);
  for (const t of unmatchedSrc) {
    if (yearless(t)) {
      const hit = [...left.keys()].find((d) => d.startsWith('date:') && !yearless(d) && monthDay(d) === t && (left.get(d) ?? 0) > 0);
      if (hit && take(left, hit)) continue;
    }
    out.push(v('fact_dropped', field, undefined, undefined, kind(t)));
  }
  if (noAdditions) for (const [t, n] of left) for (let i = 0; i < n; i++) out.push(v('fact_added', field, undefined, undefined, kind(t)));
  return out;
}

// ---- the teacher notes file -------------------------------------------------------------------------------

export type GivenPlacement = 'homework' | 'progress' | 'omit';
export interface TeacherNotes {
  text: Record<TextField, string[]>;
  /** [<field>:replace]: the teacher's explicit word that the stored text of that field may be replaced (policy: stored text stays otherwise). */
  replace: Record<TextField, boolean>;
  /** [<field>:only]: the field holds the teacher's lines only, no composed line. */
  only: Record<TextField, boolean>;
  codes: Partial<Record<CodeField, string>>;
  given: GivenPlacement | null;
  problems: string[];
}

/**
 * The notes file: the teacher's words for this lesson, kept verbatim. Sections:
 *   [progress] [homework] [lessonMemo]          lines added after the composed lines, byte for byte (trailing spaces kept)
 *   [<field>:replace]                           also the explicit word that a field already holding text may be replaced
 *   [<field>:only]                              the teacher's lines only, no composed line ([<field>:replace:only] both)
 *   [codes]  attendance = Y                       a code field the teacher asks for; "suggested" takes the draft's suggestion
 *   [given]  homework | progress | omit           where the materials given this lesson (clinic, DT papers) are written
 * A line starting with "#" is a comment; blank lines are skipped.
 */
export function parseTeacherNotes(raw: string): TeacherNotes {
  const notes: TeacherNotes = {
    text: { progress: [], homework: [], lessonMemo: [] },
    replace: { progress: false, homework: false, lessonMemo: false },
    only: { progress: false, homework: false, lessonMemo: false },
    codes: {},
    given: null,
    problems: [],
  };
  let section: string | null = null;
  // Only the line break itself is taken off (LF, or CRLF); every other character of a teacher line is kept.
  raw.replace(/\r\n/g, '\n').split('\n').forEach((line, i) => {
    const head = /^\[(progress|homework|lessonMemo|codes|given)(:replace)?(:only)?\]\s*$/.exec(line.trim());
    if (head) {
      section = head[1]!;
      if (head[2] && isTextField(section)) notes.replace[section] = true;
      if (head[3] && isTextField(section)) notes.only[section] = true;
      return;
    }
    if (line.trim() === '' || line.trim().startsWith('#')) return;
    if (section === null) {
      notes.problems.push('line ' + (i + 1) + ': text before a section header');
      return;
    }
    if (isTextField(section)) {
      notes.text[section].push(line);
      return;
    }
    if (section === 'codes') {
      const m = /^\s*(attendance|dailyTestAssessment|previousHomeworkAssessment)\s*=\s*(\S*)\s*$/.exec(line);
      if (!m) notes.problems.push('line ' + (i + 1) + ': [codes] takes "<field> = <value>"');
      else notes.codes[m[1] as CodeField] = m[2]!;
      return;
    }
    if (section === 'given') {
      const g = line.trim();
      if (g === 'homework' || g === 'progress' || g === 'omit') notes.given = g;
      else notes.problems.push('line ' + (i + 1) + ': [given] takes homework, progress or omit');
    }
  });
  return notes;
}

// ---- the whole record -------------------------------------------------------------------------------------

export interface RecordCheckInput {
  fields: Partial<Record<DailyRecordField, string>>;
  /** Code fields the change set alters, with the source of each new value. */
  codeChanges?: { field: CodeField; source: string }[];
  notes?: TeacherNotes | null;
  /** The original text of an alignment: its facts must all stay and nothing may be added. */
  original?: Partial<Record<TextField, string>> | null;
}

/** A violation for a field name outside the six; the name is not kept. */
export const unknownFieldViolation = (): RuleViolation => v('field_unknown', 'unknown');

export function summarize(violations: RuleViolation[]): ValidationReport {
  const errors = violations.filter((x) => x.severity === 'error').length;
  return { ok: errors === 0, errors, warnings: violations.length - errors, violations };
}

/** Every validator over a record (or a part of one). */
export function validateRecord(input: RecordCheckInput): ValidationReport {
  const out: RuleViolation[] = [];
  for (const f of TEXT_FIELDS) {
    const t = input.fields[f];
    if (typeof t === 'string') out.push(...validateTextField(f, t));
  }
  for (const f of CODE_FIELDS) {
    const t = input.fields[f];
    if (typeof t === 'string') out.push(...validateCodeField(f, t));
  }
  for (const c of input.codeChanges ?? []) if (c.source !== 'teacher_notes') out.push(v('code_change_without_teacher_word', c.field));
  const union = TEXT_FIELDS.map((f) => input.fields[f] ?? '').join('\n');
  if (input.notes) {
    for (const f of TEXT_FIELDS) {
      const have = bookLines(input.fields[f] ?? '');
      input.notes.text[f].forEach((line, i) => {
        if (!have.includes(line)) out.push(v('teacher_text_missing', f, undefined, undefined, { noteLine: i + 1 }));
      });
    }
    const noteText = TEXT_FIELDS.flatMap((f) => input.notes!.text[f]).join('\n');
    out.push(...compareFacts(noteText, union, false));
  }
  if (input.original) {
    const orig = TEXT_FIELDS.map((f) => input.original![f] ?? '').join('\n');
    out.push(...compareFacts(orig, union, true));
    for (const f of TEXT_FIELDS) {
      const before = input.original[f];
      const after = input.fields[f];
      if (typeof before === 'string' && typeof after === 'string' && (before.trim() === '') !== (after.trim() === '')) out.push(v('empty_field_changed', f));
    }
  }
  return summarize(out);
}
