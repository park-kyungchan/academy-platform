#!/usr/bin/env bun
/** `academy-paper-file` (docs/designs/edu-paper-identity.md section 2): files one student's printed LMS papers on Drive by code, in one run,
 * so no agent picks a paper by title or names a file by hand. For each code, in order, stopping at the first failure:
 *   1. resolve: `edu-ops paper <code> --print-case student_paper` (read only) gives paperNo, title, sub_title and item count;
 *      `--set <code>` adds the neighbouring codes of the same unit set (same title and sub_title, paperNo +-8, read only);
 *   2. the PDF: the newest `print-student-paper-<paperNo>-*.pdf` in the print dir (`edu-ops pdf merge --paper-no <n> --variant student` renders it alone);
 *      none: `pdf_not_printed` with the call that prints it (this command never prints: the PC render stays with that tool);
 *   3. page 1 of the PDF must show this code and no other (`pdftotext -f 1 -l 1`), else `pdf_code_mismatch`;
 *   4. upload through `uploadToDrive` (kind student_paper) with the title `<code> <title> <sub_title> <n>문항` ('/' becomes '-'), never
 *      overwriting, and read back;
 *   5. `--replace-name <name> --replace-id <id>` (one code only): after the new file is read back, the wrong one goes to the Drive trash
 *      through `removeFromDrive` (exact name and ID, readback gone).
 * `--dry-run` does 1 to 3 and prints each fileName; nothing is uploaded (print the papers first, or it stops at `pdf_not_printed`).
 * Output: one JSON object {status, files[], stoppedAt?, notFound?, replaced?}. Codes given twice, an empty list, and a set paper
 * without title or sub_title are refused before anything.
 * Usage: academy-paper-file --student <LMS name> --date <YYYY-MM-DD> --version <label> (--codes <c1,c2,...> | --set <code>) [--dry-run] [--book-linked]
 *        [--replace-name <exact Drive name> --replace-id <driveFileId>]
 * Test overrides (ACADEMY_GDRIVE_UPLOAD_TEST=1 only): --edu-ops-bin, --pdftotext-bin, --print-dir, and the upload overrides --rclone-bin,
 * --config, --folders-config, --allow-root. */
