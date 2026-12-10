import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {chmodSync,closeSync,constants,fstatSync,linkSync,openSync,unlinkSync,writeSync} from 'node:fs';
import {lstat,mkdir,open,readFile,realpath,rename,stat,unlink} from 'node:fs/promises';
import {dirname,isAbsolute,join,parse,resolve,sep} from 'node:path';
import {dlopen,FFIType} from 'bun:ffi';
import {sshOptionArgv} from './ssh-argv.ts';

/** The PC executor (specs/academy-mcp/pc-executor.md): one official StudyQ report PDF made by the original
 * `StudyQReport.exe` on the user's Windows PC, reached over streaming `ssh -T` with fixed argv only (0 scp).
 * Inv#1 uses a fixed `-EncodedCommand` bootstrap (~2,000 assembled SSH chars << cmd.exe 8,191) that defines an
 * overlapped-capable stdin reader (`AcaIn`, required because OpenSSH_for_Windows_9.5p2 opens child stdin with
 * FILE_FLAG_OVERLAPPED where synchronous `[Console]::In.ReadLine()` hangs indefinitely), emits `__ACADEMY_READY__`,
 * reads the fixed PowerShell program up to `__ACADEMY_SCRIPT_END__`, and shares `[AcaIn]` for the framed CP949 JSON
 * payload (`__ACADEMY_PAYLOAD_END__`) and post-`__ACADEMY_END__` commit/cleanup ACK. */

export const PC_REPORT_TYPES={course_book:22,cism:200,diag:20,new_diag:19,formative:17,ganga:16,na_score:18,smart_book:21} as const;
export type PcReportType=keyof typeof PC_REPORT_TYPES;
export const PC_ERROR_CODES=['pc_unreachable','pc_host_key_mismatch','pc_executor_failed','pc_executor_timeout','pc_output_invalid','pc_input_unencodable'] as const;
export type PcErrorCode=typeof PC_ERROR_CODES[number];
export type PcCleanup='done'|'incomplete'|'uncertain';

const CLEANUP_RANK:Record<PcCleanup,number>={done:0,incomplete:1,uncertain:2};
export function worstPcCleanup(a:PcCleanup,b:PcCleanup):PcCleanup{
  return CLEANUP_RANK[a]>=CLEANUP_RANK[b]?a:b;
}

export class PcExecutorError extends Error {
  constructor(code:string,readonly pcCleanup?:PcCleanup,readonly diagnostic?:PcDiagnostic,readonly evidenceLocator?:string){
    super(code);
    this.name='PcExecutorError';
  }
}

export const PC_OUTPUT_DETAIL_CODES=['pc_result_not_ok','pc_pdf_not_named','pc_page_count_invalid','pc_pdf_size_exceeded','pc_pdf_header_or_producer_invalid','pc_stream_invalid','pc_pdf_not_streamed'] as const;
export interface PcOutputDiagnostic {detailCode:typeof PC_OUTPUT_DETAIL_CODES[number];resultStatus:string;pdfListCount:number|null;pdfTypes:string[]}
export interface PcBusyDiagnostic {detailCode:'pc_busy';busyReason:string}
export type PcDiagnostic=PcOutputDiagnostic|PcBusyDiagnostic;

const PC_BUSY_STATIC_REASONS=new Set(['lock','pdfinfo','examsetinfo','reportinfo','resultinfo','pdf']);
export function sanitizePcBusyReason(raw:string):string|null{
  const trimmed=raw.trim();
  if(PC_BUSY_STATIC_REASONS.has(trimmed))return trimmed;
  if(trimmed.startsWith('proc:')){
    const exe=trimmed.slice(5);
    if((PC_ALL_PROGRAMS as readonly string[]).includes(exe))return 'proc:'+exe;
  }
  return null;
}

export function pcBusyDiagnostic(raw:string|null):PcBusyDiagnostic|undefined{
  const reason=raw?sanitizePcBusyReason(raw):null;
  return reason?{detailCode:'pc_busy',busyReason:reason}:undefined;
}

export function pcOutputDiagnostic(detailCode:PcOutputDiagnostic['detailCode'],result:Record<string,unknown>|null):PcOutputDiagnostic{
  const list=result&&Array.isArray(result.pdf_list)?result.pdf_list:null;
  const word=(v:unknown)=>typeof v==='string'&&/^[A-Za-z0-9_]{1,24}$/.test(v)?v:typeof v;
  return {detailCode,resultStatus:result===null?'absent':word(result.result),pdfListCount:list?list.length:null,
    pdfTypes:(list??[]).slice(0,8).map(e=>e&&typeof e==='object'?word((e as Record<string,unknown>).pdf_type):'non_object')};
}

export const pcDiagnosticOf=(error:unknown):{pcDiagnostic:PcDiagnostic}|Record<string,never>=>
  error instanceof PcExecutorError&&error.diagnostic?{pcDiagnostic:error.diagnostic}:{};

export interface ReportInfoKeys {testingNo?:string;bookCode?:string;paperNo?:string;studentKey?:string;classNo?:string;applyCode?:string}
export interface PcRenderInput {reportType:PcReportType;keys:ReportInfoKeys;blockData:Record<string,unknown>;outputPath:string}
export interface PcRendered {status:'rendered';pages:number;sha256:string;outputPath:string;pcCleanup:PcCleanup;escapedCharacters:number}
export interface PcExecutor {
  render(input:PcRenderInput):Promise<PcRendered>;
  renderUnlocked?(input:PcRenderInput,deadline?:number):Promise<PcRendered>;
  lockDir?:string;
}

export const PC_REMOTE_DIR='AppData/Roaming/otwoline/studyq/report';
const PS_REMOTE_DIR='AppData\\Roaming\\otwoline\\studyq\\report';
export const PC_WIN_LOCK_REL='AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';
export const PC_ALL_PROGRAMS=['StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge'] as const;
export const PC_EXE_DIR=/^[A-Za-z]:\\[A-Za-z0-9 ()._\\-]+$/;
export const PC_TARGET=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
export const PC_PDF_NAME=/^[0-9]{17}\.pdf$/;
export const MAX_PDF_BYTES=64*1024*1024;
export const MAX_CP949_PAYLOAD_BYTES=4*1024*1024;
export const STREAM_CHUNK_BYTES=49152;
export const MAX_STREAM_LINE_BYTES=1024*1024;
export const MAX_CONTROL_PAYLOAD_BYTES=4*1024*1024;
export const MAX_CAPTURE_BYTES=64*1024;
export const MAX_SSH_COMMAND_CHARS=7500;
const EXE_WAIT_MS_DEFAULT=120000,EXE_TIMEOUT_EXIT=124;
const EXE_TIMEOUT_WORD='pc-executor-timeout',BUSY_WORD='pc-busy';

/** Fixed Inv#1 `-EncodedCommand` bootstrap: defines `AcaIn` (overlapped-pipe `FileStream(h,Read,4096,true)` with sync
 * fallback so `OpenSSH_for_Windows_9.5p2` overlapped stdin never deadlocks), emits `__ACADEMY_READY__` (0 writes),
 * reads full readable PS script via `[AcaIn]::ReadLine()` until `__ACADEMY_SCRIPT_END__` (bad EOF -> exit 2, 0 writes),
 * then invokes the script sharing `[AcaIn]`. */
export const PS_BOOTSTRAP=
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';"
  +"Add-Type -TypeDefinition 'using System;using System.IO;using System.Text;using System.Runtime.InteropServices;using Microsoft.Win32.SafeHandles;public static class AcaIn{[DllImport(\"kernel32.dll\")]static extern IntPtr GetStdHandle(int n);static StreamReader R;static AcaIn(){var h=new SafeFileHandle(GetStdHandle(-10),false);FileStream f;try{f=new FileStream(h,FileAccess.Read,4096,true);}catch{f=new FileStream(h,FileAccess.Read,4096,false);}R=new StreamReader(f,Encoding.UTF8,false,4096,true);}public static string ReadLine(){return R.ReadLine();}}';"
  +"[Console]::Out.WriteLine('__ACADEMY_READY__');[Console]::Out.Flush();"
  +"$b=[Text.StringBuilder]::new();$g=$false;"
  +"while(($l=[AcaIn]::ReadLine())-ne$null){if($l-eq'__ACADEMY_SCRIPT_END__'){$g=$true;break};[void]$b.AppendLine($l)};"
  +"if(-not$g){exit 2};&([scriptblock]::Create($b.ToString()))";

