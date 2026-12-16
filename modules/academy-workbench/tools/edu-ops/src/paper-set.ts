import { classifyPaperHeader, BOOK_LINKED_WARNING, type PaperKind } from './paper-kind.ts';
import { EduOpsError } from './types.ts';
import { encodePaperCode } from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';

/** How far the set is searched on each side of the given paper (a gap of one missing number is allowed inside the set). */
export const PAPER_SET_PROBE = 8;

export interface PaperSetMember {
  paperNo: string;
  paperCode: string;
  items: number;
}
export interface PaperSetNeighbor extends PaperSetMember {
  title: string;
  subTitle: string;
  kind: PaperKind;
}
export interface PaperSetResult {
  paperNo: string;
  paperCode: string;
  kind: PaperKind;
  kindBasis: string;
  title: string;
  subTitle: string;
  /** The run of papers with this title and sub_title around the given paper, ascending (the given paper included). */
  set: PaperSetMember[];
  /** Numbers inside the run that hold no paper. */
  notFound: string[];
  /** The first paper of another title/sub_title on each side (where the set ends). */
  boundary: PaperSetNeighbor[];
  warnings: string[];
}

export interface PaperSetDeps {
  /** `edu-ops paper` data of one number, or null when the LMS has no such paper. */
  readPaper: (paperNo: string) => Promise<Record<string, unknown> | null>;
}

const header = (d: Record<string, unknown>) => (d.header ?? {}) as Record<string, unknown>;
const itemCount = (d: Record<string, unknown>): number => (Array.isArray(d.examList) ? d.examList.length : Number(d.totalCount ?? 0));

export async function computePaperSet(input: { paperNo: string }, deps: PaperSetDeps): Promise<PaperSetResult> {
  const first = await deps.readPaper(input.paperNo);
  if (!first) throw new EduOpsError(3, 'no_data', 'paper_not_found', ['paper', input.paperNo], `${input.paperNo} is not an LMS paper.`);
  const h = header(first);
  const title = String(h.examset_title ?? '').trim();
  const subTitle = String(h.sub_title ?? '').trim();
  const k = classifyPaperHeader(h);
  const member = (n: string, d: Record<string, unknown>): PaperSetMember => ({ paperNo: n, paperCode: encodePaperCode(n), items: itemCount(d) });
  const set: PaperSetMember[] = [member(input.paperNo, first)];
  const notFound: string[] = [];
  const boundary: PaperSetNeighbor[] = [];
  const warnings: string[] = [];
  if (k.kind === 'book_linked') warnings.push(BOOK_LINKED_WARNING);
  if (title === '' || subTitle === '') {
    warnings.push('The paper has no title or sub_title: no set can be told from its neighbours.');
    return { paperNo: input.paperNo, paperCode: encodePaperCode(input.paperNo), ...k, title, subTitle, set, notFound, boundary, warnings };
  }
  for (const step of [-1, 1]) {
    let pending: string[] = [];
    for (let i = 1; i <= PAPER_SET_PROBE; i++) {
      const n = Number(input.paperNo) + step * i;
      if (n < 1) break;
      const no = String(n);
      const d = await deps.readPaper(no);
      if (d === null) {
        pending.push(encodePaperCode(no));
        // A missing number belongs to the set only when a paper of the set follows it: one gap at most.
        if (pending.length > 1) break;
        continue;
      }
      const dh = header(d);
      const same = String(dh.examset_title ?? '').trim() === title && String(dh.sub_title ?? '').trim() === subTitle;
      if (!same) {
        boundary.push({ ...member(no, d), title: String(dh.examset_title ?? '').trim(), subTitle: String(dh.sub_title ?? '').trim(), kind: classifyPaperHeader(dh).kind });
        break;
      }
      notFound.push(...pending);
      pending = [];
      if (step < 0) set.unshift(member(no, d));
      else set.push(member(no, d));
    }
  }
  return { paperNo: input.paperNo, paperCode: encodePaperCode(input.paperNo), ...k, title, subTitle, set, notFound: notFound.sort(), boundary, warnings };
}
