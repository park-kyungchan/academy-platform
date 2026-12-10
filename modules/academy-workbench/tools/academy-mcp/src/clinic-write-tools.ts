import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {z} from 'zod';
import type {McpServer} from '@modelcontextprotocol/server';
import {publicReadFailure,readFailureResult} from './read-failure.ts';
import {pcDiagnosticOf} from './pc-executor.ts';
import {pcInputLimitFailure} from './official-report-pdf.ts';
import {PUBLIC_PROJECTION_MAX_BYTES,STAGE1_ENVELOPE_MAX_BYTES,publicProjectionBytes,stage1EnvelopeBytes,toolResult} from './tool-result.ts';
import {academyRoutingDescription} from './routing-context.ts';
import {saveClinicReprint} from './clinic-reprint-cache.ts';
import {isStaleSessionText} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient';
import {
  GatedWriteLedger,GatedWriteRefusal,REVIEW_TOKEN_TTL_MS,changeSha256Of,openAttempts,reviewTokenOf,sha256Hex,stepsOf,verifyReviewToken,
  type AttemptRecord,type LedgerRecord,type LedgerLock,
} from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger';
import {
  CLINIC_MODES,CLINIC_TOOL_FAMILY,CLINIC_WIRE,BOOK_INCORRECT_PAGE,CLINIC_PAGE,clinicReadbackFields,expectedWireHash,parseClinicReadback,clinicSourceScoring,parseWriteResponse,
  parseWrongNoteResult,parseWrongNoteSources,qualifyClinicChange,qualifyClinicRequest,scopeKeyOf,wireSha256OfPage,wrongNoteFields,writeFields,
  type ClinicChange,type ClinicKind,type ExpectedWireHashes,type WireFields,type WrongNoteSource,
} from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite';

const WIRE_FETCH_ERROR_MESSAGES=new Set([
  'academy_transport_failed',
  'source_http_failed',
  'authentication_required',
  'clinic_source_port_unavailable',
]);
const WIRE_FETCH_ERROR_NAMES=new Set([
  'AcademyHttpFailure',
  'StaleSessionError',
  'TimeoutError',
  'AbortError',
]);
const WIRE_FETCH_NET_CODES=new Set([
  'ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','EPIPE','EHOSTUNREACH','ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET',
]);
function isWirePageFetchFailure(error:unknown):boolean{
  if(!(error instanceof Error))return false;
  if(WIRE_FETCH_ERROR_NAMES.has(error.name)||WIRE_FETCH_ERROR_NAMES.has(error.constructor?.name??''))return true;
  if(WIRE_FETCH_ERROR_MESSAGES.has(error.message))return true;
  const code=(error as NodeJS.ErrnoException).code;
  return typeof code==='string'&&WIRE_FETCH_NET_CODES.has(code);
}

/** The raw answer of the write as the port received it: the Content-Type header, the body bytes and their SHA-256. */
export interface ClinicRawAnswer {contentType:string;raw:Uint8Array;sha256:string}
/**
 * `academy_clinic_paper_review` and `academy_clinic_paper_save` (specs/academy-mcp/gated-writes.md): the wrong-note paper of a
 * book and the similar or advance clinic paper of one attempt, made in two phases. Wire drift follows "observe when observable,
 * refuse only on observed drift": both phases try the live UI-page GET once (with stale-session recovery on review); if the page
 * answers with a drifted or missing handler, the call refuses `wire_hash_mismatch` (0 writes); if the UI-page GET itself fails
 * (HTTP error, empty, timeout, or stale session after one re-login), the call proceeds on the pinned wire hash with direct-API
 * `TestpageSelectExServlet` pre-write and post-write readbacks and records `wireObserved: false` in the answer and ledger.
 * Every refusal before the write sends 0 write requests (R15). With `printPdf: true` a saved call hands the `print_list` of its
 * own write answer to the paper printer (specs/academy-mcp/pc-paper-executor.md), after the attempt is recorded persisted and
 * outside the serialized section and the ledger lock; when `printPdf: true` was requested and not yet rendered (e.g. PC failure
 * or pending Stage 2 render, unlinked immediately upon Stage 2 render success), `print_list` is cached privately by `attemptId`
 * (24h TTL, `0700`/`0600`, pruned on save/load/startup, never in ledger or receipts) so `academy_paper_print_pdf_get(attemptId)`
 * can reprint read-only; when `printPdf` is omitted/false or direct render succeeds, nothing is cached on disk. A write answer
 * that `parseWriteResponse` cannot read is kept, raw, as one private evidence file (`keepClinicWriteEvidence`).
 */