const numberWord=(value:string|undefined)=>value!==undefined&&/^[0-9]{1,64}$/.test(value)?value.replace(/^0+(?=\d)/,''):'0';

/**
 * What StudyQReport.exe report_type 17 (formative) dereferences without a check, read from the exe (Ghidra, FUN_0041b220 and its
 * page functions FUN_0041c730 ... FUN_00421880; see re/REPORT-3.md): every block1..block13 is read from its first row, and block1
 * row 1 carries columns 1-4 (title, date, name, school logo URL that the exe downloads and draws). A missing row or logo crashes
 * the exe (0xc0000005 in StudyQReport.exe or LIBHPDF.DLL) and it writes no result. Answers the missing parts as fixed words.
 */
export function formativeInputGaps(blockData:Record<string,unknown>):string[]{
  const gaps:string[]=[];
  for(let n=1;n<=13;n++){const rows=blockData['block'+n];if(!Array.isArray(rows)||rows.length===0||rows[0]===null||typeof rows[0]!=='object'||Array.isArray(rows[0]))gaps.push('block'+n);}
  const first=Array.isArray(blockData.block1)?blockData.block1[0] as Record<string,unknown>|undefined:undefined;
  if(first&&typeof first==='object'&&!Array.isArray(first))for(const c of ['2','3','4'])if(typeof first[c]!=='string'||(first[c] as string).trim()==='')gaps.push('block1.'+c);
  return gaps;
}

export function reportInfo(reportType:PcReportType,keys:ReportInfoKeys,blockData:Record<string,unknown>):{text:string;escaped:number}{
  if(!Object.hasOwn(PC_REPORT_TYPES,reportType))throw new PcExecutorError('pc_executor_failed');
  if(blockData===null||typeof blockData!=='object'||Array.isArray(blockData))throw new PcExecutorError('pc_executor_failed');
  // Never start the exe on a formative input it crashes on (it would leave the teacher's PC to Windows Error Reporting).
  if(reportType==='formative'&&formativeInputGaps(blockData).length)throw new PcExecutorError('formative_source_incomplete');
  // formative (FaView) answers JSON null cells (an item's unset column); StudyQReport reads every cell as a string, so a null
  // becomes the empty string the LMS page shows for it. The other types stay verbatim (they render as answered).
  const block=cp949JsonText(reportType==='formative'?JSON.stringify(blockData,(_k,v:unknown)=>v===null?'':v):JSON.stringify(blockData));
  return {text:'{"testing_no":'+numberWord(keys.testingNo)+',"book_code":'+numberWord(keys.bookCode)+',"p_no":'+numberWord(keys.paperNo)
    +',"pri_no":'+numberWord(keys.studentKey)+',"cls_no":'+numberWord(keys.classNo)+',"apply_code":'+numberWord(keys.applyCode)
    +',"report_type":'+PC_REPORT_TYPES[reportType]+',"block_data":'+block.text+'}',escaped:block.escaped};
}

export const reportInfoText=(reportType:PcReportType,keys:ReportInfoKeys,blockData:Record<string,unknown>)=>reportInfo(reportType,keys,blockData).text;

let cp949:Map<number,number>|null=null;
function cp949Table(){
  if(cp949)return cp949;
  const decoder=new TextDecoder('euc-kr'),table=new Map<number,number>();
  for(let lead=0x81;lead<=0xfe;lead++)for(let trail=0x41;trail<=0xfe;trail++){
    const text=decoder.decode(new Uint8Array([lead,trail]));
    if(text.length===1&&text!=='\ufffd'&&!table.has(text.codePointAt(0)!))table.set(text.codePointAt(0)!,lead<<8|trail);
  }
  return cp949=table;
}

export function encodeCp949(text:string):Buffer{
  const table=cp949Table(),out:number[]=[];
  for(const char of text){
    const code=char.codePointAt(0)!;
    if(code<0x80){out.push(code);continue;}
    const bytes=table.get(code);
    if(bytes===undefined)throw new PcExecutorError('pc_input_unencodable');
    out.push(bytes>>8,bytes&0xff);
  }
  return Buffer.from(out);
}

export function cp949JsonText(text:string):{text:string;escaped:number}{
  const table=cp949Table();let escaped=0,out='';
  for(const char of text){
    const code=char.codePointAt(0)!;
    if(code<0x80||table.has(code)){out+=char;continue;}
    escaped++;
    for(let i=0;i<char.length;i++)out+='\\u'+char.charCodeAt(i).toString(16).padStart(4,'0');
  }
  return {text:escaped?out:text,escaped};
}

export const decodeCp949=(bytes:Uint8Array)=>new TextDecoder('euc-kr',{fatal:true}).decode(bytes);

export function pdfProducer(bytes:Buffer):string|null{
  const text=bytes.toString('latin1');
  const literal=/\/Producer\s*\(((?:\\[\s\S]|[^\\)])*)\)/.exec(text);
  if(literal)return literal[1]!.replace(/\\(\r\n|\n|\r|[0-7]{1,3}|[\s\S])/g,(_,e:string)=>{
    if(/^[0-7]+$/.test(e))return String.fromCharCode(parseInt(e,8)&0xff);
    return ({n:'\n',r:'\r',t:'\t',b:'\b',f:'\f'} as Record<string,string>)[e]??(/^[\r\n]+$/.test(e)?'':e);
  });
  const hex=/\/Producer\s*<([0-9A-Fa-f\s]*)>/.exec(text);
  if(!hex)return null;
  const digits=hex[1]!.replace(/\s+/g,'');
  return Buffer.from(digits.length%2?digits+'0':digits,'hex').toString('latin1');
}

export const PC_PDF_PRODUCER='Haru Free PDF Library';

