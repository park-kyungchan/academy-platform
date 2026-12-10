import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmod,mkdir,mkdtemp,readFile,readdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {
  MAX_SSH_COMMAND_CHARS,PC_REPORT_TYPES,PcExecutorError,acquireLock,assembledSshCommandLength,cp949JsonText,decodeCp949,droppedPcExecutorArguments,encodeCp949,
  pcDiagnosticOf,pcExecutorConfiguration,pcReportExecutor,pcScripts,pdfProducer,processStartTime,reportInfoText,runSshStream,
  type PcCleanup,type PcExecutorOptions,
} from '../src/pc-executor.ts';
import {sshOptionArgv} from '../src/ssh-argv.ts';
import {readFailureResult} from '../src/read-failure.ts';

// src/pc-executor.ts (specs/academy-mcp/pc-executor.md) against a fake streaming `ssh -T` program that
// simulates the Windows PC report directory on this host with POSIX dev/ino/sha256 ownership checks.
const TARGET='tester@pc.invalid',EXE_DIR='C:\\Program Files (x86)\\otwoline\\studyq\\report';
const HARU='%PDF-1.3\n%invented\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library 2.0.8) /Title (Invented) >>\nendobj\n%%EOF\n';
let base:string,counter=0;
beforeAll(async()=>{base=await realpath(await mkdtemp(resolve(tmpdir(),'pc-executor-')));});
afterAll(async()=>{await rm(base,{recursive:true,force:true});});