export interface ClinicPaperBackend {
  /** Best-effort live UI-page reader for observe-when-observable wire drift detection (never blocks direct API if GET fails). */
  readClinicWirePage?(path:typeof BOOK_INCORRECT_PAGE|typeof CLINIC_PAGE):Promise<string>;
  /** `onRawAnswer`, when given, receives the raw answer besides the text answered; only the save's one write passes it. */
  postTestpageSelectEx(fields:WireFields,onRawAnswer?:(value:ClinicRawAnswer)=>void|Promise<void>):Promise<string>;
}
export interface ClinicPaperOptions {
  now?:()=>number;newId?:()=>string;
  /** Test seam: replaces the pinned production wire hashes so synthetic pages can exercise every path. */
  expectedWireHashes?:ExpectedWireHashes;
  pidAlive?:(pid:number)=>boolean;
  /** The paper printer of `printPdf` (src/paper-print-pdf.ts printClinicList); absent: the PDF part answers pc_executor_not_configured. */
  printer?:ClinicPaperPrinter|null;
  /**
   * The directory of the private evidence of unparsed write answers (production: `<owner artifacts>/clinic-write/http-ack`, made 0700;
   * tests: a mkdtemp directory of mode 0700). None: no file is written and an unparsed answer answers `evidence: 'unavailable'`.
   */
  evidenceRoot?:string|null;
  /**
   * Owner-private TTL-bounded directory (`0700`/`0600`) caching `print_list` by `attemptId` for read-only reprint via
   * `academy_paper_print_pdf_get` (production: `<owner artifacts>/clinic-write/reprint`). None: no reprint cache written.
   */
  reprintRoot?:string|null;
}

const EVIDENCE_NAME=/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/**
 * Keeps the raw answer of a clinic write that `parseWriteResponse` could not read as `<root>/<attemptId>.json`, holding
 * `{attemptId, scopeKey, contentType, sha256, rawBodyBase64}`: the root is made 0700 when absent and must be a directory of the
 * server's uid, mode 0700, not a symlink, equal to its realpath; the file is created exclusively with mode 0600 (no symlink followed),
 * written whole and synced, then the directory is synced. Throws `clinic_evidence_unavailable` when any of that cannot hold.
 */
export function keepClinicWriteEvidence(root:string,value:{attemptId:string;scopeKey:string;contentType:string;sha256:string;raw:Uint8Array}):void{
  const fail=():never=>{throw Error('clinic_evidence_unavailable');};
  if(!root||!isAbsolute(root)||resolve(root)!==root||root.includes('\0')||!EVIDENCE_NAME.test(value.attemptId))fail();
  mkdirSync(root,{recursive:true,mode:0o700});
  const st=lstatSync(root);
  if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o777)!==0o700||st.uid!==process.getuid?.()||realpathSync(root)!==root)fail();
  const path=resolve(root,value.attemptId+'.json');
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{
    const file=fstatSync(fd);
    if(!file.isFile()||file.nlink!==1||(file.mode&0o077)!==0||file.uid!==process.getuid?.())fail();
    writeFileSync(fd,JSON.stringify({attemptId:value.attemptId,scopeKey:value.scopeKey,contentType:value.contentType,sha256:value.sha256,
      rawBodyBase64:Buffer.from(value.raw).toString('base64')})+'\n');
    fsyncSync(fd);
  }catch(error){closeSync(fd);try{unlinkSync(path);}catch{/* nothing more can be done */}throw error;}
  closeSync(fd);
  const directory=openSync(root,constants.O_RDONLY);
  try{fsyncSync(directory);}finally{closeSync(directory);}
}
export interface ClinicPaperPrinter {printClinicList(printList:readonly unknown[],keyNo:string,reprintAttemptId?:string):Promise<{status:string;pdfs?:unknown[]}&Record<string,unknown>>}

const optional=z.unknown().optional();
/** The review input. Target keys are checked by the service (a missing or non-numeric key is `public_scope_forbidden`, R7), and unknown members are kept so that a public-scope flag is refused by name. */
export const clinicPaperReviewSchema=z.looseObject({
  kind:z.enum(['book_incorrect','clinic']).optional(),studentKey:optional,studentName:optional,courseKey:optional,bookNo:optional,testingNo:optional,sourceTestingNo:optional,testingNos:optional,
  clinicMode:z.enum(CLINIC_MODES).optional(),createSimilar:z.boolean().optional(),similarCount:z.number().optional(),
  createAdvance:z.boolean().optional(),advanceCount:z.number().optional(),patList:z.array(z.unknown()).optional(),
});
/** The save input: exactly the token, the approval, the reviewed change and optionally `printPdf`. Their values are checked by the service, in the order of R3 to R7. */
export const clinicPaperSaveSchema=z.object({reviewToken:z.string().max(200).optional(),userApproved:z.unknown().optional(),change:z.unknown().optional(),printPdf:z.boolean().optional()}).strict();