// Shared readable PowerShell 5.1 helpers (sent over stdin to PS_BOOTSTRAP; never contains __ACADEMY_SCRIPT_END__).
// All function names use an `Aca*` prefix so none collide with Windows PowerShell built-in aliases (such as `h` -> Get-History).
// Deletion opens the target exclusively (GENERIC_READ|DELETE, FileShare.None), verifies processes and in-handle SHA-256,
// and marks FileDispositionInfo only on that verified handle (zero TOCTOU between hash verification and delete-on-close).
export const PS_COMMON_HELPERS=[
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';",
  "$ex=@('StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge');",
  "$lk=Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';",
  "$e9=[Text.Encoding]::GetEncoding(949);$e8=[Text.Encoding]::UTF8;",
  "$acaFsCs='using System;using System.Runtime.InteropServices;using Microsoft.Win32.SafeHandles;public static class AcaFs{[StructLayout(LayoutKind.Sequential)]public struct DISP{public byte DeleteFile;}[DllImport(\"kernel32.dll\",CharSet=CharSet.Unicode,SetLastError=true)]static extern SafeFileHandle CreateFileW(string n,uint a,uint s,IntPtr sa,uint cd,uint f,IntPtr t);[DllImport(\"kernel32.dll\",SetLastError=true)]static extern bool SetFileInformationByHandle(SafeFileHandle h,int c,ref DISP d,uint sz);public static SafeFileHandle OpenEx(string p){return CreateFileW(p,0x80010000u,0u,IntPtr.Zero,3u,0x00200080u,IntPtr.Zero);}public static bool MarkDelete(SafeFileHandle h){DISP d=new DISP();d.DeleteFile=1;return SetFileInformationByHandle(h,4,ref d,1u);}}';",
  "function AcaOut($s){[Console]::Out.WriteLine($s);[Console]::Out.Flush()}",
  "function AcaProc{Get-Process -Name $ex -ErrorAction SilentlyContinue}",
  "function AcaHashBytes($bytes){$s=[Security.Cryptography.SHA256]::Create();try{[BitConverter]::ToString($s.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()}finally{$s.Dispose()}}",
  "function AcaHash($p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}",
  "function AcaReadMeta($p){if(-not [IO.File]::Exists($p)){return @{exists=$false;size=0;mtime=0;sha256='';bytes=$null}};$q=Get-Item -LiteralPath $p;$b=[IO.File]::ReadAllBytes($p);@{exists=$true;size=$b.Length;mtime=$q.LastWriteTimeUtc.Ticks;sha256=(AcaHashBytes $b);bytes=$b}}",
  "function AcaMeta($p){$x=AcaReadMeta $p;@{exists=$x.exists;size=$x.size;mtime=$x.mtime;sha256=$x.sha256}}",
  "function AcaStream($tag,$bytes){$o=0;while($o -lt $bytes.Length){$n=[Math]::Min(49152,$bytes.Length-$o);AcaOut ($tag+'_CHUNK__:'+[Convert]::ToBase64String($bytes,$o,$n));$o+=$n};AcaOut ($tag+'__:ok')}",
  "function AcaDel($p,$sh){if(-not $p -or -not [IO.File]::Exists($p)){return 'ok'};if(-not $sh -or $sh.Length -ne 64){return 'interference'};if((AcaProc)){return 'interference'};try{if(([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) -ne 0){return 'interference'}}catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{return 'ok'}catch{return 'failed'};if(-not ('AcaFs' -as [type])){Add-Type -TypeDefinition $acaFsCs};$h=[AcaFs]::OpenEx($p);if($h.IsInvalid){$e=[Runtime.InteropServices.Marshal]::GetLastWin32Error();if($e -eq 2 -or $e -eq 3){return 'ok'};return 'failed'};$fs=$null;try{$fs=[IO.FileStream]::new($h,[IO.FileAccess]::Read,4096,$false);if((AcaProc)){return 'interference'};$sha=[Security.Cryptography.SHA256]::Create();try{$got=[BitConverter]::ToString($sha.ComputeHash($fs)).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()};if($got -ne $sh){return 'interference'};if((AcaProc)){return 'interference'};if([AcaFs]::MarkDelete($h)){return 'ok'}else{return 'failed'}}catch{return 'failed'}finally{if($fs){$fs.Dispose()}elseif($h){$h.Dispose()}}}",
  "function AcaReadPayload{$pl=[AcaIn]::ReadLine();if($pl -eq $null -or [AcaIn]::ReadLine() -ne '__ACADEMY_PAYLOAD_END__'){exit 2};$po=$pl|ConvertFrom-Json;$raw=[Convert]::FromBase64String([string]$po.b64);if($raw.Length -gt 4194304){exit 2};$null=($e9.GetString($raw)|ConvertFrom-Json);return ,$raw}",
].join('\n');

export function psStopProofLock(stopProofMs:number,busyExit=4){
  const ms=Math.max(1,Math.min(5000,Math.floor(stopProofMs)));
  return [
    "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($lk))|Out-Null;",
    "$sw=[Diagnostics.Stopwatch]::StartNew();$lf=$null;",
    "while($true){",
    "  if(-not $lf){try{$lf=[IO.File]::Open($lk,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}catch{}}",
    "  if($lf -and -not (AcaProc)){break}",
    `  if($sw.ElapsedMilliseconds -ge ${ms}){$bp0=@(AcaProc);$br=if(-not $lf){'lock'}elseif($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}else{'lock'};if($lf){$lf.Close()};AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '${BUSY_WORD}';exit ${busyExit}}`,
    "  Start-Sleep -Milliseconds 100",
    "}",
  ].join('\n');
}

export function psStopProofOnly(stopProofMs=5000){
  const ms=Math.max(1,Math.min(5000,Math.floor(stopProofMs)));
  return "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';"
    +"$ex=@('StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge');"
    +"$lk=Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';"
    +"$sw=[Diagnostics.Stopwatch]::StartNew();$lf=$null;"
    +"try{while($true){$held=$false;"
    +"if([IO.File]::Exists($lk)){try{$lf=[IO.File]::Open($lk,'Open','Read','None')}catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{}catch{$held=$true}};"
    +"if(-not $held -and -not(Get-Process -Name $ex -ErrorAction SilentlyContinue)){break};"
    +"if($lf){try{$lf.Close()}catch{};$lf=$null};"
    +"if($sw.ElapsedMilliseconds -ge "+ms+"){exit 4};Start-Sleep -Milliseconds 100};"
    +"[Console]::Out.WriteLine('__ACADEMY_STOP_PROOF__:ok');[Console]::Out.Flush();exit 0}"
    +"finally{if($lf){try{$lf.Close()}catch{}}}";
}

