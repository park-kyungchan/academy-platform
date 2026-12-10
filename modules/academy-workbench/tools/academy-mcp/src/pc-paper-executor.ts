import {isAbsolute} from 'node:path';
import {sshOptionArgv} from './ssh-argv.ts';
import {
  CONNECT,HOST_KEY,MAX_CP949_PAYLOAD_BYTES,PC_ALL_PROGRAMS,PC_EXE_DIR,PC_PDF_NAME,PcExecutorError,PS_BOOTSTRAP,PS_COMMON_HELPERS,StreamingPdfSink,
  acquireLock,assertSshCommandLength,cp949JsonText,createControlAccumulator,decodeCp949,encodeCp949,frameScriptAndPayload,pcBusyDiagnostic,pcOutputDiagnostic,
  powershellWords,psStopProofLock,psStopProofOnly,runSshStream,sanitizePcBusyReason,sleep,type PcCleanup,type PcExecutorConfig,type PcExecutorOptions,type PcOutputDiagnostic,type StreamRan,
} from './pc-executor.ts';

export {acquireLock};

export const PC_STUDYQ_DIR='AppData/Roaming/otwoline/studyq';
const PS_STUDYQ_DIR='AppData\\Roaming\\otwoline\\studyq';
export const PC_PAPER_WIN_LOCK_REL='AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';
const EXE_WAIT_MS_DEFAULT=120000,EXE_TIMEOUT_EXIT=124,MANAGER_FAILED_EXIT=3;
const EXE_TIMEOUT_WORD='pc-executor-timeout',BUSY_WORD='pc-busy';
export const MAX_CLINIC_PDFS_PER_ITEM=8;
export const PC_PRINT_PROGRAMS=PC_ALL_PROGRAMS;
export const subOutputPath=(basePath:string,subIndex:number):string=>
  subIndex===0?basePath:basePath.replace(/\.pdf$/,`-${subIndex+1}.pdf`);

export function studyqInstallRoot(exeDir:string):string|null{
  const trimmed=exeDir.replace(/\\+$/,''),at=trimmed.lastIndexOf('\\');
  if(at<0)return null;
  const root=trimmed.slice(0,at);
  return PC_EXE_DIR.test(root)&&/\\./.test(root)?root:null;
}

export const PRINT_ITEM_MEMBERS=['add_answer','add_code','add_difficulty','add_explain','add_pat','exam_dispose_type','exam_spacer'] as const;
const isRecord=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);

function examForPc(exam:unknown):Record<string,unknown>{
  if(!isRecord(exam))throw Error('paper_print_item_incomplete');
  if(exam.exam_size_list===undefined)return exam;
  let sizes=exam.exam_size_list;
  if(typeof sizes==='string'){try{sizes=JSON.parse(sizes);}catch{throw Error('paper_print_item_incomplete');}}
  if(!Array.isArray(sizes))throw Error('paper_print_item_incomplete');
  return {...exam,exam_size_list:sizes};
}

const isAnswerForm=(raw:Record<string,unknown>)=>raw.paper_type==='answer'&&raw.exam_list===undefined&&Array.isArray(raw.user_list);

export function printItemForPc(raw:unknown,options:{fromExamList:boolean}):Record<string,unknown>{
  if(!isRecord(raw))throw Error('paper_print_item_incomplete');
  const required=options.fromExamList?[...PRINT_ITEM_MEMBERS,'add_incorrect_comment']:PRINT_ITEM_MEMBERS;
  if(required.some(member=>raw[member]===undefined||raw[member]===null))throw Error('paper_print_item_incomplete');
  if(isAnswerForm(raw)){
    const users=raw.user_list as unknown[];
    if(users.length===0||users.length>200)throw Error('paper_print_item_incomplete');
    const userList=users.map(user=>{
      if(!isRecord(user)||!Array.isArray(user.exam_list)||user.exam_list.length===0||user.exam_list.length>5000)throw Error('paper_print_item_incomplete');
      return {...user,exam_list:user.exam_list.map(exam=>{
        const row=examForPc(exam);
        if(row.exam_no===undefined||row.exam_no===null)throw Error('paper_print_item_incomplete');
        return row;
      })};
    });
    return {...raw,user_list:userList};
  }
  if(!Array.isArray(raw.exam_list)||raw.exam_list.length===0)throw Error('paper_print_item_incomplete');
  return {...raw,exam_list:raw.exam_list.map(examForPc)};
}