const fakeSsh=(state:string)=>String.raw`#!${process.execPath}
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const state=${JSON.stringify(state)},pc=path.join(state,'pc'),argv=process.argv.slice(2);
const scenario=JSON.parse(fs.readFileSync(path.join(state,'scenario.json'),'utf8'));
const word=argv[argv.length-1]||'',m=/^powershell -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(word);
const cmdScript=m?Buffer.from(m[1],'base64').toString('utf16le'):'';
const isInv1=cmdScript.includes('__ACADEMY_SCRIPT_END__');
const isInv2=cmdScript.includes('__ACADEMY_STOP_PROOF__');
const inv=isInv1?'inv1':isInv2?'inv2':'unknown';
const hashBuf=b=>crypto.createHash('sha256').update(b).digest('hex');
const statMeta=p=>{
  if(!fs.existsSync(p))return {exists:false,size:0,mtime:0,sha256:''};
  const st=fs.statSync(p),b=fs.readFileSync(p);
  return {exists:true,size:st.size,mtime:st.mtimeMs,sha256:hashBuf(b),dev:st.dev,ino:st.ino};
};
const writeLine=s=>process.stdout.write(s+'\n');
const emitChunked=(tag,buf)=>{
  for(let o=0;o<buf.length;o+=49152)writeLine(tag+'_CHUNK__:'+buf.subarray(o,Math.min(buf.length,o+49152)).toString('base64'));
  writeLine(tag+'__:ok');
};
const logEntry=obj=>fs.appendFileSync(path.join(state,'log.jsonl'),JSON.stringify(obj)+'\n');

if(scenario.sshFail&&scenario.sshFail[inv]){
  logEntry({tool:'ssh',argv,inv});
  process.stderr.write(scenario.sshFail[inv].stderr||'');
  process.exit(scenario.sshFail[inv].code);
}
if((scenario.hang||[]).includes(inv)){
  logEntry({tool:'ssh',argv,inv});
  setTimeout(()=>{},1e8);
  return;
}
if(scenario.emitUnterminatedLine){
  logEntry({tool:'ssh',argv,inv});
  process.stdout.write('A'.repeat(1024*1024+16));
  setTimeout(()=>process.exit(0),50);
  return;
}
if(isInv2){
  logEntry({tool:'ssh',argv,inv:'inv2',script:cmdScript});
  // READ-ONLY stop-proof: 0 $before, 0 deletes!
  if(scenario.interveningNativePdf){
    fs.writeFileSync(path.join(pc,scenario.interveningNativePdf),'teacher native pdf');
  }
  writeLine('__ACADEMY_STOP_PROOF__:ok');
  process.exit(0);
}
if(!isInv1){logEntry({tool:'ssh',argv,inv:'unknown'});process.exit(9);}

if(scenario.dropPreReady){
  logEntry({tool:'ssh',argv,inv:'inv1',phase:'pre_ready'});
  process.exit(scenario.dropPreReadyCode??255);
}

writeLine('__ACADEMY_READY__');

let buf='',phase='script',scriptLines=[],payloadLine=null,gotScriptEnd=false,gotPayloadEnd=false;
let waitingAck=false,ackHandled=false;
let ownedInfoMeta=null,ownedResultMeta=null,ownedPdfPath=null,ownedPdfMeta=null,rNew=false,listedPdfs=[],infoPath=path.join(pc,'report.info'),resultPath=path.join(pc,'report_result.info');

const ownedUnlink=(p,expected)=>{
  if(!p||!fs.existsSync(p))return true;
  if(scenario.nativePidAtDelete)return false;
  const cur=statMeta(p);
  if(expected&&(cur.dev!==expected.dev||cur.ino!==expected.ino||cur.sha256!==expected.sha256))return false;
  fs.unlinkSync(p);
  return true;
};

const finishAck=ack=>{
  if(ackHandled)return;
  ackHandled=true;
  logEntry({tool:'ssh',inv:'inv1_ack',ack});
  if(ack!=='__ACADEMY_ACK_COMMIT__'&&ack!=='__ACADEMY_ACK_CLEANUP__'){
    // Strictly 0 deletes on EOF w/o ack post-__ACADEMY_END__
    process.exit(6);
  }
  if(scenario.checkToDeleteInterference){
    // Simulate teacher print overwriting report.info or spawning native PID right before unlink
    fs.writeFileSync(infoPath,'teacher-overwrite');
    fs.writeFileSync(path.join(pc,'20261201999999999.pdf'),'teacher-pdf');
  }
  const infoOk=!fs.existsSync(infoPath)||(ownedInfoMeta&&statMeta(infoPath).sha256===ownedInfoMeta.sha256&&statMeta(infoPath).ino===ownedInfoMeta.ino);
  const resOk=!rNew||!fs.existsSync(resultPath)||(ownedResultMeta&&statMeta(resultPath).sha256===ownedResultMeta.sha256&&statMeta(resultPath).ino===ownedResultMeta.ino);
  const pdfOk=!ownedPdfPath||!fs.existsSync(ownedPdfPath)||(ownedPdfMeta&&statMeta(ownedPdfPath).sha256===ownedPdfMeta.sha256&&statMeta(ownedPdfPath).ino===ownedPdfMeta.ino);
  if(scenario.nativePidAtDelete||!infoOk||!resOk||!pdfOk){
    writeLine('__ACADEMY_CLEANUP__:uncertain');
    process.exit(5);
  }
  if(scenario.cleanupFail){
    writeLine('__ACADEMY_CLEANUP__:incomplete');
    process.exit(0);
  }
  const ok=ownedUnlink(ownedPdfPath,ownedPdfMeta)&&(!rNew||ownedUnlink(resultPath,ownedResultMeta))&&ownedUnlink(infoPath,ownedInfoMeta);
  writeLine('__ACADEMY_CLEANUP__:'+(ok?'done':'incomplete'));
  process.exit(0);
};

const runBody=()=>{
  const fullScript=scriptLines.join('\n');
  logEntry({tool:'ssh',argv,inv:'inv1',script:fullScript,cmdScript});
  let rawBytes;
  try{
    const parsed=JSON.parse(payloadLine);
    rawBytes=Buffer.from(parsed.b64,'base64');
    if(rawBytes.length>4*1024*1024)process.exit(2);
    JSON.parse(new TextDecoder('euc-kr',{fatal:true}).decode(rawBytes));
  }catch{process.exit(2);}

  if(scenario.busy){
    writeLine('pc-busy');
    process.exit(4);
  }
  if(scenario.dropAfterReady){
    process.exit(scenario.dropAfterReadyCode??255);
  }

  // Record pre-run *.pdf and report_result.info metadata WITHOUT deleting stale report_result.info!
  listedPdfs=fs.readdirSync(pc).filter(n=>/\.pdf$/i.test(n));
  const bm=statMeta(resultPath);
  const extraBefore=scenario.largeBeforePad?{pad:'x'.repeat(scenario.largeBeforePad)}:{};
  emitChunked('__ACADEMY_BEFORE',Buffer.from(JSON.stringify({pdfs:listedPdfs,result:bm,...extraBefore}),'utf8'));

  fs.writeFileSync(infoPath,rawBytes);
  ownedInfoMeta=statMeta(infoPath);
  const seenIdx=fs.readdirSync(state).filter(n=>n.startsWith('report.info.seen.')).length;
  fs.writeFileSync(path.join(state,'report.info.seen.'+seenIdx),rawBytes);
  writeLine('__ACADEMY_SENT__');

  if(scenario.dropAfterSent){
    if(scenario.dropAfterSentStderr)process.stderr.write(scenario.dropAfterSentStderr);
    process.exit(scenario.dropAfterSentCode??255);
  }
  if(scenario.hangAfterSent){
    setTimeout(()=>{},1e8);
    return;
  }

  // Simulate StudyQReport.exe
  if(!scenario.keepInfo&&!scenario.nativeInterferenceDuringRun&&fs.existsSync(infoPath))fs.unlinkSync(infoPath);
  const n=Number(fs.existsSync(path.join(state,'counter'))?fs.readFileSync(path.join(state,'counter'),'utf8'):'0')+1;
  fs.writeFileSync(path.join(state,'counter'),String(n));
  const defName='20261128'+String(n).padStart(9,'0')+'.pdf';

  if(scenario.nativeInterferenceDuringRun){
    fs.writeFileSync(infoPath,'teacher-overwrote-info');
    fs.writeFileSync(path.join(pc,'20261201888888888.pdf'),'teacher-pdf');
  } else {
    const made=scenario.made!==undefined?scenario.made:[{name:defName,content:${JSON.stringify(HARU)}}];
    for(const file of made)fs.writeFileSync(path.join(pc,file.name),file.content);
    if(scenario.leaveResultUnchanged){
      // Do not write report_result.info; pre-run stale file stays untouched!
    } else {
      const answer=scenario.result!==undefined?scenario.result:{result:'ok',pdf_list:[{pdf_type:'report',pdf_file:defName,pri_no:0,page_cnt:scenario.pages||8}]};
      if(answer!==null){
        const content=typeof answer==='string'?answer:JSON.stringify(answer);
        fs.writeFileSync(resultPath,content);
        if(scenario.largeResultPad){
          const padded=JSON.stringify({...answer,pad:'y'.repeat(scenario.largeResultPad)});
          fs.writeFileSync(resultPath,padded);
        }
      }
    }
  }

  const timedOut=scenario.runExit===124||scenario.timeoutWordOnly;
  if(timedOut)writeLine('pc-executor-timeout');

  if(scenario.nativeInterferenceDuringRun){
    writeLine('pc-busy');
    writeLine('__ACADEMY_CLEANUP__:uncertain');
    process.exit(5);
  }

  const rm=statMeta(resultPath);
  rNew=rm.exists&&!(bm.exists&&rm.size===bm.size&&rm.mtime===bm.mtime&&rm.sha256===bm.sha256);
  let rb=null;
  if(rNew){
    ownedResultMeta=rm;
    rb=fs.readFileSync(resultPath);
    emitChunked('__ACADEMY_RESULT',rb);
  }else{
    writeLine('__ACADEMY_RESULT__:-');
  }

  let rj=null;
  if(rb){try{rj=JSON.parse(new TextDecoder('euc-kr',{fatal:true}).decode(rb));}catch{}}
  let np=null;
  if(rj&&Array.isArray(rj.pdf_list)&&rj.pdf_list.length===1&&rj.pdf_list[0]&&typeof rj.pdf_list[0]==='object'){
    const c=rj.pdf_list[0].pdf_file;
    if(typeof c==='string'&&/^[0-9]{17}\.pdf$/.test(c)&&!listedPdfs.includes(c))np=c;
  }
  let okPdf=false;
  if(!timedOut&&np&&rj.result==='ok'&&rj.pdf_list[0].pdf_type==='report'&&Number.isInteger(rj.pdf_list[0].page_cnt)&&rj.pdf_list[0].page_cnt>=1){
    const pf=path.join(pc,np);
    if(fs.existsSync(pf)){
      if(fs.statSync(pf).size<=67108864)okPdf=true;
      else writeLine('__ACADEMY_SIZE_EXCEEDED__');
    }
  }
  if(okPdf){
    ownedPdfPath=path.join(pc,np);
    ownedPdfMeta=statMeta(ownedPdfPath);
    const pdfBytes=fs.readFileSync(ownedPdfPath);
    if(scenario.raceOutput)fs.writeFileSync(scenario.raceOutput,'earlier');
    for(let o=0;o<pdfBytes.length;o+=49152){
      writeLine('__ACADEMY_CHUNK__:'+pdfBytes.subarray(o,Math.min(pdfBytes.length,o+49152)).toString('base64'));
    }
    if(scenario.badChunk)writeLine('__ACADEMY_CHUNK__:!!not-base64!!');
    if(scenario.dropMidPdfStream){process.exit(255);}
    writeLine('__ACADEMY_END__:'+(scenario.emptySha?'':(scenario.corruptSha?'0'.repeat(64):ownedPdfMeta.sha256)));
    if(scenario.skipAckWait){process.exit(0);}
    waitingAck=true;
    return;
  }
  if(np){
    ownedPdfPath=path.join(pc,np);
    ownedPdfMeta=fs.existsSync(ownedPdfPath)?statMeta(ownedPdfPath):null;
    const ok=ownedUnlink(ownedPdfPath,ownedPdfMeta)&&(!rNew||ownedUnlink(resultPath,ownedResultMeta))&&ownedUnlink(infoPath,ownedInfoMeta);
    writeLine('__ACADEMY_CLEANUP__:'+(ok?'done':'incomplete'));
    process.exit(timedOut?(scenario.timeoutWordOnly?1:124):0);
  }
  if(timedOut){
    // R10: unnamed on 124 keeps BOTH report.info and report_result.info!
    writeLine('__ACADEMY_CLEANUP__:incomplete');
    process.exit(scenario.timeoutWordOnly?1:124);
  }
  // R6(4)/R9: normal exit invalid/unnamed deletes owned report.info, keeps report_result.info & unnamed PDFs; 'done' when the run
  // left neither (the exe wrote no result and no new PDF), else 'incomplete'.
  const ok=ownedUnlink(infoPath,ownedInfoMeta);
  const newPdf=fs.readdirSync(pc).some(n=>n.endsWith('.pdf')&&!listedPdfs.includes(n));
  const left=(rNew&&fs.existsSync(resultPath))||newPdf;
  writeLine('__ACADEMY_CLEANUP__:'+(ok?(left?'incomplete':'done'):'uncertain'));
  process.exit(scenario.runExit||0);
};

process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{
  buf+=chunk;
  let nl=buf.indexOf('\n');
  while(nl!==-1){
    const line=buf.slice(0,nl).replace(/\r$/,'');
    buf=buf.slice(nl+1);
    if(waitingAck){finishAck(line);return;}
    if(phase==='script'){
      if(line==='__ACADEMY_SCRIPT_END__'){gotScriptEnd=true;phase='payload';}
      else scriptLines.push(line);
    }else if(phase==='payload'){
      if(payloadLine===null)payloadLine=line;
      else if(line==='__ACADEMY_PAYLOAD_END__'){gotPayloadEnd=true;phase='done';runBody();}
    }
    nl=buf.indexOf('\n');
  }
});
process.stdin.on('end',()=>{
  if(waitingAck&&!ackHandled){finishAck(null);return;}
  if(!gotScriptEnd||!gotPayloadEnd){process.exit(2);}
});
`;