export const pcScripts={
  bootstrap:()=>PS_BOOTSTRAP,
  render:(exeDir:string,exeWaitMs=EXE_WAIT_MS_DEFAULT,afterTimeoutMs=5000,stopProofMs=5000)=>{
    if(!PC_EXE_DIR.test(exeDir))throw new PcExecutorError('pc_executor_arguments_invalid');
    const wait=Math.max(1,Math.floor(exeWaitMs)),delay=Math.max(0,Math.floor(afterTimeoutMs));
    return [
      PS_COMMON_HELPERS,
      `$d=Join-Path $env:USERPROFILE '${PS_REMOTE_DIR}';$r=Join-Path $d 'report_result.info';$i=Join-Path $d 'report.info';$ed='${exeDir}';`,
      "$raw=AcaReadPayload;$ish=AcaHashBytes $raw;",
      "$rh=$null;$lf=$null;",
      "try{",
      psStopProofLock(stopProofMs),
      "[IO.Directory]::CreateDirectory($d)|Out-Null;",
      "$bp=@(Get-ChildItem -LiteralPath $d -File|Where-Object{$_.Name -like '*.pdf'}|ForEach-Object{$_.Name});",
      "$bm=AcaMeta $r;$bj=$e8.GetBytes((@{pdfs=$bp;result=$bm}|ConvertTo-Json -Compress -Depth 4));AcaStream '__ACADEMY_BEFORE' $bj;",
      "[IO.File]::WriteAllBytes($i,$raw);$rh=[IO.File]::Open($i,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]'Read,Delete');",
      "AcaOut '__ACADEMY_SENT__';",
      `$p=Start-Process -FilePath ($ed+'\\StudyQReport.exe') -WorkingDirectory $ed -PassThru;$to=-not $p.WaitForExit(${wait});`,
      `if($to){Stop-Process -Id $p.Id -Force;AcaOut '${EXE_TIMEOUT_WORD}';if(${delay} -gt 0){Start-Sleep -Milliseconds ${delay}}}`,
      `$bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}elseif([IO.File]::Exists($i) -and (AcaHash $i) -ne $ish){'reportinfo'}else{''};if($br){AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '${BUSY_WORD}';AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}`,
      "$rm=AcaReadMeta $r;$rb=$null;$rNew=$false;",
      "if($rm.exists -and -not($bm.exists -and $rm.size -eq $bm.size -and $rm.mtime -eq $bm.mtime -and $rm.sha256 -eq $bm.sha256)){$rNew=$true;$rb=$rm.bytes;AcaStream '__ACADEMY_RESULT' $rb}else{AcaOut '__ACADEMY_RESULT__:-'}",
      "$rj=$null;if($rb){try{$rj=$e9.GetString($rb)|ConvertFrom-Json}catch{}}",
      "$np=$null;if($rj -and $rj.pdf_list -ne $null -and @($rj.pdf_list).Count -eq 1){$c=@($rj.pdf_list)[0].pdf_file;if($c -is [string] -and $c -cmatch '^[0-9]{17}\\.pdf$' -and ($bp -notcontains $c)){$np=$c}}",
      "$okPdf=$false;$pf=$null;if(-not $to -and $np -and $rj.result -eq 'ok' -and @($rj.pdf_list)[0].pdf_type -eq 'report' -and (@($rj.pdf_list)[0].page_cnt -is [int] -or @($rj.pdf_list)[0].page_cnt -is [long]) -and @($rj.pdf_list)[0].page_cnt -ge 1){$pf=Join-Path $d $np;if([IO.File]::Exists($pf)){if((Get-Item -LiteralPath $pf).Length -le 67108864){$okPdf=$true}else{AcaOut '__ACADEMY_SIZE_EXCEEDED__'}}}",
      "$psh='';",
      "if($okPdf){",
      "  $sha=[Security.Cryptography.SHA256]::Create();$buf=New-Object byte[] 49152;$fs=[IO.File]::Open($pf,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);",
      "  try{while(($n=$fs.Read($buf,0,49152)) -gt 0){[void]$sha.TransformBlock($buf,0,$n,$buf,0);AcaOut ('__ACADEMY_CHUNK__:'+[Convert]::ToBase64String($buf,0,$n))}}finally{$fs.Close()}",
      "  [void]$sha.TransformFinalBlock($buf,0,0);$psh=[BitConverter]::ToString($sha.Hash).Replace('-','').ToLowerInvariant();$sha.Dispose();",
      "  AcaOut ('__ACADEMY_END__:'+$psh);",
      "  $ack=[AcaIn]::ReadLine();if($ack -ne '__ACADEMY_ACK_COMMIT__' -and $ack -ne '__ACADEMY_ACK_CLEANUP__'){exit 6}",
      "  $bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}elseif([IO.File]::Exists($i) -and (AcaHash $i) -ne $ish){'reportinfo'}elseif($rNew -and [IO.File]::Exists($r) -and (AcaHash $r) -ne $rm.sha256){'resultinfo'}elseif([IO.File]::Exists($pf) -and (AcaHash $pf) -ne $psh){'pdf'}else{''};if($br){AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}",
      "}",
      "if($rh){$rh.Close();$rh=$null}",
      "if($np){$pf=Join-Path $d $np;if(-not $psh -and [IO.File]::Exists($pf)){$psh=AcaHash $pf};$st1=AcaDel $pf $psh;if($st1 -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};$st2=if($rNew){AcaDel $r $rm.sha256}else{'ok'};if($st2 -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};$st3=AcaDel $i $ish;if($st3 -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};AcaOut ('__ACADEMY_CLEANUP__:'+$(if($st1 -eq 'ok' -and $st2 -eq 'ok' -and $st3 -eq 'ok'){'done'}else{'incomplete'}))}",
      "elseif($to){AcaOut '__ACADEMY_CLEANUP__:incomplete'}",
      "else{$st3=AcaDel $i $ish;$nw=@(Get-ChildItem -LiteralPath $d -File|Where-Object{$_.Name -like '*.pdf' -and ($bp -notcontains $_.Name)});$left=($rNew -and [IO.File]::Exists($r)) -or $nw.Count -gt 0;AcaOut ('__ACADEMY_CLEANUP__:'+$(if($st3 -eq 'ok'){if($left){'incomplete'}else{'done'}}else{'uncertain'}));if($st3 -eq 'interference'){exit 5}}",
      `exit $(if($to){${EXE_TIMEOUT_EXIT}}else{0})`,
      "}finally{if($rh){try{$rh.Close()}catch{}};if($lf){try{$lf.Close()}catch{}}}",
    ].join('\n');
  },
  stopProof:(stopProofMs=5000)=>psStopProofOnly(stopProofMs),
};

export const powershellWords=(script:string)=>'powershell -NoProfile -NonInteractive -EncodedCommand '+Buffer.from(script,'utf16le').toString('base64');

export function assembledSshCommandLength(sshPath:string,words:readonly string[],target:string,script:string):number{
  return [sshPath,...words,'-T',target,powershellWords(script)].join(' ').length;
}

export function assertSshCommandLength(sshPath:string,words:readonly string[],target:string,script:string):void{
  if(assembledSshCommandLength(sshPath,words,target,script)>MAX_SSH_COMMAND_CHARS)throw new PcExecutorError('pc_executor_arguments_invalid');
}

export function frameScriptAndPayload(script:string,payloadBytes:Buffer):string{
  if(script.includes('__ACADEMY_SCRIPT_END__'))throw new PcExecutorError('pc_executor_arguments_invalid');
  const payloadLine=JSON.stringify({b64:payloadBytes.toString('base64')});
  return script+'\n__ACADEMY_SCRIPT_END__\n'+payloadLine+'\n__ACADEMY_PAYLOAD_END__\n';
}

export interface PcExecutorConfig {target:string;identityFile:string;knownHostsFile:string;exeDir:string;lockDir:string}
export interface PcExecutorOptions {
  sshPath?:string;
  scpPath?:string;
  stepTimeoutMs?:number;
  deadlineMs?:number;
  afterTimeoutDelayMs?:number;
  lockPollMs?:number;
  exeWaitMs?:number;
  recoveryGraceMs?:number;
  stopProofMs?:number;
}
export interface Ran {code:number|null;stdout:string;stderr:string;timedOut:boolean;failedToStart:boolean}
export interface SshStreamControls {write:(data:Buffer|string)=>boolean;end:()=>void}
export interface RunSshStreamOptions {
  timeoutMs:number;
  stdin?:Buffer|string;
  writeStdinAfterLinePrefix?:string;
  keepStdinOpen?:boolean;
  onLine?:(line:string,controls:SshStreamControls)=>void;
  cwd?:string;
}
export interface StreamRan extends Ran {lineLimitExceeded:boolean;stdinWritten:boolean}

export const HOST_KEY=/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No [A-Za-z0-9-]+ host key is known|host key for .* has changed/i;
export const CONNECT=/Connection (timed out|refused|closed|reset)|Could not resolve|No route to host|Network is unreachable|lost connection|connect to host|Permission denied|kex_exchange_identification/i;
export const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,Math.max(0,ms)));

const CHUNK_LINE_PREFIXES=['__ACADEMY_CHUNK__:','__ACADEMY_BEFORE_CHUNK__:','__ACADEMY_EARLY_BEFORE_CHUNK__:','__ACADEMY_RESULT_CHUNK__:'];
const isChunkLine=(line:string)=>CHUNK_LINE_PREFIXES.some(p=>line.startsWith(p));

