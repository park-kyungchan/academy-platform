/**
 * The kind of an LMS paper, read from its header (paper-kinds.md section 2). A paper of the textbook (printed IN THE BOOK) and the
 * academy-server print of the same unit carry nearly the same words ("대단원 총괄"), so the kind is named in every paper answer and
 * the Drive filing tool refuses a book-linked paper unless the caller says so (2026-12-16: the teacher asked for the server
 * 대단원 총괄평가 and the book-linked paper of the unit was filed and printed instead).
 */
export const PAPER_KINDS = ['book_linked', 'server_dt_zt', 'server_unit_test', 'daily_test', 'certification', 'monthly_exam', 'unclassified'] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];

export interface PaperKindFacts {
  kind: PaperKind;
  /** The header words the kind rests on. */
  kindBasis: string;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Order (the first rule that matches wins): a `[학력인증평가]` title (certification), a 월말평가 title (monthly_exam), DT/ZT in the title
 * (a server unit set), then a book in brackets at the start of the sub_title, then the unit-test title, then the daily test. */
export function classifyPaperHeader(header: { examset_title?: unknown; sub_title?: unknown } | null | undefined): PaperKindFacts {
  const title = text(header?.examset_title);
  const sub = text(header?.sub_title);
  if (/^\[학력인증평가\]/.test(title)) return { kind: 'certification', kindBasis: `title "${title}"` };
  if (/월말평가/.test(title)) return { kind: 'monthly_exam', kindBasis: `title "${title}"` };
  if (/DT\s*\/\s*ZT/i.test(title)) return { kind: 'server_dt_zt', kindBasis: `title "${title}"` };
  const book = /^\[([^\]]+)\]\s*\S/.exec(sub);
  if (book) return { kind: 'book_linked', kindBasis: `sub_title starts with the book "[${book[1]}]"` };
  if (/단원평가\s*-/.test(title)) return { kind: 'server_unit_test', kindBasis: `title "${title}"` };
  if (/일일평가/.test(title)) return { kind: 'daily_test', kindBasis: `title "${title}"` };
  return { kind: 'unclassified', kindBasis: `title "${title}", sub_title "${sub}"` };
}

export const BOOK_LINKED_WARNING =
  'This is the paper printed IN THE BOOK (its result is the student\'s book test). "학원 서버 대단원 총괄평가" / "서버 프린트" is the server DT/ZT unit set or the server unit test of the same unit, never this paper: ' +
  'take any paperNo of that set from the student\'s assessments (edu-ops assessments <studentKey> --out <f>, paper_title) or from the teacher and list it with "edu-ops paper set <code>".';
