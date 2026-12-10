import {isAbsolute} from 'node:path';
import {sshOptionArgv} from './ssh-argv.ts';
import {
  CONNECT,HOST_KEY,MAX_CP949_PAYLOAD_BYTES,PC_ALL_PROGRAMS,PC_EXE_DIR,PC_PDF_NAME,PcExecutorError,PS_BOOTSTRAP,PS_COMMON_HELPERS,StreamingPdfSink,
  acquireLock,assertSshCommandLength,cp949JsonText,createControlAccumulator,decodeCp949,encodeCp949,frameScriptAndPayload,pcOutputDiagnostic,
  powershellWords,psStopProofLock,psStopProofOnly,runSshStream,sleep,type PcCleanup,type PcExecutorConfig,type PcExecutorOptions,type PcOutputDiagnostic,type StreamRan,
} from './pc-executor.ts';

export {acquireLock};

export const PC_STUDYQ_DIR='AppData/Roaming/otwoline/studyq';
const PS_STUDYQ_DIR='AppData\\Roaming\\otwoline\\studyq';
export const PC_PAPER_WIN_LOCK_REL='AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock';
const EXE_WAIT_MS_DEFAULT=120000,EXE_TIMEOUT_EXIT=124,MANAGER_FAILED_EXIT=3;
const EXE_TIMEOUT_WORD='pc-executor-timeout',BUSY_WORD='pc-busy';
export const PC_PRINT_PROGRAMS=PC_ALL_PROGRAMS;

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
export interface PcPrintInput {item:Record<string,unknown>;fromExamList:boolean;principal:PrintPrincipal;outputPath:string;onPdfLinked?:(pdf:PcLinkedPdf)=>void}
export interface PcPrinted {status:'rendered';paperType:string;pageCount:number;sha256:string;outputPath:string;pcCleanup:PcCleanup}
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
  print:(rootDir:string,exeWaitMs=EXE_WAIT_MS_DEFAULT,afterTimeoutMs=5000,stopProofMs=5000)=>{
    const root=programFolder(rootDir);
    const sd=programFolder(root+'\\studylink'),id=programFolder(root+'\\ipm');
    const wait=Math.max(1,Math.floor(exeWaitMs)),delay=Math.max(0,Math.floor(afterTimeoutMs));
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
      `$w=[Diagnostics.Stopwatch]::StartNew();$ok=$false;`,
      `while($w.ElapsedMilliseconds -lt ${wait}){if([IO.File]::Exists($e) -and (Get-Item -LiteralPath $e).LastWriteTimeUtc -gt $s){try{$h=[IO.File]::Open($e,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None);$h.Close();$ok=$true;break}catch{}};if($p.HasExited){break};Start-Sleep -Milliseconds 100}`,
      "Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$p.Id)|ForEach-Object{Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue;Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue};",
      "if(-not $p.HasExited){Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue;Wait-Process -Id $p.Id -Timeout 10 -ErrorAction SilentlyContinue}",
      `if((AcaProc) -or -not [IO.File]::Exists($i) -or (AcaHash $i) -ne $ish){AcaOut '${BUSY_WORD}';AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}`,
      `if(-not $ok){$em1=AcaMeta $e;$eNew=$em1.exists -and ($em1.mtime -ge $s.Ticks) -and -not($em0.exists -and $em1.size -eq $em0.size -and $em1.mtime -eq $em0.mtime -and $em1.sha256 -eq $em0.sha256);if($rh){$rh.Close();$rh=$null};$st1=if($eNew){AcaDel $e $em1.sha256}else{'ok'};if($st1 -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};$st2=AcaDel $i $ish;if($st2 -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};AcaOut ('__ACADEMY_CLEANUP__:'+$(if($st1 -eq 'ok' -and $st2 -eq 'ok'){'done'}else{'incomplete'}));if($w.ElapsedMilliseconds -ge ${wait}){AcaOut '${EXE_TIMEOUT_WORD}';exit ${EXE_TIMEOUT_EXIT}};exit ${MANAGER_FAILED_EXIT}}`,
      "$esh=AcaHash $e;",
      "$bp=@(Get-ChildItem -LiteralPath $x -File|Where-Object{$_.Name -like '*.pdf'}|ForEach-Object{$_.Name});",
      "$bm=AcaMeta $r;$bj=$e8.GetBytes((@{pdfs=$bp;result=$bm}|ConvertTo-Json -Compress -Depth 4));AcaStream '__ACADEMY_BEFORE' $bj;",
      `$p=Start-Process -FilePath ($id+'\\ETestMaker.exe') -WorkingDirectory $id -PassThru;$to=-not $p.WaitForExit(${wait});`,
      `if($to){Stop-Process -Id $p.Id -Force;AcaOut '${EXE_TIMEOUT_WORD}';if(${delay} -gt 0){Start-Sleep -Milliseconds ${delay}}}`,
      `if((AcaProc) -or -not [IO.File]::Exists($i) -or (AcaHash $i) -ne $ish -or -not [IO.File]::Exists($e) -or (AcaHash $e) -ne $esh){AcaOut '${BUSY_WORD}';AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}`,
      "$rm=AcaReadMeta $r;$rb=$null;$rNew=$false;",
      "if($rm.exists -and -not($bm.exists -and $rm.size -eq $bm.size -and $rm.mtime -eq $bm.mtime -and $rm.sha256 -eq $bm.sha256)){$rNew=$true;$rb=$rm.bytes;AcaStream '__ACADEMY_RESULT' $rb}else{AcaOut '__ACADEMY_RESULT__:-'}",
      "$rj=$null;if($rb){try{$rj=$e9.GetString($rb)|ConvertFrom-Json}catch{}}",
      "$q=@();$unid=$false;if($rj -and $rj.pdf_list -ne $null -and ($rj.pdf_list -is [Array] -or $rj.pdf_list -is [PSCustomObject])){foreach($it in @($rj.pdf_list)){$c=$null;if($it -is [PSCustomObject]){$c=$it.pdf_file};if($c -is [string] -and $c -cmatch '^[0-9]{17}\\.pdf$' -and ($bp -notcontains $c)){if($q -notcontains $c){$q+=$c}}else{$unid=$true}}}",
      "$np=if($q.Count -eq 1 -and -not $unid -and @($rj.pdf_list).Count -eq 1){$q[0]}else{$null};",
      "$okPdf=$false;$pf=$null;if(-not $to -and $np -and $rj.result -eq 'ok' -and (@($rj.pdf_list)[0].page_cnt -is [int] -or @($rj.pdf_list)[0].page_cnt -is [long]) -and @($rj.pdf_list)[0].page_cnt -ge 1){$pf=Join-Path $x $np;if([IO.File]::Exists($pf)){if((Get-Item -LiteralPath $pf).Length -le 67108864){$okPdf=$true}else{AcaOut '__ACADEMY_SIZE_EXCEEDED__'}}}",
      "$psh='';",
      "if($okPdf){",
      "  $sha=[Security.Cryptography.SHA256]::Create();$buf=New-Object byte[] 49152;$fs=[IO.File]::Open($pf,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);",
      "  try{while(($n=$fs.Read($buf,0,49152)) -gt 0){[void]$sha.TransformBlock($buf,0,$n,$buf,0);AcaOut ('__ACADEMY_CHUNK__:'+[Convert]::ToBase64String($buf,0,$n))}}finally{$fs.Close()}",
      "  [void]$sha.TransformFinalBlock($buf,0,0);$psh=[BitConverter]::ToString($sha.Hash).Replace('-','').ToLowerInvariant();$sha.Dispose();",
      "  AcaOut ('__ACADEMY_END__:'+$psh);",
      "  $ack=[Console]::In.ReadLine();if($ack -ne '__ACADEMY_ACK_COMMIT__' -and $ack -ne '__ACADEMY_ACK_CLEANUP__'){exit 6}",
      "  if((AcaProc) -or -not [IO.File]::Exists($i) -or (AcaHash $i) -ne $ish -or -not [IO.File]::Exists($e) -or (AcaHash $e) -ne $esh -or ($rNew -and [IO.File]::Exists($r) -and (AcaHash $r) -ne $rm.sha256) -or ([IO.File]::Exists($pf) -and (AcaHash $pf) -ne $psh)){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5}",
      "}",
      "if($rh){$rh.Close();$rh=$null}",
      "$c1=$true;foreach($nm in $q){$fp=Join-Path $x $nm;$fsh=if($fp -eq $pf -and $psh){$psh}elseif([IO.File]::Exists($fp)){AcaHash $fp}else{''};$st=AcaDel $fp $fsh;if($st -eq 'interference'){AcaOut '__ACADEMY_CLEANUP__:uncertain';exit 5};if($st -ne 'ok'){$c1=$false}}",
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
  const inv1Script=pcPaperScripts.print(root,exeWaitMs,afterTimeoutMs,stopProofMs);
  const inv2Script=pcPaperScripts.stopProof(stopProofMs);

  async function callUnlocked(input:PcPrintInput,deadline:number):Promise<PcPrinted>{
    if(!isAbsolute(input.outputPath))throw new PcExecutorError('output_path_invalid');
    assertSshCommandLength(ssh,words,config.target,inv1Bootstrap);
    assertSshCommandLength(ssh,words,config.target,inv2Script);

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
    }={listed:null,resultObj:null,pdfCommitError:null,cleanupState:undefined};
    let readyReceived=false,uncertainDelivery=false,deliveryConfirmed=false,beforeSnapshotComplete=false;
    let busyRefused=false,timeoutWordSeen=false,sizeExceeded=false;
    let cleanupConfirmed=false;
    let resultReceived=false;
    let pdfCommittedSha:string|null=null;
    const sink=new StreamingPdfSink(input.outputPath);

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
            sink.pushBase64(line.slice('__ACADEMY_CHUNK__:'.length));
            return;
          }
          if(line.startsWith('__ACADEMY_END__:')){
            const expectedSha=line.slice('__ACADEMY_END__:'.length).trim();
            const entry=(st.resultObj?.pdf_list as Record<string,unknown>[])?.[0];
            const pages=typeof entry?.page_cnt==='number'?entry.page_cnt:0;
            if(!Number.isInteger(pages)||pages<1){
              st.pdfCommitError={code:'pc_output_invalid',detailCode:'pc_page_count_invalid'};
              controls.write('__ACADEMY_ACK_CLEANUP__\n');
              controls.end();
              return;
            }
            const committed=sink.commit(expectedSha);
            if(committed.ok){
              pdfCommittedSha=committed.sha256;
              const paperType=(typeof item.paper_type==='string'?item.paper_type:typeof entry?.pdf_type==='string'?entry.pdf_type:'').slice(0,32);
              input.onPdfLinked?.({paperType,pageCount:pages,outputPath:input.outputPath,sha256:committed.sha256});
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
      throw new PcExecutorError('pc_busy',undefined);
    }
    if(busyRefused&&deliveryConfirmed){
      throw new PcExecutorError('pc_busy',effectiveCleanup??'uncertain');
    }
    if(st.cleanupState==='uncertain'&&!needsRecovery){
      throw new PcExecutorError('pc_busy','uncertain');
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

    if(pdfCommittedSha!==null){
      const entry=(st.resultObj?.pdf_list as Record<string,unknown>[])?.[0];
      const pages=typeof entry?.page_cnt==='number'?entry.page_cnt:0;
      if(!Number.isInteger(pages)||pages<1){
        throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_page_count_invalid',st.resultObj),'src/pc-paper-executor.ts:render');
      }
      const paperType=typeof item.paper_type==='string'?item.paper_type:typeof entry?.pdf_type==='string'?entry.pdf_type:'';
      return {status:'rendered',paperType:paperType.slice(0,32),pageCount:pages,sha256:pdfCommittedSha,outputPath:input.outputPath,pcCleanup:effectiveCleanup??'uncertain'};
    }

    if(st.pdfCommitError){
      const diag=st.pdfCommitError.detailCode?pcOutputDiagnostic(st.pdfCommitError.detailCode,st.resultObj):undefined;
      throw new PcExecutorError(st.pdfCommitError.code,effectiveCleanup,diag,diag?'src/pc-paper-executor.ts:render':undefined);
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
    const namedFile=st.listed!==null&&Array.isArray(list)&&list.length===1&&isRecord(list[0])&&typeof list[0].pdf_file==='string'&&PC_PDF_NAME.test(list[0].pdf_file)&&!st.listed.has(list[0].pdf_file)?list[0].pdf_file:null;
    if(namedFile===null){
      throw new PcExecutorError('pc_output_invalid',effectiveCleanup,pcOutputDiagnostic('pc_pdf_not_named',st.resultObj),'src/pc-paper-executor.ts:render');
    }
    const entry=(list as Record<string,unknown>[])[0]!;
    const pages=entry.page_cnt;
    if(typeof pages!=='number'||!Number.isInteger(pages)||pages<1){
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
