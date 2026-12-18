#!/usr/bin/env bun
/** `academy-gdrive-upload` (PC-R4 of docs/academy-mcp/specs/pc-executor.md; installed by scripts/install-worker.sh): the one host command that sends an Academy PDF to the teacher's Google
 * Drive, the same for Claude and for AGY. The report tools never upload (R16); this does, with a readback.
 *
 * - rclone is run with `--config /root/.config/rclone/rclone.conf` and the remote `gdrive-academy:` always, so a session whose `HOME`
 *   differs (AGY: `/root/.agy-accounts/b`) reads the same config as Claude. `--config <path>` and `RCLONE_CONFIG` replace the path in tests only
 *   (`ACADEMY_GDRIVE_UPLOAD_TEST=1`); in production either one refuses `test_override_refused`.
 * - The source is a regular, non-link `%PDF-` file under `<ownerArtifactsRoot>/official-reports/`, `<ownerArtifactsRoot>/print-pdfs/` or `/tmp/`.
 * - The target folder ID of each `--kind` (`course_book`, `cism`) is NOT in the source: it is read from the host-owned JSON file
 *   `/root/.config/edu-ops/gdrive-folders.json` (`{"book_report":"<drive folder id>","cism":"<drive folder id>"[,"student_paper_root":"<path>"]}`,
 *   a regular file, owner = this user or root, mode `0600` or stricter). Refusals: `gdrive_folders_config_missing`, `_insecure`, `_invalid`, `_override_forbidden`.
 *   `--folders-config <path>` / `ACADEMY_GDRIVE_FOLDERS_CONFIG` replace the path in tests only. `student_paper` is the path `<student_paper_root>/<student>` and, with `--date`, `<student_paper_root>/<student>/<YYYY-MM-DD>`
 *   (default root `04-학생별`), relative to the root of the remote `gdrive-academy:`, which is its `root_folder_id` when rclone.conf sets one (the folders are made first, `rclone mkdir`, which keeps what exists).
 * - A failed rclone run answers a fixed code read from its stderr (classifyRcloneError): `drive_quota_exceeded`, `drive_rate_limited`, `drive_auth_failed`,
 *   `drive_not_found`, else `rclone_failed`; the stderr and the paths are never put into the answer.
 * - The Drive file name is built here from the parts given, never taken from the source path.
 * - After `rclone copyto`, `rclone lsjson` of the folder must list that name once with `Size` equal to the local byte count.
 * Output: one JSON line `{status:'uploaded',driveFileId,fileName,folderId,bytes,sha256}` or `{status:'failed',reasonCode,...}` (exit 1).
 * No credential, token or config content is read or printed. Usage:
 *   academy-gdrive-upload --kind course_book --file <pdf> --student <name> --book <book> --period <period> --version <label>
 *   academy-gdrive-upload --kind cism --file <pdf> --period <period> --version <label>
 *   academy-gdrive-upload --kind student_paper --file <pdf> --student <name> --title <title> --version <label> [--date <YYYY-MM-DD>]
 *   academy-gdrive-upload --kind class_html --file <html> --folder <name[/name...]> --title <title> --version <label>
 *     (a class paper view with no student data, one .html file filed under 05-시험지/<folder>; the source must start with <!doctype html> or <html>; hotfix 2026-12-18)
 *   academy-gdrive-upload --kind class_pdf --file <pdf> --folder <name[/name...]> --title <title> --version <label>
 *     (a class paper such as a monthly exam with no student data, one .pdf file filed under 05-시험지/<folder>)
 *   academy-gdrive-upload --remove --kind class_html|class_pdf --folder <name[/name...]> --file-name <exact name> --drive-file-id <id>
 *     (the same trash move for a class file under 05-시험지)
 *   academy-gdrive-upload --remove --kind student_paper --student <name> [--date <YYYY-MM-DD>] --file-name <exact name> --drive-file-id <id>
 *     (a wrong upload goes to the Drive trash, restorable for 30 days; exactly one file of that name and ID must be listed; readback: gone)
 * Overrides for offline tests only (need ACADEMY_GDRIVE_UPLOAD_TEST=1): `--allow-root <dir>` (repeatable), `--rclone-bin <path>`, `--config <path>`,
 * `--folders-config <path>`, and the variables `RCLONE_CONFIG`, `ACADEMY_GDRIVE_FOLDERS_CONFIG`. */
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {isAbsolute,sep} from 'node:path';

