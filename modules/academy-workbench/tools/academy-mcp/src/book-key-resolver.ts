/** The 4-layer book key resolver of `academy_book_report_pdf_get` (specs/academy-mcp/pc-executor.md PC-R2, direct-key-lookup.md).
 *
 * The numeric `book_no` of a book is only visible in `getTextBookProgress` while the book is active (phase2-bookno-probe.md);
 * no LMS endpoint maps `course_key` to `book_no` afterwards. So the keys come from, in order:
 *   1. explicit `(courseKey, bookNo)` of the caller (verified by the course-book report, by the caller of this resolver);
 *   2. the live `getTextBookProgress` rows, every one of which is persisted into the owner-private `book-keys-cache.json`
 *      (`BookKeysCache`), so a book ever observed active stays resolvable after it completes;
 *   3. `preResolvedBindings`: the active bindings of `edu-academy-memory`, read by the bridge (root) and forwarded, so this
 *      process (uid 10000) never opens the root-only store;
 *   4. `GetMyCourseList` (active and completed courses) joined with the cache and layer 3; a course found there whose
 *      `bookNo` no source holds refuses with `archived_book_no_unrecorded`. `book_code` and `bunit_key` are never `book_no`.
 * Every key found here is only a candidate: the caller reads the course-book report with it and checks student and title. */
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,renameSync,unlinkSync,writeSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {bookSelectionOf,chooseBookBinding,type BookSelection} from './read-input.ts';

const key=z.string().regex(/^[1-9][0-9]{0,15}$/);
const label=z.string().trim().min(1).max(200);
/** One binding forwarded by the bridge (or read from the cache) for one student: no student identity inside. */
export const preResolvedBindingSchema=z.object({courseKey:key,bookNo:key,bookLabel:label}).strict();
export const preResolvedBindingsSchema=z.array(preResolvedBindingSchema).max(256);
export type PreResolvedBinding=z.infer<typeof preResolvedBindingSchema>;
export interface LiveBookBinding extends PreResolvedBinding {studentKey:string}
/** One course of `GetMyCourseList` (`course_status` 1 is an active course). */
export interface CourseRow {courseKey:string;courseName:string;courseStatus:string}

// ---- layer 2: the owner-private cache ----------------------------------------------------------------

export const BOOK_KEYS_CACHE_FILE='book-keys-cache.json';
const cacheEntrySchema=z.object({studentKey:key,courseKey:key,bookNo:key,bookLabel:label,firstObservedAt:z.string().max(40),lastObservedAt:z.string().max(40)}).strict();
const cacheFileSchema=z.object({schemaVersion:z.literal('academy.book-keys/1'),entries:z.array(cacheEntrySchema).max(20000)}).strict();
export type BookKeysCacheEntry=z.infer<typeof cacheEntrySchema>;

/** `<root>/book-keys-cache.json`: `0700` directory and `0600` regular file of the owner uid, opened with `O_NOFOLLOW`, `nlink===1`,
 * replaced atomically. A file or directory that fails any of these is never read, written or removed: the cache is then
 * unavailable (`read` answers [], `record` answers false) and the other layers decide. Holds keys and book titles only. */
