import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, openSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  MAX_CP949_PAYLOAD_BYTES,
  MAX_PAPER_PDFS_PER_ITEM,
  MAX_PDF_BYTES,
  PC_EXE_DIR_RE,
  PC_PDF_NAME_RE,
  PC_TARGET_RE,
  PdfRouterError,
  STREAM_CHUNK_BYTES,
  buildPdfInfo,
  buildReportInfo,
  decodeCp949,
  encodeCp949,
  subOutputPath,
  type PcCleanup,
  type PcReportType,
  type PdfExecutorKind,
  type PdfOutputDiagnostic,
  type PrintPrincipal,
  type ReportInfoKeys,
} from './pdf-verify.ts';

/** The exe's `result` as a fixed word, never its text (as academy-mcp pcOutputDiagnostic): a short word, else its JS type. */
/** A `pdf_list` entry's `pdf_type` as a fixed word (as academy-mcp pc-executor.ts does): free text becomes its type name. */
export const pcPdfTypeWord = (e: unknown): string =>
  e !== null && typeof e === 'object' && !Array.isArray(e) ? pcResultWord((e as { pdf_type?: unknown }).pdf_type) : 'non_object';

export const pcResultWord = (v: unknown): string =>
  typeof v === 'string' && /^[A-Za-z0-9_]{1,24}$/.test(v) ? v : typeof v;

/**
 * Tailscale SSH streaming transport for unmodified StudyQ Windows executables:
 * - Official reports: `StudyQReport.exe`
 * - Exam / clinic / monthly-exam papers: `StudyQPdfManager.exe` + `ETestMaker.exe`
 *
 * Enforces:
 * - Strict host-key checking (`StrictHostKeyChecking=yes`, `BatchMode=yes`, `-F none`)
 * - `<= 2` SSH invocations per PDF (`1` happy path, `0` `scp` calls)
 * - `48 KiB` (`49,152 B`) base64 chunked streaming to `.pc-executor-<hex>.tmp` (`<= 64 MiB` cap)
 * - `0 s` LMS `flock`, zero LMS credentials
 * - Optional Tier 2 idle-shutdown heartbeat/deadline stamp inside the same SSH call
 */

export const DEFAULT_PC_TARGET = 'packr@100.95.252.75';
export const DEFAULT_EXE_DIR = 'C:\\Program Files (x86)\\otwoline\\studyq\\report';
export const DEFAULT_PC_PROBE_TIMEOUT_SEC = 3;
export const MAX_SSH_CALLS_PER_PDF = 2;

const MAX_STREAM_LINE_BYTES = 1024 * 1024;
const MAX_CAPTURE_BYTES = 64 * 1024;
const MAX_CONTROL_BYTES = 4 * 1024 * 1024;
const EXE_WAIT_MS_DEFAULT = 120_000;
const EXE_TIMEOUT_EXIT = 124;

export const HOST_KEY_RE =
  /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No [A-Za-z0-9-]+ host key is known|host key for .* has changed/i;
export const CONNECT_ERR_RE =
  /Connection (timed out|refused|closed|reset)|Could not resolve|No route to host|Network is unreachable|lost connection|connect to host|Permission denied|kex_exchange_identification/i;

export interface PdfEndpointConfig {
  target: string;
  identityFile: string;
  knownHostsFile: string;
  exeDir: string;
  connectTimeoutSec?: number;
}

export type ProbeStatus = 'reachable' | 'busy' | 'unreachable' | 'host_key_mismatch';

export interface ProbeResult {
  status: ProbeStatus;
  latencyMs: number;
}

export interface ReportRenderRequest {
  reportType: PcReportType;
  keys: ReportInfoKeys;
  blockData: Record<string, unknown>;
  outputPath: string;
  stampIdleMinutes?: number;
  executor?: PdfExecutorKind;
}

export interface PaperRenderRequest {
  item: Record<string, unknown>;
  fromExamList: boolean;
  principal: PrintPrincipal;
  outputPath: string;
  maxPdfs?: number;
  stampIdleMinutes?: number;
  executor?: PdfExecutorKind;
}

export interface TransportPdfArtifact {
  /** In-memory PDF bytes (commonly returned by offline/fake transports). */
  pdfBytes?: Uint8Array;
  /** Streamed `.pc-executor-<hex>.tmp` path on disk (returned by streaming SSH transport). */
  tempFilePath?: string;
  /** SHA-256 reported by the remote Windows executor (`__ACADEMY_END__:<sha256>`). */
  expectedSha256: string;
  pages: number;
  paperType?: string;
}

export interface TransportRenderResult {
  /** In-memory PDF bytes (commonly returned by offline/fake transports). */
  pdfBytes?: Uint8Array;
  /** Streamed `.pc-executor-<hex>.tmp` path on disk (returned by streaming SSH transport). */
  tempFilePath?: string;
  /** SHA-256 reported by the remote Windows executor (`__ACADEMY_END__:<sha256>`). */
  expectedSha256: string;
  pages: number;
  paperType?: string;
  /** All PDFs produced by a multi-PDF paper render (e.g. `create_answer: 1` yielding `similar` + `answer`). */
  pdfs?: TransportPdfArtifact[];
  pcCleanup: PcCleanup;
  escapedCharacters: number;
  sshCallCount: number;
  idleShutdownDeadlineIso?: string;
}

export interface PdfTransport {
  probe(endpoint: PdfEndpointConfig, options?: { connectTimeoutSec?: number }): Promise<ProbeResult>;
  renderReport(
    endpoint: PdfEndpointConfig,
    request: ReportRenderRequest,
  ): Promise<TransportRenderResult>;
  renderPaper(
    endpoint: PdfEndpointConfig,
    request: PaperRenderRequest,
  ): Promise<TransportRenderResult>;
}

export function validateEndpointConfig(endpoint: PdfEndpointConfig): void {
  if (
    !PC_TARGET_RE.test(endpoint.target) ||
    !isAbsolute(endpoint.identityFile) ||
    !isAbsolute(endpoint.knownHostsFile) ||
    !PC_EXE_DIR_RE.test(endpoint.exeDir)
  ) {
    throw new PdfRouterError('pc_executor_arguments_invalid');
  }
}