const KEY=/^[1-9][0-9]{0,15}$/;
export interface PrintPrincipal {schoolKey:string;teacherKey:string}

export function pdfInfoText(item:Record<string,unknown>,principal:PrintPrincipal,pid:string):string{
  if(!KEY.test(principal.schoolKey)||!KEY.test(principal.teacherKey)||!/^[0-9]{1,16}$/.test(pid))throw new PcExecutorError('pc_executor_failed');
  return '{"app_ver":"8.6","cmd":"Print","pid":"'+pid+'","print_list":['+JSON.stringify(item)+'],"sk":'+principal.schoolKey+',"uk":'+principal.teacherKey+'}';
}

export interface PcLinkedPdf {paperType:string;pageCount:number;outputPath:string;sha256:string}
export interface PcPrintInput {item:Record<string,unknown>;fromExamList:boolean;principal:PrintPrincipal;outputPath:string;allowMultiPdf?:boolean;onPdfLinked?:(pdf:PcLinkedPdf)=>void}
export interface PcPrinted {status:'rendered';paperType:string;pageCount:number;sha256:string;outputPath:string;pdfs?:PcLinkedPdf[];pcCleanup:PcCleanup}
export interface PcPaperExecutor {
  print(input:PcPrintInput):Promise<PcPrinted>;
  printUnlocked?(input:PcPrintInput,deadline?:number):Promise<PcPrinted>;
  lockDir?:string;
  lockPollMs?:number;
  deadlineMs?:number;
}

const programFolder=(folder:string)=>{if(!PC_EXE_DIR.test(folder))throw new PcExecutorError('pc_executor_failed');return folder;};