export class BookKeysCache {
  readonly path:string;
  constructor(readonly root:string,readonly ownerUid:number=process.getuid?.()??10000,readonly now:()=>Date=()=>new Date()){this.path=join(root,BOOK_KEYS_CACHE_FILE);}
  #directoryQualified(create:boolean):boolean{
    try{
      if(create)mkdirSync(this.root,{recursive:true,mode:0o700});
      const d=lstatSync(this.root);
      return d.isDirectory()&&!d.isSymbolicLink()&&d.uid===this.ownerUid&&(d.mode&0o777)===0o700;
    }catch{return false;}
  }
  /** The qualified entries, or `null` when the file is absent (`[]` semantics) or unqualified (`unavailable`). */
  #load():{entries:BookKeysCacheEntry[];state:'ok'|'absent'|'unavailable'}{
    if(!this.#directoryQualified(false))return {entries:[],state:lstatOrNull(this.root)===null?'absent':'unavailable'};
    let fd:number;
    try{fd=openSync(this.path,constants.O_RDONLY|constants.O_NOFOLLOW);}
    catch(error){return {entries:[],state:(error as NodeJS.ErrnoException).code==='ENOENT'?'absent':'unavailable'};}
    try{
      const s=fstatSync(fd);
      if(!s.isFile()||s.uid!==this.ownerUid||(s.mode&0o777)!==0o600||s.nlink!==1||s.size>8*1024*1024)return {entries:[],state:'unavailable'};
      const parsed=cacheFileSchema.safeParse(JSON.parse(readFileSync(fd,'utf8')));
      return parsed.success?{entries:parsed.data.entries,state:'ok'}:{entries:[],state:'unavailable'};
    }catch{return {entries:[],state:'unavailable'};}
    finally{closeSync(fd);}
  }
  /** Every cached binding of one student. */
  read(studentKey:string):PreResolvedBinding[]{
    return this.#load().entries.filter(e=>e.studentKey===studentKey).map(({courseKey,bookNo,bookLabel})=>({courseKey,bookNo,bookLabel}));
  }
  /** Adds the observed tuples (an existing `(studentKey,courseKey,bookNo)` keeps its first time and takes the new label and time).
   * Returns whether the cache holds them now; never throws: a cache that cannot be written must not fail a report. */
  record(observed:readonly LiveBookBinding[]):boolean{
    const tuples=observed.filter(o=>key.safeParse(o.studentKey).success&&preResolvedBindingSchema.safeParse({courseKey:o.courseKey,bookNo:o.bookNo,bookLabel:o.bookLabel}).success);
    if(!tuples.length)return true;
    if(!this.#directoryQualified(true))return false;
    const current=this.#load();
    if(current.state==='unavailable')return false;
    const at=this.now().toISOString(),map=new Map(current.entries.map(e=>[e.studentKey+'|'+e.courseKey+'|'+e.bookNo,e] as const));
    let changed=false;
    for(const t of tuples){
      const id=t.studentKey+'|'+t.courseKey+'|'+t.bookNo,prior=map.get(id);
      if(prior&&prior.bookLabel===t.bookLabel&&prior.lastObservedAt.slice(0,10)===at.slice(0,10))continue;
      map.set(id,{studentKey:t.studentKey,courseKey:t.courseKey,bookNo:t.bookNo,bookLabel:t.bookLabel,firstObservedAt:prior?.firstObservedAt??at,lastObservedAt:at});
      changed=true;
    }
    if(!changed)return true;
    const body=JSON.stringify({schemaVersion:'academy.book-keys/1',entries:[...map.values()]},null,1)+'\n';
    const temporary=join(this.root,`.${BOOK_KEYS_CACHE_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    let fd:number|null=null;
    try{
      fd=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      writeSync(fd,body);fsyncSync(fd);closeSync(fd);fd=null;
      renameSync(temporary,this.path);
      return true;
    }catch{
      if(fd!==null)try{closeSync(fd);}catch{}
      try{unlinkSync(temporary);}catch{}
      return false;
    }
  }
}
function lstatOrNull(path:string){try{return lstatSync(path);}catch{return null;}}

// ---- the resolver -------------------------------------------------------------------------------------

export interface BookKeySources {
  /** Layer 2 (cache half): bindings the owner cache holds for this student. */
  cached:readonly PreResolvedBinding[];
  /** Layer 3: the bindings the bridge forwarded (already restricted to this student). */
  preResolved:readonly PreResolvedBinding[];
  /** Layer 3 fallback inside a process that may read the store itself (tests, direct launches); never opened by uid 10000. */
  memory?:()=>Promise<readonly PreResolvedBinding[]>;
  /** Layer 4: `GetMyCourseList` of the student. */
  courses:()=>Promise<readonly CourseRow[]>;
}
export interface BookKeyRequest {
  bookLabel?:string|undefined;
  /** Layer 1: explicit keys; `bookNo` may be absent when only `courseKey` is known. */
  explicit?:{courseKey:string;bookNo?:string|undefined}|null;
  live:readonly LiveBookBinding[];
}
export type BookKeyChoice=
  |{kind:'live';binding:LiveBookBinding;bookSelection:{bookSelection?:BookSelection}}
  |{kind:'historical';courseKey:string;bookNo:string;label:string|null;source:'explicit'|'book_keys_cache'|'edu_academy_memory';bookSelection:{bookSelection?:BookSelection}}
  |{kind:'interview';candidates:{bookLabel:string;bookNo:string;courseKey?:string}[];hints:boolean;bookSelection:{bookSelection?:BookSelection}};

export const ARCHIVED_BOOK_NO_CHECKED=['GetMyCourseList','getTextBookProgress','book-keys-cache','edu-academy-memory'] as const;
/** The refusal of layer 4: the course exists in the LMS, no source holds its `bookNo`. */
export class ArchivedBookNoUnrecorded extends Error {
  readonly checked=[...ARCHIVED_BOOK_NO_CHECKED];
  readonly nextAction='Supply bookNo alongside courseKey or verify textbook number in LMS.';
  constructor(readonly courseKey:string){super('archived_book_no_unrecorded');}
}

const dedupe=(rows:readonly PreResolvedBinding[]):PreResolvedBinding[]=>
  [...new Map(rows.map(r=>[r.courseKey+'|'+r.bookNo,r] as const)).values()];

/** Resolves the book of one student. Throws `ArchivedBookNoUnrecorded` (layer 4) or `historical_binding_missing`
 * (no live, cached, forwarded or course match at all) and `historical_binding_ambiguous` (one book number under two courses). */
export async function resolveBookKey(request:BookKeyRequest,sources:BookKeySources):Promise<BookKeyChoice>{
  const {live,explicit}=request,requested=request.bookLabel;
  const liveMatch=(courseKey:string,bookNo?:string)=>live.find(b=>b.courseKey===courseKey&&(bookNo===undefined||b.bookNo===bookNo));
  // Layer 1: both explicit keys (live first, so the row's own label is used).
  if(explicit?.bookNo!==undefined){
    const found=liveMatch(explicit.courseKey,explicit.bookNo);
    if(found)return {kind:'live',binding:found,bookSelection:{}};
    return {kind:'historical',courseKey:explicit.courseKey,bookNo:explicit.bookNo,label:requested??null,source:'explicit',bookSelection:{}};
  }
  // A course key alone: the live row of that course, then every recorded source, then layer 4.
  const known=async():Promise<{binding:PreResolvedBinding;source:'book_keys_cache'|'edu_academy_memory'}[]>=>{
    const rows:{binding:PreResolvedBinding;source:'book_keys_cache'|'edu_academy_memory'}[]=[
      ...sources.cached.map(binding=>({binding,source:'book_keys_cache' as const})),
      ...sources.preResolved.map(binding=>({binding,source:'edu_academy_memory' as const}))];
    if(sources.memory)for(const binding of await sources.memory())rows.push({binding,source:'edu_academy_memory'});
    // One book number under two courses cannot be told apart.
    const courseOf=new Map<string,string>();
    for(const {binding} of rows){
      const seen=courseOf.get(binding.bookNo);
      if(seen!==undefined&&seen!==binding.courseKey)throw Error('historical_binding_ambiguous');
      courseOf.set(binding.bookNo,binding.courseKey);
    }
    return rows;
  };
  const archived=async(match:(c:CourseRow)=>boolean)=>{
    const courses=(await sources.courses()).filter(match);
    const archivedCourse=courses.find(c=>c.courseStatus!=='1');
    if(archivedCourse)throw new ArchivedBookNoUnrecorded(archivedCourse.courseKey);
    throw Error('historical_binding_missing');
  };
  if(explicit){
    const found=liveMatch(explicit.courseKey);
    if(found)return {kind:'live',binding:found,bookSelection:{}};
    const rows=(await known()).filter(r=>r.binding.courseKey===explicit.courseKey);
    const books=[...new Map(rows.map(r=>[r.binding.bookNo,r] as const)).values()];
    if(books.length===1)return {kind:'historical',courseKey:explicit.courseKey,bookNo:books[0]!.binding.bookNo,label:books[0]!.binding.bookLabel,source:books[0]!.source,bookSelection:{}};
    if(books.length>1)return {kind:'interview',candidates:books.map(r=>({bookLabel:r.binding.bookLabel,bookNo:r.binding.bookNo,courseKey:explicit.courseKey})),hints:false,bookSelection:{}};
    return archived(c=>c.courseKey===explicit.courseKey);
  }
  if(requested===undefined){
    if(live.length===1)return {kind:'live',binding:live[0]!,bookSelection:{}};
    if(live.length>1)return {kind:'interview',candidates:[...live],hints:true,bookSelection:{}};
    throw Error('historical_binding_missing');
  }
  // A label: the live rows first, exactly as the section read chooses.
  const liveChoice=live.length?chooseBookBinding(requested,live):null;
  if(liveChoice?.kind==='selected')return {kind:'live',binding:liveChoice.binding,bookSelection:{bookSelection:bookSelectionOf(requested,liveChoice)}};
  if(liveChoice?.kind==='interview'&&liveChoice.match!=='none')return {kind:'interview',candidates:liveChoice.candidates,hints:true,bookSelection:{bookSelection:bookSelectionOf(requested,liveChoice)}};
  // Layers 2 (cache) and 3 (memory): the book may have left the live list.
  const rows=await known();
  const recorded=dedupe(rows.map(r=>r.binding)),matched=chooseBookBinding(requested,recorded);
  const found=matched.kind==='selected'?[matched.binding]:matched.match==='several'?matched.candidates:[];
  const distinct=[...new Map(found.map(b=>[b.bookNo,b] as const)).values()];
  if(distinct.length===1){
    const b=distinct[0]!,source=rows.find(r=>r.binding.bookNo===b.bookNo&&r.binding.courseKey===b.courseKey)!.source;
    return {kind:'historical',courseKey:b.courseKey,bookNo:b.bookNo,label:b.bookLabel,source,
      bookSelection:{bookSelection:{requested,boundLabel:b.bookLabel,match:matched.kind==='selected'?matched.match:'loose'}}};
  }
  if(distinct.length>1)return {kind:'interview',candidates:distinct.map(b=>({bookLabel:b.bookLabel,bookNo:b.bookNo,courseKey:b.courseKey})),hints:false,bookSelection:{bookSelection:{requested,match:'several'}}};
  // Layer 4: the label names a course of the LMS whose book number no source holds.
  const courses=await sources.courses();
  const byName=chooseBookBinding(requested,courses.map(c=>({bookLabel:c.courseName,course:c})));
  const named=byName.kind==='selected'?[byName.binding.course]:byName.match==='several'?byName.candidates.map(c=>c.course):[];
  const unique=[...new Set(named.map(c=>c.courseKey))];
  if(unique.length===1){
    const course=named.find(c=>c.courseKey===unique[0])!;
    if(course.courseStatus!=='1')throw new ArchivedBookNoUnrecorded(course.courseKey);
  }
  if(live.length)return {kind:'interview',candidates:[...live],hints:true,bookSelection:liveChoice?{bookSelection:bookSelectionOf(requested,liveChoice)}:{}};
  throw Error('historical_binding_missing');
}