const CLEAN={parentSends:0,automaticRetryAllowed:false as const};
interface PrintCarry {printList?:readonly unknown[];keyNo?:string;attemptId?:string;kind?:ClinicKind;studentKey?:string;scopeKey?:string}
const refused=(error:unknown,extra:Record<string,unknown>={})=>{
  const failure=publicReadFailure(error,'clinic_source_failed');
  return {status:'refused' as const,code:failure.code,reasonCode:failure.code,failure,academyWrites:0,...CLEAN,...extra};
};

/** The mode of a review from its members, no `kind` selector: `sourceTestingNo` (the clinic's source attempt) is a clinic, `courseKey`+`bookNo` a wrong-note of that book. An explicit `kind` of an older caller is kept. */
export function inferClinicKind(raw:unknown):unknown{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return raw;
  const {sourceTestingNo,studentName:_name,...rest}=raw as Record<string,unknown>;
  const hasSource=rest.testingNo!==undefined||sourceTestingNo!==undefined;
  const kind=rest.kind??(sourceTestingNo!==undefined?'clinic':rest.courseKey!==undefined&&rest.bookNo!==undefined?'book_incorrect':hasSource?'clinic':undefined);
  return {...rest,...(kind!==undefined?{kind}:{}),...(sourceTestingNo!==undefined&&rest.testingNo===undefined?{testingNo:sourceTestingNo}:{})};
}

export function clinicPdfNextStep(paperKeys:readonly string[],attemptId?:string):string{
  if(paperKeys.length){
    return 'The save stands. Print again with academy_paper_print_pdf_get, source paper and each paperKey (as paperNo) of this answer, when the LMS lists that paper'
      +(attemptId?`, or with attemptId ${attemptId} (read-only, valid 24h)`:'')
      +'; never call the save again.';
  }
  if(attemptId){
    return `The save stands. Print again with academy_paper_print_pdf_get using attemptId ${attemptId} (read-only, valid 24h, 0 LMS writes); never call the save again.`;
  }
  return 'The save stands; this PDF part cannot be repeated (the answer names no paperKey). Never call the save again.';
}

function compactClinicAnswer(answer:Record<string,unknown>,extra:Record<string,unknown>={}){
  if(publicProjectionBytes({...answer,...extra})<=PUBLIC_PROJECTION_MAX_BYTES)return answer;
  const {printListKeys:_k,...minimal}=answer;
  return minimal;
}

export class ClinicPaperService {
  #tail:Promise<unknown>=Promise.resolve();
  readonly ledger:GatedWriteLedger;
  constructor(readonly backend:ClinicPaperBackend|null,ledgerPath:string|null,private readonly options:ClinicPaperOptions={}){
    this.ledger=new GatedWriteLedger(ledgerPath,options.pidAlive);
  }
  readonly #now=()=>(this.options.now??Date.now)();
  readonly #id=()=>(this.options.newId??randomUUID)();
  /** One LMS session and one ledger lock serve one call at a time in this process. */
  #serial<T>(run:()=>Promise<T>):Promise<T>{const next=this.#tail.then(run,run);this.#tail=next.catch(()=>undefined);return next;}

