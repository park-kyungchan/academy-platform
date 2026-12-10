import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readdirSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';

/**
 * Owner-private, TTL-bounded reprint cache for saved clinic/wrong-note papers (P6, specs/academy-mcp/pc-paper-executor.md).
 *
 * The LMS write answer for `academy_clinic_paper_save` returns `print_list` with no server-side `paperKey` (`paperKeys: []`)
 * and lists no server-side clinic paper table. Without caching `print_list` privately on disk keyed by `attemptId`, any
 * failed or deferred PDF print could never be reprinted without issuing a duplicate LMS write.
 *
 * Security invariants (matching `keepClinicWriteEvidence`):
 * - Root directory: absolute, normalized, no symlinks, mode `0700`, owned by the server's uid (`realpath === root`).
 * - Entry file: `<root>/<attemptId>.json`, created with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`, mode `0600`, `nlink === 1`,
 *   read with `O_RDONLY|O_NOFOLLOW` + `fstatSync` checks, size <= 8 MiB.
 * - TTL: 24 hours (`CLINIC_REPRINT_TTL_MS`); expired entries are rejected (`clinic_reprint_expired`) and pruned best-effort.
 * - Never written to the gated-write ledger, MCP receipts, or public responses.
 */
export const CLINIC_REPRINT_SCHEMA='academy.clinic-reprint/1' as const;
export const CLINIC_REPRINT_TTL_MS=24*60*60*1000;
export const CLINIC_REPRINT_MAX_BYTES=8*1024*1024;
export const CLINIC_ATTEMPT_ID_RE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export interface ClinicReprintEntry {
  schemaVersion:typeof CLINIC_REPRINT_SCHEMA;
  attemptId:string;
  kind:'clinic'|'book_incorrect';
  studentKey:string;
  scopeKey:string;
  keyNo:string;
  savedAt:string;
  expiresAt:string;
  printList:Record<string,unknown>[];
}

const isRecord=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);

function assertQualifiedRoot(root:string,createIfMissing:boolean):void{
  if(!root||!isAbsolute(root)||resolve(root)!==root||root.includes('\0'))throw Error('clinic_reprint_unqualified');
  if(createIfMissing)mkdirSync(root,{recursive:true,mode:0o700});
  let st;
  try{st=lstatSync(root);}
  catch(error){
    if((error as NodeJS.ErrnoException)?.code==='ENOENT')throw Error('clinic_reprint_not_found');
    throw Error('clinic_reprint_unqualified');
  }
  if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o777)!==0o700||st.uid!==process.getuid?.()||realpathSync(root)!==root){
    throw Error('clinic_reprint_unqualified');
  }
}

export function pruneExpiredClinicReprints(root:string,nowMs:number=Date.now()):void{
  try{
    assertQualifiedRoot(root,false);
  }catch{return;}
  try{
    const names=readdirSync(root);
    for(const name of names){
      if(!name.endsWith('.json'))continue;
      const attemptId=name.slice(0,-5);
      if(!CLINIC_ATTEMPT_ID_RE.test(attemptId))continue;
      const path=resolve(root,name);
      try{
        const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
        let raw='';
        try{
          const st=fstatSync(fd);
          if(!st.isFile()||st.nlink!==1||(st.mode&0o077)!==0||st.uid!==process.getuid?.()||st.size>CLINIC_REPRINT_MAX_BYTES)continue;
          raw=readFileSync(fd,'utf8');
        }finally{closeSync(fd);}
        const parsed=JSON.parse(raw) as {expiresAt?:unknown};
        const exp=typeof parsed?.expiresAt==='string'?Date.parse(parsed.expiresAt):NaN;
        if(Number.isFinite(exp)&&exp<=nowMs)unlinkSync(path);
      }catch{/* best-effort prune */}
    }
  }catch{/* best-effort prune */}
}

export function deleteClinicReprint(root:string,attemptId:string):void{
  if(!CLINIC_ATTEMPT_ID_RE.test(attemptId))return;
  try{assertQualifiedRoot(root,false);}catch{return;}
  try{unlinkSync(resolve(root,attemptId+'.json'));}catch{/* best-effort unlink */}
}

export function saveClinicReprint(
  root:string,
  input:{attemptId:string;kind:'clinic'|'book_incorrect';studentKey:string;scopeKey:string;keyNo:string;printList:readonly unknown[]},
  nowMs:number=Date.now(),
  ttlMs:number=CLINIC_REPRINT_TTL_MS,
):ClinicReprintEntry{
  if(!CLINIC_ATTEMPT_ID_RE.test(input.attemptId))throw Error('clinic_reprint_unqualified');
  if(!Array.isArray(input.printList)||input.printList.length===0||input.printList.length>64||!input.printList.every(isRecord)){
    throw Error('clinic_reprint_unqualified');
  }
  assertQualifiedRoot(root,true);
  pruneExpiredClinicReprints(root,nowMs);
  const entry:ClinicReprintEntry={
    schemaVersion:CLINIC_REPRINT_SCHEMA,
    attemptId:input.attemptId,
    kind:input.kind,
    studentKey:input.studentKey,
    scopeKey:input.scopeKey,
    keyNo:input.keyNo,
    savedAt:new Date(nowMs).toISOString(),
    expiresAt:new Date(nowMs+ttlMs).toISOString(),
    printList:input.printList.map(item=>({...item})),
  };
  const body=JSON.stringify(entry)+'\n';
  if(Buffer.byteLength(body,'utf8')>CLINIC_REPRINT_MAX_BYTES)throw Error('clinic_reprint_unqualified');
  const path=resolve(root,input.attemptId+'.json');
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{
    const file=fstatSync(fd);
    if(!file.isFile()||file.nlink!==1||(file.mode&0o077)!==0||file.uid!==process.getuid?.())throw Error('clinic_reprint_unqualified');
    writeFileSync(fd,body);
    fsyncSync(fd);
  }catch(error){
    closeSync(fd);
    try{unlinkSync(path);}catch{/* nothing more can be done */}
    throw error;
  }
  closeSync(fd);
  const dirFd=openSync(root,constants.O_RDONLY);
  try{fsyncSync(dirFd);}finally{closeSync(dirFd);}
  return entry;
}