// Paper Inv#1 (fed over stdin to PS_BOOTSTRAP) & Inv#2 (READ-ONLY stop-proof):
// WIN_LOCK (.academy-render.lock) + 5-exe stop-proof, __ACADEMY_EARLY_BEFORE__ pre-manager (pdf.info + examset.info),
// FileShare::Read on pdf.info, StudyQPdfManager tree-kill (deletes examset.info on failure only if newly written),
// __ACADEMY_BEFORE__ post-manager (0 pre-run deletes), ETestMaker, __ACADEMY_RESULT__ (rejects unchanged pre-run stale),
// 48 KiB PDF chunks + post-__ACADEMY_END__ ACK, exclusive-handle SHA-256 + FileDispositionInfo cleanup (R13/MJ-9).
export const pcPaperScripts={
  bootstrap:()=>PS_BOOTSTRAP,
  print:(rootDir:string,exeWaitMs=EXE_WAIT_MS_DEFAULT,afterTimeoutMs=5000,stopProofMs=5000,maxPdfs=1)=>{
    const root=programFolder(rootDir);
    const sd=programFolder(root+'\\studylink'),id=programFolder(root+'\\ipm');
    const wait=Math.max(1,Math.floor(exeWaitMs)),delay=Math.max(0,Math.floor(afterTimeoutMs));
    const maxCount=Math.max(1,Math.min(MAX_CLINIC_PDFS_PER_ITEM,Math.floor(maxPdfs)));
    return [
      PS_COMMON_HELPERS,
      `$d=Join-Path $env:USERPROFILE '${PS_STUDYQ_DIR}';$x=Join-Path $d 'examset';$i=Join-Path $d 'pdf.info';$e=Join-Path $x 'examset.info';$r=Join-Path $x 'examset_result.info';`,
      `$sd='${sd}';$id='${id}';`,
      "$raw=AcaReadPayload;$ish=AcaHashBytes $raw;",
      "$rh=$null;$lf=$null;",
      "try{",
      psStopProofLock(stopProofMs),
      "[IO.Directory]::CreateDirectory($x)|Out-Null;",
      "$em0=AcaMeta $e;$eb=$e8.GetBytes((@{pdfInfo=(AcaMeta $i);examsetInfo=$em0}|ConvertTo-Json -Compress -Depth 4));AcaStream '__ACADEMY_EARLY_BEFORE' $eb;",
      "[IO.File]::WriteAllBytes($i,$raw);$rh=[IO.File]::Open($i,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);",
      "AcaOut '__ACADEMY_SENT__';",
      "$s=(Get-Date).ToUniversalTime();$p=Start-Process -FilePath ($sd+'\\StudyQPdfManager.exe') -WorkingDirectory $sd -PassThru;",
      "$pStart=try{(Get-Process -Id $p.Id -ErrorAction Stop).StartTime.ToUniversalTime()}catch{try{$p.StartTime.ToUniversalTime()}catch{$s}};",
      `$w=[Diagnostics.Stopwatch]::StartNew();$ok=$false;`,
      `while($w.ElapsedMilliseconds -lt ${wait}){if([IO.File]::Exists($e) -and (Get-Item -LiteralPath $e).LastWriteTimeUtc -gt $s){try{$h=[IO.File]::Open($e,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None);$h.Close();$ok=$true;break}catch{}};if($p.HasExited){break};Start-Sleep -Milliseconds 25}`,
      // Stop StudyQPdfManager.exe FIRST so it cannot spawn ETestMaker.exe during WMI enumeration, then walk and stop ONLY descendants whose CreationDate >= $pStart and >= their parent's creation time (never touching older PID-reused orphans or killing by name).
      "Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue;Wait-Process -Id $p.Id -Timeout 10 -ErrorAction SilentlyContinue;",
      "$seen=@{$p.Id=$true};$starts=@{$p.Id=$pStart};$qids=@();Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$p.Id) -ErrorAction SilentlyContinue|ForEach-Object{$cid=[int]$_.ProcessId;if(-not $seen.ContainsKey($cid) -and $_.CreationDate -ne $null){$ct=$_.CreationDate.ToUniversalTime();if($ct -ge $pStart -and $ct -ge $starts[$p.Id]){$seen[$cid]=$true;$starts[$cid]=$ct;Stop-Process -Id $cid -Force -ErrorAction SilentlyContinue;Wait-Process -Id $cid -Timeout 10 -ErrorAction SilentlyContinue;$qids+=$cid}}};",
      "while($qids.Count -gt 0){$nxt=@();foreach($pid0 in $qids){$pCut=$starts[$pid0];Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$pid0) -ErrorAction SilentlyContinue|ForEach-Object{$cid=[int]$_.ProcessId;if(-not $seen.ContainsKey($cid) -and $_.CreationDate -ne $null){$ct=$_.CreationDate.ToUniversalTime();if($ct -ge $pStart -and $ct -ge $pCut){$seen[$cid]=$true;$starts[$cid]=$ct;Stop-Process -Id $cid -Force -ErrorAction SilentlyContinue;Wait-Process -Id $cid -Timeout 10 -ErrorAction SilentlyContinue;$nxt+=$cid}}}};$qids=$nxt};",
      `$bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}elseif(-not [IO.File]::Exists($i) -or (AcaHash $i) -ne $ish){'pdfinfo'}else{''};if($br){AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '${BUSY_WORD}';AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}`,
      `if(-not $ok){$em1=AcaMeta $e;$eNew=$em1.exists -and ($em1.mtime -ge $s.Ticks) -and -not($em0.exists -and $em1.size -eq $em0.size -and $em1.mtime -eq $em0.mtime -and $em1.sha256 -eq $em0.sha256);if($rh){$rh.Close();$rh=$null};$st1=if($eNew){AcaDel $e $em1.sha256}else{'ok'};if($st1 -eq 'interference'){$bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}else{'examsetinfo'};AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};$st2=AcaDel $i $ish;if($st2 -eq 'interference'){$bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}else{'pdfinfo'};AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};AcaOut ('__ACADEMY_CLEANUP__:'+$(if($st1 -eq 'ok' -and $st2 -eq 'ok'){'done'}else{'incomplete'}));if($w.ElapsedMilliseconds -ge ${wait}){AcaOut '${EXE_TIMEOUT_WORD}';exit ${EXE_TIMEOUT_EXIT}};exit ${MANAGER_FAILED_EXIT}}`,
      "$esh=AcaHash $e;",
      "$bp=@(Get-ChildItem -LiteralPath $x -File|Where-Object{$_.Name -like '*.pdf'}|ForEach-Object{$_.Name});",
      "$bm=AcaMeta $r;$bj=$e8.GetBytes((@{pdfs=$bp;result=$bm}|ConvertTo-Json -Compress -Depth 4));AcaStream '__ACADEMY_BEFORE' $bj;",
      `$p=Start-Process -FilePath ($id+'\\ETestMaker.exe') -WorkingDirectory $id -PassThru;$to=-not $p.WaitForExit(${wait});`,
      `if($to){Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue;Wait-Process -Id $p.Id -Timeout 10 -ErrorAction SilentlyContinue;AcaOut '${EXE_TIMEOUT_WORD}';if(${delay} -gt 0){Start-Sleep -Milliseconds ${delay}}}`,
      `$bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}elseif(-not [IO.File]::Exists($i) -or (AcaHash $i) -ne $ish){'pdfinfo'}elseif(-not [IO.File]::Exists($e) -or (AcaHash $e) -ne $esh){'examsetinfo'}else{''};if($br){AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '${BUSY_WORD}';AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}`,
      "$rm=AcaReadMeta $r;$rb=$null;$rNew=$false;",
      "if($rm.exists -and -not($bm.exists -and $rm.size -eq $bm.size -and $rm.mtime -eq $bm.mtime -and $rm.sha256 -eq $bm.sha256)){$rNew=$true;$rb=$rm.bytes;AcaStream '__ACADEMY_RESULT' $rb}else{AcaOut '__ACADEMY_RESULT__:-'}",
      "$rj=$null;if($rb){try{$rj=$e9.GetString($rb)|ConvertFrom-Json}catch{}}",
      "$q=@();$unid=$false;if($rj -and $rj.pdf_list -ne $null -and ($rj.pdf_list -is [Array] -or $rj.pdf_list -is [PSCustomObject])){foreach($it in @($rj.pdf_list)){$c=$null;if($it -is [PSCustomObject]){$c=$it.pdf_file};if($c -is [string] -and $c -cmatch '^[0-9]{17}\\.pdf$' -and ($bp -notcontains $c)){if($q -notcontains $c){$q+=$c}else{$unid=$true}}else{$unid=$true}}}",
      `$okList=@();if(-not $to -and -not $unid -and $rj -and $rj.result -eq 'ok' -and $q.Count -ge 1 -and $q.Count -le ${maxCount} -and $q.Count -eq @($rj.pdf_list).Count){$allOk=$true;foreach($it in @($rj.pdf_list)){if(-not (($it.page_cnt -is [int] -or $it.page_cnt -is [long]) -and $it.page_cnt -ge 1)){$allOk=$false;break};$fp=Join-Path $x $it.pdf_file;if(-not [IO.File]::Exists($fp)){$allOk=$false;break};if((Get-Item -LiteralPath $fp).Length -gt 67108864){AcaOut '__ACADEMY_SIZE_EXCEEDED__';$allOk=$false;break}};if($allOk){$okList=$q}}`,
      "$pshs=@{};",
      "if($okList.Count -gt 0){",
      "  foreach($nm in $okList){",
      "    $pf=Join-Path $x $nm;",
      "    $sha=[Security.Cryptography.SHA256]::Create();$buf=New-Object byte[] 49152;$fs=[IO.File]::Open($pf,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);",
      "    try{while(($n=$fs.Read($buf,0,49152)) -gt 0){[void]$sha.TransformBlock($buf,0,$n,$buf,0);AcaOut ('__ACADEMY_CHUNK__:'+[Convert]::ToBase64String($buf,0,$n))}}finally{$fs.Close()}",
      "    [void]$sha.TransformFinalBlock($buf,0,0);$psh=[BitConverter]::ToString($sha.Hash).Replace('-','').ToLowerInvariant();$sha.Dispose();",
      "    $pshs[$nm]=$psh;",
      "    AcaOut ('__ACADEMY_END__:'+$psh);",
      "  }",
      "  $ack=[AcaIn]::ReadLine();if($ack -ne '__ACADEMY_ACK_COMMIT__' -and $ack -ne '__ACADEMY_ACK_CLEANUP__'){exit 6}",
      "  $badPdf=$false;foreach($nm in $okList){$pf=Join-Path $x $nm;if([IO.File]::Exists($pf) -and (AcaHash $pf) -ne $pshs[$nm]){$badPdf=$true;break}}",
      "  $bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}elseif(-not [IO.File]::Exists($i) -or (AcaHash $i) -ne $ish){'pdfinfo'}elseif(-not [IO.File]::Exists($e) -or (AcaHash $e) -ne $esh){'examsetinfo'}elseif($rNew -and [IO.File]::Exists($r) -and (AcaHash $r) -ne $rm.sha256){'resultinfo'}elseif($badPdf){'pdf'}else{''};if($br){AcaOut ('__ACADEMY_BUSY_REASON__:'+$br);AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}",
      "}",
      "if($rh){$rh.Close();$rh=$null}",
      "$c1=$true;foreach($nm in $q){$fp=Join-Path $x $nm;$fsh=if($pshs.ContainsKey($nm)){$pshs[$nm]}elseif([IO.File]::Exists($fp)){AcaHash $fp}else{''};$st=AcaDel $fp $fsh;if($st -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};if($st -ne 'ok'){$c1=$false}}",
      "if($rNew){$st=AcaDel $r $rm.sha256;if($st -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};if($st -ne 'ok'){$c1=$false}};$st=AcaDel $e $esh;if($st -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};if($st -ne 'ok'){$c1=$false};$st=AcaDel $i $ish;if($st -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};if($st -ne 'ok'){$c1=$false};",
      "AcaOut ('__ACADEMY_CLEANUP__:'+$(if($c1 -and -not $unid){'done'}else{'incomplete'}));",
      `exit $(if($to){${EXE_TIMEOUT_EXIT}}else{0})`,
      "}finally{if($rh){try{$rh.Close()}catch{}};if($lf){try{$lf.Close()}catch{}}}",
    ].join('\n');
  },
  stopProof:(stopProofMs=5000)=>psStopProofOnly(stopProofMs),
};