  review(raw:unknown){return this.#serial(()=>this.#review(inferClinicKind(raw)));}
  async save(raw:unknown){
    const carry:PrintCarry={};
    const answer=await this.#serial(()=>this.#save(raw,carry));
    if(!(raw!==null&&typeof raw==='object'&&(raw as {printPdf?:unknown}).printPdf===true))return answer;
    // An unverified or refused save does not print. The PDF part runs here, after the persisted ledger record and outside the
    // serialized section and the ledger lock, in its own try/catch: a PC error only adds a pdf member to the saved answer.
    const status=(answer as {status:string}).status;
    if(status!=='saved'&&status!=='persisted')return answer;
    const cacheForReprint=():string|undefined=>{
      if(status!=='saved'||!this.options.reprintRoot||!carry.printList||!carry.attemptId||!carry.kind||!carry.studentKey||!carry.scopeKey||!carry.keyNo)return undefined;
      try{
        saveClinicReprint(this.options.reprintRoot,{
          attemptId:carry.attemptId,kind:carry.kind,studentKey:carry.studentKey,scopeKey:carry.scopeKey,keyNo:carry.keyNo,printList:carry.printList,
        },this.#now());
        return carry.attemptId;
      }catch{return undefined;}
    };
    let pdf:Record<string,unknown>;
    let reprintAttemptId:string|undefined;
    try{
      if(status!=='saved'||!carry.printList)pdf={status:'unavailable',reasonCode:'clinic_print_list_unavailable',pdfs:[]};
      else if(!this.options.printer)pdf={status:'unavailable',reasonCode:'pc_executor_not_configured',pdfs:[]};
      else pdf=await this.options.printer.printClinicList(carry.printList,carry.keyNo!,carry.attemptId);
      // Cache privately ONLY when PDF was requested and not yet rendered (direct failure, over-cap, or deferred Stage 2 which unlinks on render success).
      if(pdf.status!=='rendered')reprintAttemptId=cacheForReprint();
    }catch(error){
      pdf={status:'unavailable',...readFailureResult(error,'paper_print_unqualified_no_automatic_retry'),...pcDiagnosticOf(error),pdfs:[]};
      reprintAttemptId=cacheForReprint();
    }
    finally{delete carry.printList;}
    const paperKeys=Array.isArray((answer as {paperKeys?:unknown}).paperKeys)?(answer as {paperKeys:string[]}).paperKeys:[];
    const withReprint=reprintAttemptId?{...(answer as Record<string,unknown>),reprintCached:true}:(answer as Record<string,unknown>);
    if(status==='saved'&&pdf.status==='pending_pc_render'&&pdf._pcRenderJob&&typeof pdf._pcRenderJob==='object'){
      const rawJob=pdf._pcRenderJob as {operation:string;payload?:Record<string,unknown>};
      const _pcRenderJob=reprintAttemptId&&rawJob.payload?{...rawJob,payload:{...rawJob.payload,reprintAttemptId}}:rawJob;
      const compacted=compactClinicAnswer(withReprint);
      const withJob={...compacted,_pcRenderJob};
      if(stage1EnvelopeBytes(withJob)<=STAGE1_ENVELOPE_MAX_BYTES)return withJob;
      const overPdf={status:'unavailable' as const,...pcInputLimitFailure('8 MiB','paper_print_unqualified_no_automatic_retry'),pdfs:[],nextStep:clinicPdfNextStep(paperKeys,reprintAttemptId)};
      return {...compactClinicAnswer(withReprint,{pdf:overPdf}),pdf:overPdf};
    }
    if(pdf.status!=='rendered')pdf={...pdf,nextStep:clinicPdfNextStep(paperKeys,reprintAttemptId)};
    return {...compactClinicAnswer(withReprint,{pdf}),pdf};
  }

  /**
   * Observe-when-observable wire drift check (R1, R6): tries the live UI-page GET once.
   * - Hashes the served page FIRST: if the handler hash matches the pin -> `wireObserved: true`.
   * - If the served page has a drifted handler, is missing the handler (except a <=512 B stale-session snippet), or exceeded `MAX_LMS_PAGE_BYTES` (`source_rejected`) / threw an unexpected error -> refuse `wire_hash_mismatch` (0 writes).
   * - Falls back to `wireObserved: false` ONLY on fetch/transport/HTTP/timeout/stale-session failures (`isWirePageFetchFailure`), empty body, or a <=512 B stale-session snippet with no handler.
   */
  async #observeWire(kind:ClinicKind):Promise<{wireSha256:string;wireObserved:boolean}>{
    const pinned=expectedWireHash(kind,this.options.expectedWireHashes);
    if(!this.backend?.readClinicWirePage)return {wireSha256:pinned,wireObserved:false};
    let page:string;
    try{page=await this.backend.readClinicWirePage(CLINIC_WIRE[kind].page);}
    catch(error){
      if(isWirePageFetchFailure(error))return {wireSha256:pinned,wireObserved:false};
      throw new GatedWriteRefusal('wire_hash_mismatch');
    }
    if(page.trim().length===0)return {wireSha256:pinned,wireObserved:false};
    const observed=wireSha256OfPage(kind,page);
    if(observed===pinned)return {wireSha256:pinned,wireObserved:true};
    if(observed===null&&page.length<=512&&isStaleSessionText(page))return {wireSha256:pinned,wireObserved:false};
    throw new GatedWriteRefusal('wire_hash_mismatch');
  }
  /** A read-only readback of the scope (0 write requests): the wrong-note list of a book, or the score view of a clinic's attempt. */
  async #readScope(change:{kind:'book_incorrect';studentKey:string;courseKey:string;bookNo:string}|{kind:'clinic';studentKey:string;testingNo:string}):Promise<string[]>{
    if(change.kind==='book_incorrect')return parseWrongNoteResult(await this.backend!.postTestpageSelectEx(wrongNoteFields(change)),change);
    parseClinicReadback(await this.backend!.postTestpageSelectEx(clinicReadbackFields(change)),change.studentKey);
    return [];
  }
  /** Read-only pre-write check on `TestpageSelectExServlet` (R6, R8): verifies live scope and answer shape before `write_dispatched`. */
  async #preWriteRead(change:ClinicChange):Promise<void>{
    if(change.kind==='book_incorrect'){
      const found=await this.#readScope(change);
      if(!change.testingNos.every(n=>found.includes(n)))throw new GatedWriteRefusal('clinic_scope_unresolved');
      return;
    }
    const text=await this.backend!.postTestpageSelectEx(clinicReadbackFields({studentKey:change.studentKey,testingNo:change.testingNo}));
    parseClinicReadback(text,change.studentKey);
    const scoring=clinicSourceScoring(text,change.studentKey);
    if(scoring&&scoring.wrongCount===0&&scoring.unscoredCount===0&&scoring.correctCount>0)throw new GatedWriteRefusal('clinic_no_wrong_items');
  }

  /**
   * The review's read of a book's wrong-answer note: the testing numbers `parseWrongNoteResult` qualifies and the body they came from,
   * which gives the review sources (specs/academy-mcp/direct-key-lookup.md R15). The save's readback stays `#readScope`.
   */
  async #readBookNote(change:{studentKey:string;courseKey:string;bookNo:string}):Promise<{found:string[];text:string}>{
    const text=await this.backend!.postTestpageSelectEx(wrongNoteFields(change));
    return {found:parseWrongNoteResult(text,change),text};
  }
  async #readClinicScore(change:{studentKey:string;testingNo:string}):Promise<string>{
    const text=await this.backend!.postTestpageSelectEx(clinicReadbackFields(change));
    parseClinicReadback(text,change.studentKey);
    return text;
  }

  async #review(raw:unknown){
    try{
      const request=qualifyClinicRequest(raw);                       // R7: 0 HTTP requests
      if(!this.backend)return {status:'unavailable' as const,code:'clinic_source_port_unavailable',reasonCode:'clinic_source_port_unavailable',academyWrites:0,...CLEAN};
      this.ledger.assertAvailable();                                  // R10: before any HTTP request
      const runId=this.#id(),studentKey=request.studentKey,scopeKey=scopeKeyOf(request);
      const lock=this.ledger.acquireLock(runId,true,this.#now) as LedgerLock;
      try{
        const {wireSha256,wireObserved}=await this.#observeWire(request.kind); // R1: observe when observable; refuse only on observed drift
        let records=this.ledger.read(),scoped:string[]|null=null,noteText:string|null=null,clinicScoreText:string|null=null;
        const open=openAttempts(records,{tool:CLINIC_TOOL_FAMILY,studentKey,scopeKey});
        if(open.length){
          // R12: a read-only readback decides; a write_dispatched or response_unparsed attempt cannot be decided (the LMS lists no created clinic papers).
          let readable=true;
          try{
            if(request.kind==='book_incorrect')({found:scoped,text:noteText}=await this.#readBookNote(request));
            else clinicScoreText=await this.#readClinicScore({studentKey,testingNo:request.testingNo});
          }catch{readable=false;}
          const outcomes=open.map(a=>{
            const last=stepsOf(records,a.attemptId).at(-1)!;
            if(readable&&last.step==='before_write')return {attempt:last,state:'absent' as const};
            if(readable&&last.step==='response_received'&&last.responseSha256)return {attempt:last,state:'persisted' as const};
            return null;
          });
          if(outcomes.some(o=>o===null))throw new GatedWriteRefusal('reconcile_blocks_retry');
          const settled=outcomes as {attempt:AttemptRecord;state:'absent'|'persisted'}[];
          for(const o of settled)this.ledger.append({...o.attempt,step:'reconciled',state:o.state,at:new Date(this.#now()).toISOString(),runId});
          const done=settled.find(o=>o.state==='persisted');
          if(done)return {status:'persisted' as const,done:true,nothingToSave:true,kind:request.kind,studentKey,scopeKey,attemptId:done.attempt.attemptId,
            responseSha256:done.attempt.responseSha256,paperKeys:done.attempt.paperKeys??[],reconciled:'persisted_by_read_only_readback',academyWrites:0,...CLEAN};
          records=this.ledger.read();
        }
        let change:ClinicChange,testingSources:WrongNoteSource[]|null=null;
        if(request.kind==='clinic'){
          // R1: direct-API pre-review readback on TestpageSelectExServlet must verify answer shape and student scope; a 100-point attempt with no wrong items is refused before a token exists.
          const scoreText=clinicScoreText??await this.#readClinicScore({studentKey,testingNo:request.testingNo});
          const scoring=clinicSourceScoring(scoreText,studentKey);
          if(scoring&&scoring.wrongCount===0&&scoring.unscoredCount===0&&scoring.correctCount>0)throw new GatedWriteRefusal('clinic_no_wrong_items');
          change=request;
        }
        else{
          let found:string[];
          try{
            if(scoped!==null)found=scoped;
            else ({found,text:noteText}=await this.#readBookNote(request));
          }catch{throw new GatedWriteRefusal('clinic_scope_unresolved');}
          if(request.testingNos&&!request.testingNos.every(n=>found.includes(n)))throw new GatedWriteRefusal('clinic_scope_unresolved');
          const chosen=request.testingNos??found;
          if(chosen.length<1||chosen.length>50)throw new GatedWriteRefusal('clinic_scope_unresolved');
          change={kind:'book_incorrect',studentKey,courseKey:request.courseKey,bookNo:request.bookNo,testingNos:chosen};
          // R15: beside the change, never in it, the token or the ledger: each testing number's section text and date from this note.
          testingSources=parseWrongNoteSources(noteText??'',chosen);
        }
        const reviewedAt=new Date(this.#now()).toISOString(),expiresAt=new Date(this.#now()+REVIEW_TOKEN_TTL_MS).toISOString();
        const reviewToken=reviewTokenOf({tool:CLINIC_TOOL_FAMILY,change,studentKey,scopeKey,wireSha256,expiresAt});
        this.ledger.append({kind:'reviewed',tool:CLINIC_TOOL_FAMILY,reviewToken,changeSha256:changeSha256Of(change),studentKey,scopeKey,wireSha256,wireObserved,reviewedAt,expiresAt});
        const wireForm=writeFields(change);
        return {status:'reviewed' as const,kind:change.kind,studentKey,scopeKey,change,...(testingSources?{testingSources}:{}),reviewToken,wireSha256,wireObserved,reviewedAt,expiresAt,
          postedParameters:{path:'/servlet/controller.common.TestpageSelectExServlet',p_process:wireForm.p_process,condition:JSON.parse(wireForm.condition!) as unknown},
          nextStep:'Show the teacher the change and postedParameters; only after the teacher approves, call academy_clinic_paper_save with reviewToken, userApproved: true and this change.',
          academyWrites:0,...CLEAN};
      }finally{lock.release();}
    }catch(error){return refused(error);}
  }

  async #save(raw:unknown,carry:PrintCarry){
    let lock:LedgerLock|null=null,dispatched=false;
    try{
      const input=clinicPaperSaveSchema.parse(raw);
      if(input.userApproved!==true)throw new GatedWriteRefusal('user_approval_required');        // R3
      const change=qualifyClinicChange(input.change);                                             // R7 (and the shape of R4)
      if(typeof input.reviewToken!=='string')throw new GatedWriteRefusal('review_token_invalid');
      const token=input.reviewToken,studentKey=change.studentKey,scopeKey=scopeKeyOf(change);
      if(!this.backend)return {status:'unavailable' as const,code:'clinic_source_port_unavailable',reasonCode:'clinic_source_port_unavailable',academyWrites:0,...CLEAN};
      this.ledger.assertAvailable();                                                             // R10: before any HTTP request
      const verify=()=>verifyReviewToken(this.ledger.read(),{tool:CLINIC_TOOL_FAMILY,token,change,studentKey,scopeKey,now:this.#now()});
      const reviewed=verify();                                                                    // R4, R5
      if(reviewed.wireSha256!==expectedWireHash(change.kind,this.options.expectedWireHashes))throw new GatedWriteRefusal('wire_hash_mismatch'); // R6: pinned wire hash must still match (0 HTTP requests)
      const runId=this.#id();
      const taken=this.ledger.acquireLock(runId,false,this.#now);                                 // R11
      if('stale' in taken){
        // The lock of a dead call was removed. Its unresolved attempt blocks every retry until a review reconciles it.
        const records=this.ledger.read();
        const blocking=openAttempts(records).filter(a=>taken.staleRunId===null||a.runId===taken.staleRunId||(a.studentKey===studentKey&&a.scopeKey===scopeKey));
        if(blocking.length)throw new GatedWriteRefusal('reconcile_blocks_retry');
        lock=this.ledger.acquireLock(runId,false,this.#now) as LedgerLock;
      }else lock=taken;
      verify();                                                                                   // the token may have been used while this call waited
      if(openAttempts(this.ledger.read(),{tool:CLINIC_TOOL_FAMILY,studentKey,scopeKey}).length)throw new GatedWriteRefusal('reconcile_blocks_retry');
      const attemptId=this.#id(),base={kind:'attempt' as const,attemptId,tool:CLINIC_TOOL_FAMILY,reviewToken:token,changeSha256:reviewed.changeSha256,studentKey,scopeKey,runId};
      const record=(step:AttemptRecord['step'],state:AttemptRecord['state'],extra:Partial<AttemptRecord>={}):AttemptRecord=>({...base,step,state,at:new Date(this.#now()).toISOString(),...extra});
      this.ledger.append(record('before_write','open'));                                         // R10: durable; consumes the token
      const markAbsent=()=>{try{this.ledger.append(record('reconciled','absent'));}catch{/* the attempt stays open; a review reconciles it by readback */}};
      let wireObserved=false;
      try{
        ({wireObserved}=await this.#observeWire(change.kind));                                    // R6: observe when observable; refuse wire_hash_mismatch on observed drift
        await this.#preWriteRead(change);                                                        // R6, R8: direct-API read-only scope & shape readback before write
        this.ledger.append(record('write_dispatched','open',{wireObserved}));                     // durable before the POST
      }catch(error){markAbsent();return refused(error,{attemptId});}
      // From here a failure leaves the attempt open at write_dispatched: the LMS may or may not have made the paper.
      const fields=writeFields(change);
      dispatched=true;
      // The raw answer is held in memory for this call and kept on disk only when its text cannot be parsed.
      const received:{raw?:ClinicRawAnswer}={};
      const answer=await this.backend.postTestpageSelectEx(fields,value=>{received.raw=value;});
      const unverified=(code:string,extra:Record<string,unknown>={})=>({status:'unverified' as const,code,reasonCode:code,failure:publicReadFailure(Error(code),'clinic_source_failed'),
        kind:change.kind,studentKey,scopeKey,attemptId,academyWrites:null,effectStatus:'unknown' as const,...CLEAN,
        nextStep:'The attempt stays open. Call academy_clinic_paper_review for the same target: it reconciles by a read-only readback, or answers reconcile_blocks_retry when the LMS cannot show the result.',...extra});
      let parsed:ReturnType<typeof parseWriteResponse>;
      try{parsed=parseWriteResponse(answer,studentKey);}
      catch(error){
        // `{result:'OK',print_list:[]}`: the LMS answered and created no paper. The attempt is closed absent, so it never blocks a retry.
        if(error instanceof Error&&error.message==='clinic_nothing_created'){
          markAbsent();
          return refused(error,{kind:change.kind,studentKey,scopeKey,attemptId,effectStatus:'none_created' as const,responseSha256:sha256Hex(received.raw?.raw??answer),lmsWriteRequests:1,
            nextStep:'The LMS answered OK and created no paper (a clinic needs at least one wrong item). The attempt is closed; nothing is open. Review the source attempt\'s wrongItems before another review.'});
        }
        return unverified('clinic_response_unverified',this.#keepUnparsed(answer,received.raw,{attemptId,scopeKey,record}));
      }
      try{this.ledger.append(record('response_received','open',{responseSha256:parsed.responseSha256,paperKeys:parsed.paperKeys}));}
      catch{return unverified('ledger_unavailable',{printListSha256:parsed.printListSha256,paperKeys:parsed.paperKeys});}
      try{                                                                                         // R14: the read-only scope readback
        const found=await this.#readScope(change.kind==='book_incorrect'?change:{kind:'clinic',studentKey,testingNo:change.testingNo});
        if(change.kind==='book_incorrect'&&!change.testingNos.every(n=>found.includes(n)))throw Error('clinic_readback_unverified');
      }catch{return unverified('clinic_readback_unverified',{printListSha256:parsed.printListSha256,paperKeys:parsed.paperKeys});}
      try{this.ledger.append(record('reconciled','persisted',{wireObserved,responseSha256:parsed.responseSha256,paperKeys:parsed.paperKeys}));}
      catch{return unverified('ledger_unavailable',{printListSha256:parsed.printListSha256,paperKeys:parsed.paperKeys});}
      if(input.printPdf===true){
        // Hold print_list in memory for the PDF part of this call; written to reprintRoot only if printing fails or is deferred (never when printPdf is omitted/false or direct render succeeds).
        try{
          const list=(JSON.parse(answer) as {print_list?:unknown}).print_list;
          const keyNo=parsed.paperKeys[0]??(change.kind==='clinic'?change.testingNo:change.testingNos[0]!);
          if(Array.isArray(list)&&list.length>0){
            carry.printList=list;
            carry.keyNo=keyNo;
            carry.attemptId=attemptId;
            carry.kind=change.kind;
            carry.studentKey=studentKey;
            carry.scopeKey=scopeKey;
          }
        }catch{delete carry.printList;}
      }
      return {status:'saved' as const,kind:change.kind,studentKey,scopeKey,attemptId,wireObserved,paperKeys:parsed.paperKeys,paperCount:parsed.paperCount,printListSha256:parsed.printListSha256,
        // No paper key in the answer: the member names (no values) of its papers show which member could carry it.
        ...(parsed.paperKeys.length===0?{printListKeys:parsed.printListKeys}:{}),
        readback:'scope_confirmed_by_read_only_request',academyWrites:1,...CLEAN};
    }catch(error){
      // Once the write request may have left, an exception is rethrown so that the audit layers record an unknown effect.
      if(dispatched)throw error;
      return refused(error instanceof z.ZodError?Error('tool_input_invalid'):error);
    }finally{lock?.release();}
  }

  /**
   * An answer `parseWriteResponse` could not read: its raw bytes go to the private evidence file, then the ledger records the step
   * `response_unparsed` with their hash (keys and hashes only, R16). Neither may change the answer's status or the attempt's state
   * (open, indeterminate under R12); a failure of either only shows in the answer as `evidence: 'unavailable'` or a ledger left at
   * `write_dispatched`. No request is sent here.
   */
  #keepUnparsed(text:string,raw:ClinicRawAnswer|undefined,at:{attemptId:string;scopeKey:string;record:(step:AttemptRecord['step'],state:AttemptRecord['state'],extra?:Partial<AttemptRecord>)=>AttemptRecord}){
    const responseSha256=raw?sha256Hex(raw.raw):sha256Hex(text);
    let evidence:'kept'|'unavailable'='unavailable';
    if(raw&&this.options.evidenceRoot){
      try{keepClinicWriteEvidence(this.options.evidenceRoot,{attemptId:at.attemptId,scopeKey:at.scopeKey,contentType:raw.contentType,sha256:responseSha256,raw:raw.raw});evidence='kept';}
      catch{/* evidence: 'unavailable' */}
    }
    try{this.ledger.append(at.record('response_unparsed','open',{responseSha256}));}catch{/* the attempt stays open at write_dispatched, also indeterminate */}
    return {responseSha256,evidence};
  }
}

/** The two tools on the dailyrecord endpoint (src/dailyrecord-server.ts). */
export function registerClinicPaperTools(server:McpServer,service:ClinicPaperService,prepareReview:(raw:Record<string,unknown>)=>Promise<Record<string,unknown>>=async raw=>raw){
  const result=toolResult;
  server.registerTool('academy_clinic_paper_review',{
    title:'오답·클리닉지 검토',
    description:academyRoutingDescription('academy_clinic_paper_review','Read-only review of a wrong-note or clinic paper: kind book_incorrect (studentKey, courseKey, bookNo, testingNos from sections[].testingNo of academy_textbook_results_get) or clinic (studentKey, testingNo, clinicMode multiply/divide/custom, createSimilar, createAdvance). Answers the exact change, testingSources and a reviewToken (15 minutes).'),
    inputSchema:clinicPaperReviewSchema,annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:false,openWorldHint:service.backend!==null},
  },async input=>{
    let prepared:Record<string,unknown>;
    // A refusal of the preparer (student_key_name_conflict, student_not_found, …) is a structured failure, not a protocol error.
    try{prepared=await prepareReview(input as Record<string,unknown>);}
    catch(error){const failure=(error as {failure?:unknown}|null)?.failure;if(failure&&typeof failure==='object')return result({...failure,contract:'academy.read-failure/1'});throw error;}
    return result(await service.review(prepared));
  });
  server.registerTool('academy_clinic_paper_save',{
    title:'오답·클리닉지 저장(LMS 쓰기)',
    description:academyRoutingDescription('academy_clinic_paper_save','Creates the wrong-note or clinic paper that academy_clinic_paper_review reviewed, once, only with the teacher\'s approval (userApproved true). Answers saved after a read-only scope readback, else unverified; never retry an unverified save. printPdf true: a saved call also prints the papers of its write answer on the PC (pdf member).'),
    inputSchema:clinicPaperSaveSchema,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:service.backend!==null},
  },async input=>result(await service.save(input)));
}