type Scenario={
  timeoutWordOnly?:boolean;result?:unknown;made?:{name:string;content:string}[];pages?:number;runExit?:number;keepInfo?:boolean;
  hang?:string[];sshFail?:Record<string,{code:number;stderr?:string}>;raceOutput?:string;busy?:boolean;
  dropPreReady?:boolean;dropPreReadyCode?:number;dropAfterReady?:boolean;dropAfterReadyCode?:number;
  dropAfterSent?:boolean;dropAfterSentCode?:number;dropAfterSentStderr?:string;hangAfterSent?:boolean;
  dropMidPdfStream?:boolean;badChunk?:boolean;emptySha?:boolean;corruptSha?:boolean;skipAckWait?:boolean;cleanupFail?:boolean;
  nativeInterferenceDuringRun?:boolean;checkToDeleteInterference?:boolean;nativePidAtDelete?:boolean;
  interveningNativePdf?:string;leaveResultUnchanged?:boolean;largeBeforePad?:number;largeResultPad?:number;
  emitUnterminatedLine?:boolean;
};

async function fixture(scenario:Scenario={},pcFiles:Record<string,string>={},options:PcExecutorOptions={}){
  const state=resolve(base,'s'+(++counter)),pc=resolve(state,'pc'),out=resolve(state,'out'),lockDir=resolve(state,'official-reports');
  await mkdir(pc,{recursive:true});await mkdir(out,{recursive:true});
  for(const [name,content] of Object.entries(pcFiles))await writeFile(resolve(pc,name),content);
  await writeFile(resolve(state,'scenario.json'),JSON.stringify(scenario));
  const ssh=resolve(state,'ssh');
  await writeFile(ssh,fakeSsh(state));await chmod(ssh,0o755);
  const identityFile=resolve(state,'id_invented'),knownHostsFile=resolve(state,'known_hosts_invented');
  await writeFile(identityFile,'invented\n');await writeFile(knownHostsFile,'invented\n');
  const config={target:TARGET,identityFile,knownHostsFile,exeDir:EXE_DIR,lockDir};
  const executor=pcReportExecutor(config,{sshPath:ssh,afterTimeoutDelayMs:10,lockPollMs:20,stopProofMs:50,...options});
  const log=async()=>{try{return (await readFile(resolve(state,'log.jsonl'),'utf8')).trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));}catch{return [];}};
  const seen=async(n=0)=>readFile(resolve(state,'report.info.seen.'+n));
  const scenarioSet=(next:Scenario)=>writeFile(resolve(state,'scenario.json'),JSON.stringify(next));
  return {state,pc,out,lockDir,config,executor,log,seen,scenarioSet,ssh,identityFile,knownHostsFile};
}

const BLOCK={block1:[{'1':'Invented book','4':'Invented Student'}],note:'가 Ｉ-1 \\r\\n "quoted"'};
const render=(f:Awaited<ReturnType<typeof fixture>>,name='r.pdf',over:Partial<Parameters<typeof f.executor.render>[0]>={})=>
  f.executor.render({reportType:'course_book',keys:{},blockData:BLOCK,outputPath:resolve(f.out,name),...over});
const code=async(promise:Promise<unknown>)=>{try{await promise;return 'resolved';}catch(error){return {code:(error as Error).message,pcCleanup:(error as PcExecutorError).pcCleanup};}};
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');

