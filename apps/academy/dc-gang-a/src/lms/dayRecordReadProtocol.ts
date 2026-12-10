import type {AcademyReadEnvironment,DayRecordReadRequest} from './academyReadProtocol';
import {createAcademyReadPlan} from './academyReadProtocol';
import {bindDayRecordDomRow,type DayRecordColumnGroup,type DayRecordHandler,type DayRecordEventAttribute,type DayRecordSourceSignature} from './dayRecordDomBinding';
import { verifyDayRecordHeaderRows, type DayRecordHeaderCell } from './dayRecordColumnContract';
/** Trusted collector input, not a caller flag or proof created by this reader.
 * Exact reviewed header rows and column handlers are required. Unreviewed spans fail closed.
 */
export interface DayRecordColumnContract {
  contractRef:string;
  headerCells:readonly string[];
  headerRows?:readonly (readonly DayRecordHeaderCell[])[];
  dataRowsMayRemainInThead?:true;
  columnGroups:readonly DayRecordColumnGroup[];
  handlersByColumn:readonly (readonly DayRecordHandler[])[];
}
export interface DayRecordSourceRow {studentName:string;date:string;groupId:string;teacherKey:string;studentKey:string;courseKey:string;recordKey:string;membershipKey:string;fields:Record<string,string>}
export async function readDayRecordSource(request:DayRecordReadRequest,environment:AcademyReadEnvironment):Promise<DayRecordSourceRow[]> {
  if(environment.origin!=='https://dc.gang-a.kr'||environment.authenticatedTeacherVisible!==true)throw new Error('authentication_required');
  const plan=createAcademyReadPlan(request);if(plan.family!=='day_record')throw new Error('invalid_day_record_scope');request=plan.request;
  if(typeof environment.principalKey!=='string'||!/^[1-9][0-9]{0,15}$/.test(environment.principalKey)
    ||BigInt(environment.principalKey)>BigInt(Number.MAX_SAFE_INTEGER))throw new Error('principal_binding_required');
  const parser=environment.domParser??(typeof DOMParser==='undefined'?undefined:new DOMParser());
  if(!parser)throw new Error('native_browser_dom_required');
  const columns=environment.dayRecordColumnContract;
  if(!columns)throw new Error('day_record_column_contract_required');
  if(typeof columns.contractRef!=='string'||!columns.contractRef.trim()||!Array.isArray(columns.headerCells)
    ||columns.headerCells.length<1||columns.headerCells.length>64||columns.headerCells.some(x=>typeof x!=='string'||!x.trim())
    ||!Array.isArray(columns.columnGroups)||columns.columnGroups.length!==columns.headerCells.length
    ||columns.columnGroups.some(x=>!['identity','current_progress','previous_progress','unknown'].includes(x))
    ||!Array.isArray(columns.handlersByColumn)||columns.handlersByColumn.length!==columns.headerCells.length
    ||columns.handlersByColumn.some(x=>!Array.isArray(x)||x.some(h=>typeof h!=='string')))throw new Error('day_record_column_contract_rejected');
  const output:DayRecordSourceRow[]=[];
  const seen=new Set<string>();
  const responseText=async(response:Response)=>{
    const text=await response.text();
    if(text.length>2000000||/webUserPass|세션이 만료|<input\b[^>]*\btype\s*=\s*["']password["']/i.test(text))throw new Error('day_record_authentication_or_size_rejected');
    return text;
  };
  for(const group of request.groupIds) {
    const response=await environment.fetcher('/servlet/controller.cct.tutor.DayRecordServlet',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
      headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'},body:new URLSearchParams({p_process:'Main',std_ymd:request.date.replaceAll('-',''),grp_seq:group}).toString(),signal:AbortSignal.timeout(20000)});
    if(!response.ok||response.redirected)throw new Error('day_record_transport_failed');
    const html=await responseText(response);
    const doc=parser.parseFromString(html,'text/html');
    if(doc.querySelector<HTMLInputElement>('[name=std_date]')?.value!==request.date
      ||doc.querySelector<HTMLSelectElement>('[name=grp_seq]')?.value!==group
      ||doc.querySelector<HTMLInputElement>('[name=teacher_pri_no]')?.value!==environment.principalKey)throw new Error('day_record_scope_conflict');
    const signatures:DayRecordSourceSignature[]=[];
    for(const script of doc.querySelectorAll('script'))for(const m of (script.textContent??'').matchAll(/function\s+(onAttn|onFoPrg|onFoHw|onFoMm|onFoStuMemo|onOpenDaysMain|onDailyReport|setDailyTest|openHomeWorkRate)\s*\(([^)]*)\)/g))
      signatures.push({handler:m[1] as DayRecordSourceSignature['handler'],parameterNames:m[2]!.split(',').map(x=>x.trim())});
    const links=[...doc.querySelectorAll('[onclick]')].filter(e=>(e.getAttribute('onclick')??'').includes('onOpenDaysMain'));
    for(const name of request.studentNames)for(const link of links.filter(e=>e.textContent?.trim()===name)) {
      let row=link.closest('tr');
      while(row){const controls=[...row.querySelectorAll('[onchange],[onfocusout],[onclick]')];
        if(['onAttn','onFoPrg','onFoHw','onFoMm'].every(h=>controls.filter(e=>['onchange','onfocusout','onclick'].some(k=>(e.getAttribute(k)??'').includes(h+'('))).length===1))break;
        row=row.parentElement?.closest('tr')??null;}
      if(!row)throw new Error('requested_row_structure_unresolved');
      const table=row.closest('table'),headers=table?.tHead?.rows;
      const headerCount=columns.headerRows?.length??1;
      const headerList=headers?[...headers]:[];
      if(columns.dataRowsMayRemainInThead&&headerList.slice(headerCount).some(extra=>extra.cells.length!==columns.headerCells.length
        ||[...extra.cells].some(cell=>cell.tagName!=='TD'||cell.colSpan!==1||cell.rowSpan!==1)))throw new Error('day_record_column_contract_rejected');
      const selectedHeaders=columns.dataRowsMayRemainInThead?headerList.slice(0,headerCount):headerList;
      const observedHeaders=selectedHeaders.map(header=>[...header.cells].map(cell=>({text:cell.textContent?.trim()??'',colSpan:cell.colSpan,rowSpan:cell.rowSpan})));
      if(!verifyDayRecordHeaderRows(observedHeaders,columns)||row.cells.length!==columns.headerCells.length
        ||[...row.cells].some(cell=>cell.colSpan!==1||cell.rowSpan!==1))throw new Error('day_record_column_contract_rejected');
      const attributes:DayRecordEventAttribute[]=[];const fields:Record<string,string>={};
      for(const element of row.querySelectorAll<HTMLElement>('[onchange],[onfocusout],[onclick]'))for(const event of ['onchange','onfocusout','onclick'] as const){
        const source=element.getAttribute(event);if(!source)continue;
        const match=/(onAttn|onFoPrg|onFoHw|onFoMm|onFoStuMemo|onOpenDaysMain|onDailyReport|setDailyTest|openHomeWorkRate)\s*\(/.exec(source);if(!match)continue;
        const handler=match[1] as DayRecordHandler;
        // The deployed view nests report/homework-rate controls in inner tables.
        // Bind to the qualified outer student-row cell, never the nearest inner td.
        const index=[...row.cells].findIndex(candidate=>candidate.contains(element));
        if(index<0||!columns.handlersByColumn[index]!.includes(handler))throw new Error('requested_row_binding_unresolved');
        const columnGroup=columns.columnGroups[index]!;
        attributes.push({event,source,columnGroup});
        const field={onFoPrg:'progress',onFoHw:'homework',onFoMm:'lessonMemo',onFoStuMemo:'persistentMemo',onAttn:'attendance'}[handler as 'onFoPrg'];
        if(field){
          if(!['INPUT','SELECT','TEXTAREA'].includes(element.tagName)||typeof (element as HTMLInputElement).value!=='string')throw new Error('day_record_field_contract_rejected');
          fields[field]=(element as HTMLInputElement).value;
        }
      }
      const binding=bindDayRecordDomRow({attributes,sourceSignatures:signatures});
      if(binding.status!=='resolved')throw new Error('requested_row_binding_unresolved');
      const target=binding.identity;
      const query=new URLSearchParams({reqCmd:'SelSglRecord',course_seq:target.course_seq,stu_pri_no:target.stu_pri_no,record_seq:target.record_seq,
        sel_grp_seq:group,tut_pri_no:environment.principalKey,cm_seq:target.cm_seq});
      const selected=await environment.fetcher('/servlet/controller.cct.tutor.CourseScheduleServlet?'+query,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000)});
      if(!selected.ok||selected.redirected)throw new Error('independent_occurrence_transport_failed');
      const xml=parser.parseFromString(await responseText(selected),'text/xml');
      const records=xml.querySelectorAll('record');
      if(xml.querySelector('parsererror')||records.length!==1)throw new Error('independent_occurrence_contract_rejected');
      const values=records[0]?.textContent?.split('!');
      if(!values||values[1]!==request.date||values[2]!==target.course_seq||values[4]!==name||values[9]!==group
        ||values[10]!==target.record_seq||values[11]!==target.stu_pri_no||values[12]!==target.cm_seq)throw new Error('independent_occurrence_conflict');
      const identity=JSON.stringify([request.date,target.stu_pri_no,target.record_seq,target.cm_seq]);
      if(seen.has(identity)||output.some(x=>x.studentName===name))throw new Error('ambiguous_day_record_identity');seen.add(identity);
      output.push({studentName:name,date:request.date,groupId:group,teacherKey:environment.principalKey,studentKey:target.stu_pri_no,
        courseKey:target.course_seq,recordKey:target.record_seq,membershipKey:target.cm_seq,fields});
    }
  }
  return output.sort((a,b)=>a.studentName<b.studentName?-1:a.studentName>b.studentName?1:0);
}

// ---- U3b: handler-climbing history parser (F03) -----------------------------------------------------------------------
// The live DayRecord page nests report, daily-test and homework-rate controls in inner tables of the student's outer row.
// A parser that scans `tr` for `textarea[name^=prg]` finds nothing there. This parser starts from the inline handlers
// (`onAttn`, `onFoPrg`, `onFoHw`, `onFoMm`, `setDailyTest`, `openHomeWorkRate`) and ties each control to the row key
// `(record_seq, cm_seq)` the handler itself carries, whatever table depth the control sits at.

export const DAY_RECORD_HISTORY_FIELDS = ['attendance', 'progress', 'homework', 'lessonMemo', 'dailyTestAssessment', 'previousHomeworkAssessment'] as const;
export type DayRecordHistoryField = typeof DAY_RECORD_HISTORY_FIELDS[number];
const HISTORY_HANDLER_FIELD: Readonly<Record<string, DayRecordHistoryField>> = {
  onAttn: 'attendance', onFoPrg: 'progress', onFoHw: 'homework', onFoMm: 'lessonMemo',
  setDailyTest: 'dailyTestAssessment', openHomeWorkRate: 'previousHomeworkAssessment',
};
const KEY_RE = /^[1-9][0-9]{0,15}$/;
const HISTORY_CALL = /\b(onAttn|onFoPrg|onFoHw|onFoMm|setDailyTest|openHomeWorkRate)\s*\(([^()]*)\)/g;
const REPORT_CALL = /\bonDailyReport\s*\(([^()]*)\)/g;
const MAX_HISTORY_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_HISTORY_CONTROLS = 5000;

export interface DayRecordHistoryFieldValue {field: DayRecordHistoryField; present: boolean; value: string | null; label?: string | null}
export interface DayRecordHistoryRow {
  studentKey: string | null; studentName?: string | null; courseKey: string | null; recordKey: string; membershipKey: string;
  fields: DayRecordHistoryFieldValue[];
  /** The StudyReport key of the row's `onDailyReport(report_seq, stu_pri_no, record_seq, cm_seq)` control (not a send receipt):
   * set when `reportState` is 'created'; `null` while the report is not created (`report_seq` 0) or the control disagrees
   * with the row ('drift'); absent, with `reportState`, when the row has no report control. */
  reportSeq?: string | null;
  reportState?: 'created' | 'not_created' | 'drift';
}
export interface DayRecordHistoryPage {
  teacherKey: string | null; date: string | null; rows: DayRecordHistoryRow[]; forbiddenMarker: boolean;
}
export class DayRecordHistoryDrift extends Error {
  constructor(readonly code: 'source_drift' | 'source_rejected' | 'authentication_required') { super(code); this.name = 'DayRecordHistoryDrift'; }
}

const textOf = (value: string | null | undefined) => (value ?? '').replace(/\s+/g, ' ').trim();
function controlText(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (tag === 'select') {
    const selected = el.querySelector('option[selected]') ?? [...el.querySelectorAll('option')].find(o => (o as HTMLOptionElement).selected) ?? null;
    const value = (el as HTMLSelectElement).value;
    return textOf(selected?.getAttribute('value') ?? (value || selected?.textContent) ?? '');
  }
  if (tag === 'textarea') return ((el as HTMLTextAreaElement).value ?? el.textContent ?? '').replace(/\r/g, '').trim();
  if (tag === 'input') return ((el as HTMLInputElement).value ?? el.getAttribute('value') ?? '').replace(/\r/g, '').trim();
  return textOf(el.textContent);
}
/** The assessment shown by a daily-test or homework-rate button: its own value or text, else the text of its own inner cell
 * and any hidden `daily_test*` / `*homework_rate*` input of that cell. */
function assessmentText(el: Element): string {
  const own = controlText(el);
  if (own) return own;
  const cell = el.closest('td');
  const hidden = cell ? [...cell.querySelectorAll('input[type="hidden"],select')].find(n => /daily_?test|homework_?rate/i.test(n.getAttribute('name') ?? n.getAttribute('id') ?? '')) : undefined;
  const hiddenValue = hidden ? controlText(hidden) : '';
  if (hiddenValue) return hiddenValue;
  const clone = cell?.cloneNode(true) as Element | undefined;
  clone?.querySelectorAll('script,style,input,select,textarea,button').forEach(n => n.remove());
  return textOf(clone?.textContent);
}

/** Every DayRecord row of the page, keyed by the `(record_seq, cm_seq)` of its handlers. */
export function parseDayRecordHistoryPage(html: string, parse: (html: string, mime: DOMParserSupportedType) => Document): DayRecordHistoryPage {
  if (Buffer.byteLength(html, 'utf8') > MAX_HISTORY_PAGE_BYTES) throw new DayRecordHistoryDrift('source_rejected');
  if (/normal_session_error\.jsp|popup_session_error\.jsp|webUserPass|세션이 만료|<input\b[^>]*type\s*=\s*["']?password/i.test(html) || (html.length <= 512 && /<form\b[^>]*\baction\s*=\s*['"]?\/error\/error\.jsp\b/i.test(html))) throw new DayRecordHistoryDrift('authentication_required');
  const doc = parse(html, 'text/html');
  const value = (selector: string) => doc.querySelector<HTMLInputElement>(selector)?.value ?? null;
  const rows = new Map<string, DayRecordHistoryRow>();
  const rowFor = (record: string, membership: string) => {
    const key = record + ':' + membership;
    let row = rows.get(key);
    if (!row) {
      row = {studentKey: null, courseKey: null, recordKey: record, membershipKey: membership,
        fields: DAY_RECORD_HISTORY_FIELDS.map(field => ({field, present: false, value: null}))};
      rows.set(key, row);
    }
    return row;
  };
  const controls = [...doc.querySelectorAll('[onchange],[onfocusout],[onclick]')];
  if (controls.length > MAX_HISTORY_CONTROLS) throw new DayRecordHistoryDrift('source_rejected');
  // onDailyReport(report_seq, stu_pri_no, record_seq, cm_seq): the row's StudyReport key. It is optional data: a control that does
  // not parse is ignored and one that disagrees with its row marks only that row's report 'drift', never the whole page.
  const reportCalls: Array<{report: string; student: string; record: string; membership: string}> = [];
  for (const el of controls) {
    for (const attribute of ['onchange', 'onfocusout', 'onclick']) {
      const source = el.getAttribute(attribute);
      if (!source) continue;
      for (const call of source.matchAll(REPORT_CALL)) {
        const args = call[1]!.split(',').map(a => a.trim().replace(/^['"]|['"]$/g, ''));
        if (args.length !== 4) continue;
        const [report, student, record, membership] = args as [string, string, string, string];
        if ((report !== '0' && !KEY_RE.test(report)) || !KEY_RE.test(student) || !KEY_RE.test(record) || !KEY_RE.test(membership)) continue;
        reportCalls.push({report, student, record, membership});
      }
      for (const call of source.matchAll(HISTORY_CALL)) {
        const handler = call[1]!, field = HISTORY_HANDLER_FIELD[handler]!;
        const args = call[2]!.split(',').map(a => a.trim().replace(/^['"]|['"]$/g, ''));
        const nested = handler === 'setDailyTest' || handler === 'openHomeWorkRate';
        // onAttn/onFoPrg/onFoHw/onFoMm(i, course_seq, stu_pri_no, record_seq, cm_seq); setDailyTest/openHomeWorkRate(record_seq, cm_seq, count).
        if (args.length !== (nested ? 3 : 5)) throw new DayRecordHistoryDrift('source_drift');
        const [record, membership] = nested ? [args[0]!, args[1]!] : [args[3]!, args[4]!];
        if (!KEY_RE.test(record) || !KEY_RE.test(membership)) throw new DayRecordHistoryDrift('source_drift');
        let row: DayRecordHistoryRow;
        if (handler === 'openHomeWorkRate') {
          let bound: DayRecordHistoryRow | null = null;
          for (let tr = el.closest('tr'); tr; tr = tr.parentElement?.closest('tr') ?? null) {
            const fiveArgKeys = new Set<string>();
            for (const node of tr.querySelectorAll('[onchange],[onfocusout],[onclick]')) {
              for (const attr of ['onchange', 'onfocusout', 'onclick']) {
                const src = node.getAttribute(attr);
                if (!src) continue;
                for (const m of src.matchAll(HISTORY_CALL)) {
                  const h = m[1]!;
                  if (h === 'setDailyTest' || h === 'openHomeWorkRate') continue;
                  const a = m[2]!.split(',').map(x => x.trim().replace(/^['"]|['"]$/g, ''));
                  if (a.length === 5 && KEY_RE.test(a[3]!) && KEY_RE.test(a[4]!)) fiveArgKeys.add(a[3]! + ':' + a[4]!);
                }
              }
            }
            if (fiveArgKeys.size === 1) {
              const [r, m] = [...fiveArgKeys][0]!.split(':') as [string, string];
              bound = rowFor(r, m);
              break;
            }
            if (fiveArgKeys.size > 1) break;
          }
          row = bound ?? rowFor(record, membership);
        } else {
          row = rowFor(record, membership);
        }
        if (!nested) {
          if (!KEY_RE.test(args[2]!) || !KEY_RE.test(args[1]!)) throw new DayRecordHistoryDrift('source_drift');
          if (row.studentKey !== null && row.studentKey !== args[2]) throw new DayRecordHistoryDrift('source_drift');
          row.studentKey = args[2]!; row.courseKey = args[1]!;
          if (!row.studentName) {
            const outerTr = el.closest('tr');
            if (outerTr) {
              for (const n of outerTr.querySelectorAll('[onclick]')) {
                const m = (n.getAttribute('onclick') ?? '').match(/\bonOpenDaysMain\s*\(\s*['"]?([1-9][0-9]{0,15})['"]?\s*\)/);
                if (m && m[1] === args[2]) {
                  const name = textOf(n.textContent);
                  if (name) { row.studentName = name; break; }
                }
              }
            }
          }
        }
        const slot = row.fields.find(f => f.field === field)!;
        if (slot.present) continue;
        slot.present = true;
        slot.value = nested ? assessmentText(el) : controlText(el);
        if (handler === 'onAttn' && el.tagName === 'SELECT') {
          const options = [...el.querySelectorAll('option')];
          const picked = options.find(o => o.hasAttribute('selected')) ?? options.find(o => (o as HTMLOptionElement).selected);
          slot.label = textOf(picked?.textContent) || null;
        }
      }
    }
  }
  // A report control binds to the row of its (record_seq, cm_seq) only when that row's own handlers name the same student;
  // a report-only key (no row) is ignored.
  for (const call of reportCalls) {
    const row = rows.get(call.record + ':' + call.membership);
    if (!row) continue;
    const seq = call.report === '0' ? null : call.report;
    if (row.studentKey !== call.student || (row.reportState !== undefined && (row.reportState === 'drift' || row.reportSeq !== seq))) {
      row.reportState = 'drift';
      row.reportSeq = null;
      continue;
    }
    row.reportSeq = seq;
    row.reportState = seq === null ? 'not_created' : 'created';
  }
  const text = doc.body?.textContent ?? '';
  return {
    teacherKey: value('input[name="teacher_pri_no"]') ?? value('form[name="userForm"] input[name="pri_no"]'),
    date: value('input[name="std_date"]'),
    rows: [...rows.values()],
    forbiddenMarker: /권한이 없|접근이 제한|unauthorized|forbidden/i.test(text),
  };
}

/** The request body of the read-only `DayRecordServlet` `Main` page for one date (all groups) and, optionally, another teacher's key. */
export function dayRecordMainBody(date: string, teacherKey?: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (teacherKey !== undefined && !KEY_RE.test(teacherKey))) throw Error('tool_input_invalid');
  const form = new URLSearchParams({p_process: 'Main', std_ymd: date.replaceAll('-', ''), grp_seq: '0'});
  if (teacherKey !== undefined) form.set('teacher_pri_no', teacherKey);
  return form.toString();
}