export function pcPaperExecutor(config:PcExecutorConfig,options:PcExecutorOptions={}):PcPaperExecutor|null{
  const root=studyqInstallRoot(config.exeDir);
  if(root===null)return null;
  const ssh=options.sshPath??'/usr/bin/ssh';
  const stepMs=options.stepTimeoutMs??30000;
  const deadlineMs=options.deadlineMs??300000;
  const exeWaitMs=options.exeWaitMs??EXE_WAIT_MS_DEFAULT;
  const afterTimeoutMs=options.afterTimeoutDelayMs??5000;
  const recoveryGraceMs=options.recoveryGraceMs??30000;
  const stopProofMs=options.stopProofMs??5000;
  const lockPollMs=options.lockPollMs??250;
  const words=sshOptionArgv({connectTimeoutSeconds:10,identityFile:config.identityFile,knownHostsFile:config.knownHostsFile,noConfig:true,serverAliveIntervalSeconds:15,serverAliveCountMax:3});
  let tail:Promise<unknown>=Promise.resolve();

  const inv1Bootstrap=pcPaperScripts.bootstrap();
  const inv1ScriptSingle=pcPaperScripts.print(root,exeWaitMs,afterTimeoutMs,stopProofMs,1);
  const inv1ScriptMulti=pcPaperScripts.print(root,exeWaitMs,afterTimeoutMs,stopProofMs,MAX_CLINIC_PDFS_PER_ITEM);
  const inv2Script=pcPaperScripts.stopProof(stopProofMs);

  async function callUnlocked(input:PcPrintInput,deadline:number):Promise<PcPrinted>{
    if(!isAbsolute(input.outputPath))throw new PcExecutorError('output_path_invalid');
    assertSshCommandLength(ssh,words,config.target,inv1Bootstrap);
    assertSshCommandLength(ssh,words,config.target,inv2Script);

    const allowMulti=input.allowMultiPdf===true;
    const maxPdfs=allowMulti?MAX_CLINIC_PDFS_PER_ITEM:1;
    const inv1Script=allowMulti?inv1ScriptMulti:inv1ScriptSingle;
    const item=printItemForPc(input.item,{fromExamList:input.fromExamList});
    // H5: escape non-CP949 characters as JSON \uxxxx before CP949 encoding.
    const escaped=cp949JsonText(pdfInfoText(item,input.principal,String(Date.now())));
    const payloadBytes=encodeCp949(escaped.text);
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

    const earlyBeforeAcc=createControlAccumulator();
    const beforeAcc=createControlAccumulator();
    const resultAcc=createControlAccumulator();
    const st:{
      listed:Set<string>|null;
      resultObj:Record<string,unknown>|null;
      pdfCommitError:{code:string;detailCode?:PcOutputDiagnostic['detailCode']}|null;
      cleanupState:PcCleanup|undefined;
      currentSink:StreamingPdfSink|null;
    }={listed:null,resultObj:null,pdfCommitError:null,cleanupState:undefined,currentSink:null};
    let readyReceived=false,uncertainDelivery=false,deliveryConfirmed=false,beforeSnapshotComplete=false;
    let busyRefused=false,busyReason:string|null=null,timeoutWordSeen=false,sizeExceeded=false;
    let cleanupConfirmed=false;
    let resultReceived=false;
    const committedPdfs:PcLinkedPdf[]=[];
    let currentPdfIndex=0;
    let ackSent=false;
    const entryPaperType=(entry:Record<string,unknown>|undefined,multi:boolean):string=>{
      const fromEntry=typeof entry?.pdf_type==='string'&&entry.pdf_type.trim().length>0?entry.pdf_type.trim():'';
      const fromItem=typeof item.paper_type==='string'&&item.paper_type.trim().length>0?item.paper_type.trim():'';
      return (multi?(fromEntry||fromItem):(fromItem||fromEntry)).slice(0,32);
    };

    // 270 s dual-exe window (2 * 120 s + 30 s) within 300 s item deadline.
    const {ms:inv1Timeout,byDeadline}=limit(2*exeWaitMs+stepMs);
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
          if(line.startsWith('__ACADEMY_EARLY_BEFORE_CHUNK__:')){
            earlyBeforeAcc.push(line.slice('__ACADEMY_EARLY_BEFORE_CHUNK__:'.length));
            return;
          }
          if(line.startsWith('__ACADEMY_EARLY_BEFORE__:')){
            const inline=line.slice('__ACADEMY_EARLY_BEFORE__:'.length);
            const buf=earlyBeforeAcc.finish(inline);
            if(buf&&buf.length>0){
              try{JSON.parse(buf.toString('utf8'));beforeSnapshotComplete=true;}catch{}
            }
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
                st.resultObj=isRecord(val)?val:{};
              }catch{st.resultObj={};}
            }else st.resultObj=null;
            return;
          }
          if(line.startsWith('__ACADEMY_CHUNK__:')){
            if(st.pdfCommitError)return;
            if(!st.currentSink)st.currentSink=new StreamingPdfSink(subOutputPath(input.outputPath,currentPdfIndex));
            st.currentSink.pushBase64(line.slice('__ACADEMY_CHUNK__:'.length));
            return;
          }
          if(line.startsWith('__ACADEMY_END__:')){
            if(st.pdfCommitError){
              st.currentSink?.cleanup();
              st.currentSink=null;
              return;
            }
            const sendAck=(word:'__ACADEMY_ACK_COMMIT__'|'__ACADEMY_ACK_CLEANUP__')=>{
              if(ackSent)return;
              ackSent=true;
              controls.write(word+'\n');
              controls.end();
            };
            const expectedSha=line.slice('__ACADEMY_END__:'.length).trim();
            const list=Array.isArray(st.resultObj?.pdf_list)?st.resultObj!.pdf_list as unknown[]:[];
            const expectedTotal=list.length;
            const entry=isRecord(list[currentPdfIndex])?list[currentPdfIndex] as Record<string,unknown>:undefined;
            if(expectedTotal<1||expectedTotal>maxPdfs||!entry){
              st.pdfCommitError={code:'pc_output_invalid',detailCode:'pc_pdf_not_named'};
              st.currentSink?.cleanup();st.currentSink=null;
              sendAck('__ACADEMY_ACK_CLEANUP__');
              return;
            }
            const pages=typeof entry.page_cnt==='number'?entry.page_cnt:0;
            if(!Number.isInteger(pages)||pages<1){
              st.pdfCommitError={code:'pc_output_invalid',detailCode:'pc_page_count_invalid'};
              st.currentSink?.cleanup();st.currentSink=null;
              sendAck('__ACADEMY_ACK_CLEANUP__');
              return;
            }
            const targetPath=subOutputPath(input.outputPath,currentPdfIndex);
            const sink=st.currentSink??new StreamingPdfSink(targetPath);
            st.currentSink=null;
            const committed=sink.commit(expectedSha);
            sink.cleanup();
            if(committed.ok){
              const linked:PcLinkedPdf={paperType:entryPaperType(entry,expectedTotal>1),pageCount:pages,outputPath:targetPath,sha256:committed.sha256};
              committedPdfs.push(linked);
              input.onPdfLinked?.(linked);
              currentPdfIndex++;
              if(currentPdfIndex>=expectedTotal)sendAck('__ACADEMY_ACK_COMMIT__');
            }else{
              st.pdfCommitError=committed;
              sendAck('__ACADEMY_ACK_CLEANUP__');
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
      st.currentSink?.cleanup();
      st.currentSink=null;
    }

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
    if(connErr==='pc_executor_failed'||ran.lineLimitExceeded||earlyBeforeAcc.exceeded||earlyBeforeAcc.invalid||beforeAcc.exceeded||beforeAcc.invalid||resultAcc.exceeded||resultAcc.invalid){
      throw new PcExecutorError('pc_executor_failed',effectiveCleanup);
    }
    if(!readyReceived){
      throw new PcExecutorError('pc_executor_failed',undefined);
    }
    if(ran.code===MANAGER_FAILED_EXIT){
      throw new PcExecutorError('pc_executor_failed',effectiveCleanup);
    }

    if(st.pdfCommitError){
      const diag=st.pdfCommitError.detailCode?pcOutputDiagnostic(st.pdfCommitError.detailCode,st.resultObj):undefined;
      throw new PcExecutorError(st.pdfCommitError.code,effectiveCleanup,diag,diag?'src/pc-paper-executor.ts:render':undefined);
    }

    if(committedPdfs.length>0){
      const list=Array.isArray(st.resultObj?.pdf_list)?st.resultObj!.pdf_list as unknown[]:[];
      if(list.length!==committedPdfs.length){
        throw new PcExecutorError('pc_executor_failed',effectiveCleanup);
      }
      const first=committedPdfs[0]!;
      return {
        status:'rendered',
        paperType:first.paperType,
        pageCount:first.pageCount,
        sha256:first.sha256,
        outputPath:first.outputPath,
        ...(committedPdfs.length>1?{pdfs:committedPdfs}:{}),
        pcCleanup:effectiveCleanup??'uncertain',
      };
    }

    if(sizeExceeded){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_pdf_size_exceeded',st.resultObj),'src/pc-paper-executor.ts:render');
    }

    if(ran.code!==0&&!resultReceived){
      throw new PcExecutorError('pc_executor_failed',effectiveCleanup);
    }

    if(!st.resultObj||st.resultObj.result!=='ok'){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_result_not_ok',st.resultObj),'src/pc-paper-executor.ts:render');
    }
    const list=st.resultObj.pdf_list;
    const seenNames=new Set<string>();
    const namesValid=st.listed!==null&&Array.isArray(list)&&list.length>=1&&list.length<=maxPdfs&&list.every(entry=>{
      if(!isRecord(entry)||typeof entry.pdf_file!=='string'||!PC_PDF_NAME.test(entry.pdf_file)||st.listed!.has(entry.pdf_file)||seenNames.has(entry.pdf_file))return false;
      seenNames.add(entry.pdf_file);
      return true;
    });
    if(!namesValid){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_pdf_not_named',st.resultObj),'src/pc-paper-executor.ts:render');
    }
    const pagesValid=(list as Record<string,unknown>[]).every(entry=>typeof entry.page_cnt==='number'&&Number.isInteger(entry.page_cnt)&&entry.page_cnt>=1);
    if(!pagesValid){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_page_count_invalid',st.resultObj),'src/pc-paper-executor.ts:render');
    }
    throw new PcExecutorError('pc_executor_failed',effectiveCleanup);
  }

  return {
    lockDir:config.lockDir,
    lockPollMs,
    deadlineMs,
    async printUnlocked(input,deadline=Date.now()+deadlineMs){
      return callUnlocked(input,deadline);
    },
    async print(input){
      if(!isAbsolute(input.outputPath))throw new PcExecutorError('output_path_invalid');
      assertSshCommandLength(ssh,words,config.target,inv1Bootstrap);
      assertSshCommandLength(ssh,words,config.target,inv2Script);
      const item=printItemForPc(input.item,{fromExamList:input.fromExamList});
      const bytes=encodeCp949(cp949JsonText(pdfInfoText(item,input.principal,String(Date.now()))).text);
      if(bytes.length>MAX_CP949_PAYLOAD_BYTES)throw new PcExecutorError('pc_input_unencodable');
      const deadline=Date.now()+deadlineMs;
      const result=tail.then(async()=>{
        const lock=await acquireLock(config.lockDir,deadline,lockPollMs);
        try{return await callUnlocked({...input,item},deadline);}finally{await lock.release();}
      });
      tail=result.catch(()=>{});
      return result;
    },
  };
}