export const RCLONE_REMOTE='gdrive-academy';
export const DEFAULT_RCLONE_CONFIG='/root/.config/rclone/rclone.conf';
export const OWNER_ARTIFACTS_ROOT='/opt/data/profiles/dc-gang-a-dev/artifacts';
export const DEFAULT_ALLOW_ROOTS=[OWNER_ARTIFACTS_ROOT+'/official-reports',OWNER_ARTIFACTS_ROOT+'/print-pdfs','/tmp'] as const;
export const DEFAULT_FOLDERS_CONFIG='/root/.config/edu-ops/gdrive-folders.json';
export const STUDENT_PAPER_ROOT='04-학생별';
const LESSON_DATE=/^20[0-9]{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])$/;
export const CLASS_PAPER_ROOT='05-시험지';
export type UploadKind='course_book'|'cism'|'student_paper'|'class_html'|'class_pdf';
/** The Drive folders of the teacher, read from the host-owned config file (never from this source). */
export interface DriveFolders {bookReport:string;cism:string;studentPaperRoot:string}
export interface UploadOptions {
  kind:UploadKind;file:string;folder?:string;student?:string;book?:string;title?:string;period?:string;version?:string;date?:string;
  config?:string;foldersConfig?:string;allowRoots?:readonly string[];rcloneBin?:string;env?:NodeJS.ProcessEnv;timeoutMs?:number;
}
export type UploadResult=
  |{status:'uploaded';driveFileId:string;fileName:string;folderId:string;bytes:number;sha256:string}
  |{status:'failed';reasonCode:string;fileName?:string;bytes?:number;remoteBytes?:number|null;hint?:string};
const MAX_BYTES=200*1024*1024;

export class UploadRefusal extends Error {constructor(readonly reasonCode:string){super(reasonCode);}}

const DRIVE_ID=/^[A-Za-z0-9_-]{10,100}$/;
const FOLDERS_MAX_BYTES=16*1024;
/** The Drive folders from the host-owned config file: regular non-link file of this user (or root), mode 0600 or stricter, JSON object with
 * non-empty Drive folder IDs. Nothing of the file is echoed in a refusal. */