export function runSshStream(file:string,args:string[],options:RunSshStreamOptions):Promise<StreamRan>{
  return new Promise(resolvePromise=>{
    let child:ReturnType<typeof spawn>;
    try{
      child=spawn(file,args,{cwd:options.cwd,env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',...(process.env.HOME?{HOME:process.env.HOME}:{})},stdio:['pipe','pipe','pipe'],shell:false});
    }catch{
      resolvePromise({code:null,stdout:'',stderr:'',timedOut:false,failedToStart:true,lineLimitExceeded:false,stdinWritten:false});
      return;
    }
    let settled=false,timedOut=false,failedToStart=false,lineLimitExceeded=false,stdinWritten=false;
    const outLines:string[]=[];let outBytes=0;
    const errChunks:Buffer[]=[];let errBytes=0;
    let pendingBuf:Buffer=Buffer.alloc(0);

    const controls:SshStreamControls={
      write(data:Buffer|string){
        if(!child.stdin||child.stdin.destroyed||child.stdin.writableEnded)return false;
        try{return child.stdin.write(data);}catch{return false;}
      },
      end(){
        try{if(child.stdin&&!child.stdin.destroyed&&!child.stdin.writableEnded)child.stdin.end();}catch{}
      },
    };

    const writePayload=()=>{
      if(stdinWritten)return;
      stdinWritten=true;
      if(options.stdin!==undefined)controls.write(options.stdin);
      if(!options.keepStdinOpen)controls.end();
    };

    child.stdin?.on('error',()=>{});

    if(options.writeStdinAfterLinePrefix===undefined){
      if(options.stdin!==undefined)writePayload();
      else if(!options.keepStdinOpen)controls.end();
    }

    const timer=setTimeout(()=>{timedOut=true;try{child.kill('SIGKILL');}catch{}},Math.max(1,options.timeoutMs));

    const handleLine=(lineBuf:Buffer)=>{
      if(lineLimitExceeded)return;
      let end=lineBuf.length;
      if(end>0&&lineBuf[end-1]===0x0d)end--;
      if(end>MAX_STREAM_LINE_BYTES){
        lineLimitExceeded=true;
        try{child.kill('SIGKILL');}catch{}
        return;
      }
      const line=lineBuf.subarray(0,end).toString('utf8');
      if(!isChunkLine(line)&&outBytes<MAX_CAPTURE_BYTES){
        const piece=line+'\n';
        const pieceLen=Buffer.byteLength(piece,'utf8');
        if(outBytes+pieceLen<=MAX_CAPTURE_BYTES){outLines.push(line);outBytes+=pieceLen;}
        else{outLines.push(Buffer.from(piece,'utf8').subarray(0,MAX_CAPTURE_BYTES-outBytes).toString('utf8'));outBytes=MAX_CAPTURE_BYTES;}
      }
      try{options.onLine?.(line,controls);}catch{}
      if(!stdinWritten&&options.writeStdinAfterLinePrefix!==undefined&&line.startsWith(options.writeStdinAfterLinePrefix)){
        writePayload();
      }
    };

    child.stdout?.on('data',(chunk:Buffer)=>{
      if(lineLimitExceeded)return;
      let start=0;
      let nl=chunk.indexOf(0x0a,start);
      if(nl===-1){
        if(pendingBuf.length+chunk.length>MAX_STREAM_LINE_BYTES){
          lineLimitExceeded=true;
          pendingBuf=Buffer.alloc(0);
          try{child.kill('SIGKILL');}catch{}
          return;
        }
        pendingBuf=pendingBuf.length?Buffer.concat([pendingBuf,chunk]):Buffer.from(chunk);
        return;
      }
      while(nl!==-1){
        const part=chunk.subarray(start,nl);
        const full=pendingBuf.length?Buffer.concat([pendingBuf,part]):part;
        pendingBuf=Buffer.alloc(0);
        handleLine(full);
        if(lineLimitExceeded)return;
        start=nl+1;
        nl=chunk.indexOf(0x0a,start);
      }
      if(start<chunk.length){
        const rest=chunk.subarray(start);
        if(rest.length>MAX_STREAM_LINE_BYTES){
          lineLimitExceeded=true;
          try{child.kill('SIGKILL');}catch{}
          return;
        }
        pendingBuf=Buffer.from(rest);
      }
    });

    child.stderr?.on('data',(chunk:Buffer)=>{
      if(errBytes<MAX_CAPTURE_BYTES){
        const slice=chunk.subarray(0,MAX_CAPTURE_BYTES-errBytes);
        errChunks.push(slice);
        errBytes+=slice.length;
      }
    });

    const finish=(code:number|null)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(!lineLimitExceeded&&pendingBuf.length>0){
        handleLine(pendingBuf);
        pendingBuf=Buffer.alloc(0);
      }
      resolvePromise({code,stdout:outLines.join('\n'),stderr:Buffer.concat(errChunks).toString('utf8'),timedOut,failedToStart,lineLimitExceeded,stdinWritten});
    };

    child.once('error',()=>{failedToStart=true;if(child.pid===undefined)finish(null);});
    child.once('close',code=>{finish(code);});
  });
}

export async function processStartTime(pid:number):Promise<string|null>{
  if(!Number.isSafeInteger(pid)||pid<1)return null;
  try{const text=await readFile(`/proc/${pid}/stat`,'utf8');return text.slice(text.lastIndexOf(')')+2).split(' ')[19]??null;}catch{return null;}
}

/** Verify `dir` is absolute, canonical, and has no symbolic link or non-directory in any existing ancestor. */
export async function assertNoSymlinkAncestors(dir:string,errorCode:string):Promise<void>{
  if(!dir||!isAbsolute(dir)||dir.includes('\0')||resolve(dir)!==dir)throw new PcExecutorError(errorCode);
  const {root}=parse(dir);
  const rel=dir.slice(root.length);
  const parts=rel.split(sep).filter(Boolean);
  let cur=root;
  for(const part of parts){
    cur=cur===root?root+part:cur+sep+part;
    let st;
    try{st=await lstat(cur);}
    catch(e){
      if((e as NodeJS.ErrnoException).code==='ENOENT')return;
      throw new PcExecutorError(errorCode);
    }
    if(st.isSymbolicLink()||!st.isDirectory())throw new PcExecutorError(errorCode);
    const real=await realpath(cur);
    if(real!==cur)throw new PcExecutorError(errorCode);
  }
}

const LOCK_EX=2,LOCK_NB=4,LOCK_UN=8;
let libc:{symbols:{flock:(fd:number,operation:number)=>number}}|null=null;
const kernel=()=>libc??=dlopen('libc.so.6',{flock:{args:[FFIType.i32,FFIType.i32],returns:FFIType.i32}}) as never;

export interface AcquiredLock {release:()=>Promise<void>;recoveredStaleLock:boolean}

/** Host-wide lock `<lockDir>/pc-executor.lock` serialized via `flock(2)` on never-unlinked `<lockDir>/pc-executor.flock`. */
export async function acquireLock(lockDir:string,deadline:number,pollMs:number):Promise<AcquiredLock>{
  await assertNoSymlinkAncestors(lockDir,'pc_executor_failed');
  await mkdir(lockDir,{recursive:true,mode:0o700});
  const dirStat=await lstat(lockDir);
  if(!dirStat.isDirectory()||dirStat.isSymbolicLink()||(await realpath(lockDir))!==resolve(lockDir)||(dirStat.mode&0o022)!==0||(process.getuid&&dirStat.uid!==process.getuid())){
    throw new PcExecutorError('pc_executor_failed');
  }
  const flockPath=join(lockDir,'pc-executor.flock');
  const lockPath=join(lockDir,'pc-executor.lock');
  const reclaimPath=join(lockDir,'pc-executor.lock.reclaim');
  const nonce=randomBytes(16).toString('hex');
  const body=JSON.stringify({pid:process.pid,start:await processStartTime(process.pid),nonce})+'\n';

  const withFlock=async<T>(waitUntil:number,fn:()=>Promise<T>):Promise<T>=>{
    let fd:number;
    try{fd=openSync(flockPath,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);}
    catch{throw new PcExecutorError('pc_executor_failed');}
    try{
      const st=fstatSync(fd);
      if(!st.isFile()||(st.mode&0o077)!==0||(process.getuid&&st.uid!==process.getuid()))throw new PcExecutorError('pc_executor_failed');
      const {flock}=kernel().symbols;
      while(flock(fd,LOCK_EX|LOCK_NB)!==0){
        if(Date.now()>=waitUntil)throw new PcExecutorError('pc_executor_timeout');
        await sleep(Math.min(20,Math.max(1,waitUntil-Date.now())));
      }
      try{return await fn();}finally{flock(fd,LOCK_UN);}
    }finally{closeSync(fd);}
  };

  const ours=async()=>{
    try{
      const st=await lstat(lockPath);
      if(st.isSymbolicLink()||!st.isFile())return false;
      return JSON.parse(await readFile(lockPath,'utf8')).nonce===nonce;
    }catch{return false;}
  };

  const release=async()=>{
    try{
      await withFlock(Date.now()+5000,async()=>{
        if(await ours())await unlink(lockPath).catch(()=>{});
      });
    }catch{}
  };

  for(;;){
    if(Date.now()>=deadline)throw new PcExecutorError('pc_executor_timeout');
    const step=await withFlock(deadline,async():Promise<{acquired:true;recoveredStaleLock:boolean}|{acquired:false}>=>{
      try{
        const handle=await open(lockPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
        try{await handle.writeFile(body);await handle.sync();}finally{await handle.close();}
        return {acquired:true,recoveredStaleLock:false};
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=='EEXIST')throw new PcExecutorError('pc_executor_failed');
      }
      let seen:string;
      try{
        const lst=await lstat(lockPath);
        if(lst.isSymbolicLink()||!lst.isFile())throw new PcExecutorError('pc_executor_failed');
        seen=await readFile(lockPath,'utf8');
      }catch(error){
        if(error instanceof PcExecutorError)throw error;
        return {acquired:false};
      }
      let held:{pid?:unknown;start?:unknown}|null=null;
      try{held=JSON.parse(seen);}catch{held=null;}
      let stale:boolean;
      if(held&&typeof held.pid==='number'){
        const start=await processStartTime(held.pid);
        stale=start===null||start!==held.start;
      }else{
        try{stale=Date.now()-(await stat(lockPath)).mtimeMs>10000;}catch{return {acquired:false};}
      }
      if(!stale)return {acquired:false};
      await unlink(reclaimPath).catch(()=>{});
      try{
        const h=await open(reclaimPath,constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC|constants.O_NOFOLLOW,0o600);
        try{await h.writeFile(body);await h.sync();}finally{await h.close();}
        await rename(reclaimPath,lockPath);
      }finally{await unlink(reclaimPath).catch(()=>{});}
      if(await ours())return {acquired:true,recoveredStaleLock:true};
      return {acquired:false};
    });
    if(step.acquired)return {release,recoveredStaleLock:step.recoveredStaleLock};
    if(Date.now()>=deadline)throw new PcExecutorError('pc_executor_timeout');
    await sleep(Math.min(pollMs,Math.max(1,deadline-Date.now())));
  }
}

export interface ChunkAccumulator {
  push(b64:string):void;
  finish(inline?:string):Buffer|null;
  exceeded:boolean;
  invalid:boolean;
}

export function createControlAccumulator(maxBytes=MAX_CONTROL_PAYLOAD_BYTES):ChunkAccumulator{
  const parts:Buffer[]=[];let total=0,exceeded=false,invalid=false;
  return {
    get exceeded(){return exceeded;},
    get invalid(){return invalid;},
    push(b64:string){
      if(exceeded||invalid)return;
      if(!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)){invalid=true;return;}
      const buf=Buffer.from(b64,'base64');
      total+=buf.length;
      if(total>maxBytes){exceeded=true;parts.length=0;return;}
      parts.push(buf);
    },
    finish(inline?:string){
      if(exceeded||invalid)return null;
      if(parts.length>0)return Buffer.concat(parts);
      if(inline===undefined||inline===''||inline==='ok')return Buffer.alloc(0);
      if(inline==='-')return null;
      const buf=Buffer.from(inline,'utf8');
      if(buf.length>maxBytes){exceeded=true;return null;}
      return buf;
    },
  };
}