export function studyqInstallRoot(exeDir: string): string | null {
  const trimmed = exeDir.replace(/\\+$/, '');
  const idx = trimmed.lastIndexOf('\\');
  if (idx < 0) return null;
  const root = trimmed.slice(0, idx);
  return PC_EXE_DIR_RE.test(root) && /\\./.test(root) ? root : null;
}

export interface SshArgvOptions {
  connectTimeoutSec: number;
  identityFile: string;
  knownHostsFile: string;
  streaming?: boolean;
}

export function buildSshArgv(options: SshArgvOptions): string[] {
  const timeout = Math.max(1, Math.min(120, Math.floor(options.connectTimeoutSec)));
  return [
    '-i',
    options.identityFile,
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${options.knownHostsFile}`,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    `ConnectTimeout=${timeout}`,
    ...(options.streaming
      ? ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3']
      : []),
    '-F',
    'none',
  ];
}

export function powershellEncodedCommand(script: string): string {
  return (
    'powershell -NoProfile -NonInteractive -EncodedCommand ' +
    Buffer.from(script, 'utf16le').toString('base64')
  );
}

const PS_BOOTSTRAP =
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" +
  "Add-Type -TypeDefinition 'using System;using System.IO;using System.Text;using System.Runtime.InteropServices;using Microsoft.Win32.SafeHandles;public static class AcaIn{[DllImport(\"kernel32.dll\")]static extern IntPtr GetStdHandle(int n);static StreamReader R;static AcaIn(){var h=new SafeFileHandle(GetStdHandle(-10),false);FileStream f;try{f=new FileStream(h,FileAccess.Read,4096,true);}catch{f=new FileStream(h,FileAccess.Read,4096,false);}R=new StreamReader(f,Encoding.UTF8,false,4096,true);}public static string ReadLine(){return R.ReadLine();}}';" +
  "[Console]::Out.WriteLine('__ACADEMY_READY__');[Console]::Out.Flush();" +
  "$b=[Text.StringBuilder]::new();$g=$false;" +
  "while(($l=[AcaIn]::ReadLine())-ne$null){if($l-eq'__ACADEMY_SCRIPT_END__'){$g=$true;break};[void]$b.AppendLine($l)};" +
  "if(-not$g){exit 2};&([scriptblock]::Create($b.ToString()))";

const PS_PROBE_SCRIPT =
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" +
  "$ex=@('StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge');" +
  "$lk=Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';" +
  "$busy=$false;" +
  "if(Get-Process -Name $ex -ErrorAction SilentlyContinue){$busy=$true}" +
  "elseif([IO.File]::Exists($lk)){try{$f=[IO.File]::Open($lk,'Open','Read','None');$f.Close()}catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{}catch{$busy=$true}};" +
  "if($busy){[Console]::Out.WriteLine('__ACADEMY_PROBE__:busy');exit 4}" +
  "else{[Console]::Out.WriteLine('__ACADEMY_PROBE__:ready');exit 0}";

const PS_STOP_PROOF_SCRIPT =
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" +
  "$ex=@('StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge');" +
  "$lk=Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';" +
  "$sw=[Diagnostics.Stopwatch]::StartNew();$lf=$null;" +
  "try{while($true){$held=$false;" +
  "if([IO.File]::Exists($lk)){try{$lf=[IO.File]::Open($lk,'Open','Read','None')}catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{}catch{$held=$true}};" +
  "if(-not $held -and -not(Get-Process -Name $ex -ErrorAction SilentlyContinue)){break};" +
  "if($lf){try{$lf.Close()}catch{};$lf=$null};" +
  "if($sw.ElapsedMilliseconds -ge 5000){exit 4};Start-Sleep -Milliseconds 100};" +
  "[Console]::Out.WriteLine('__ACADEMY_STOP_PROOF__:ok');[Console]::Out.Flush();exit 0}" +
  "finally{if($lf){try{$lf.Close()}catch{}}}";

const PS_COMMON_HELPERS = [
  "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';",
  "$ex=@('StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge');",
  "$lk=Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';",
  "$e9=[Text.Encoding]::GetEncoding(949);$e8=[Text.Encoding]::UTF8;",
  "function AcaOut($s){[Console]::Out.WriteLine($s);[Console]::Out.Flush()}",
  "function AcaProc{Get-Process -Name $ex -ErrorAction SilentlyContinue}",
  "function AcaHashBytes($bytes){$s=[Security.Cryptography.SHA256]::Create();try{[BitConverter]::ToString($s.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()}finally{$s.Dispose()}}",
  "function AcaHash($p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}",
  "function AcaReadMeta($p){if(-not [IO.File]::Exists($p)){return @{exists=$false;size=0;mtime=0;sha256='';bytes=$null}};$q=Get-Item -LiteralPath $p;$b=[IO.File]::ReadAllBytes($p);@{exists=$true;size=$b.Length;mtime=$q.LastWriteTimeUtc.Ticks;sha256=(AcaHashBytes $b);bytes=$b}}",
  "function AcaMeta($p){$x=AcaReadMeta $p;@{exists=$x.exists;size=$x.size;mtime=$x.mtime;sha256=$x.sha256}}",
  "function AcaStream($tag,$bytes){$o=0;while($o -lt $bytes.Length){$n=[Math]::Min(49152,$bytes.Length-$o);AcaOut ($tag+'_CHUNK__:'+[Convert]::ToBase64String($bytes,$o,$n));$o+=$n};AcaOut ($tag+'__:ok')}",
  "function AcaStampIdle($mins){if($mins -le 0){return};$dl=[DateTime]::UtcNow.AddMinutes($mins).ToString('o');$dir=Join-Path $env:ProgramData 'edu-ops-pdf';try{[IO.Directory]::CreateDirectory($dir)|Out-Null;[IO.File]::WriteAllText((Join-Path $dir 'idle-deadline.utc'),$dl,$e8)}catch{$fb=Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq';[IO.Directory]::CreateDirectory($fb)|Out-Null;[IO.File]::WriteAllText((Join-Path $fb '.idle-deadline.utc'),$dl,$e8)};AcaOut ('__ACADEMY_IDLE_DEADLINE__:'+$dl)}",
  "function AcaReadPayload{$pl=[AcaIn]::ReadLine();if($pl -eq $null -or [AcaIn]::ReadLine() -ne '__ACADEMY_PAYLOAD_END__'){exit 2};$po=$pl|ConvertFrom-Json;$raw=[Convert]::FromBase64String([string]$po.b64);if($raw.Length -gt 4194304){exit 2};$null=($e9.GetString($raw)|ConvertFrom-Json);return ,$raw}",
].join('\n');

function psLockSnippet(stopProofMs = 5000): string {
  const ms = Math.max(1, Math.min(5000, Math.floor(stopProofMs)));
  return [
    '[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($lk))|Out-Null;',
    '$sw=[Diagnostics.Stopwatch]::StartNew();$lf=$null;',
    'while($true){',
    '  if(-not $lf){try{$lf=[IO.File]::Open($lk,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}catch{}}',
    '  if($lf -and -not (AcaProc)){break}',
    `  if($sw.ElapsedMilliseconds -ge ${ms}){if($lf){$lf.Close()};AcaOut 'pc-busy';exit 4}`,
    '  Start-Sleep -Milliseconds 100',
    '}',
  ].join('\n');
}

export function buildReportPowerShellScript(
  exeDir: string,
  options: { exeWaitMs?: number; idleMinutes?: number } = {},
): string {
  if (!PC_EXE_DIR_RE.test(exeDir)) throw new PdfRouterError('pc_executor_arguments_invalid');
  const wait = Math.max(1000, Math.floor(options.exeWaitMs ?? EXE_WAIT_MS_DEFAULT));
  const idleMinutes = Math.max(0, Math.floor(options.idleMinutes ?? 0));
  return [
    PS_COMMON_HELPERS,
    `$d=Join-Path $env:USERPROFILE 'AppData\\Roaming\\otwoline\\studyq\\report';$r=Join-Path $d 'report_result.info';$i=Join-Path $d 'report.info';$ed='${exeDir}';`,
    '$raw=AcaReadPayload;',
    '$lf=$null;',
    'try{',
    psLockSnippet(),
    `AcaStampIdle ${idleMinutes};`,
    '[IO.Directory]::CreateDirectory($d)|Out-Null;',
    "$bp=@(Get-ChildItem -LiteralPath $d -File|Where-Object{$_.Name -like '*.pdf'}|ForEach-Object{$_.Name});",
    "$bm=AcaMeta $r;$bj=$e8.GetBytes((@{pdfs=$bp;result=$bm}|ConvertTo-Json -Compress -Depth 4));AcaStream '__ACADEMY_BEFORE' $bj;",
    '[IO.File]::WriteAllBytes($i,$raw);',
    "AcaOut '__ACADEMY_SENT__';",
    `$p=Start-Process -FilePath ($ed+'\\StudyQReport.exe') -WorkingDirectory $ed -PassThru;$to=-not $p.WaitForExit(${wait});`,
    `if($to){Stop-Process -Id $p.Id -Force;AcaOut 'pc-executor-timeout';Start-Sleep -Milliseconds 5000}`,
    '$rm=AcaReadMeta $r;$rb=$null;$rNew=$false;',
    "if($rm.exists -and -not($bm.exists -and $rm.size -eq $bm.size -and $rm.mtime -eq $bm.mtime -and $rm.sha256 -eq $bm.sha256)){$rNew=$true;$rb=$rm.bytes;AcaStream '__ACADEMY_RESULT' $rb}else{AcaOut '__ACADEMY_RESULT__:-'}",
    '$rj=$null;if($rb){try{$rj=$e9.GetString($rb)|ConvertFrom-Json}catch{}}',
    "$np=$null;if($rj -and $rj.pdf_list -ne $null -and @($rj.pdf_list).Count -eq 1){$c=@($rj.pdf_list)[0].pdf_file;if($c -is [string] -and $c -cmatch '^[0-9]{17}\\.pdf$' -and ($bp -notcontains $c)){$np=$c}}",
    "$okPdf=$false;$pf=$null;if(-not $to -and $np -and $rj.result -eq 'ok' -and @($rj.pdf_list)[0].pdf_type -eq 'report' -and (@($rj.pdf_list)[0].page_cnt -is [int] -or @($rj.pdf_list)[0].page_cnt -is [long]) -and @($rj.pdf_list)[0].page_cnt -ge 1){$pf=Join-Path $d $np;if([IO.File]::Exists($pf)){if((Get-Item -LiteralPath $pf).Length -le 67108864){$okPdf=$true}else{AcaOut '__ACADEMY_SIZE_EXCEEDED__'}}}",
    "$psh='';",
    'if($okPdf){',
    `  $sha=[Security.Cryptography.SHA256]::Create();$buf=New-Object byte[] ${STREAM_CHUNK_BYTES};$fs=[IO.File]::Open($pf,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);`,
    `  try{while(($n=$fs.Read($buf,0,${STREAM_CHUNK_BYTES})) -gt 0){[void]$sha.TransformBlock($buf,0,$n,$buf,0);AcaOut ('__ACADEMY_CHUNK__:'+[Convert]::ToBase64String($buf,0,$n))}}finally{$fs.Close()}`,
    "  [void]$sha.TransformFinalBlock($buf,0,0);$psh=[BitConverter]::ToString($sha.Hash).Replace('-','').ToLowerInvariant();$sha.Dispose();",
    "  AcaOut ('__ACADEMY_END__:'+$psh);",
    '}',
    "if($np){$pf=Join-Path $d $np;if([IO.File]::Exists($pf)){Remove-Item -LiteralPath $pf -Force -ErrorAction SilentlyContinue};if($rNew -and [IO.File]::Exists($r)){Remove-Item -LiteralPath $r -Force -ErrorAction SilentlyContinue};if([IO.File]::Exists($i)){Remove-Item -LiteralPath $i -Force -ErrorAction SilentlyContinue};AcaOut '__ACADEMY_CLEANUP__:done'}else{if([IO.File]::Exists($i)){Remove-Item -LiteralPath $i -Force -ErrorAction SilentlyContinue};$nw=@(Get-ChildItem -LiteralPath $d -File|Where-Object{$_.Name -like '*.pdf' -and ($bp -notcontains $_.Name)});$left=($rNew -and [IO.File]::Exists($r)) -or $nw.Count -gt 0;AcaOut ('__ACADEMY_CLEANUP__:'+$(if($left -or [IO.File]::Exists($i)){'incomplete'}else{'done'}))}",
    `AcaStampIdle ${idleMinutes};`,
    `exit $(if($to){${EXE_TIMEOUT_EXIT}}else{0})`,
    '}finally{if($lf){try{$lf.Close()}catch{}}}',
  ].join('\n');
}

export function buildPaperPowerShellScript(
  exeDir: string,
  options: { exeWaitMs?: number; idleMinutes?: number; maxPdfs?: number } = {},
): string {
  const root = studyqInstallRoot(exeDir);
  if (!root) throw new PdfRouterError('pc_executor_arguments_invalid');
  const wait = Math.max(1000, Math.floor(options.exeWaitMs ?? EXE_WAIT_MS_DEFAULT));
  const idleMinutes = Math.max(0, Math.floor(options.idleMinutes ?? 0));
  const maxCount = Math.max(
    1,
    Math.min(MAX_PAPER_PDFS_PER_ITEM, Math.floor(options.maxPdfs ?? MAX_PAPER_PDFS_PER_ITEM)),
  );
  const sd = `${root}\\studylink`;
  const id = `${root}\\ipm`;
  return [
    PS_COMMON_HELPERS,
    `$d=Join-Path $env:USERPROFILE 'AppData\\Roaming\\otwoline\\studyq';$x=Join-Path $d 'examset';$i=Join-Path $d 'pdf.info';$e=Join-Path $x 'examset.info';$r=Join-Path $x 'examset_result.info';`,
    `$sd='${sd}';$id='${id}';`,
    '$raw=AcaReadPayload;',
    '$lf=$null;',
    'try{',
    psLockSnippet(),
    `AcaStampIdle ${idleMinutes};`,
    '[IO.Directory]::CreateDirectory($x)|Out-Null;',
    '[IO.File]::WriteAllBytes($i,$raw);',
    "AcaOut '__ACADEMY_SENT__';",
    "$s=(Get-Date).ToUniversalTime();$p=Start-Process -FilePath ($sd+'\\StudyQPdfManager.exe') -WorkingDirectory $sd -PassThru;",
    "$pStart=try{(Get-Process -Id $p.Id -ErrorAction Stop).StartTime.ToUniversalTime()}catch{try{$p.StartTime.ToUniversalTime()}catch{$s}};",
    `$w=[Diagnostics.Stopwatch]::StartNew();$ok=$false;`,
    `while($w.ElapsedMilliseconds -lt ${wait}){if([IO.File]::Exists($e) -and (Get-Item -LiteralPath $e).LastWriteTimeUtc -gt $s){try{$h=[IO.File]::Open($e,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None);$h.Close();$ok=$true;break}catch{}};if($p.HasExited){break};Start-Sleep -Milliseconds 25}`,
    // Stop StudyQPdfManager.exe FIRST so it cannot spawn ETestMaker.exe during WMI enumeration, then stop newly created descendants.
    'Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue;Wait-Process -Id $p.Id -Timeout 10 -ErrorAction SilentlyContinue;',
    "$seen=@{$p.Id=$true};$starts=@{$p.Id=$pStart};$qids=@();Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$p.Id) -ErrorAction SilentlyContinue|ForEach-Object{$cid=[int]$_.ProcessId;if(-not $seen.ContainsKey($cid) -and $_.CreationDate -ne $null){$ct=$_.CreationDate.ToUniversalTime();if($ct -ge $pStart -and $ct -ge $starts[$p.Id]){$seen[$cid]=$true;$starts[$cid]=$ct;Stop-Process -Id $cid -Force -ErrorAction SilentlyContinue;Wait-Process -Id $cid -Timeout 10 -ErrorAction SilentlyContinue;$qids+=$cid}}};",
    "while($qids.Count -gt 0){$nxt=@();foreach($pid0 in $qids){$pCut=$starts[$pid0];Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$pid0) -ErrorAction SilentlyContinue|ForEach-Object{$cid=[int]$_.ProcessId;if(-not $seen.ContainsKey($cid) -and $_.CreationDate -ne $null){$ct=$_.CreationDate.ToUniversalTime();if($ct -ge $pStart -and $ct -ge $pCut){$seen[$cid]=$true;$starts[$cid]=$ct;Stop-Process -Id $cid -Force -ErrorAction SilentlyContinue;Wait-Process -Id $cid -Timeout 10 -ErrorAction SilentlyContinue;$nxt+=$cid}}}};$qids=$nxt};",
    `if(-not $ok){if([IO.File]::Exists($i)){Remove-Item -LiteralPath $i -Force -ErrorAction SilentlyContinue};AcaOut '__ACADEMY_CLEANUP__:done';if($w.ElapsedMilliseconds -ge ${wait}){AcaOut 'pc-executor-timeout';exit ${EXE_TIMEOUT_EXIT}};exit 3}`,
    "$bp=@(Get-ChildItem -LiteralPath $x -File|Where-Object{$_.Name -like '*.pdf'}|ForEach-Object{$_.Name});",
    "$bm=AcaMeta $r;$bj=$e8.GetBytes((@{pdfs=$bp;result=$bm}|ConvertTo-Json -Compress -Depth 4));AcaStream '__ACADEMY_BEFORE' $bj;",
    `$p=Start-Process -FilePath ($id+'\\ETestMaker.exe') -WorkingDirectory $id -PassThru;$to=-not $p.WaitForExit(${wait});`,
    `if($to){Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue;Wait-Process -Id $p.Id -Timeout 10 -ErrorAction SilentlyContinue;AcaOut 'pc-executor-timeout';Start-Sleep -Milliseconds 5000}`,
    '$rm=AcaReadMeta $r;$rb=$null;$rNew=$false;',
    "if($rm.exists -and -not($bm.exists -and $rm.size -eq $bm.size -and $rm.mtime -eq $bm.mtime -and $rm.sha256 -eq $bm.sha256)){$rNew=$true;$rb=$rm.bytes;AcaStream '__ACADEMY_RESULT' $rb}else{AcaOut '__ACADEMY_RESULT__:-'}",
    '$rj=$null;if($rb){try{$rj=$e9.GetString($rb)|ConvertFrom-Json}catch{}}',
    "$q=@();$unid=$false;if($rj -and $rj.pdf_list -ne $null -and ($rj.pdf_list -is [Array] -or $rj.pdf_list -is [PSCustomObject])){foreach($it in @($rj.pdf_list)){$c=$null;if($it -is [PSCustomObject]){$c=$it.pdf_file};if($c -is [string] -and $c -cmatch '^[0-9]{17}\\.pdf$' -and ($bp -notcontains $c)){if($q -notcontains $c){$q+=$c}else{$unid=$true}}else{$unid=$true}}}",
    `$okList=@();if(-not $to -and -not $unid -and $rj -and $rj.result -eq 'ok' -and $q.Count -ge 1 -and $q.Count -le ${maxCount} -and $q.Count -eq @($rj.pdf_list).Count){$allOk=$true;foreach($it in @($rj.pdf_list)){if(-not (($it.page_cnt -is [int] -or $it.page_cnt -is [long]) -and $it.page_cnt -ge 1)){$allOk=$false;break};$fp=Join-Path $x $it.pdf_file;if(-not [IO.File]::Exists($fp)){$allOk=$false;break};if((Get-Item -LiteralPath $fp).Length -gt 67108864){AcaOut '__ACADEMY_SIZE_EXCEEDED__';$allOk=$false;break}};if($allOk){$okList=$q}}`,
    'if($okList.Count -gt 0){',
    '  foreach($nm in $okList){',
    '    $pf=Join-Path $x $nm;',
    `    $sha=[Security.Cryptography.SHA256]::Create();$buf=New-Object byte[] ${STREAM_CHUNK_BYTES};$fs=[IO.File]::Open($pf,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);`,
    `    try{while(($n=$fs.Read($buf,0,${STREAM_CHUNK_BYTES})) -gt 0){[void]$sha.TransformBlock($buf,0,$n,$buf,0);AcaOut ('__ACADEMY_CHUNK__:'+[Convert]::ToBase64String($buf,0,$n))}}finally{$fs.Close()}`,
    "    [void]$sha.TransformFinalBlock($buf,0,0);$psh=[BitConverter]::ToString($sha.Hash).Replace('-','').ToLowerInvariant();$sha.Dispose();",
    "    AcaOut ('__ACADEMY_END__:'+$psh);",
    '  }',
    '}',
    "foreach($nm in $q){$pf=Join-Path $x $nm;if([IO.File]::Exists($pf)){Remove-Item -LiteralPath $pf -Force -ErrorAction SilentlyContinue}};if($rNew -and [IO.File]::Exists($r)){Remove-Item -LiteralPath $r -Force -ErrorAction SilentlyContinue};if([IO.File]::Exists($e)){Remove-Item -LiteralPath $e -Force -ErrorAction SilentlyContinue};if([IO.File]::Exists($i)){Remove-Item -LiteralPath $i -Force -ErrorAction SilentlyContinue};",
    "$nw=@(Get-ChildItem -LiteralPath $x -File|Where-Object{$_.Name -like '*.pdf' -and ($bp -notcontains $_.Name)});$left=($rNew -and [IO.File]::Exists($r)) -or [IO.File]::Exists($e) -or [IO.File]::Exists($i) -or $nw.Count -gt 0;",
    "AcaOut ('__ACADEMY_CLEANUP__:'+$(if($left -or $unid){'incomplete'}else{'done'}));",
    `AcaStampIdle ${idleMinutes};`,
    `exit $(if($to){${EXE_TIMEOUT_EXIT}}else{0})`,
    '}finally{if($lf){try{$lf.Close()}catch{}}}',
  ].join('\n');
}

interface StreamControls {
  write(data: Buffer | string): boolean;
  end(): void;
}

interface StreamResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  failedToStart: boolean;
}

function runSshCommand(
  sshPath: string,
  args: string[],
  options: {
    timeoutMs: number;
    stdin?: string;
    writeStdinAfterLine?: string;
    keepStdinOpen?: boolean;
    onLine?: (line: string, controls: StreamControls) => void;
  },
): Promise<StreamResult> {
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(sshPath, args, {
        env: {
          PATH: '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
    } catch {
      resolvePromise({ code: null, stdout: '', stderr: '', timedOut: false, failedToStart: true });
      return;
    }

    let settled = false;
    let timedOut = false;
    let failedToStart = false;
    let stdinWritten = false;
    let pendingBuf: Buffer = Buffer.alloc(0);
    const outLines: string[] = [];
    let outBytes = 0;
    const errChunks: Buffer[] = [];
    let errBytes = 0;

    const controls: StreamControls = {
      write(data: Buffer | string) {
        if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return false;
        try {
          return child.stdin.write(data);
        } catch {
          return false;
        }
      },
      end() {
        try {
          if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end();
          }
        } catch {
          // ignore
        }
      },
    };

    const flushStdin = () => {
      if (stdinWritten) return;
      stdinWritten = true;
      if (options.stdin !== undefined) controls.write(options.stdin);
      if (!options.keepStdinOpen) controls.end();
    };

    child.stdin?.on('error', () => {});
    if (options.writeStdinAfterLine === undefined) {
      if (options.stdin !== undefined) flushStdin();
      else if (!options.keepStdinOpen) controls.end();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, Math.max(500, options.timeoutMs));

    const handleLine = (buf: Buffer) => {
      let end = buf.length;
      if (end > 0 && buf[end - 1] === 0x0d) end--;
      if (end > MAX_STREAM_LINE_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        return;
      }
      const line = buf.subarray(0, end).toString('utf8');
      if (!line.startsWith('__ACADEMY_CHUNK__:') && outBytes < MAX_CAPTURE_BYTES) {
        outLines.push(line);
        outBytes += line.length + 1;
      }
      try {
        options.onLine?.(line, controls);
      } catch {
        // ignore handler errors
      }
      if (
        !stdinWritten &&
        options.writeStdinAfterLine !== undefined &&
        line.startsWith(options.writeStdinAfterLine)
      ) {
        flushStdin();
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      let start = 0;
      let nl = chunk.indexOf(0x0a, start);
      while (nl !== -1) {
        const part = chunk.subarray(start, nl);
        const full = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, part]) : part;
        pendingBuf = Buffer.alloc(0);
        handleLine(full);
        start = nl + 1;
        nl = chunk.indexOf(0x0a, start);
      }
      if (start < chunk.length) {
        const rest = chunk.subarray(start);
        pendingBuf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, rest]) : Buffer.from(rest);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < MAX_CAPTURE_BYTES) {
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - errBytes);
        errChunks.push(slice);
        errBytes += slice.length;
      }
    });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pendingBuf.length > 0) {
        handleLine(pendingBuf);
        pendingBuf = Buffer.alloc(0);
      }
      resolvePromise({
        code,
        stdout: outLines.join('\n'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        failedToStart,
      });
    };

    child.once('error', () => {
      failedToStart = true;
      if (child.pid === undefined) finish(null);
    });
    child.once('close', (code) => finish(code));
  });
}

function createBase64Accumulator(maxBytes = MAX_CONTROL_BYTES) {
  const parts: Buffer[] = [];
  let total = 0;
  let invalid = false;
  return {
    push(b64: string) {
      if (invalid) return;
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
        invalid = true;
        return;
      }
      const buf = Buffer.from(b64, 'base64');
      total += buf.length;
      if (total > maxBytes) {
        invalid = true;
        parts.length = 0;
        return;
      }
      parts.push(buf);
    },
    finish(inline?: string): Buffer | null {
      if (invalid) return null;
      if (parts.length > 0) return Buffer.concat(parts);
      if (!inline || inline === 'ok') return Buffer.alloc(0);
      if (inline === '-') return null;
      return Buffer.from(inline, 'utf8');
    },
  };
}

export interface SshPdfTransportOptions {
  sshPath?: string;
  exeWaitMs?: number;
  stepTimeoutMs?: number;
}

export function createSshPdfTransport(options: SshPdfTransportOptions = {}): PdfTransport {
  const sshPath = options.sshPath ?? '/usr/bin/ssh';
  const exeWaitMs = options.exeWaitMs ?? EXE_WAIT_MS_DEFAULT;
  const stepTimeoutMs = options.stepTimeoutMs ?? 30_000;

  async function probe(
    endpoint: PdfEndpointConfig,
    probeOpts?: { connectTimeoutSec?: number },
  ): Promise<ProbeResult> {
    validateEndpointConfig(endpoint);
    const connectSec =
      probeOpts?.connectTimeoutSec ?? endpoint.connectTimeoutSec ?? DEFAULT_PC_PROBE_TIMEOUT_SEC;
    const start = Date.now();
    const args = [
      ...buildSshArgv({
        connectTimeoutSec: connectSec,
        identityFile: endpoint.identityFile,
        knownHostsFile: endpoint.knownHostsFile,
        streaming: false,
      }),
      '-T',
      endpoint.target,
      powershellEncodedCommand(PS_PROBE_SCRIPT),
    ];
    const ran = await runSshCommand(sshPath, args, { timeoutMs: (connectSec + 5) * 1000 });
    const latencyMs = Date.now() - start;

    if (HOST_KEY_RE.test(ran.stderr)) {
      return { status: 'host_key_mismatch', latencyMs };
    }
    if (ran.code === 4 || ran.stdout.includes('__ACADEMY_PROBE__:busy')) {
      return { status: 'busy', latencyMs };
    }
    if (ran.code === 0 && ran.stdout.includes('__ACADEMY_PROBE__:ready')) {
      return { status: 'reachable', latencyMs };
    }
    return { status: 'unreachable', latencyMs };
  }

  async function executeStreamingRender(
    endpoint: PdfEndpointConfig,
    params: {
      kind: 'report' | 'paper';
      script: string;
      payloadBytes: Buffer;
      escapedCharacters: number;
      outputPath: string;
      maxPdfs?: number;
      executor?: PdfExecutorKind;
    },
  ): Promise<TransportRenderResult> {
    validateEndpointConfig(endpoint);
    if (params.payloadBytes.length > MAX_CP949_PAYLOAD_BYTES) {
      throw new PdfRouterError('pc_input_unencodable', { executor: params.executor });
    }
    if (params.script.includes('__ACADEMY_SCRIPT_END__')) {
      throw new PdfRouterError('pc_executor_arguments_invalid', { executor: params.executor });
    }

    const maxPdfs =
      params.kind === 'paper'
        ? Math.max(1, Math.min(MAX_PAPER_PDFS_PER_ITEM, Math.floor(params.maxPdfs ?? MAX_PAPER_PDFS_PER_ITEM)))
        : 1;

    const sshArgs = [
      ...buildSshArgv({
        connectTimeoutSec: endpoint.connectTimeoutSec ?? 10,
        identityFile: endpoint.identityFile,
        knownHostsFile: endpoint.knownHostsFile,
        streaming: true,
      }),
      '-T',
      endpoint.target,
      powershellEncodedCommand(PS_BOOTSTRAP),
    ];

    const payloadLine = JSON.stringify({ b64: params.payloadBytes.toString('base64') });
    const stdinFrame = `${params.script}\n__ACADEMY_SCRIPT_END__\n${payloadLine}\n__ACADEMY_PAYLOAD_END__\n`;

    const state: {
      currentTempPath: string | null;
      tempFd: number | null;
      streamedBytes: number;
      streamedPdfs: Array<{ tempFilePath: string; expectedSha256: string }>;
      streamOversized: boolean;
      streamBadChunk: boolean;
      busySeen: boolean;
      timeoutSeen: boolean;
      cleanupState: PcCleanup;
      idleDeadlineIso?: string;
      resultObj: Record<string, unknown> | null;
    } = {
      currentTempPath: null,
      tempFd: null,
      streamedBytes: 0,
      streamedPdfs: [],
      streamOversized: false,
      streamBadChunk: false,
      busySeen: false,
      timeoutSeen: false,
      cleanupState: 'uncertain',
      resultObj: null,
    };
    const resultAcc = createBase64Accumulator();

    const closeCurrentTemp = () => {
      if (state.tempFd !== null) {
        try {
          closeSync(state.tempFd);
        } catch {
          // ignore
        }
        state.tempFd = null;
      }
    };

    const closeAndUnlinkAllTemps = () => {
      closeCurrentTemp();
      if (state.currentTempPath) {
        try {
          unlinkSync(state.currentTempPath);
        } catch {
          // ignore
        }
        state.currentTempPath = null;
      }
      for (const pdf of state.streamedPdfs) {
        try {
          unlinkSync(pdf.tempFilePath);
        } catch {
          // ignore
        }
      }
      state.streamedPdfs.length = 0;
    };

    let sshCallCount = 1;
    const inv1TimeoutMs = (params.kind === 'paper' ? 2 * exeWaitMs : exeWaitMs) + stepTimeoutMs;

    // Write stdinFrame immediately and close stdin (writeStdinAfterLine: undefined, keepStdinOpen: false):
    // OpenSSH_for_Windows_9.5p2 deadlocks indefinitely if stdin is written after __ACADEMY_READY__ or held open.
    const ran = await runSshCommand(sshPath, sshArgs, {
      timeoutMs: inv1TimeoutMs,
      stdin: stdinFrame,
      writeStdinAfterLine: undefined,
      keepStdinOpen: false,
      onLine(line) {
        if (line === 'pc-busy') {
          state.busySeen = true;
          return;
        }
        if (line === 'pc-executor-timeout') {
          state.timeoutSeen = true;
          return;
        }
        if (line === '__ACADEMY_SIZE_EXCEEDED__') {
          state.streamOversized = true;
          return;
        }
        if (line.startsWith('__ACADEMY_IDLE_DEADLINE__:')) {
          state.idleDeadlineIso = line.slice('__ACADEMY_IDLE_DEADLINE__:'.length).trim();
          return;
        }
        if (line.startsWith('__ACADEMY_RESULT_CHUNK__:')) {
          resultAcc.push(line.slice('__ACADEMY_RESULT_CHUNK__:'.length));
          return;
        }
        if (line.startsWith('__ACADEMY_RESULT__:')) {
          const buf = resultAcc.finish(line.slice('__ACADEMY_RESULT__:'.length));
          if (buf && buf.length > 0) {
            try {
              const parsed = JSON.parse(decodeCp949(buf));
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                state.resultObj = parsed as Record<string, unknown>;
              }
            } catch {
              // invalid JSON handled below
            }
          }
          return;
        }
        if (line.startsWith('__ACADEMY_CHUNK__:')) {
          if (state.streamOversized || state.streamBadChunk) return;
          if (state.streamedPdfs.length >= maxPdfs) {
            state.streamBadChunk = true;
            closeAndUnlinkAllTemps();
            return;
          }
          const b64 = line.slice('__ACADEMY_CHUNK__:'.length);
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
            state.streamBadChunk = true;
            return;
          }
          const chunk = Buffer.from(b64, 'base64');
          state.streamedBytes += chunk.length;
          if (state.streamedBytes > MAX_PDF_BYTES) {
            state.streamOversized = true;
            closeAndUnlinkAllTemps();
            return;
          }
          if (state.tempFd === null) {
            const targetForIdx = subOutputPath(params.outputPath, state.streamedPdfs.length);
            state.currentTempPath = join(
              dirname(targetForIdx),
              `.pc-executor-${randomBytes(8).toString('hex')}.tmp`,
            );
            state.tempFd = openSync(
              state.currentTempPath,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
              0o600,
            );
          }
          writeSync(state.tempFd, chunk);
          return;
        }
        if (line.startsWith('__ACADEMY_END__:')) {
          const expectedSha256 = line.slice('__ACADEMY_END__:'.length).trim().toLowerCase();
          closeCurrentTemp();
          if (state.streamedPdfs.length >= maxPdfs) {
            state.streamBadChunk = true;
            closeAndUnlinkAllTemps();
            return;
          }
          if (state.currentTempPath !== null) {
            state.streamedPdfs.push({
              tempFilePath: state.currentTempPath,
              expectedSha256,
            });
            state.currentTempPath = null;
            state.streamedBytes = 0;
          } else {
            state.streamBadChunk = true;
          }
          return;
        }
        if (line.startsWith('__ACADEMY_CLEANUP__:')) {
          const val = line.slice('__ACADEMY_CLEANUP__:'.length).trim();
          if (val === 'done' || val === 'incomplete' || val === 'uncertain') {
            state.cleanupState = val;
          }
        }
      },
    });

    closeCurrentTemp();

    // Invocation #2 (<= 2 SSH calls total): stop-proof check ONLY if cleanup was not confirmed on failure/timeout.
    if (state.cleanupState !== 'done' && !ran.failedToStart && !HOST_KEY_RE.test(ran.stderr)) {
      sshCallCount = 2;
      const inv2Args = [
        ...buildSshArgv({
          connectTimeoutSec: 10,
          identityFile: endpoint.identityFile,
          knownHostsFile: endpoint.knownHostsFile,
          streaming: false,
        }),
        '-T',
        endpoint.target,
        powershellEncodedCommand(PS_STOP_PROOF_SCRIPT),
      ];
      await runSshCommand(sshPath, inv2Args, { timeoutMs: stepTimeoutMs });
    }

    if (HOST_KEY_RE.test(ran.stderr)) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_host_key_mismatch', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
      });
    }
    if (state.busySeen || ran.code === 4) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_busy', { executor: params.executor, pcCleanup: state.cleanupState });
    }
    if (ran.timedOut || state.timeoutSeen || ran.code === EXE_TIMEOUT_EXIT) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_executor_timeout', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
      });
    }
    if (ran.failedToStart || ran.code === 255 || (CONNECT_ERR_RE.test(ran.stderr) && ran.code !== 0)) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_unreachable', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
      });
    }
    if (state.streamOversized) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_output_invalid', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
        pcDiagnostic: { detailCode: 'pc_pdf_size_exceeded' },
      });
    }
    if (state.streamBadChunk || ran.code !== 0) {
      closeAndUnlinkAllTemps();
      // Same detail codes as academy-mcp (pc-executor.ts render): a broken stream, or a run that ended without a result.
      const res = state.resultObj as { result?: unknown; pdf_list?: unknown } | null;
      const resList = res && Array.isArray(res.pdf_list) ? (res.pdf_list as Array<{ pdf_type?: unknown }>) : null;
      throw new PdfRouterError('pc_executor_failed', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
        pcDiagnostic: {
          detailCode: state.streamBadChunk ? 'pc_stream_invalid' : 'pc_result_not_ok',
          resultStatus: res ? pcResultWord(res.result) : 'absent',
          pdfListCount: resList ? resList.length : null,
          pdfTypes: (resList ?? []).slice(0, 8).map(pcPdfTypeWord),
        },
      });
    }

    const parsedResult = state.resultObj as {
      result?: unknown;
      pdf_list?: Array<{ pdf_type?: unknown; pdf_file?: unknown; page_cnt?: unknown }>;
    } | null;
    const list = parsedResult && Array.isArray(parsedResult.pdf_list) ? parsedResult.pdf_list : null;
    const diagnosticBase = (detailCode: PdfOutputDiagnostic['detailCode']): PdfOutputDiagnostic => ({
      detailCode,
      resultStatus: parsedResult ? pcResultWord(parsedResult.result) : 'absent',
      pdfListCount: list ? list.length : null,
      pdfTypes: (list ?? []).slice(0, 8).map(pcPdfTypeWord),
    });

    if (!parsedResult || parsedResult.result !== 'ok') {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_output_invalid', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
        pcDiagnostic: diagnosticBase('pc_result_not_ok'),
      });
    }
    const seenNames = new Set<string>();
    const namesValid =
      list !== null &&
      list.length >= 1 &&
      list.length <= maxPdfs &&
      list.every((entry) => {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof entry.pdf_file !== 'string' ||
          !PC_PDF_NAME_RE.test(entry.pdf_file) ||
          seenNames.has(entry.pdf_file)
        ) {
          return false;
        }
        seenNames.add(entry.pdf_file);
        return true;
      });
    if (!namesValid) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_output_invalid', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
        pcDiagnostic: diagnosticBase('pc_pdf_not_named'),
      });
    }
    const pagesValid = list!.every(
      (entry) => typeof entry.page_cnt === 'number' && Number.isInteger(entry.page_cnt) && entry.page_cnt >= 1,
    );
    if (!pagesValid) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_output_invalid', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
        pcDiagnostic: diagnosticBase('pc_page_count_invalid'),
      });
    }
    if (state.streamedPdfs.length !== list!.length) {
      closeAndUnlinkAllTemps();
      throw new PdfRouterError('pc_executor_failed', {
        executor: params.executor,
        pcCleanup: state.cleanupState,
        pcDiagnostic: diagnosticBase('pc_stream_invalid'),
      });
    }

    const artifacts: TransportPdfArtifact[] = list!.map((entry, idx) => ({
      tempFilePath: state.streamedPdfs[idx]!.tempFilePath,
      expectedSha256: state.streamedPdfs[idx]!.expectedSha256,
      pages: entry.page_cnt as number,
      paperType: typeof entry.pdf_type === 'string' ? entry.pdf_type : undefined,
    }));
    const first = artifacts[0]!;

    return {
      tempFilePath: first.tempFilePath,
      expectedSha256: first.expectedSha256,
      pages: first.pages,
      paperType: first.paperType,
      ...(artifacts.length > 1 ? { pdfs: artifacts } : {}),
      pcCleanup: state.cleanupState,
      escapedCharacters: params.escapedCharacters,
      sshCallCount,
      idleShutdownDeadlineIso: state.idleDeadlineIso,
    };
  }

  async function renderReport(
    endpoint: PdfEndpointConfig,
    request: ReportRenderRequest,
  ): Promise<TransportRenderResult> {
    const info = buildReportInfo(request.reportType, request.keys, request.blockData);
    const payloadBytes = encodeCp949(info.text);
    const script = buildReportPowerShellScript(endpoint.exeDir, {
      exeWaitMs,
      idleMinutes: request.stampIdleMinutes,
    });
    return executeStreamingRender(endpoint, {
      kind: 'report',
      script,
      payloadBytes,
      escapedCharacters: info.escaped,
      outputPath: request.outputPath,
      executor: request.executor,
    });
  }

  async function renderPaper(
    endpoint: PdfEndpointConfig,
    request: PaperRenderRequest,
  ): Promise<TransportRenderResult> {
    const maxPdfs = Math.max(
      1,
      Math.min(MAX_PAPER_PDFS_PER_ITEM, Math.floor(request.maxPdfs ?? MAX_PAPER_PDFS_PER_ITEM)),
    );
    const info = buildPdfInfo(request.item, request.principal, String(Date.now()), {
      fromExamList: request.fromExamList,
    });
    const payloadBytes = encodeCp949(info.text);
    const script = buildPaperPowerShellScript(endpoint.exeDir, {
      exeWaitMs,
      idleMinutes: request.stampIdleMinutes,
      maxPdfs,
    });
    return executeStreamingRender(endpoint, {
      kind: 'paper',
      script,
      payloadBytes,
      escapedCharacters: info.escaped,
      outputPath: request.outputPath,
      maxPdfs,
      executor: request.executor,
    });
  }

  return {
    probe,
    renderReport,
    renderPaper,
  };
}