describe('report.info',()=>{
  test('pc_executor_report_info_members_are_numbers_and_block_data_verbatim',()=>{
    expect(PC_REPORT_TYPES).toEqual({course_book:22,cism:200,diag:20,new_diag:19,formative:17,ganga:16,na_score:18,smart_book:21});
    const raw={block1:[{'1':'Invented',x:1.5,y:null,z:[true]}]};
    expect(reportInfoText('course_book',{},raw)).toBe('{"testing_no":0,"book_code":0,"p_no":0,"pri_no":0,"cls_no":0,"apply_code":0,"report_type":22,"block_data":'+JSON.stringify(raw)+'}');
    expect(JSON.parse(reportInfoText('cism',{},raw))).toEqual({testing_no:0,book_code:0,p_no:0,pri_no:0,cls_no:0,apply_code:0,report_type:200,block_data:raw});
    expect(JSON.parse(reportInfoText('diag',{testingNo:'901',studentKey:'770011',classNo:'0'},raw))).toMatchObject({testing_no:901,pri_no:770011,cls_no:0,p_no:0,book_code:0,apply_code:0,report_type:20});
    expect(JSON.parse(reportInfoText('new_diag',{paperNo:'4401',applyCode:'0077'},raw))).toMatchObject({p_no:4401,apply_code:77,pri_no:0,testing_no:0,report_type:19});
    expect(JSON.parse(reportInfoText('smart_book',{bookCode:'2040',studentKey:'770011'},raw))).toMatchObject({book_code:2040,pri_no:770011,report_type:21});
    expect(()=>reportInfoText('course_book',{},[] as never)).toThrow('pc_executor_failed');
  });

  test('pc_executor_report_info_is_cp949',()=>{
    const text='{"a":"가갂 Ｉ-1 Ｓ-4 Ｍ-2 하중상 점 % ~"}';
    const bytes=encodeCp949(text);
    expect([...bytes.subarray(6,12)]).toEqual([0xb0,0xa1,0x81,0x41,0x20,0xa3]);
    expect(decodeCp949(bytes)).toBe(text);
    for(const outside of ['\u{1F600}','\u00e9\u0301','\ufffd','\u4e02'])expect(()=>encodeCp949('x'+outside)).toThrow('pc_input_unencodable');
  });

  test('pc_executor_character_outside_cp949_is_escaped',async()=>{
    expect(cp949JsonText('"가 Ｉ-1 ~ 75\u207a%"')).toEqual({text:'"가 Ｉ-1 ~ 75\\u207a%"',escaped:1});
    expect(cp949JsonText('"\u{1F600}\u4e02\ufffd\u0080x"')).toEqual({text:'"\\ud83d\\ude00\\u4e02\\ufffd\\u0080x"',escaped:4});
    const outside={block3:[{'1':'Invented Group','4':'75\u207a%'},{'1':'Invented \u207a\u{1F600}','\u4e02 key':'\ud800 lone','4':'가'}],n:1.5,z:[null,true]};
    const f=await fixture({pages:1});
    const answer=await render(f,'escaped.pdf',{reportType:'cism',blockData:outside});
    expect(answer).toMatchObject({status:'rendered',pages:1,pcCleanup:'done',escapedCharacters:4});
    const info=decodeCp949(await f.seen());
    expect(JSON.parse(info).block_data).toEqual(outside);
    expect(JSON.stringify(answer)).not.toMatch(/207a|\u207a|Invented/);
    expect(existsSync(resolve(f.lockDir,'pc-executor.lock'))).toBe(false);
  });

  test('pc_executor_pdf_producer_decodes_string_escapes',()=>{
    expect(pdfProducer(Buffer.from(HARU,'latin1'))).toBe('Haru Free PDF Library 2.0.8');
    expect(pdfProducer(Buffer.from('<< /Producer (Haru Free PDF Library \\(x\\)\\\nend) >>','latin1'))).toBe('Haru Free PDF Library (x)end');
    expect(pdfProducer(Buffer.from('<< /Producer <48617275204672656520504446204C696272617279> >>','latin1'))).toBe('Haru Free PDF Library');
    expect(pdfProducer(Buffer.from('<< /Creator (x) >>','latin1'))).toBeNull();
  });
});

describe('streaming ssh -T argv, bootstrap and limits',()=>{
  test('pc_executor_ssh_streaming_1_call_zero_scp_and_fixed_words',async()=>{
    const f=await fixture();
    const answer=await render(f,'argv.pdf');
    expect(answer.status).toBe('rendered');
    const words=['-i',f.identityFile,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+f.knownHostsFile,'-o','IdentitiesOnly=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-F','none'];
    const log=await f.log();
    const sshCalls=log.filter((e:any)=>e.inv==='inv1'||e.inv==='inv2');
    expect(sshCalls).toHaveLength(1);
    expect(log.filter((e:any)=>e.tool==='scp')).toHaveLength(0);
    expect(sshCalls[0].argv.slice(0,words.length)).toEqual(words);
    expect(sshCalls[0].argv[words.length]).toBe('-T');
    expect(sshCalls[0].argv[words.length+1]).toBe(TARGET);
    expect(sshCalls[0].argv[words.length+2]).toMatch(/^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/]+=*$/);
    // Bootstrap + Inv#2 assembled SSH commands stay well within 7,500 chars (< cmd.exe 8,191).
    expect(assembledSshCommandLength('/usr/bin/ssh',words,TARGET,pcScripts.bootstrap())).toBeLessThanOrEqual(MAX_SSH_COMMAND_CHARS);
    expect(assembledSshCommandLength('/usr/bin/ssh',words,TARGET,pcScripts.stopProof())).toBeLessThanOrEqual(MAX_SSH_COMMAND_CHARS);
    // Verify PS script carries WIN_LOCK, 5 exes, FileShare::None, FileShare::Read|Delete, atomic handle-bound delete, ASCII [0-9]{17}, 49152, ACK markers.
    const ps=sshCalls[0].script as string;
    expect(ps).toContain("Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock'");
    expect(ps).toContain("'StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge'");
    expect(ps).toContain("FileShare]'Read,Delete'");
    expect(ps).toContain('FileShare]::None');
    expect(ps).toContain('SetFileInformationByHandle');
    expect(ps).not.toContain('DeleteOnClose');
    expect(ps).toContain('[0-9]{17}');
    expect(ps).toContain('49152');
    expect(ps).toContain('__ACADEMY_ACK_COMMIT__');
    expect(ps).toContain('__ACADEMY_ACK_CLEANUP__');
    expect(ps).toContain('StudyQReport.exe');
    expect(ps).not.toMatch(/Stop-Process -Name|taskkill/i);
    // Commit ack was delivered on stdin.
    expect(log.find((e:any)=>e.inv==='inv1_ack')?.ack).toBe('__ACADEMY_ACK_COMMIT__');
    expect(JSON.stringify(sshCalls.map((e:any)=>e.argv))).not.toContain('argv.pdf');
    // ServerAlive validation
    expect(()=>sshOptionArgv({connectTimeoutSeconds:10,serverAliveIntervalSeconds:0})).toThrow('ssh_arguments_invalid');
    expect(()=>sshOptionArgv({connectTimeoutSeconds:10,serverAliveCountMax:-1})).toThrow('ssh_arguments_invalid');
  });

  test('native_pool_ssh_argv_is_byte_identical',()=>{
    expect(sshOptionArgv({connectTimeoutSeconds:8})).toEqual(['-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=8']);
    expect(()=>sshOptionArgv({connectTimeoutSeconds:0})).toThrow('ssh_arguments_invalid');
  });

  test('pc_executor_launch_option_and_oversized_ssh_cmd_refused_pre_render',async()=>{
    const f=await fixture();
    const lock={lockDir:f.lockDir};
    expect((await pcExecutorConfiguration(['--other'],lock)).executor).toBeNull();
    const ok=await pcExecutorConfiguration(['--a','--pc-executor',TARGET,f.identityFile,f.knownHostsFile,EXE_DIR,'--b'],lock);
    expect(ok.remainingArgs).toEqual(['--a','--b']);expect(ok.executor).not.toBeNull();
    expect(droppedPcExecutorArguments(['--a','--pc-executor',TARGET,f.identityFile,f.knownHostsFile,EXE_DIR,'--b']).remainingArgs).toEqual(['--a','--b']);
    expect(()=>droppedPcExecutorArguments(['--pc-executor',TARGET])).toThrow('pc_executor_arguments_invalid');
    expect(()=>droppedPcExecutorArguments(['--pc-executor',TARGET,f.identityFile,f.knownHostsFile,EXE_DIR,'--pc-executor',TARGET,f.identityFile,f.knownHostsFile,EXE_DIR])).toThrow('pc_executor_arguments_invalid');
    for(const bad of [
      ['--pc-executor',TARGET,f.identityFile,f.knownHostsFile],
      ['--pc-executor',TARGET,'relative/id',f.knownHostsFile,EXE_DIR],
      ['--pc-executor',TARGET,f.identityFile,resolve(f.state,'missing'),EXE_DIR],
      ['--pc-executor',TARGET,f.identityFile,f.state,EXE_DIR],
      ['--pc-executor','-oProxyCommand=x',f.identityFile,f.knownHostsFile,EXE_DIR],
      ['--pc-executor','nohost',f.identityFile,f.knownHostsFile,EXE_DIR],
      ['--pc-executor',TARGET,f.identityFile,f.knownHostsFile,"C:\\x';Remove-Item C:\\"],
    ])await expect(pcExecutorConfiguration(bad,lock)).rejects.toThrow('pc_executor_arguments_invalid');
    // Oversized assembled SSH command (> 7,500 chars) refuses pre-render with 0 SSH calls.
    const hugeConfig={...f.config,identityFile:'/'+'a'.repeat(7000)};
    const hugeExec=pcReportExecutor(hugeConfig,{sshPath:f.ssh});
    expect(await code(hugeExec.render({reportType:'course_book',keys:{},blockData:BLOCK,outputPath:resolve(f.out,'huge.pdf')}))).toEqual({code:'pc_executor_arguments_invalid',pcCleanup:undefined});
    expect(await f.log()).toEqual([]);
  });

  test('bad_eof_before_script_end_exits_nonzero_with_zero_writes',async()=>{
    const f=await fixture();
    const ran=await runSshStream(f.ssh,['-T',TARGET,'powershell -NoProfile -NonInteractive -EncodedCommand '+Buffer.from(pcScripts.bootstrap(),'utf16le').toString('base64')],{
      timeoutMs:5000,
      stdin:'partial script without sentinel',
      writeStdinAfterLinePrefix:'__ACADEMY_READY__',
      keepStdinOpen:false,
    });
    expect(ran.code).toBe(2);
    expect(await readdir(f.pc)).toEqual([]);
  });

  test('ps_scripts_avoid_builtin_aliases_use_handle_bound_delete_and_read_only_inv2',()=>{
    // Built-in Windows PowerShell 5.1 aliases that resolve BEFORE functions (e.g. h -> Get-History, r -> Invoke-History).
    const psBuiltinAliases=new Set(['h','r','w','g','m','s','d','c','cat','cd','clear','cp','del','diff','dir','echo','gc','gci','gcm','gi','gl','gm','gp','gps','gu','gv','history','icm','iex','ii','kill','ls','man','md','mi','mount','move','mv','ni','nv','ps','pwd','rd','ren','ri','rm','rmdir','rni','rp','rv','sc','select','set','si','sl','sleep','sls','sort','sp','start','sv','tee','type','where','write']);
    const renderPs=pcScripts.render(EXE_DIR);
    const fnNames=[...renderPs.matchAll(/\bfunction\s+([A-Za-z0-9_-]+)/g)].map(m=>m[1]!);
    expect(fnNames.length).toBeGreaterThanOrEqual(7);
    for(const name of fnNames){
      expect(psBuiltinAliases.has(name.toLowerCase())).toBe(false);
    }
    expect(renderPs).not.toMatch(/\bfunction\s+H\b/);
    // AcaDel opens handle exclusively (0x80010000u, share 0), hashes the open FileStream, then calls MarkDelete (SetFileInformationByHandle).
    expect(renderPs).toContain('CreateFileW(p,0x80010000u,0u,');
    expect(renderPs).toContain('SetFileInformationByHandle');
    expect(renderPs).toContain('$sha.ComputeHash($fs)');
    expect(renderPs).toContain('[AcaFs]::MarkDelete($h)');
    expect(renderPs).not.toContain('DeleteOnClose');
    // Inv#2 stop-proof is strictly read-only: never uses OpenOrCreate, ReadWrite, CreateDirectory, or Delete.
    const stopPs=pcScripts.stopProof();
    expect(stopPs).toContain("[IO.File]::Exists($lk)");
    expect(stopPs).toContain("[IO.File]::Open($lk,'Open','Read','None')");
    expect(stopPs).not.toContain('OpenOrCreate');
    expect(stopPs).not.toContain('ReadWrite');
    expect(stopPs).not.toContain('CreateDirectory');
    expect(stopPs).not.toContain('Delete');
  });
});