import {execFile} from 'node:child_process';
import {lstatSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {OWNER_ARTIFACTS_ROOT,UploadRefusal,driveTarget,removeFromDrive,uploadToDrive,type RemoveResult,type UploadOptions,type UploadResult} from './academy-gdrive-upload.ts';
import {decodePaperCode,encodePaperCode,normalizePaperCode} from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';
import {classifyPaperHeader,BOOK_LINKED_WARNING,type PaperKind} from '../src/paper-kind.ts';

export const DEFAULT_PRINT_DIR=OWNER_ARTIFACTS_ROOT+'/print-pdfs';
export const SET_PROBE=8;
// A printed code standing alone: not inside a longer token on either side, first symbol never '2' (decodePaperCode's rule).
const CODE_IN_TEXT=/(?<![A-Za-z0-9#])#[3456789ABCDEFGHJKLMNPQRSTUVWXYZ][23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{0,10}(?![A-Za-z0-9#])/g;
const NAME_FOLDERS={bookReport:'',cism:'',studentPaperRoot:'04-학생별'};

export interface PaperFacts {code:string;paperNo:string;title:string;subTitle:string;items:number;kind:PaperKind}
export interface FileOptions {
  student:string;date:string;version:string;codes?:readonly string[];set?:string;dryRun?:boolean;replaceName?:string;replaceId?:string;bookLinked?:boolean;
  eduOpsBin?:string;pdftotextBin?:string;printDir?:string;upload?:Pick<UploadOptions,'rcloneBin'|'config'|'foldersConfig'|'allowRoots'>;
}
export type FileRow={code:string;paperNo?:string;kind?:PaperKind;title?:string;pdf?:string;fileName?:string;status:'planned'|'uploaded'|'failed';reasonCode?:string;hint?:string;driveFileId?:string;bytes?:number};
export type FileAnswer={status:'done'|'planned'|'failed';files:FileRow[];stoppedAt?:string;notFound?:string[];replaced?:RemoveResult};

class Refusal extends Error {constructor(readonly reasonCode:string,readonly hint?:string,readonly code?:string){super(reasonCode);}}
const exec=(bin:string,args:readonly string[]):Promise<{code:number;stdout:string}>=>new Promise(resolve=>execFile(bin,[...args],{encoding:'utf8',timeout:120000,maxBuffer:16*1024*1024},
  (error,stdout)=>resolve({code:error?(typeof (error as {code?:unknown}).code==='number'?(error as {code:number}).code:1):0,stdout:String(stdout??'')})));

/** One paper read through edu-ops (read only, cached); null when the LMS has no such paper. */
export async function readFacts(code:string,eduOpsBin:string):Promise<PaperFacts|null>{
  const r=await exec(eduOpsBin,['paper',code,'--print-case','student_paper','--json']);
  let parsed:unknown;try{parsed=JSON.parse(r.stdout);}catch{throw new Refusal('paper_read_unavailable',undefined,code);}
  // edu-ops answers {ok:true,data} or a refusal {ok:false,status,reasonCode,...} (paper_not_found: causeClass no_data).
  const o=parsed as {ok?:unknown;data?:Record<string,unknown>;reasonCode?:unknown};
  if(o.ok!==true||!o.data){
    const reason=String(o.reasonCode??'');
    if(reason==='paper_not_found')return null;
    throw new Refusal('paper_read_unavailable',undefined,code);
  }
  const d=o.data,h=(d.header??{}) as Record<string,unknown>;
  const paperNo=String(d.paperNo??'');
  if(paperNo!==decodePaperCode(code))throw new Refusal('paper_read_unavailable',undefined,code);
  return {code,paperNo,title:String(h.examset_title??'').trim(),subTitle:String(h.sub_title??'').trim(),items:Number(d.totalCount??0),kind:classifyPaperHeader(h).kind};
}

/** The codes to file: the given list, or the run of the set around one code (same title and sub_title; missing codes skipped). */
export async function resolveCodes(o:FileOptions,eduOpsBin:string):Promise<{papers:PaperFacts[];notFound:string[]}>{
  const notFound:string[]=[];
  if(o.set!==undefined){
    const start=normalizePaperCode(o.set);
    try{decodePaperCode(start);}catch{throw new Refusal('paper_code_invalid',`${o.set} is no printed code.`,o.set);}
    const first=await readFacts(start,eduOpsBin);
    if(!first)throw new Refusal('paper_not_found',`${start} is not an LMS paper.`,start);
    // A set is known by its title and sub_title; a paper without them has no set to sweep.
    if(first.title===''||first.subTitle==='')throw new Refusal('set_unknown',`${start} has no title or sub_title; give the codes with --codes.`,start);
    const same=(f:PaperFacts|null)=>f!==null&&f.title===first.title&&f.subTitle===first.subTitle;
    const papers=[first];
    for(const step of [-1,1]){
      // A missing code counts as part of the set only when a paper of the set follows it (one gap at most).
      let pending:string[]=[];
      for(let k=1;k<=SET_PROBE;k++){
        const n=Number(first.paperNo)+step*k;if(n<1)break;
        const code=encodePaperCode(String(n));
        const f=await readFacts(code,eduOpsBin);
        if(f===null){pending.push(code);if(pending.length>1)break;continue;}
        if(!same(f))break;
        notFound.push(...pending);pending=[];
        if(step<0)papers.unshift(f);else papers.push(f);
      }
    }
    return {papers,notFound:notFound.sort()};
  }
  const papers:PaperFacts[]=[];
  const seen=new Set<string>();
  for(const typed of o.codes??[]){
    const code=normalizePaperCode(typed);
    try{decodePaperCode(code);}catch{throw new Refusal('paper_code_invalid',`${typed} is no printed code.`,typed);}
    if(seen.has(code))throw new Refusal('duplicate_code',`${code} is given twice.`,code);
    seen.add(code);
    const f=await readFacts(code,eduOpsBin);
    if(!f)throw new Refusal('paper_not_found',`${code} is not an LMS paper.`,code);
    papers.push(f);
  }
  return {papers,notFound};
}

function utcStamp():string{return new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');}

/** The newest PDF the print tool wrote for this paperNo as a student paper. */
export function printedPdf(paperNo:string,printDir:string):string{
  const prefix=`print-student-paper-${paperNo}-`;
  let names:string[];try{names=readdirSync(printDir).filter(n=>n.startsWith(prefix)&&n.endsWith('.pdf'));}catch{names=[];}
  // Regular files only (no link, no directory); newest by mtime, then by the UTC stamp in the name.
  const files=names.flatMap(n=>{try{const st=lstatSync(join(printDir,n));return st.isFile()?[{n,t:st.mtimeMs}]:[];}catch{return [];}});
  const newest=files.sort((a,b)=>b.t-a.t||b.n.localeCompare(a.n))[0];
  // `pdf paper` takes only a built --input; a single-source `pdf merge` reads the paper and renders it alone (DT/ZT included).
  if(!newest)throw new Refusal('pdf_not_printed',`Print it first: edu-ops pdf merge --paper-no ${paperNo} --variant student --output ${join(printDir,`${prefix}${utcStamp()}.pdf`)}`,encodePaperCode(paperNo));
  return join(printDir,newest.n);
}

/** Page 1 must show this code and no other printed code. */
export async function checkPageOneCode(pdf:string,code:string,pdftotext:string):Promise<void>{
  const r=await exec(pdftotext,['-f','1','-l','1',pdf,'-']);
  if(r.code!==0)throw new Refusal('pdf_text_unavailable');
  const found=new Set(r.stdout.match(CODE_IN_TEXT)??[]);
  if(!found.has(code)||found.size!==1)throw new Refusal('pdf_code_mismatch',`Page 1 shows ${[...found].join(', ')||'no code'}, not only ${code}: print the paper again.`,code);
}

export const paperTitle=(f:PaperFacts)=>[f.code,f.title,f.subTitle,f.items>0?f.items+'문항':''].filter(s=>s!=='').join(' ');

export async function fileStudentPapers(o:FileOptions):Promise<FileAnswer>{
  const files:FileRow[]=[];
  const eduOps=o.eduOpsBin??'edu-ops',pdftotext=o.pdftotextBin??'pdftotext',printDir=o.printDir??DEFAULT_PRINT_DIR;
  let notFound:string[]=[];
  try{
    const testOverrides=o.eduOpsBin!==undefined||o.pdftotextBin!==undefined||o.printDir!==undefined||o.upload!==undefined;
    if(testOverrides&&process.env.ACADEMY_GDRIVE_UPLOAD_TEST!=='1')throw new Refusal('test_override_refused');
    if((o.codes===undefined)===(o.set===undefined)||(o.codes!==undefined&&o.codes.length===0))throw new Refusal('codes_or_set_required','Give --codes <c1,c2,...> or --set <code>, not both.');
    if((o.replaceName===undefined)!==(o.replaceId===undefined))throw new Refusal('replace_pair_required','Give --replace-name and --replace-id together.');
    const resolved=await resolveCodes(o,eduOps);notFound=resolved.notFound;
    if(o.replaceName!==undefined&&resolved.papers.length!==1)throw new Refusal('replace_needs_one_code','A replacement files exactly one code.');
    // Steps 1 to 3 for every code before any upload: a bad PDF stops the run with nothing filed.
    for(const f of resolved.papers){
      const row:FileRow={code:f.code,paperNo:f.paperNo,kind:f.kind,title:paperTitle(f),status:'planned'};files.push(row);
      // The paper printed IN THE BOOK is not the academy-server print of the unit: filing it takes the caller's word (--book-linked).
      if(f.kind==='book_linked'&&o.bookLinked!==true)throw new Refusal('book_linked_paper_needs_flag',BOOK_LINKED_WARNING+' Only when the teacher asked for the book paper itself, repeat the call with --book-linked.',f.code);
      // The Drive name is checked here too, so a refused name stops the run before the first upload.
      try{row.fileName=driveTarget({kind:'student_paper',student:o.student,title:row.title,version:o.version,date:o.date},NAME_FOLDERS).fileName;}
      catch(e){throw new Refusal(e instanceof UploadRefusal?e.reasonCode:'name_invalid','The Drive file name cannot be built from these parts.',f.code);}
      row.pdf=printedPdf(f.paperNo,printDir);
      await checkPageOneCode(row.pdf,f.code,pdftotext);
    }
    if(o.dryRun===true)return {status:'planned',files,...(notFound.length?{notFound}:{})};
    for(const row of files){
      const r:UploadResult=await uploadToDrive({kind:'student_paper',file:row.pdf!,student:o.student,title:row.title!,version:o.version,date:o.date,...(o.upload??{})});
      if(r.status!=='uploaded'){Object.assign(row,{status:'failed',reasonCode:r.reasonCode,...(r.fileName?{fileName:r.fileName}:{}),...(r.hint?{hint:r.hint}:{})});return {status:'failed',files,stoppedAt:row.code,...(notFound.length?{notFound}:{})};}
      Object.assign(row,{status:'uploaded',fileName:r.fileName,driveFileId:r.driveFileId,bytes:r.bytes});
    }
    if(o.replaceName!==undefined){
      const replaced=await removeFromDrive({kind:'student_paper',student:o.student,date:o.date,fileName:o.replaceName,driveFileId:o.replaceId!,...(o.upload?.rcloneBin?{rcloneBin:o.upload.rcloneBin}:{}),...(o.upload?.config?{config:o.upload.config}:{}),...(o.upload?.foldersConfig?{foldersConfig:o.upload.foldersConfig}:{})});
      return {status:replaced.status==='trashed'?'done':'failed',files,replaced,...(notFound.length?{notFound}:{})};
    }
    return {status:'done',files,...(notFound.length?{notFound}:{})};
  }catch(error){
    const reasonCode=error instanceof Refusal?error.reasonCode:'paper_file_unavailable';
    const hint=error instanceof Refusal?error.hint:undefined;
    const failedCode=error instanceof Refusal?error.code:undefined;
    const row=files.find(r=>r.code===failedCode&&r.status==='planned')??(failedCode===undefined?files.at(-1):undefined);
    if(row&&row.status==='planned')Object.assign(row,{status:'failed',reasonCode,...(hint?{hint}:{})});
    else files.push({code:failedCode??'',status:'failed',reasonCode,...(hint?{hint}:{})});
    return {status:'failed',files,stoppedAt:files.at(-1)!.code,...(notFound.length?{notFound}:{})};
  }
}

export function parseFileArguments(argv:readonly string[],env:NodeJS.ProcessEnv=process.env):{options:FileOptions}|{error:string}{
  const valued=new Set(['--student','--date','--version','--codes','--set','--replace-name','--replace-id','--edu-ops-bin','--pdftotext-bin','--print-dir','--rclone-bin','--config','--folders-config','--allow-root']);
  const testOnly=['--edu-ops-bin','--pdftotext-bin','--print-dir','--rclone-bin','--config','--folders-config','--allow-root'];
  const v=new Map<string,string>();let dryRun=false;let bookLinked=false;
  for(let i=0;i<argv.length;){
    const flag=argv[i]!;
    if(flag==='--dry-run'){dryRun=true;i++;continue;}
    if(flag==='--book-linked'){bookLinked=true;i++;continue;}
    if(!valued.has(flag)||i+1>=argv.length)return {error:'usage'};
    if(v.has(flag))return {error:'duplicate_option'};
    v.set(flag,argv[i+1]!);i+=2;
  }
  if(env.ACADEMY_GDRIVE_UPLOAD_TEST!=='1'&&testOnly.some(f=>v.has(f)))return {error:'test_override_refused'};
  for(const f of ['--student','--date','--version'])if(!v.get(f))return {error:f.slice(2)+'_required'};
  const upload={...(v.has('--rclone-bin')?{rcloneBin:v.get('--rclone-bin')!}:{}),...(v.has('--config')?{config:v.get('--config')!}:{}),
    ...(v.has('--folders-config')?{foldersConfig:v.get('--folders-config')!}:{}),...(v.has('--allow-root')?{allowRoots:[v.get('--allow-root')!]}:{})};
  return {options:{student:v.get('--student')!,date:v.get('--date')!,version:v.get('--version')!,dryRun,...(bookLinked?{bookLinked}:{}),
    ...(v.has('--codes')?{codes:v.get('--codes')!.split(',').map(s=>s.trim()).filter(Boolean)}:{}),...(v.has('--set')?{set:v.get('--set')!}:{}),
    ...(v.has('--replace-name')?{replaceName:v.get('--replace-name')!}:{}),...(v.has('--replace-id')?{replaceId:v.get('--replace-id')!}:{}),
    ...(v.has('--edu-ops-bin')?{eduOpsBin:v.get('--edu-ops-bin')!}:{}),...(v.has('--pdftotext-bin')?{pdftotextBin:v.get('--pdftotext-bin')!}:{}),
    ...(v.has('--print-dir')?{printDir:v.get('--print-dir')!}:{}),...(Object.keys(upload).length?{upload}:{})}};
}

if(import.meta.main){
  const parsed=parseFileArguments(process.argv.slice(2));
  const answer:FileAnswer|{status:'failed';reasonCode:string}='error' in parsed?{status:'failed',reasonCode:parsed.error}:await fileStudentPapers(parsed.options);
  process.stdout.write(JSON.stringify(answer)+'\n');
  process.exit(answer.status==='failed'?1:0);
}