export function loadClinicReprint(root:string,attemptId:string,nowMs:number=Date.now()):ClinicReprintEntry{
  if(!CLINIC_ATTEMPT_ID_RE.test(attemptId))throw Error('clinic_reprint_not_found');
  assertQualifiedRoot(root,false);
  const path=resolve(root,attemptId+'.json');
  let fd:number;
  try{fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);}
  catch(error){
    pruneExpiredClinicReprints(root,nowMs);
    if((error as NodeJS.ErrnoException)?.code==='ENOENT')throw Error('clinic_reprint_not_found');
    throw Error('clinic_reprint_unqualified');
  }
  let raw:string;
  try{
    const file=fstatSync(fd);
    if(!file.isFile()||file.nlink!==1||(file.mode&0o077)!==0||file.uid!==process.getuid?.()||file.size>CLINIC_REPRINT_MAX_BYTES){
      throw Error('clinic_reprint_unqualified');
    }
    raw=readFileSync(fd,'utf8');
  }finally{closeSync(fd);}
  let parsed:unknown;
  try{parsed=JSON.parse(raw);}catch{throw Error('clinic_reprint_unqualified');}
  if(!isRecord(parsed)||parsed.schemaVersion!==CLINIC_REPRINT_SCHEMA||parsed.attemptId!==attemptId
    ||(parsed.kind!=='clinic'&&parsed.kind!=='book_incorrect')
    ||typeof parsed.studentKey!=='string'||typeof parsed.scopeKey!=='string'||typeof parsed.keyNo!=='string'
    ||typeof parsed.savedAt!=='string'||typeof parsed.expiresAt!=='string'
    ||!Array.isArray(parsed.printList)||parsed.printList.length===0||parsed.printList.length>64||!parsed.printList.every(isRecord)){
    throw Error('clinic_reprint_unqualified');
  }
  const expiresMs=Date.parse(parsed.expiresAt);
  if(!Number.isFinite(expiresMs)||expiresMs<=nowMs){
    try{unlinkSync(path);}catch{/* best-effort cleanup */}
    pruneExpiredClinicReprints(root,nowMs);
    throw Error('clinic_reprint_expired');
  }
  pruneExpiredClinicReprints(root,nowMs);
  return parsed as unknown as ClinicReprintEntry;
}

/**
 * The newest unexpired clinic reprint entry of one saved clinic paper, found by its scope (`clinic:<testingNo>`) and student,
 * for `academy_paper_print_pdf_get` `savedClinic` (specs/academy-mcp/pc-paper-executor.md R3a). The LMS keeps no record of a
 * created clinic paper: the save answer's `print_list` names no paper key, and the page's own "printed" mark lives in the
 * browser's 14-day page cache (`PAGE_CACHE.printedMap` of `externSetPrintedCheck`); the only LMS route that answers the
 * clinic `print_list` is the creating request (`similar.create`/`advance.create` 1), a write. So this cache is the one
 * read-only source; with no entry it refuses `clinic_paper_not_retained`.
 */
export function findClinicReprintByScope(root:string,scope:{testingNo:string;studentKey:string},nowMs:number=Date.now()):ClinicReprintEntry{
  if(!/^[1-9][0-9]{0,15}$/.test(scope.testingNo)||!/^[1-9][0-9]{0,15}$/.test(scope.studentKey))throw Error('clinic_paper_not_retained');
  try{assertQualifiedRoot(root,false);}
  catch(error){
    if(error instanceof Error&&error.message==='clinic_reprint_not_found')throw Error('clinic_paper_not_retained');
    throw error;
  }
  const scopeKey='clinic:'+scope.testingNo;
  let best:ClinicReprintEntry|null=null;
  for(const name of readdirSync(root)){
    if(!name.endsWith('.json'))continue;
    const attemptId=name.slice(0,-5);
    if(!CLINIC_ATTEMPT_ID_RE.test(attemptId))continue;
    let entry:ClinicReprintEntry;
    try{entry=loadClinicReprint(root,attemptId,nowMs);}catch{continue;}
    if(entry.kind!=='clinic'||entry.scopeKey!==scopeKey||entry.studentKey!==scope.studentKey)continue;
    if(!best||Date.parse(entry.savedAt)>Date.parse(best.savedAt))best=entry;
  }
  if(!best)throw Error('clinic_paper_not_retained');
  return best;
}