export function loadDriveFolders(path:string):DriveFolders{
  if(!isAbsolute(path)||path.includes('\0'))throw new UploadRefusal('gdrive_folders_config_invalid');
  const uid=typeof process.getuid==='function'?process.getuid():undefined;
  const sound=(st:{isFile():boolean;mode:number;uid:number;nlink:number})=>st.isFile()&&(st.mode&0o077)===0&&st.nlink===1&&(uid===undefined||st.uid===uid||st.uid===0);
  let link;try{link=lstatSync(path);}catch(error){throw new UploadRefusal((error as NodeJS.ErrnoException).code==='ENOENT'||(error as NodeJS.ErrnoException).code==='ENOTDIR'?'gdrive_folders_config_missing':'gdrive_folders_config_insecure');}
  if(link.isSymbolicLink()||!sound(link))throw new UploadRefusal('gdrive_folders_config_insecure');
  let fd:number;try{fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);}catch{throw new UploadRefusal('gdrive_folders_config_insecure');}
  let text:string;
  try{
    const stat=fstatSync(fd);
    if(!sound(stat)||stat.ino!==link.ino||stat.dev!==link.dev)throw new UploadRefusal('gdrive_folders_config_insecure');
    if(stat.size>FOLDERS_MAX_BYTES)throw new UploadRefusal('gdrive_folders_config_invalid');
    const buffer=Buffer.alloc(stat.size);let got=0;
    while(got<stat.size){const n=readSync(fd,buffer,got,stat.size-got,got);if(n===0)break;got+=n;}
    text=buffer.subarray(0,got).toString('utf8');
  }finally{closeSync(fd);}
  let parsed:unknown;try{parsed=JSON.parse(text);}catch{throw new UploadRefusal('gdrive_folders_config_invalid');}
  if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed))throw new UploadRefusal('gdrive_folders_config_invalid');
  const o=parsed as Record<string,unknown>;
  const id=(key:string)=>{const v=o[key];if(typeof v!=='string'||!DRIVE_ID.test(v))throw new UploadRefusal('gdrive_folders_config_invalid');return v;};
  const bookReport=id('book_report'),cism=id('cism');
  let studentPaperRoot=STUDENT_PAPER_ROOT;
  if(o.student_paper_root!==undefined){
    const v=o.student_paper_root;
    if(typeof v!=='string'||v===''||v.length>200||v.startsWith('/')||v.endsWith('/')||/[\u0000-\u001f\u007f\\:*?"<>|]/.test(v)||v.split('/').some(seg=>seg===''||seg==='.'||seg==='..'))
      throw new UploadRefusal('gdrive_folders_config_invalid');
    studentPaperRoot=v.normalize('NFC');
  }
  return {bookReport,cism,studentPaperRoot};
}
/** Test overrides (`--config`, `RCLONE_CONFIG`, `--folders-config`, `ACADEMY_GDRIVE_FOLDERS_CONFIG`, `--allow-root`, `--rclone-bin`) need the test variable. */
function refuseOverrides(o:UploadOptions,env:NodeJS.ProcessEnv):void{
  if(env.ACADEMY_GDRIVE_UPLOAD_TEST==='1')return;
  if(o.foldersConfig!==undefined||env.ACADEMY_GDRIVE_FOLDERS_CONFIG!==undefined)throw new UploadRefusal('gdrive_folders_config_override_forbidden');
  if(o.config!==undefined||env.RCLONE_CONFIG!==undefined||o.allowRoots!==undefined||o.rcloneBin!==undefined)throw new UploadRefusal('test_override_refused');
}

/** The fix of a refused name part, put in the answer: the refusal names the part, this names the rule. */
const PART_RULE='at most 80 characters, no control characters, none of \\ : * ? " < > |, no leading dot and no "..";';
export const NAME_PART_HINT:Readonly<Record<string,string>>={
  title_invalid:`--title: ${PART_RULE} "/" is turned into "-" (DT/ZT -> DT-ZT).`,
  student_invalid:`--student: ${PART_RULE} no "/".`,book_invalid:`--book: ${PART_RULE} no "/".`,
  period_invalid:`--period: ${PART_RULE} no "/".`,version_invalid:`--version: ${PART_RULE} no "/".`,
};
/** One part of a Drive file name: printable, no path or control characters, no leading dot. */
function part(name:string,value:string|undefined):string{
  if(value===undefined||value.trim()==='')throw new UploadRefusal(name+'_required');
  const v=value.normalize('NFC').trim();
  if(v.length>80||/[\u0000-\u001f\u007f/\\:*?"<>|]/.test(v)||v.startsWith('.')||v.includes('..'))throw new UploadRefusal(name+'_invalid');
  return v;
}
/** The canonical Drive file name and the folder of one upload. */
export function driveTarget(o:Pick<UploadOptions,'kind'|'student'|'book'|'title'|'period'|'version'|'date'|'folder'>,folders:DriveFolders):{fileName:string;folderId?:string;folderPath?:string}{
  const version=part('version',o.version);
  if(o.kind==='course_book')return {fileName:`교재 학습 리포트 ${part('student',o.student)} ${part('book',o.book)} ${part('period',o.period)} (${version}).pdf`,folderId:folders.bookReport};
  if(o.kind==='cism')return {fileName:`CISM 주간 리포트 ${part('period',o.period)} (${version}).pdf`,folderId:folders.cism};
  if(o.kind==='student_paper'){
    const student=part('student',o.student);
    if(o.date!==undefined&&!LESSON_DATE.test(o.date))throw new UploadRefusal('date_invalid');
    // A title like 'DT/ZT' is a paper title, not a path: '/' becomes '-' (DT-ZT) rather than a refusal.
    return {fileName:`${student} ${part('title',o.title?.replace(/\//g,'-'))} (${version}).pdf`,folderPath:`${folders.studentPaperRoot}/${student}${o.date!==undefined?'/'+o.date:''}`};
  }
  if(o.kind==='class_html'||o.kind==='class_pdf'){
    // A class paper (no student data), one .html (class_html) or .pdf (class_pdf) file under 05-시험지: --folder is 1 to 4 plain folder names joined by "/".
    const segments=(o.folder??'').split('/').map(segment=>part('folder',segment));
    if(segments.length>4)throw new UploadRefusal('folder_invalid');
    return {fileName:`${part('title',o.title?.replace(/\//g,'-'))} (${version}).${o.kind==='class_html'?'html':'pdf'}`,folderPath:`${CLASS_PAPER_ROOT}/${segments.join('/')}`};
  }
  throw new UploadRefusal('kind_invalid');
}

/** The real path of a source PDF under an allowed root, its byte count and sha256. */
export function qualifiedSource(file:string,roots:readonly string[],html=false):{path:string;bytes:number;sha256:string}{
  if(!isAbsolute(file)||file.includes('\0')||!file.endsWith(html?'.html':'.pdf'))throw new UploadRefusal('source_path_invalid');
  let link;try{link=lstatSync(file);}catch{throw new UploadRefusal('source_missing');}
  if(link.isSymbolicLink()||!link.isFile())throw new UploadRefusal('source_not_regular_file');
  const real=realpathSync(file);
  const inside=roots.some(root=>{let r:string;try{r=realpathSync(root);}catch{return false;}return real.startsWith(r.endsWith(sep)?r:r+sep);});
  if(!inside)throw new UploadRefusal('source_outside_allowed_roots');
  const fd=openSync(real,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size<8||stat.size>MAX_BYTES)throw new UploadRefusal('source_size_invalid');
    const hash=createHash('sha256'),buffer=Buffer.alloc(1<<20);let total=0,head='';
    for(;;){const n=readSync(fd,buffer,0,buffer.length,null);if(n===0)break;if(total===0)head=buffer.subarray(0,html?256:5).toString(html?'utf8':'latin1');total+=n;hash.update(buffer.subarray(0,n));}
    if(html){if(!/^(?:\uFEFF)?\s*<(?:!doctype html|html)[\s>]/i.test(head))throw new UploadRefusal('source_not_html');}
    else if(head!=='%PDF-')throw new UploadRefusal('source_not_pdf');
    if(total!==stat.size)throw new UploadRefusal('source_changed_while_reading');
    return {path:real,bytes:total,sha256:hash.digest('hex')};
  }finally{closeSync(fd);}
}

/** The fixed reason code of a failed rclone run, read from its stderr (rclone retries a failed operation 3 times by default, so the
 * stderr can hold several attempts; the first rule that matches any line wins). The stderr itself (file names, paths, Drive messages)
 * is never put into a result: only the code. Order matters: a storage-quota refusal is also a 403, so it is tested before the rate
 * limits; the API's own `quotaExceeded` (a per-minute query quota, 403/429) is a rate limit, not a full Drive. */
export function classifyRcloneError(stderr:string):string{
  if(/storageQuotaExceeded|storage quota has been exceeded/i.test(stderr))return 'drive_quota_exceeded';
  if(/invalid_grant|invalid_client|unauthorized_client|oauth2: cannot fetch token|couldn't fetch token|failed to (?:get|refresh) token|token (?:has been )?(?:expired|revoked)|Error 401\b|\b401 Unauthorized|authError/i.test(stderr))return 'drive_auth_failed';
  if(/\bquotaExceeded\b|userRateLimitExceeded|rateLimitExceeded|dailyLimitExceeded|sharingRateLimitExceeded|Error 429\b|\b429 Too Many Requests|too many requests/i.test(stderr))return 'drive_rate_limited';
  if(/directory not found|object not found|file not found|notFound\b|Error 404\b|\b404 Not Found/i.test(stderr))return 'drive_not_found';
  return 'rclone_failed';
}
function run(bin:string,args:readonly string[],env:NodeJS.ProcessEnv,timeoutMs:number):Promise<string>{
  return new Promise((resolve,reject)=>execFile(bin,[...args],{encoding:'utf8',timeout:timeoutMs,maxBuffer:8*1024*1024,env},
    (error,stdout,stderr)=>error?reject(new UploadRefusal(error.killed===true?'rclone_failed':classifyRcloneError(String(stderr??'')))):resolve(stdout)));
}
type Listing={Name?:unknown;Size?:unknown;ID?:unknown;IsDir?:unknown};
function listing(text:string):Listing[]{
  let parsed:unknown;try{parsed=JSON.parse(text);}catch{throw new UploadRefusal('rclone_listing_unreadable');}
  if(!Array.isArray(parsed))throw new UploadRefusal('rclone_listing_unreadable');
  return parsed as Listing[];
}

export interface RemoveOptions {
  kind:'student_paper'|'class_html'|'class_pdf';student?:string;folder?:string;date?:string;fileName:string;driveFileId:string;
  config?:string;foldersConfig?:string;rcloneBin?:string;env?:NodeJS.ProcessEnv;timeoutMs?:number;
}
export type RemoveResult=
  |{status:'trashed';driveFileId:string;fileName:string;folderPath:string;restore:string}
  |{status:'failed';reasonCode:string;fileName?:string;matches?:number;hint?:string};
const REMOVE_HINT:Readonly<Record<string,string>>={
  drive_target_mismatch:'The folder must hold exactly one file of that name, and its ID must be --drive-file-id (the driveFileId of the upload answer). Nothing was moved.',
  drive_remove_readback_present:'The file is still listed after the move to trash; look in Drive before any retry.',
  file_name_invalid:'--file-name is the exact Drive file name ending in .pdf (.html for class_html; at most 200 characters, none of \\ / : * ? " < > |).',
  drive_file_id_invalid:'--drive-file-id is the driveFileId of the upload answer.',
};
/** Moves one student paper the agent uploaded by mistake to the Drive trash (restorable for 30 days), never deleting it for good:
 * the folder must list exactly one file of that name whose ID is the given one; after the move the name must be gone. */
export async function removeFromDrive(o:RemoveOptions):Promise<RemoveResult>{
  const fail=(reasonCode:string,extra:Record<string,unknown>={}):RemoveResult=>({status:'failed',reasonCode,fileName:o.fileName,...extra,...(REMOVE_HINT[reasonCode]!==undefined?{hint:REMOVE_HINT[reasonCode]}:{})});
  try{
    refuseOverrides({kind:o.kind,file:'',...(o.config!==undefined?{config:o.config}:{}),...(o.foldersConfig!==undefined?{foldersConfig:o.foldersConfig}:{}),...(o.rcloneBin!==undefined?{rcloneBin:o.rcloneBin}:{})},process.env);
    if(o.kind!=='student_paper'&&o.kind!=='class_html'&&o.kind!=='class_pdf')throw new UploadRefusal('kind_invalid');
    const name=typeof o.fileName==='string'?o.fileName.normalize('NFC'):'';
    if(name.length<5||name.length>200||!name.endsWith(o.kind==='class_html'?'.html':'.pdf')||/[\x00-\x1f\x7f/\\:*?"<>|]/.test(name)||name.startsWith('.')||name.includes('..'))return fail('file_name_invalid');
    if(typeof o.driveFileId!=='string'||!DRIVE_ID.test(o.driveFileId))return fail('drive_file_id_invalid');
    const folders=loadDriveFolders(o.foldersConfig??process.env.ACADEMY_GDRIVE_FOLDERS_CONFIG??DEFAULT_FOLDERS_CONFIG);
    // The folder of the upload: driveTarget checks student and date exactly as the upload did.
    const folderPath=driveTarget({kind:o.kind,title:'x',version:'x',...(o.student!==undefined?{student:o.student}:{}),...(o.folder!==undefined?{folder:o.folder}:{}),...(o.date!==undefined?{date:o.date}:{})},folders).folderPath!;
    const config=o.config??process.env.RCLONE_CONFIG??DEFAULT_RCLONE_CONFIG;
    if(!isAbsolute(config))throw new UploadRefusal('config_path_invalid');
    const bin=o.rcloneBin??'rclone',timeout=o.timeoutMs??180000;
    const env:NodeJS.ProcessEnv={PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:o.env?.HOME??process.env.HOME??'/root',RCLONE_CONFIG:config};
    const base=`${RCLONE_REMOTE}:${folderPath}`;
    // Names are compared in NFC so that an NFC and an NFD spelling of the same name count as two matches (refused), and rclone is told
    // not to normalise, so the path it deletes is the one listed.
    const list=async()=>listing(await run(bin,['lsjson','--files-only','--no-unicode-normalization','--config',config,base],env,timeout))
      .filter(e=>typeof e.Name==='string'&&e.Name.normalize('NFC')===name&&e.IsDir!==true);
    const before=await list();
    if(before.length!==1||before[0]!.ID!==o.driveFileId||before[0]!.Name!==name)return fail('drive_target_mismatch',{matches:before.length});
    // --drive-use-trash is rclone's default; it is pinned here so no config or variable can turn the move into a permanent delete.
    await run(bin,['deletefile','--drive-use-trash=true','--no-unicode-normalization','--config',config,`${base}/${name}`],env,timeout);
    if((await list()).length!==0)return fail('drive_remove_readback_present');
    return {status:'trashed',driveFileId:o.driveFileId,fileName:name,folderPath,restore:'In the Drive trash for 30 days; restore it there.'};
  }catch(error){
    return fail(error instanceof UploadRefusal?error.reasonCode:'remove_unavailable');
  }
}

/** Uploads one PDF and reads it back. Never throws for an expected refusal: the result carries `reasonCode`. */
export async function uploadToDrive(o:UploadOptions):Promise<UploadResult>{
  let fileName:string|undefined;
  try{
    refuseOverrides(o,process.env);
    const folders=loadDriveFolders(o.foldersConfig??process.env.ACADEMY_GDRIVE_FOLDERS_CONFIG??DEFAULT_FOLDERS_CONFIG);
    const target=driveTarget(o,folders);fileName=target.fileName;
    const source=qualifiedSource(o.file,o.allowRoots??DEFAULT_ALLOW_ROOTS,o.kind==='class_html');
    const config=o.config??process.env.RCLONE_CONFIG??DEFAULT_RCLONE_CONFIG;
    if(!isAbsolute(config))throw new UploadRefusal('config_path_invalid');
    const bin=o.rcloneBin??'rclone',timeout=o.timeoutMs??180000;
    // The environment is fixed: no HOME-dependent config, no inherited RCLONE_* option, the config path is both an option and the variable.
    const env:NodeJS.ProcessEnv={PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:o.env?.HOME??process.env.HOME??'/root',RCLONE_CONFIG:config};
    const where=target.folderId?{base:`${RCLONE_REMOTE}:`,flags:['--drive-root-folder-id',target.folderId],folderId:target.folderId,dir:''}
      :{base:`${RCLONE_REMOTE}:${target.folderPath}`,flags:[] as string[],folderId:o.kind==='class_html'||o.kind==='class_pdf'?target.folderPath!:folders.studentPaperRoot,dir:target.folderPath!};
    const common=['--config',config,...where.flags];
    const list=async()=>listing(await run(bin,['lsjson','--files-only',...common,where.base],env,timeout)).filter(e=>e.Name===fileName&&e.IsDir!==true);
    // A path target is made first (idempotent): `rclone lsjson` of a folder that does not exist yet is an error, not an empty list.
    if(target.folderPath!==undefined)await run(bin,['mkdir',...common,where.base],env,timeout);
    // Never overwrite: a name already in the folder refuses before any copy.
    if((await list()).length>0)throw new UploadRefusal('drive_file_exists');
    await run(bin,['copyto',...common,source.path,`${where.base}${target.folderId?'':'/'}${fileName}`],env,timeout);
    const after=await list();
    if(after.length!==1)return {status:'failed',reasonCode:after.length===0?'drive_readback_missing':'drive_readback_duplicate',fileName,bytes:source.bytes};
    const remote=after[0]!;
    if(remote.Size!==source.bytes)return {status:'failed',reasonCode:'drive_size_mismatch',fileName,bytes:source.bytes,remoteBytes:typeof remote.Size==='number'?remote.Size:null};
    if(typeof remote.ID!=='string'||remote.ID==='')return {status:'failed',reasonCode:'drive_readback_no_id',fileName,bytes:source.bytes};
    return {status:'uploaded',driveFileId:remote.ID,fileName,folderId:where.folderId,bytes:source.bytes,sha256:source.sha256};
  }catch(error){
    const reasonCode=error instanceof UploadRefusal?error.reasonCode:'upload_unavailable';
    return {status:'failed',reasonCode,...(fileName!==undefined?{fileName}:{}),...(NAME_PART_HINT[reasonCode]!==undefined?{hint:NAME_PART_HINT[reasonCode]}:{})};
  }
}

function parseArguments(argv:readonly string[]):{options:UploadOptions}|{error:string}{
  const valued=new Set(['--kind','--file','--folder','--student','--book','--title','--period','--version','--date','--config','--folders-config','--allow-root','--rclone-bin']);
  const values=new Map<string,string[]>();
  for(let i=0;i<argv.length;i+=2){
    const flag=argv[i]!;
    if(!valued.has(flag)||i+1>=argv.length)return {error:'usage'};
    values.set(flag,[...(values.get(flag)??[]),argv[i+1]!]);
  }
  for(const [flag,list] of values)if(list.length>1&&flag!=='--allow-root')return {error:'duplicate_option'};
  const one=(flag:string)=>values.get(flag)?.[0];
  const kind=one('--kind');
  if(kind!=='course_book'&&kind!=='cism'&&kind!=='student_paper'&&kind!=='class_html'&&kind!=='class_pdf')return {error:'kind_invalid'};
  const file=one('--file');if(file===undefined)return {error:'source_path_invalid'};
  const testing=process.env.ACADEMY_GDRIVE_UPLOAD_TEST==='1';
  if(!testing&&values.has('--folders-config')||!testing&&process.env.ACADEMY_GDRIVE_FOLDERS_CONFIG!==undefined)return {error:'gdrive_folders_config_override_forbidden'};
  if(!testing&&(values.has('--allow-root')||values.has('--rclone-bin')||values.has('--config')||process.env.RCLONE_CONFIG!==undefined))return {error:'test_override_refused'};
  const o:UploadOptions={kind,file,
    ...(one('--student')!==undefined?{student:one('--student')!}:{}),...(one('--folder')!==undefined?{folder:one('--folder')!}:{}),...(one('--book')!==undefined?{book:one('--book')!}:{}),
    ...(one('--title')!==undefined?{title:one('--title')!}:{}),...(one('--period')!==undefined?{period:one('--period')!}:{}),
    ...(one('--version')!==undefined?{version:one('--version')!}:{}),...(one('--date')!==undefined?{date:one('--date')!}:{}),...(one('--config')!==undefined?{config:one('--config')!}:{}),...(one('--folders-config')!==undefined?{foldersConfig:one('--folders-config')!}:{}),
    ...(values.has('--allow-root')?{allowRoots:values.get('--allow-root')!}:{}),...(one('--rclone-bin')!==undefined?{rcloneBin:one('--rclone-bin')!}:{})};
  return {options:o};
}

function parseRemove(argv:readonly string[]):{options:RemoveOptions}|{error:string}{
  const valued=new Set(['--kind','--student','--folder','--date','--file-name','--drive-file-id','--config','--folders-config','--rclone-bin']);
  const values=new Map<string,string>();
  for(let i=0;i<argv.length;i+=2){
    const flag=argv[i]!;
    if(!valued.has(flag)||i+1>=argv.length)return {error:'usage'};
    if(values.has(flag))return {error:'duplicate_option'};
    values.set(flag,argv[i+1]!);
  }
  const rkind=values.get('--kind');
  if(rkind!=='student_paper'&&rkind!=='class_html'&&rkind!=='class_pdf')return {error:'kind_invalid'};
  const testing=process.env.ACADEMY_GDRIVE_UPLOAD_TEST==='1';
  if(!testing&&(values.has('--folders-config')||values.has('--config')||values.has('--rclone-bin')))return {error:'test_override_refused'};
  const o:RemoveOptions={kind:rkind,...(rkind==='student_paper'?{student:values.get('--student')??''}:{folder:values.get('--folder')??''}),fileName:values.get('--file-name')??'',driveFileId:values.get('--drive-file-id')??'',
    ...(values.has('--date')?{date:values.get('--date')!}:{}),...(values.has('--config')?{config:values.get('--config')!}:{}),
    ...(values.has('--folders-config')?{foldersConfig:values.get('--folders-config')!}:{}),...(values.has('--rclone-bin')?{rcloneBin:values.get('--rclone-bin')!}:{})};
  return {options:o};
}

if(import.meta.main&&process.argv[2]==='--remove'){
  const parsed=parseRemove(process.argv.slice(3));
  const result:RemoveResult='error' in parsed?{status:'failed',reasonCode:parsed.error}:await removeFromDrive(parsed.options);
  process.stdout.write(JSON.stringify(result)+'\n');
  process.exit(result.status==='trashed'?0:1);
}else if(import.meta.main){
  const parsed=parseArguments(process.argv.slice(2));
  const result:UploadResult|{status:'failed';reasonCode:string}='error' in parsed?{status:'failed',reasonCode:parsed.error}:await uploadToDrive(parsed.options);
  process.stdout.write(JSON.stringify(result)+'\n');
  process.exit(result.status==='uploaded'?0:1);
}