/** Streaming PDF receiver: writes decoded 48 KiB chunks to `.pc-executor-<hex>.tmp` with constant RAM,
 * tracks SHA-256, `%PDF-` header, and `/Producer` (across a 2 KiB sliding window), and enforces 64 MiB cap. */
export class StreamingPdfSink {
  readonly tempPath:string;
  private fd:number|null=null;
  private hash=createHash('sha256');
  private totalBytes=0;
  private header=Buffer.alloc(0);
  private tailLatin1='';
  private producer:string|null=null;
  private failedCode:string|null=null;

  constructor(readonly outputPath:string){
    const dir=dirname(outputPath);
    this.tempPath=join(dir,'.pc-executor-'+randomBytes(8).toString('hex')+'.tmp');
  }

  private ensureOpen(){
    if(this.fd===null)this.fd=openSync(this.tempPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  }

  pushBase64(b64:string):boolean{
    if(this.failedCode)return false;
    if(!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)){this.failedCode='pc_executor_failed';return false;}
    const bytes=Buffer.from(b64,'base64');
    this.totalBytes+=bytes.length;
    if(this.totalBytes>MAX_PDF_BYTES){this.failedCode='pc_pdf_size_exceeded';this.cleanup();return false;}
    if(this.header.length<5)this.header=Buffer.concat([this.header,bytes]).subarray(0,5);
    if(this.producer===null){
      const windowStr=this.tailLatin1+bytes.toString('latin1');
      const found=pdfProducer(Buffer.from(windowStr,'latin1'));
      if(found!==null)this.producer=found;
      this.tailLatin1=windowStr.length>2048?windowStr.slice(-2048):windowStr;
    }
    try{
      this.ensureOpen();
      writeSync(this.fd!,bytes);
      this.hash.update(bytes);
      return true;
    }catch{
      this.failedCode='output_path_invalid';
      this.cleanup();
      return false;
    }
  }

  commit(expectedSha256:string):{ok:true;sha256:string}|{ok:false;code:string;detailCode?:PcOutputDiagnostic['detailCode']}{
    try{
      if(this.failedCode==='pc_pdf_size_exceeded')return {ok:false,code:'pc_output_invalid',detailCode:'pc_pdf_size_exceeded'};
      if(this.failedCode==='pc_executor_failed')return {ok:false,code:'pc_executor_failed',detailCode:'pc_stream_invalid'};
      if(this.failedCode)return {ok:false,code:this.failedCode};
      if(this.fd===null||this.totalBytes===0)return {ok:false,code:'pc_output_invalid',detailCode:'pc_pdf_header_or_producer_invalid'};
      closeSync(this.fd);
      this.fd=null;
      const actualSha=this.hash.digest('hex');
      if(!/^[0-9a-f]{64}$/.test(expectedSha256)||actualSha!==expectedSha256)return {ok:false,code:'pc_executor_failed',detailCode:'pc_stream_invalid'};
      if(this.header.toString('latin1')!=='%PDF-'||!this.producer?.startsWith(PC_PDF_PRODUCER)){
        return {ok:false,code:'pc_output_invalid',detailCode:'pc_pdf_header_or_producer_invalid'};
      }
      chmodSync(this.tempPath,0o600);
      try{linkSync(this.tempPath,this.outputPath);}
      catch(e){return {ok:false,code:(e as NodeJS.ErrnoException).code==='EEXIST'?'output_exists':'output_path_invalid'};}
      return {ok:true,sha256:actualSha};
    }finally{
      this.cleanup();
    }
  }

  cleanup(){
    if(this.fd!==null){try{closeSync(this.fd);}catch{}this.fd=null;}
    try{unlinkSync(this.tempPath);}catch{}
  }
}