describe('one call streaming, ownership, recovery and caps',()=>{
  test('pc_executor_renders_one_pdf_and_leaves_the_pc_as_it_was',async()=>{
    const old='20261127000000001.pdf';
    const nonAscii='٠١٢٣٤٥٦٧٨٩٠١٢٣٤٥٦.pdf';
    const f=await fixture({pages:8},{[old]:'%PDF-old',[nonAscii]:'%PDF-non-ascii','report_result.info':'{"result":"stale"}'});
    const out=resolve(f.out,'book.pdf');
    const answer=await render(f,'book.pdf',{blockData:BLOCK});
    const bytes=await readFile(out);
    expect(answer).toEqual({status:'rendered',pages:8,sha256:sha(bytes),outputPath:out,pcCleanup:'done',escapedCharacters:0});
    expect(bytes.toString('latin1')).toBe(HARU);
    expect((await readdir(f.pc)).sort()).toEqual([old,nonAscii].sort());
    expect(await readdir(f.out)).toEqual(['book.pdf']);
    expect(existsSync(resolve(f.lockDir,'pc-executor.lock'))).toBe(false);
    // Keep report.info left behind by exe -> deleted on cleanup.
    const g=await fixture({keepInfo:true});
    expect((await render(g)).status).toBe('rendered');
    expect(await readdir(g.pc)).toEqual([]);
  });

  test('unchanged_pre_run_stale_result_info_is_not_deleted_pre_run_and_rejected_as_stale',async()=>{
    const stalePayload=JSON.stringify({result:'ok',pdf_list:[{pdf_type:'report',pdf_file:'20261128000000001.pdf',pri_no:0,page_cnt:2}]});
    const f=await fixture({leaveResultUnchanged:true,made:[]},{'report_result.info':stalePayload});
    // The stale file is not of this call and the run left nothing of its own: cleanup done (R9).
    expect(await code(render(f,'stale.pdf'))).toEqual({code:'pc_executor_failed',pcCleanup:'done'});
    // Pre-run report_result.info was NOT deleted before or after the run!
    expect(await readFile(resolve(f.pc,'report_result.info'),'utf8')).toBe(stalePayload);
  });

  test('streams_over_4_mib_pdf_in_49152_byte_chunks_and_enforces_1_mib_unterminated_line_cap',async()=>{
    const bigPdf=HARU+'%'.repeat(4*1024*1024+100_000)+'\n%%EOF\n';
    const f=await fixture({made:[{name:'20261128000000001.pdf',content:bigPdf}]});
    const answer=await render(f,'big.pdf');
    expect(answer.status).toBe('rendered');
    expect((await readFile(resolve(f.out,'big.pdf'))).length).toBe(Buffer.byteLength(bigPdf,'latin1'));
    expect(answer.sha256).toBe(sha(bigPdf));
    // > 1 MiB chunked BEFORE and RESULT succeed without hitting 1 MiB line cap.
    const bigCtrl=await fixture({largeBeforePad:1_200_000,largeResultPad:1_200_000});
    expect((await render(bigCtrl,'ctrl.pdf')).status).toBe('rendered');
    // > 1 MiB unterminated line is killed by runSshStream.
    const badLine=await fixture({emitUnterminatedLine:true});
    expect(await code(render(badLine,'badline.pdf'))).toEqual({code:'pc_executor_failed',pcCleanup:undefined});
  });

  test('eof_without_ack_after_academy_end_deletes_zero_files_and_triggers_read_only_inv2',async()=>{
    const N='20261128000000001.pdf';
    const f=await fixture({keepInfo:true,skipAckWait:true,made:[{name:N,content:HARU}]});
    // Wait: skipAckWait exits right after __ACADEMY_END__ without cleanup -> triggers Inv#2 READ-ONLY stop-proof, 0 deletes!
    const ans=await render(f,'noack.pdf');
    expect(ans).toMatchObject({status:'rendered',pcCleanup:'uncertain'});
    expect((await readdir(f.pc)).sort()).toEqual([N,'report.info','report_result.info']);
    const sshCalls=(await f.log()).filter((e:any)=>e.inv==='inv1'||e.inv==='inv2');
    expect(sshCalls.map((e:any)=>e.inv)).toEqual(['inv1','inv2']);
  });

  test('native_print_during_inv1_and_check_to_delete_interference_leave_teacher_files_and_skip_inv2',async()=>{
    const f1=await fixture({nativeInterferenceDuringRun:true});
    expect(await code(render(f1,'int1.pdf'))).toEqual({code:'pc_busy',pcCleanup:'uncertain'});
    expect(existsSync(resolve(f1.pc,'20261201888888888.pdf'))).toBe(true);
    expect(await readFile(resolve(f1.pc,'report.info'),'utf8')).toBe('teacher-overwrote-info');
    expect((await f1.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);

    const f2=await fixture({keepInfo:true,checkToDeleteInterference:true});
    expect(await code(render(f2,'int2.pdf'))).toEqual({code:'pc_busy',pcCleanup:'uncertain'});
    expect(existsSync(resolve(f2.pc,'20261201999999999.pdf'))).toBe(true);
    expect(await readFile(resolve(f2.pc,'report.info'),'utf8')).toBe('teacher-overwrite');
    expect((await f2.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);
  });

  test('inv2_is_read_only_and_preserves_intervening_native_print',async()=>{
    const f=await fixture({dropMidPdfStream:true,keepInfo:true,interveningNativePdf:'20261201777777777.pdf'});
    expect(await code(render(f,'drop.pdf'))).toEqual({code:'pc_unreachable',pcCleanup:'uncertain'});
    const sshCalls=(await f.log()).filter((e:any)=>e.inv==='inv1'||e.inv==='inv2');
    expect(sshCalls.map((e:any)=>e.inv)).toEqual(['inv1','inv2']);
    // Intervening native print AND Inv#1 files survive (Inv#2 performs 0 deletes).
    expect(existsSync(resolve(f.pc,'20261201777777777.pdf'))).toBe(true);
    expect(existsSync(resolve(f.pc,'report.info'))).toBe(true);
  });

  test('clean_pc_busy_and_pre_ready_drop_skip_inv2_with_undefined_cleanup',async()=>{
    const busy=await fixture({busy:true});
    expect(await code(render(busy,'busy.pdf'))).toEqual({code:'pc_busy',pcCleanup:undefined});
    expect((await busy.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);

    const preReady=await fixture({dropPreReady:true,dropPreReadyCode:255});
    expect(await code(render(preReady,'pre.pdf'))).toEqual({code:'pc_unreachable',pcCleanup:undefined});
    expect((await preReady.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);
  });

  test('pc_executor_refuses_bad_results_and_deletes_only_a_qualified_new_pdf',async()=>{
    const pdf=(name:string,extra:Record<string,unknown>={})=>({result:'ok',pdf_list:[{pdf_type:'report',pdf_file:name,pri_no:0,page_cnt:3,...extra}]});
    const N='20261128123456789.pdf',OLD='20261127000000001.pdf';
    const cases:[string,Scenario,Record<string,string>,string,PcCleanup,string[]][]=[
      ['result not ok',{result:{...pdf(N),result:'fail'},made:[{name:N,content:HARU}]},{},'pc_executor_failed','done',[]],
      ['page count 0',{result:pdf(N,{page_cnt:0}),made:[{name:N,content:HARU}]},{},'pc_executor_failed','done',[]],
      ['two entries',{result:{result:'ok',pdf_list:[pdf(N).pdf_list[0],pdf('20261128123456780.pdf').pdf_list[0]]},made:[{name:N,content:HARU}]},{},'pc_output_invalid','incomplete',[N]],
      ['no entry',{result:{result:'ok',pdf_list:[]},made:[]},{},'pc_output_invalid','incomplete',[]],
      ['another pdf type',{result:pdf(N,{pdf_type:'answer'}),made:[{name:N,content:HARU}]},{},'pc_output_invalid','done',[]],
      ['not a pdf',{result:pdf(N),made:[{name:N,content:'<html>'}]},{},'pc_output_invalid','done',[]],
      ['another producer',{result:pdf(N),made:[{name:N,content:'%PDF-1.4\n<< /Producer (Invented Writer) >>'}]},{},'pc_output_invalid','done',[]],
      // The exe crashed (no result, no new PDF) and report.info was deleted: nothing of the call is left (R9).
      ['no result',{result:null,made:[]},{},'pc_executor_failed','done',[]],
      ['no result but a new unnamed pdf',{result:null,made:[{name:'20261128123456789.pdf',content:HARU}]},{},'pc_executor_failed','incomplete',['20261128123456789.pdf']],
      ['result not json',{result:'not json',made:[]},{},'pc_executor_failed','incomplete',[]],
      ['a name of another form',{result:pdf('..\\Invented.pdf'),made:[]},{},'pc_executor_failed','incomplete',[]],
      ['a short name',{result:pdf('2026112812345678.pdf'),made:[{name:'2026112812345678.pdf',content:HARU}]},{},'pc_executor_failed','incomplete',['2026112812345678.pdf']],
      ['a name listed before the run',{result:pdf(OLD),made:[]},{[OLD]:HARU},'pc_executor_failed','incomplete',[OLD]],
    ];
    for(const [label,scenario,files,expected,cleanup,left] of cases){
      const f=await fixture(scenario,files);
      expect({label,answer:await code(render(f,'bad.pdf'))}).toEqual({label,answer:{code:expected,pcCleanup:cleanup}});
      expect({label,pc:(await readdir(f.pc)).filter(n=>n!=='report_result.info').sort()}).toEqual({label,pc:left.sort()});
      expect(await readdir(f.out)).toEqual([]);
    }
  });

  test('pc_executor_timeout_deletes_only_the_pdf_the_result_names',async()=>{
    const N='20261128123456789.pdf',SECOND='20261128123456790.pdf';
    const f=await fixture({runExit:124,keepInfo:true,result:{result:'ok',pdf_list:[{pdf_type:'report',pdf_file:N,pri_no:0,page_cnt:2}]},
      made:[{name:N,content:HARU},{name:SECOND,content:HARU}]});
    expect(await code(render(f,'late.pdf'))).toEqual({code:'pc_executor_timeout',pcCleanup:'done'});
    expect(await readdir(f.pc)).toEqual([SECOND]);
    // R10: Without a result naming a qualified PDF, BOTH report.info and report_result.info stay!
    const g=await fixture({runExit:124,keepInfo:true,result:{result:'ok',pdf_list:[]},made:[{name:N,content:HARU}]});
    expect(await code(render(g,'late.pdf'))).toEqual({code:'pc_executor_timeout',pcCleanup:'incomplete'});
    expect((await readdir(g.pc)).sort()).toEqual([N,'report.info','report_result.info']);
    const w=await fixture({timeoutWordOnly:true,keepInfo:true,result:null,made:[]});
    expect(await code(render(w,'word.pdf'))).toEqual({code:'pc_executor_timeout',pcCleanup:'incomplete'});
    const h=await fixture({hangAfterSent:true},{},{deadlineMs:400,recoveryGraceMs:5000});
    expect(await code(render(h,'hang.pdf'))).toEqual({code:'pc_executor_timeout',pcCleanup:'uncertain'});
    // The step's own limit (not the deadline) passing after __ACADEMY_READY__: the PC answered, so the exe window passed.
    const hs=await fixture({hangAfterSent:true},{},{stepTimeoutMs:100,exeWaitMs:50,deadlineMs:5000,recoveryGraceMs:5000});
    expect(await code(render(hs,'hang-step.pdf'))).toEqual({code:'pc_executor_timeout',pcCleanup:'uncertain'});
  });

  test('pc_executor_unreachable_and_host_key_mismatch',async()=>{
    const f=await fixture({sshFail:{inv1:{code:255,stderr:'ssh: connect to host pc.invalid port 22: Connection timed out\r\n'}}});
    expect(await code(render(f))).toEqual({code:'pc_unreachable',pcCleanup:undefined});
    const g=await fixture({sshFail:{inv1:{code:255,stderr:'@@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@@\nHost key verification failed.\r\n'}}});
    expect(await code(render(g))).toEqual({code:'pc_host_key_mismatch',pcCleanup:undefined});
    const j=await fixture({hang:['inv1']},{},{stepTimeoutMs:200,exeWaitMs:50});
    expect(await code(render(j))).toEqual({code:'pc_unreachable',pcCleanup:undefined});
  });

  test('pc_executor_rejects_empty_end_digest',async()=>{
    const f=await fixture({emptySha:true});
    expect(await code(render(f))).toEqual({code:'pc_executor_failed',pcCleanup:'done'});
    expect(await readdir(f.out)).toEqual([]);
    expect((await f.log()).find((e:any)=>e.inv==='inv1_ack')?.ack).toBe('__ACADEMY_ACK_CLEANUP__');
  });

  test('pc_executor_output_that_appeared_meanwhile_is_output_exists',async()=>{
    const f=await fixture();
    const out=resolve(f.out,'raced.pdf');
    await f.scenarioSet({raceOutput:out});
    expect(await code(render(f,'raced.pdf'))).toEqual({code:'output_exists',pcCleanup:'done'});
    expect(await readFile(out,'utf8')).toBe('earlier');
    expect(await readdir(f.out)).toEqual(['raced.pdf']);
    expect(await readdir(f.pc)).toEqual([]);
    expect((await f.log()).find((e:any)=>e.inv==='inv1_ack')?.ack).toBe('__ACADEMY_ACK_CLEANUP__');
  });
});

describe('the host-wide lock (pc-executor.flock + .reclaim + symlink refusal)',()=>{
  test('pc_executor_calls_are_serialized_host_wide',async()=>{
    const f=await fixture();
    const other=pcReportExecutor(f.config,{sshPath:f.ssh,lockPollMs:20,stopProofMs:50});
    const answers=await Promise.all([render(f,'a.pdf'),other.render({reportType:'cism',keys:{},blockData:BLOCK,outputPath:resolve(f.out,'b.pdf')}),render(f,'c.pdf')]);
    expect(answers.map(a=>a.status)).toEqual(['rendered','rendered','rendered']);
    expect(new Set(answers.map(a=>a.sha256)).size).toBe(1);
    expect(existsSync(resolve(f.lockDir,'pc-executor.lock'))).toBe(false);
    expect(existsSync(resolve(f.lockDir,'pc-executor.flock'))).toBe(true);
  });

  test('pc_executor_lock_of_a_live_process_waits_and_a_stale_lock_is_taken_over_with_reclaim',async()=>{
    const f=await fixture({},{},{deadlineMs:400});
    await mkdir(f.lockDir,{recursive:true,mode:0o700});
    const lock=resolve(f.lockDir,'pc-executor.lock'),start=await processStartTime(process.pid);
    expect(start).toMatch(/^\d+$/);
    await writeFile(lock,JSON.stringify({pid:process.pid,start,nonce:'held'}));
    expect(await code(render(f,'held.pdf'))).toEqual({code:'pc_executor_timeout',pcCleanup:undefined});
    expect(await f.log()).toEqual([]);
    // Stale lock + leftover .reclaim file: reclaimed cleanly with recoveredStaleLock: true.
    await writeFile(lock,JSON.stringify({pid:2**22+12345,start:'1',nonce:'gone'}));
    await writeFile(resolve(f.lockDir,'pc-executor.lock.reclaim'),'leftover');
    const acquired=await acquireLock(f.lockDir,Date.now()+2000,20);
    expect(acquired.recoveredStaleLock).toBe(true);
    await acquired.release();
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(resolve(f.lockDir,'pc-executor.lock.reclaim'))).toBe(false);
    // Fresh acquire has recoveredStaleLock: false.
    const fresh=await acquireLock(f.lockDir,Date.now()+2000,20);
    expect(fresh.recoveredStaleLock).toBe(false);
    await fresh.release();
    // Symlink official-reports lockDir is refused and target remains untouched.
    const realTarget=resolve(f.state,'real-target');await mkdir(realTarget,{mode:0o700});
    const linkDir=resolve(f.state,'link-lockdir');await symlink(realTarget,linkDir);
    await expect(acquireLock(linkDir,Date.now()+1000,20)).rejects.toThrow('pc_executor_failed');
    expect(await readdir(realTarget)).toEqual([]);
  });
});

describe('U7b C: the report executor names the check of a pc_output_invalid',()=>{
  const N='20261128123456789.pdf';
  const pdf=(extra:Record<string,unknown>={},list?:unknown[])=>({result:'ok',pdf_list:list??[{pdf_type:'report',pdf_file:N,pri_no:0,page_cnt:3,...extra}]});
  test('u7b_c_report_output_failures_carry_detail_code_structural_metadata_and_the_report_locator',async()=>{
    const cases:[string,Scenario,string,Record<string,unknown>][]=[
      ['two entries',{result:pdf({},[{pdf_type:'report',pdf_file:N},{pdf_type:'answer',pdf_file:'20261128123456780.pdf'}]),made:[{name:N,content:HARU}]},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:2,pdfTypes:['report','answer']}],
      ['another pdf type',{result:pdf({pdf_type:'answer'}),made:[{name:N,content:HARU}]},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:1,pdfTypes:['answer']}],
      ['not a pdf',{result:pdf(),made:[{name:N,content:'<html>'}]},'pc_pdf_header_or_producer_invalid',{resultStatus:'ok',pdfListCount:1,pdfTypes:['report']}],
    ];
    for(const [label,scenario,detailCode,meta] of cases){
      const f=await fixture(scenario,{});
      let error:PcExecutorError|null=null;
      try{await render(f,'bad.pdf');}catch(e){error=e as PcExecutorError;}
      expect({label,message:error?.message}).toEqual({label,message:'pc_output_invalid'});
      expect({label,diagnostic:error!.diagnostic as unknown}).toEqual({label,diagnostic:{detailCode,...meta} as unknown});
      const answer:any={...readFailureResult(error,'official_report_unqualified_no_automatic_retry'),...pcDiagnosticOf(error)};
      expect({label,locator:answer.failure.evidenceLocator,pcCleanup:error!.pcCleanup}).toEqual({label,locator:'src/pc-executor.ts:render',pcCleanup:error!.pcCleanup});
    }
    expect(pcDiagnosticOf(new PcExecutorError('pc_unreachable'))).toEqual({});
    expect(pcDiagnosticOf(Error('pc_output_invalid'))).toEqual({});
  });

  test('pc_executor_failed_after_the_run_carries_a_detail_code_and_the_report_locator',async()=>{
    const cases:[string,Scenario,Record<string,string>,string,Record<string,unknown>][]=[
      ['no result',{result:null,made:[]},{},'pc_result_not_ok',{resultStatus:'absent',pdfListCount:null,pdfTypes:[]}],
      ['result not json',{result:'not json',made:[]},{},'pc_result_not_ok',{resultStatus:'undefined',pdfListCount:null,pdfTypes:[]}],
      ['result not ok',{result:{...pdf(),result:'fail'},made:[{name:N,content:HARU}]},{},'pc_result_not_ok',{resultStatus:'fail',pdfListCount:1,pdfTypes:['report']}],
      ['page count 0',{result:pdf({page_cnt:0}),made:[{name:N,content:HARU}]},{},'pc_page_count_invalid',{resultStatus:'ok',pdfListCount:1,pdfTypes:['report']}],
      ['a name of another form',{result:pdf({pdf_file:'..\\Invented.pdf'}),made:[]},{},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:1,pdfTypes:['report']}],
      ['a name listed before the run',{result:pdf({pdf_file:'20261127000000001.pdf'}),made:[]},{'20261127000000001.pdf':HARU},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:1,pdfTypes:['report']}],
    ];
    for(const [label,scenario,files,detailCode,meta] of cases){
      const f=await fixture(scenario,files);
      let error:PcExecutorError|null=null;
      try{await render(f,'bad.pdf');}catch(e){error=e as PcExecutorError;}
      expect({label,message:error?.message}).toEqual({label,message:'pc_executor_failed'});
      expect({label,diagnostic:error!.diagnostic as unknown}).toEqual({label,diagnostic:{detailCode,...meta} as unknown});
      const answer:any={...readFailureResult(error,'official_report_unqualified_no_automatic_retry'),...pcDiagnosticOf(error)};
      expect({label,locator:answer.failure.evidenceLocator,pcDiagnostic:answer.pcDiagnostic?.detailCode}).toEqual({label,locator:'src/pc-executor.ts:render',pcDiagnostic:detailCode});
    }
  });

  test('pc_executor_a_broken_pdf_stream_carries_pc_stream_invalid_and_the_report_locator',async()=>{
    for(const [label,scenario] of [['sha mismatch',{corruptSha:true}],['chunk not base64',{badChunk:true}]] as [string,Scenario][]){
      const f=await fixture({...scenario,result:pdf(),made:[{name:N,content:HARU}]},{});
      let error:PcExecutorError|null=null;
      try{await render(f,'stream.pdf');}catch(e){error=e as PcExecutorError;}
      expect({label,message:error?.message,detail:error?.diagnostic?.detailCode}).toEqual({label,message:'pc_executor_failed',detail:'pc_stream_invalid'});
      const answer:any={...readFailureResult(error,'official_report_unqualified_no_automatic_retry'),...pcDiagnosticOf(error)};
      expect({label,locator:answer.failure.evidenceLocator,pcDiagnostic:answer.pcDiagnostic?.detailCode}).toEqual({label,locator:'src/pc-executor.ts:render',pcDiagnostic:'pc_stream_invalid'});
      expect(await readdir(f.out)).toEqual([]);
    }
  });

  test('report_info_formative_null_cells_become_empty_strings_and_other_types_stay_verbatim',()=>{
    // A formative input with every part StudyQReport reads (block1 columns 1-4, a row in block1..block13); block10 column 4 is null.
    const block:Record<string,unknown>={block1:[{'1':'x','2':'2040.01.16','3':'Invented','4':'https://storage.invalid/logo.png'}],
      ...Object.fromEntries(Array.from({length:12},(_,i)=>['block'+(i+2),[{'1':'1'}]])),block10:[{'1':'1','4':null}]};
    const text=reportInfoText('formative',{testingNo:'901',studentKey:'770011'},block);
    expect(text.startsWith('{"testing_no":901,"book_code":0,"p_no":0,"pri_no":770011,"cls_no":0,"apply_code":0,"report_type":17,"block_data":')).toBe(true);
    expect(text).toContain('"block10":[{"1":"1","4":""}]');
    expect(reportInfoText('diag',{testingNo:'901',studentKey:'770011'},block)).toContain('"block10":[{"1":"1","4":null}]');
  });

  test('pc_executor_bootstrap_uses_overlapped_aca_in_and_never_console_in_readline',()=>{
    const boot=pcScripts.bootstrap();
    const renderScript=pcScripts.render(EXE_DIR);
    expect(boot).toContain('public static class AcaIn');
    expect(boot).toContain('new FileStream(h,FileAccess.Read,4096,true)');
    expect(boot).toContain('[AcaIn]::ReadLine()');
    expect(boot).not.toContain('[Console]::In.ReadLine()');
    expect(renderScript).toContain('[AcaIn]::ReadLine()');
    expect(renderScript).not.toContain('[Console]::In.ReadLine()');
    const words=sshOptionArgv({connectTimeoutSeconds:10,identityFile:'/opt/data/id',knownHostsFile:'/opt/data/kh',noConfig:true,serverAliveIntervalSeconds:15,serverAliveCountMax:3});
    expect(assembledSshCommandLength('/usr/bin/ssh',words,TARGET,boot)).toBeLessThanOrEqual(MAX_SSH_COMMAND_CHARS);
  });
});