export function pcReportExecutor(config:PcExecutorConfig,options:PcExecutorOptions={}):PcExecutor{
  if(!PC_TARGET.test(config.target)||!isAbsolute(config.identityFile)||!isAbsolute(config.knownHostsFile)||!PC_EXE_DIR.test(config.exeDir)||!isAbsolute(config.lockDir))
    throw Error('pc_executor_arguments_invalid');
  const ssh=options.sshPath??'/usr/bin/ssh';
  const stepMs=options.stepTimeoutMs??30000;
  const deadlineMs=options.deadlineMs??300000;
  const exeWaitMs=options.exeWaitMs??EXE_WAIT_MS_DEFAULT;
  const afterTimeoutMs=options.afterTimeoutDelayMs??5000;
  const recoveryGraceMs=options.recoveryGraceMs??30000;
  const stopProofMs=options.stopProofMs??5000;
  const words=sshOptionArgv({connectTimeoutSeconds:10,identityFile:config.identityFile,knownHostsFile:config.knownHostsFile,noConfig:true,serverAliveIntervalSeconds:15,serverAliveCountMax:3});
  let tail:Promise<unknown>=Promise.resolve();

  const inv1Bootstrap=pcScripts.bootstrap();
  const inv1Script=pcScripts.render(config.exeDir,exeWaitMs,afterTimeoutMs,stopProofMs);
  const inv2Script=pcScripts.stopProof(stopProofMs);

  async function callUnlocked(input:PcRenderInput,deadline:number):Promise<PcRendered>{
    if(!Object.hasOwn(PC_REPORT_TYPES,input.reportType)||!isAbsolute(input.outputPath))throw new PcExecutorError('output_path_invalid');
    assertSshCommandLength(ssh,words,config.target,inv1Bootstrap);
    assertSshCommandLength(ssh,words,config.target,inv2Script);

    const info=reportInfo(input.reportType,input.keys,input.blockData);
    const payloadBytes=encodeCp949(info.text);
    if(payloadBytes.length>MAX_CP949_PAYLOAD_BYTES)throw new PcExecutorError('pc_input_unencodable');

    const limit=(ms:number)=>{const left=deadline-Date.now();if(left<=0)throw new PcExecutorError('pc_executor_timeout');return {ms:Math.min(ms,left),byDeadline:left<ms};};
    const connectFailure=(ran:StreamRan,byDeadline:boolean)=>{
      if(ran.timedOut)return byDeadline?'pc_executor_timeout':'pc_unreachable';
      if(ran.failedToStart)return 'pc_executor_failed';
      if(HOST_KEY.test(ran.stderr))return 'pc_host_key_mismatch';
      if(ran.code===255)return 'pc_unreachable';
      if(CONNECT.test(ran.stderr)&&ran.code!==0)return 'pc_unreachable';
      return null;
    };

    const beforeAcc=createControlAccumulator();
    const resultAcc=createControlAccumulator();
    const st:{
      resultObj:Record<string,unknown>|null;
      pdfCommitError:{code:string;detailCode?:PcOutputDiagnostic['detailCode']}|null;
      listed:Set<string>;
      cleanupState:PcCleanup|undefined;
    }={resultObj:null,pdfCommitError:null,listed:new Set<string>(),cleanupState:undefined};
    let readyReceived=false,uncertainDelivery=false,deliveryConfirmed=false,beforeSnapshotComplete=false;
    let busyRefused=false,busyReason:string|null=null,timeoutWordSeen=false,sizeExceeded=false;
    let cleanupConfirmed=false;
    let resultReceived=false;
    let pdfStreamStarted=false,pdfCommittedSha:string|null=null;
    const sink=new StreamingPdfSink(input.outputPath);

    const {ms:inv1Timeout,byDeadline}=limit(exeWaitMs+stepMs);
    const stdinFrame=frameScriptAndPayload(inv1Script,payloadBytes);

    let ran:StreamRan;
    try{
      ran=await runSshStream(ssh,[...words,'-T',config.target,powershellWords(inv1Bootstrap)],{
        timeoutMs:inv1Timeout,
        stdin:stdinFrame,
        writeStdinAfterLinePrefix:'__ACADEMY_READY__',
        keepStdinOpen:true,
        onLine:(line,controls)=>{
          if(line==='__ACADEMY_READY__'){
            readyReceived=true;
            uncertainDelivery=true;
            return;
          }
          if(line.startsWith('__ACADEMY_BUSY_REASON__:')){
            const r=sanitizePcBusyReason(line.slice('__ACADEMY_BUSY_REASON__:'.length));
            if(r)busyReason=r;
            return;
          }
          if(line===BUSY_WORD){
            busyRefused=true;
            if(!deliveryConfirmed)uncertainDelivery=false;
            return;
          }
          if(line===EXE_TIMEOUT_WORD){timeoutWordSeen=true;return;}
          if(line==='__ACADEMY_SIZE_EXCEEDED__'){sizeExceeded=true;return;}
          if(line==='__ACADEMY_SENT__'){
            deliveryConfirmed=true;
            uncertainDelivery=false;
            return;
          }
          if(line.startsWith('__ACADEMY_BEFORE_CHUNK__:')){
            beforeAcc.push(line.slice('__ACADEMY_BEFORE_CHUNK__:'.length));
            return;
          }
          if(line.startsWith('__ACADEMY_BEFORE__:')){
            const inline=line.slice('__ACADEMY_BEFORE__:'.length);
            const buf=beforeAcc.finish(inline);
            if(buf&&buf.length>0){
              try{
                const parsed=JSON.parse(buf.toString('utf8'));
                if(Array.isArray(parsed))st.listed=new Set(parsed.filter((x):x is string=>typeof x==='string'));
                else if(parsed&&typeof parsed==='object'&&Array.isArray((parsed as {pdfs?:unknown}).pdfs)){
                  st.listed=new Set(((parsed as {pdfs:unknown[]}).pdfs).filter((x):x is string=>typeof x==='string'));
                }
                beforeSnapshotComplete=true;
              }catch{}
            }
            return;
          }
          if(line.startsWith('__ACADEMY_RESULT_CHUNK__:')){
            resultAcc.push(line.slice('__ACADEMY_RESULT_CHUNK__:'.length));
            return;
          }
          if(line.startsWith('__ACADEMY_RESULT__:')){
            resultReceived=true;
            const inline=line.slice('__ACADEMY_RESULT__:'.length);
            if(inline==='-'){st.resultObj=null;return;}
            const buf=resultAcc.finish(undefined);
            let rawBytes:Buffer|null=buf;
            if((!rawBytes||rawBytes.length===0)&&inline!=='ok'&&/^[A-Za-z0-9+/]+={0,2}$/.test(inline)){
              rawBytes=Buffer.from(inline,'base64');
            }
            if(rawBytes&&rawBytes.length>0){
              try{
                const val=JSON.parse(decodeCp949(rawBytes));
                st.resultObj=val&&typeof val==='object'&&!Array.isArray(val)?val as Record<string,unknown>:{};
              }catch{st.resultObj={};}
            }else st.resultObj=null;
            return;
          }
          if(line.startsWith('__ACADEMY_CHUNK__:')){
            pdfStreamStarted=true;
            sink.pushBase64(line.slice('__ACADEMY_CHUNK__:'.length));
            return;
          }
          if(line.startsWith('__ACADEMY_END__:')){
            const expectedSha=line.slice('__ACADEMY_END__:'.length).trim();
            const committed=sink.commit(expectedSha);
            if(committed.ok){
              pdfCommittedSha=committed.sha256;
              controls.write('__ACADEMY_ACK_COMMIT__\n');
              controls.end();
            }else{
              st.pdfCommitError=committed;
              controls.write('__ACADEMY_ACK_CLEANUP__\n');
              controls.end();
            }
            return;
          }
          if(line.startsWith('__ACADEMY_CLEANUP__:')){
            const state=line.slice('__ACADEMY_CLEANUP__:'.length).trim();
            if(state==='done'||state==='incomplete'||state==='uncertain'){
              cleanupConfirmed=true;
              st.cleanupState=state;
            }
            return;
          }
        },
      });
    }finally{
      sink.cleanup();
    }

    // Invocation #2 (READ-ONLY stop-proof): runs ONLY within recoveryGraceMs when PC may have received state & cleanup unconfirmed.
    const needsRecovery=(beforeSnapshotComplete||deliveryConfirmed||uncertainDelivery)&&!cleanupConfirmed&&!(busyRefused&&!deliveryConfirmed);
    const inv1TimedOut=ran.timedOut||ran.code===EXE_TIMEOUT_EXIT||timeoutWordSeen;
    if(needsRecovery){
      const recoveryDeadline=Math.max(deadline,Date.now())+recoveryGraceMs;
      if(inv1TimedOut&&afterTimeoutMs>0){
        const waitLeft=recoveryDeadline-Date.now();
        if(waitLeft>0)await sleep(Math.min(afterTimeoutMs,waitLeft));
      }
      const left=recoveryDeadline-Date.now();
      if(left>0){
        await runSshStream(ssh,[...words,'-T',config.target,powershellWords(inv2Script)],{
          timeoutMs:Math.min(stepMs,left),
        }).catch(()=>{});
      }
      st.cleanupState='uncertain';
    }

    const effectiveCleanup:PcCleanup|undefined=(beforeSnapshotComplete||deliveryConfirmed||uncertainDelivery)?(st.cleanupState??'uncertain'):undefined;

    if(busyRefused&&!deliveryConfirmed){
      throw new PcExecutorError('pc_busy',undefined,pcBusyDiagnostic(busyReason));
    }
    if(busyRefused&&deliveryConfirmed){
      throw new PcExecutorError('pc_busy',effectiveCleanup??'uncertain',pcBusyDiagnostic(busyReason));
    }
    if(st.cleanupState==='uncertain'&&!needsRecovery){
      throw new PcExecutorError('pc_busy','uncertain',pcBusyDiagnostic(busyReason));
    }

    // A timeout after the PC answered __ACADEMY_READY__ is the remote program's window passing, not a lost connection
    // (a lost connection ends ssh with 255 through ServerAliveInterval/CountMax): name it pc_executor_timeout.
    const connErr0=connectFailure(ran,byDeadline);
    const connErr=(connErr0==='pc_unreachable'&&ran.timedOut&&readyReceived)?'pc_executor_timeout':connErr0;
    if(connErr==='pc_host_key_mismatch'||connErr==='pc_unreachable'){
      throw new PcExecutorError(connErr,effectiveCleanup);
    }
    if(connErr==='pc_executor_timeout'||ran.code===EXE_TIMEOUT_EXIT||timeoutWordSeen){
      throw new PcExecutorError('pc_executor_timeout',effectiveCleanup??'incomplete');
    }
    if(connErr==='pc_executor_failed'||ran.lineLimitExceeded||beforeAcc.exceeded||beforeAcc.invalid||resultAcc.exceeded||resultAcc.invalid){
      throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_stream_invalid',st.resultObj),'src/pc-executor.ts:render');
    }

    if(!readyReceived){
      throw new PcExecutorError('pc_executor_failed',undefined,pcOutputDiagnostic('pc_stream_invalid',st.resultObj),'src/pc-executor.ts:render');
    }

    if(pdfCommittedSha!==null){
      const entry=(st.resultObj?.pdf_list as Record<string,unknown>[])?.[0];
      const pages=typeof entry?.page_cnt==='number'?entry.page_cnt:0;
      if(!Number.isInteger(pages)||pages<1){
        throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_page_count_invalid',st.resultObj),'src/pc-executor.ts:render');
      }
      return {status:'rendered',pages,sha256:pdfCommittedSha,outputPath:input.outputPath,pcCleanup:effectiveCleanup??'uncertain',escapedCharacters:info.escaped};
    }

    if(st.pdfCommitError){
      const diag=st.pdfCommitError.detailCode?pcOutputDiagnostic(st.pdfCommitError.detailCode,st.resultObj):undefined;
      throw new PcExecutorError(st.pdfCommitError.code,effectiveCleanup,diag,diag?'src/pc-executor.ts:render':undefined);
    }

    if(sizeExceeded){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_pdf_size_exceeded',st.resultObj),'src/pc-executor.ts:render');
    }

    if(ran.code!==0&&!resultReceived){
      throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_result_not_ok',st.resultObj),'src/pc-executor.ts:render');
    }

    if(!st.resultObj||st.resultObj.result!=='ok')throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_result_not_ok',st.resultObj),'src/pc-executor.ts:render');
    const list=st.resultObj.pdf_list;
    if(!Array.isArray(list)||list.length!==1||!list[0]||typeof list[0]!=='object'||(list[0] as Record<string,unknown>).pdf_type!=='report'){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_pdf_not_named',st.resultObj),'src/pc-executor.ts:render');
    }
    const entry=(list as Record<string,unknown>[])[0]!;
    const pages=entry.page_cnt;
    if(typeof pages!=='number'||!Number.isInteger(pages)||pages<1)throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_page_count_invalid',st.resultObj),'src/pc-executor.ts:render');
    const pdfFile=entry.pdf_file;
    if(typeof pdfFile!=='string'||!PC_PDF_NAME.test(pdfFile)||st.listed.has(pdfFile))throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_pdf_not_named',st.resultObj),'src/pc-executor.ts:render');
    throw new PcExecutorError('pc_executor_failed',effectiveCleanup,pcOutputDiagnostic('pc_pdf_not_streamed',st.resultObj),'src/pc-executor.ts:render');
  }

  return {
    lockDir:config.lockDir,
    async renderUnlocked(input,deadline=Date.now()+deadlineMs){
      return callUnlocked(input,deadline);
    },
    async render(input){
      if(!Object.hasOwn(PC_REPORT_TYPES,input.reportType)||!isAbsolute(input.outputPath))throw new PcExecutorError('output_path_invalid');
      assertSshCommandLength(ssh,words,config.target,inv1Bootstrap);
      assertSshCommandLength(ssh,words,config.target,inv2Script);
      const encoded=encodeCp949(reportInfoText(input.reportType,input.keys,input.blockData));
      if(encoded.length>MAX_CP949_PAYLOAD_BYTES)throw new PcExecutorError('pc_input_unencodable');
      const deadline=Date.now()+deadlineMs;
      const result=tail.then(async()=>{
        const lock=await acquireLock(config.lockDir,deadline,options.lockPollMs??250);
        try{return await callUnlocked(input,deadline);}finally{await lock.release();}
      });
      tail=result.catch(()=>{});
      return result;
    },
  };
}

/** Drop `--pc-executor <target> <identityFile> <knownHostsFile> <exeDir>` unread; refuses duplicate or truncated option. */
export function droppedPcExecutorArguments(args:readonly string[]){
  const remainingArgs:string[]=[];let seen=false;
  for(let i=0;i<args.length;i++){
    if(args[i]!=='--pc-executor'){remainingArgs.push(args[i]!);continue;}
    if(seen||i+4>=args.length)throw Error('pc_executor_arguments_invalid');
    seen=true;
    i+=4;
  }
  return {remainingArgs};
}

export async function pcExecutorConfiguration(args:readonly string[],base:{lockDir:string},options:PcExecutorOptions={}){
  const remainingArgs:string[]=[];let executor:PcExecutor|null=null,config:PcExecutorConfig|null=null;
  for(let i=0;i<args.length;i++){
    if(args[i]!=='--pc-executor'){remainingArgs.push(args[i]!);continue;}
    if(executor||i+4>=args.length)throw Error('pc_executor_arguments_invalid');
    const [target,identityFile,knownHostsFile,exeDir]=args.slice(i+1,i+5) as [string,string,string,string];
    for(const file of [identityFile,knownHostsFile]){
      if(!isAbsolute(file))throw Error('pc_executor_arguments_invalid');
      try{if(!(await stat(file)).isFile())throw Error('pc_executor_arguments_invalid');}catch{throw Error('pc_executor_arguments_invalid');}
    }
    config={target,identityFile,knownHostsFile,exeDir,lockDir:base.lockDir};
    const words=sshOptionArgv({connectTimeoutSeconds:10,identityFile,knownHostsFile,noConfig:true,serverAliveIntervalSeconds:15,serverAliveCountMax:3});
    assertSshCommandLength(options.sshPath??'/usr/bin/ssh',words,target,pcScripts.bootstrap());
    assertSshCommandLength(options.sshPath??'/usr/bin/ssh',words,target,pcScripts.stopProof(options.stopProofMs));
    executor=pcReportExecutor(config,options);
    i+=4;
  }
  return {remainingArgs,executor,config};
}
