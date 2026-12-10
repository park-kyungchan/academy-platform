import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmod,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {existsSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {MAX_SSH_COMMAND_CHARS,PcExecutorError,assembledSshCommandLength,decodeCp949,pcBusyDiagnostic,pcDiagnosticOf,pcOutputDiagnostic,processStartTime,sanitizePcBusyReason,type PcExecutorOptions} from '../src/pc-executor.ts';
import {readFailureResult} from '../src/read-failure.ts';
import {PRINT_ITEM_MEMBERS,pcPaperExecutor,pcPaperScripts,pdfInfoText,printItemForPc,studyqInstallRoot,type PcPaperExecutor,type PcPrintInput} from '../src/pc-paper-executor.ts';
import {sshOptionArgv} from '../src/ssh-argv.ts';
import {PaperPrintPdfService,paperPrintPdfGetSchema,withoutRetiredStudyqRunnerArguments,type PaperPrintBackend} from '../src/paper-print-pdf.ts';
import {ClinicPaperService} from '../src/clinic-write-tools.ts';
import {findClinicReprintByScope,loadClinicReprint,saveClinicReprint} from '../src/clinic-reprint-cache.ts';
import {executePcRenderOperation} from '../src/pc-render-server.ts';
import {surfaceTools} from '../src/consolidated-tools.ts';
import {writeForbiddenTransport} from './network-deny.ts';
import {STUDENT,TESTING,PAPER,answerItemPrintList,answerPaper,fixtureLms,fixturePort,pageHashes} from './gated-write-fixture-lms.ts';
import {paperPrintItem,paperPrintSourceForm,resultPrintListForm} from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts';

// specs/academy-mcp/pc-paper-executor.md: src/pc-paper-executor.ts against fake ssh and scp programs that keep an invented "PC"
// StudyQ folder on this host, the service of academy_paper_print_pdf_get over fake backends, the printPdf of the clinic save over
// the recorded synthetic LMS, and the privacy check I6 of ./check. No network, no PC, invented values only.
const TARGET='tester@pc.invalid',ROOT='C:\\Program Files (x86)\\otwoline\\studyq',EXE_DIR=ROOT+'\\report';
const HARU='%PDF-1.3\n%invented\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library 2.0.8) /Title (Invented) >>\nendobj\n%%EOF\n';
const PRINCIPAL={schoolKey:'88001',teacherKey:'90001'};
const now=()=>new Date('2040-01-16T09:00:00.123Z');
let base:string,counter=0;
beforeAll(async()=>{base=await realpath(await mkdtemp(resolve(tmpdir(),'pc-paper-executor-')));});
afterAll(async()=>{await rm(base,{recursive:true,force:true});});
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');

/** Fake streaming `ssh -T` for pc-paper-executor: simulates Inv#1 bootstrap + full Paper protocol + POSIX ownership checks, and Inv#2 READ-ONLY stop-proof. */
const fakeSsh=(state:string)=>String.raw`#!${process.execPath}
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const state=${JSON.stringify(state)},pc=path.join(state,'pc'),ex=path.join(pc,'examset'),argv=process.argv.slice(2);
const config=JSON.parse(fs.readFileSync(path.join(state,'config.json'),'utf8'));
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
const count=name=>{const f=path.join(state,name);const n=Number(fs.existsSync(f)?fs.readFileSync(f,'utf8'):'0')+1;fs.writeFileSync(f,String(n));return n;};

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
if(isInv2){
  logEntry({tool:'ssh',argv,inv:'inv2',script:cmdScript});
  if(scenario.interveningNativePdf)fs.writeFileSync(path.join(ex,scenario.interveningNativePdf),'teacher pdf');
  writeLine('__ACADEMY_STOP_PROOF__:ok');
  process.exit(0);
}
if(!isInv1){logEntry({tool:'ssh',argv,inv:'unknown'});process.exit(9);}

writeLine('__ACADEMY_READY__');

let buf='',phase='script',scriptLines=[],payloadLine=null,gotScriptEnd=false,gotPayloadEnd=false;
let waitingAck=false,ackHandled=false;
const pdfInfo=path.join(pc,'pdf.info'),setInfo=path.join(ex,'examset.info'),resultPath=path.join(ex,'examset_result.info');
let ownedInfoMeta=null,ownedSetMeta=null,ownedResMeta=null,ownedPdfs=[],rNew=false,listedPdfs=[];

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
    process.exit(6);
  }
  if(scenario.dropAfterAck){
    process.exit(scenario.dropAfterAckCode??255);
  }
  if(scenario.hangAfterAck){
    setTimeout(()=>{},1e8);
    return;
  }
  if(scenario.checkToDeleteInterference){
    fs.writeFileSync(pdfInfo,'teacher-overwrite');
    fs.writeFileSync(path.join(ex,'20261201999999999.pdf'),'teacher-pdf');
  }
  const infoOk=!fs.existsSync(pdfInfo)||(ownedInfoMeta&&statMeta(pdfInfo).sha256===ownedInfoMeta.sha256&&statMeta(pdfInfo).ino===ownedInfoMeta.ino);
  const setOk=!fs.existsSync(setInfo)||(ownedSetMeta&&statMeta(setInfo).sha256===ownedSetMeta.sha256&&statMeta(setInfo).ino===ownedSetMeta.ino);
  const resOk=!rNew||!fs.existsSync(resultPath)||(ownedResMeta&&statMeta(resultPath).sha256===ownedResMeta.sha256&&statMeta(resultPath).ino===ownedResMeta.ino);
  const pdfOk=ownedPdfs.every(o=>!fs.existsSync(o.path)||(o.meta&&statMeta(o.path).sha256===o.meta.sha256&&statMeta(o.path).ino===o.meta.ino));
  if(scenario.nativePidAtDelete||!infoOk||!setOk||!resOk||!pdfOk){
    writeLine('__ACADEMY_CLEANUP__:uncertain');
    process.exit(5);
  }
  if(scenario.cleanupFail){writeLine('__ACADEMY_CLEANUP__:incomplete');process.exit(0);}
  const ok=ownedPdfs.every(o=>ownedUnlink(o.path,o.meta))&&(!rNew||ownedUnlink(resultPath,ownedResMeta))&&ownedUnlink(setInfo,ownedSetMeta)&&ownedUnlink(pdfInfo,ownedInfoMeta);
  writeLine('__ACADEMY_CLEANUP__:'+(ok?'done':'incomplete'));
  process.exit(0);
};

const runBody=()=>{
  const fullScript=scriptLines.join('\n');
  logEntry({tool:'ssh',argv,inv:'inv1',script:fullScript,cmdScript});
  let rawBytes,info;
  try{
    const parsed=JSON.parse(payloadLine);
    rawBytes=Buffer.from(parsed.b64,'base64');
    if(rawBytes.length>4*1024*1024)process.exit(2);
    info=JSON.parse(new TextDecoder('euc-kr',{fatal:true}).decode(rawBytes));
  }catch{process.exit(2);}

  if(scenario.busy){
    if(scenario.busyReason)writeLine('__ACADEMY_BUSY_REASON__:'+scenario.busyReason);
    writeLine('pc-busy');
    process.exit(4);
  }

  fs.mkdirSync(ex,{recursive:true});
  const em0=statMeta(setInfo);
  const earlyExtra=scenario.largeEarlyBeforePad?{pad:'e'.repeat(scenario.largeEarlyBeforePad)}:{};
  emitChunked('__ACADEMY_EARLY_BEFORE',Buffer.from(JSON.stringify({pdfInfo:statMeta(pdfInfo),examsetInfo:em0,...earlyExtra}),'utf8'));

  fs.writeFileSync(pdfInfo,rawBytes);
  ownedInfoMeta=statMeta(pdfInfo);
  const mCount=count('manager-count');
  fs.writeFileSync(path.join(state,'pdf.info.seen.'+(mCount-1)),rawBytes);
  writeLine('__ACADEMY_SENT__');

  if(scenario.dropAfterSent){
    if(scenario.dropAfterSentStderr)process.stderr.write(scenario.dropAfterSentStderr);
    process.exit(scenario.dropAfterSentCode??255);
  }

  // StudyQPdfManager.exe
  if(scenario.managerTimeout){
    // Ownership: only delete examset.info if manager actually produced a new file (pre-existing examset.info survives).
    const ok=ownedUnlink(pdfInfo,ownedInfoMeta);
    writeLine('__ACADEMY_CLEANUP__:'+(ok?'done':'incomplete'));
    writeLine('pc-executor-timeout');
    process.exit(124);
  }
  if(scenario.managerFail){
    const ok=ownedUnlink(pdfInfo,ownedInfoMeta);
    writeLine('__ACADEMY_CLEANUP__:'+(ok?'done':'incomplete'));
    process.exit(3);
  }
  const item=info.print_list[0];
  for(const exam of item.exam_list||[]){
    const dir=path.join(pc,'exam',String(exam.lecture_key));
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,exam.lecture_key+'.png'),'qr');
  }
  fs.writeFileSync(setInfo,JSON.stringify({...item,solution_type:'',web_server:'api.studyq.net',clg_no:info.sk}));
  ownedSetMeta=statMeta(setInfo);

  // Synthetic process-tree walk simulation: applies the exact CreationDate >= pStart && CreationDate >= parentCreation guard of pcPaperScripts.print.
  if(scenario.syntheticManagerTree){
    const tree=scenario.syntheticManagerTree;
    const guardsCreation=fullScript.includes('$ct -ge $pStart')&&fullScript.includes('$ct -ge $pCut');
    const alive=tree.processes.map(p=>({...p}));
    const killed=new Set([tree.managerPid]);
    const starts=new Map([[tree.managerPid,tree.managerStartMs]]);
    let frontier=[tree.managerPid];
    while(frontier.length>0){
      const next=[];
      for(const parentPid of frontier){
        const parentCut=starts.get(parentPid);
        for(const proc of alive){
          if(killed.has(proc.pid)||proc.parentPid!==parentPid)continue;
          if(guardsCreation&&!(typeof proc.creationMs==='number'&&proc.creationMs>=tree.managerStartMs&&proc.creationMs>=parentCut))continue;
          killed.add(proc.pid);
          starts.set(proc.pid,proc.creationMs);
          next.push(proc.pid);
        }
      }
      frontier=next;
    }
    const studyqNames=new Set(['StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge']);
    const remainingBusy=alive.filter(p=>!killed.has(p.pid)&&studyqNames.has(p.name));
    if(remainingBusy.length>0){
      writeLine('__ACADEMY_BUSY_REASON__:proc:'+remainingBusy[0].name);
      writeLine('pc-busy');
      writeLine('__ACADEMY_CLEANUP__:uncertain');
      process.exit(5);
    }
  }
  if(scenario.pdfInfoMissingAfterManager){
    fs.unlinkSync(pdfInfo);
    writeLine('__ACADEMY_BUSY_REASON__:pdfinfo');
    writeLine('pc-busy');
    writeLine('__ACADEMY_CLEANUP__:uncertain');
    process.exit(5);
  }

  // Post-manager $before (0 pre-run deletes!)
  listedPdfs=fs.readdirSync(ex).filter(n=>/\.pdf$/i.test(n));
  const bm=statMeta(resultPath);
  const beforeExtra=scenario.largeBeforePad?{pad:'b'.repeat(scenario.largeBeforePad)}:{};
  emitChunked('__ACADEMY_BEFORE',Buffer.from(JSON.stringify({pdfs:listedPdfs,result:bm,...beforeExtra}),'utf8'));

  if(scenario.hangAfterBefore){setTimeout(()=>{},1e8);return;}

  // ETestMaker.exe
  if(scenario.nativeInterferenceDuringRun){
    fs.writeFileSync(setInfo,'teacher-overwrote-examset');
    fs.writeFileSync(path.join(ex,'20261201888888888.pdf'),'teacher-pdf');
    writeLine('pc-busy');
    writeLine('__ACADEMY_CLEANUP__:uncertain');
    process.exit(5);
  }

  const set=JSON.parse(fs.readFileSync(setInfo,'utf8'));
  const makerCount=count('maker-count'),defName='20261128'+String(makerCount).padStart(9,'0')+'.pdf';
  if(!config.required.some(k=>set[k]===undefined)){
    const made=scenario.made!==undefined?scenario.made:[{name:defName,content:config.haru}];
    for(const file of made)fs.writeFileSync(path.join(ex,file.name),file.content);
    if(!scenario.leaveResultUnchanged){
      const answer=scenario.result!==undefined?scenario.result:{pdf_list:[{pdf_type:set.paper_type,pdf_file:defName,pri_no:0,page_cnt:scenario.pages||4}],result:'ok'};
      if(answer!==null){
        const content=typeof answer==='string'?answer:JSON.stringify(scenario.largeResultPad?{...answer,pad:'r'.repeat(scenario.largeResultPad)}:answer);
        fs.writeFileSync(resultPath,content);
      }
    }
  }
  const timedOut=Boolean(scenario.makerTimeout);
  if(timedOut)writeLine('pc-executor-timeout');

  const rm=statMeta(resultPath);
  rNew=rm.exists&&!(bm.exists&&rm.size===bm.size&&rm.mtime===bm.mtime&&rm.sha256===bm.sha256);
  let rb=null;
  if(rNew){
    ownedResMeta=rm;
    rb=fs.readFileSync(resultPath);
    emitChunked('__ACADEMY_RESULT',rb);
  }else{
    writeLine('__ACADEMY_RESULT__:-');
  }

  let rj=null;
  if(rb){try{rj=JSON.parse(new TextDecoder('euc-kr',{fatal:true}).decode(rb));}catch{}}
  const maxMatch=/\$q\.Count -le (\d+)/.exec(fullScript);
  const maxPdfs=maxMatch?Number(maxMatch[1]):1;
  const q=[];let unid=false;
  if(rj&&Array.isArray(rj.pdf_list)){
    for(const it of rj.pdf_list){
      const c=it&&typeof it==='object'?it.pdf_file:null;
      if(typeof c==='string'&&/^[0-9]{17}\.pdf$/.test(c)&&!listedPdfs.includes(c)){if(!q.includes(c))q.push(c);else unid=true;}
      else unid=true;
    }
  }
  let okList=[];
  if(!timedOut&&!unid&&rj&&rj.result==='ok'&&Array.isArray(rj.pdf_list)&&q.length>=1&&q.length<=maxPdfs&&q.length===rj.pdf_list.length){
    let allOk=true;
    for(const it of rj.pdf_list){
      if(!Number.isInteger(it.page_cnt)||it.page_cnt<1){allOk=false;break;}
      const fp=path.join(ex,it.pdf_file);
      if(!fs.existsSync(fp)){allOk=false;break;}
      if(fs.statSync(fp).size>67108864){writeLine('__ACADEMY_SIZE_EXCEEDED__');allOk=false;break;}
    }
    if(allOk)okList=q;
  }
  if(okList.length>0){
    ownedPdfs=[];
    if(scenario.raceOutput)fs.writeFileSync(scenario.raceOutput,'earlier');
    for(const nm of okList){
      const pPath=path.join(ex,nm);
      const pMeta=statMeta(pPath);
      ownedPdfs.push({path:pPath,meta:pMeta});
      const pdfBytes=fs.readFileSync(pPath);
      for(let o=0;o<pdfBytes.length;o+=49152){
        writeLine('__ACADEMY_CHUNK__:'+pdfBytes.subarray(o,Math.min(pdfBytes.length,o+49152)).toString('base64'));
      }
      if(scenario.dropMidPdfStream)process.exit(255);
      writeLine('__ACADEMY_END__:'+(scenario.emptySha?'':pMeta.sha256));
    }
    if(scenario.skipAckWait)process.exit(0);
    waitingAck=true;
    return;
  }
  if(scenario.cleanupFail){writeLine('__ACADEMY_CLEANUP__:incomplete');process.exit(timedOut?124:0);}
  let c1=true;
  for(const nm of q){
    const fp=path.join(ex,nm);
    if(!ownedUnlink(fp,fs.existsSync(fp)?statMeta(fp):null))c1=false;
  }
  if(rNew&&!ownedUnlink(resultPath,ownedResMeta))c1=false;
  if(!ownedUnlink(setInfo,ownedSetMeta))c1=false;
  if(!ownedUnlink(pdfInfo,ownedInfoMeta))c1=false;
  writeLine('__ACADEMY_CLEANUP__:'+(c1&&!unid?'done':'incomplete'));
  process.exit(timedOut?124:0);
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
  if(!gotScriptEnd||!gotPayloadEnd)process.exit(2);
});
`;

type Scenario={
  busy?:boolean;busyReason?:string;pdfInfoMissingAfterManager?:boolean;
  syntheticManagerTree?:{managerPid:number;managerStartMs:number;processes:{pid:number;parentPid:number;name:string;creationMs:number}[]};
  managerTimeout?:boolean;managerFail?:boolean;makerTimeout?:boolean;result?:unknown;
  made?:{name:string;content:string}[];pages?:number;hang?:string[];sshFail?:Record<string,{code:number;stderr?:string}>;
  raceOutput?:string;cleanupFail?:boolean;dropAfterSent?:boolean;dropAfterSentCode?:number;dropAfterSentStderr?:string;
  hangAfterBefore?:boolean;dropMidPdfStream?:boolean;emptySha?:boolean;skipAckWait?:boolean;dropAfterAck?:boolean;dropAfterAckCode?:number;hangAfterAck?:boolean;
  nativeInterferenceDuringRun?:boolean;checkToDeleteInterference?:boolean;nativePidAtDelete?:boolean;interveningNativePdf?:string;leaveResultUnchanged?:boolean;
  largeEarlyBeforePad?:number;largeBeforePad?:number;largeResultPad?:number;
};

async function fixture(scenario:Scenario={},pcFiles:Record<string,string>={},options:PcExecutorOptions={},exeDir=EXE_DIR){
  const state=resolve(base,'s'+(++counter)),pc=resolve(state,'pc'),out=resolve(state,'out'),lockDir=resolve(state,'official-reports');
  await mkdir(resolve(pc,'examset','theme'),{recursive:true});await mkdir(out,{recursive:true});
  for(const [name,content] of Object.entries(pcFiles))await writeFile(resolve(pc,name),content);
  await writeFile(resolve(state,'scenario.json'),JSON.stringify(scenario));
  await writeFile(resolve(state,'config.json'),JSON.stringify({target:TARGET,haru:HARU,required:[...PRINT_ITEM_MEMBERS]}));
  const ssh=resolve(state,'ssh');
  await writeFile(ssh,fakeSsh(state));await chmod(ssh,0o755);
  const identityFile=resolve(state,'id_invented'),knownHostsFile=resolve(state,'known_hosts_invented');
  await writeFile(identityFile,'invented\n');await writeFile(knownHostsFile,'invented\n');
  const config={target:TARGET,identityFile,knownHostsFile,exeDir,lockDir};
  const executor=pcPaperExecutor(config,{sshPath:ssh,afterTimeoutDelayMs:10,lockPollMs:20,stopProofMs:50,...options})!;
  const log=async()=>{try{return (await readFile(resolve(state,'log.jsonl'),'utf8')).trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));}catch{return [];}};
  const seen=async(n=0)=>readFile(resolve(state,'pdf.info.seen.'+n));
  const files=async()=>(await readdir(pc,{recursive:true,withFileTypes:true})).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name).slice(pc.length+1)).sort();
  return {state,pc,out,lockDir,config,executor,log,seen,files,ssh};
}
/** An invented score-paper item, as the score view answers it: `exam_size_list` a string in one row and an array in the other. */
const scoreItem=(over:Record<string,unknown>={})=>({print_type:'each',paper_type:'score',pri_no:770011,student_name:'Invented Student',examset_title:'Invented 가 title',
  add_answer:1,add_code:0,add_difficulty:1,add_explain:0,add_pat:1,exam_dispose_type:'d2',exam_spacer:5,
  exam_list:[{lecture_key:5001,sel_type:'obj',exam_size_list:'[{"answer_height":40,"exam_height":100,"exam_type":"obj","explain_height":50,"obj_height":30}]'},
    {lecture_key:5002,sel_type:'sbj',exam_size_list:[{answer_height:41,exam_height:101,exam_type:'sbj',explain_height:51,obj_height:0}]}],...over});
const print=(f:Awaited<ReturnType<typeof fixture>>,name='p.pdf',over:Partial<PcPrintInput>={})=>
  f.executor.print({item:scoreItem(),fromExamList:false,principal:PRINCIPAL,outputPath:resolve(f.out,name),...over});
const code=async(promise:Promise<unknown>)=>{try{await promise;return 'resolved';}catch(error){return {code:(error as Error).message,pcCleanup:(error as PcExecutorError).pcCleanup};}};
const NATIVE_CACHE=['exam/5001/5001.png','exam/5002/5002.png'];
const sorted=(...names:string[])=>[...names].sort();

describe('the paper executor on the PC',()=>{
  test('pc_paper_executor_install_root_is_the_parent_of_exe_dir',()=>{
    expect(studyqInstallRoot(EXE_DIR)).toBe(ROOT);
    expect(studyqInstallRoot(EXE_DIR+'\\')).toBe(ROOT);
    expect(studyqInstallRoot('C:\\report')).toBeNull();
    expect(pcPaperExecutor({target:TARGET,identityFile:'/i',knownHostsFile:'/k',exeDir:'C:\\report',lockDir:'/l'})).toBeNull();
    expect(()=>pcPaperScripts.print("C:\\x';Remove-Item C:\\")).toThrow('pc_executor_failed');
  });

  test('pc_paper_executor_prints_one_item_and_leaves_only_the_native_cache',async()=>{
    const nonAscii='٠١٢٣٤٥٦٧٨٩٠١٢٣٤٥٦.pdf';
    const f=await fixture({},{'examset/20200101000000000.pdf':'teacher kept',['examset/'+nonAscii]:'non-ascii kept'});
    const out=await print(f);
    const pdf=await readFile(resolve(f.out,'p.pdf'));
    expect(out).toEqual({status:'rendered',paperType:'score',pageCount:4,sha256:sha(pdf),outputPath:resolve(f.out,'p.pdf'),pcCleanup:'done'});
    expect(pdf.toString('latin1')).toBe(HARU);
    const bytes=await f.seen();
    expect([...bytes].some(b=>b>=0x80)).toBe(true);
    const text=decodeCp949(bytes),info=JSON.parse(text);
    expect(Object.keys(info)).toEqual(['app_ver','cmd','pid','print_list','sk','uk']);
    expect(info).toMatchObject({app_ver:'8.6',cmd:'Print',sk:88001,uk:90001});
    expect(info.pid).toMatch(/^\d{13}$/);
    expect(info.print_list).toHaveLength(1);
    expect(info.print_list[0].exam_list.map((e:any)=>Array.isArray(e.exam_size_list))).toEqual([true,true]);
    expect(await f.files()).toEqual(sorted('examset/20200101000000000.pdf','examset/'+nonAscii,...NATIVE_CACHE));
    expect(existsSync(resolve(f.pc,'examset','theme'))).toBe(true);
    // Single streaming ssh -T call, 0 scp, ServerAliveInterval=15/CountMax=3, bootstrap <= 7,500 chars.
    const log=await f.log();
    const sshCalls=log.filter((e:any)=>e.inv==='inv1'||e.inv==='inv2');
    expect(sshCalls).toHaveLength(1);
    expect(log.filter((e:any)=>e.tool==='scp')).toHaveLength(0);
    const words=['-i',f.config.identityFile,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+f.config.knownHostsFile,'-o','IdentitiesOnly=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-F','none'];
    expect(sshCalls[0].argv.slice(0,words.length)).toEqual(words);
    expect(sshCalls[0].argv[words.length]).toBe('-T');
    expect(sshCalls[0].argv[words.length+1]).toBe(TARGET);
    expect(assembledSshCommandLength('/usr/bin/ssh',words,TARGET,pcPaperScripts.bootstrap())).toBeLessThanOrEqual(MAX_SSH_COMMAND_CHARS);
    expect(assembledSshCommandLength('/usr/bin/ssh',words,TARGET,pcPaperScripts.stopProof())).toBeLessThanOrEqual(MAX_SSH_COMMAND_CHARS);
    const ps=sshCalls[0].script as string;
    expect(ps).toContain("Join-Path $HOME 'AppData\\Roaming\\otwoline\\studyq\\.academy-render.lock'");
    expect(ps).toContain('StudyQPdfManager.exe');
    expect(ps).toContain('ETestMaker.exe');
    expect(ps).toContain("Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$p.Id)");
    expect(ps).toContain('LastWriteTimeUtc -gt $s');
    expect(ps).toContain('[0-9]{17}');
    expect(ps).toContain('__ACADEMY_EARLY_BEFORE');
    expect(ps).toContain('__ACADEMY_ACK_COMMIT__');
    expect(ps).toContain('__ACADEMY_ACK_CLEANUP__');
    expect(ps).toContain('$em0=AcaMeta $e');
    expect(ps).toContain('$eNew=$em1.exists');
    expect(ps).not.toMatch(/\bfunction\s+H\b/);
    expect(ps).not.toContain('DeleteOnClose');
    expect(ps).not.toMatch(/Stop-Process -Name|taskkill/i);
    expect(log.find((e:any)=>e.inv==='inv1_ack')?.ack).toBe('__ACADEMY_ACK_COMMIT__');
    expect(existsSync(resolve(f.lockDir,'pc-executor.lock'))).toBe(false);
  });

  test('pc_paper_executor_refuses_pc_busy_before_sending_anything',async()=>{
    const f=await fixture({busy:true});
    expect(await code(print(f))).toEqual({code:'pc_busy',pcCleanup:undefined});
    expect((await f.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);
    expect(await f.files()).toEqual([]);
  });

  test('pc_paper_executor_item_incomplete_and_h5_cp949_escaping',async()=>{
    const f=await fixture();
    for(const member of PRINT_ITEM_MEMBERS){
      const item=scoreItem();delete (item as Record<string,unknown>)[member];
      expect(await code(print(f,'x.pdf',{item}))).toEqual({code:'paper_print_item_incomplete',pcCleanup:undefined});
    }
    expect(await code(print(f,'x.pdf',{item:scoreItem(),fromExamList:true}))).toEqual({code:'paper_print_item_incomplete',pcCleanup:undefined});
    expect(await code(print(f,'x.pdf',{item:scoreItem({exam_list:[{lecture_key:1,exam_size_list:'[{'}]})}))).toEqual({code:'paper_print_item_incomplete',pcCleanup:undefined});
    // H5: non-CP949 characters (emoji/superscript) are escaped via cp949JsonText instead of failing with pc_input_unencodable!
    const h5Out=await print(f,'h5.pdf',{item:scoreItem({examset_title:'Invented \u{1F600} 75\u207a'})});
    expect(h5Out.status).toBe('rendered');
    const h5Text=decodeCp949(await f.seen());
    expect(h5Text).toContain('\\ud83d\\ude00');
    expect(h5Text).toContain('\\u207a');
    expect(JSON.parse(h5Text).print_list[0].examset_title).toBe('Invented \u{1F600} 75\u207a');
    // > 4 MiB CP949 refuses with pc_input_unencodable before lock & SSH.
    const huge=await fixture();
    expect(await code(print(huge,'big.pdf',{item:scoreItem({examset_title:'a'.repeat(4*1024*1024+10)})}))).toEqual({code:'pc_input_unencodable',pcCleanup:undefined});
    expect(await huge.log()).toEqual([]);
    expect(existsSync(resolve(huge.lockDir,'pc-executor.lock'))).toBe(false);
    expect(()=>pdfInfoText(scoreItem(),{schoolKey:'0',teacherKey:'90001'},'1')).toThrow('pc_executor_failed');
  });

  test('pc_paper_executor_manager_timeout_stops_only_its_own_processes_and_cleans_up',async()=>{
    const f=await fixture({managerTimeout:true});
    expect(await code(print(f))).toEqual({code:'pc_executor_timeout',pcCleanup:'done'});
    expect((await f.log()).filter((e:any)=>e.inv==='inv1'||e.inv==='inv2').map((e:any)=>e.inv)).toEqual(['inv1']);
    expect(await f.files()).toEqual([]);
    // Pre-existing examset.info is NOT deleted when StudyQPdfManager fails or times out without producing a new file.
    const preFail=await fixture({managerFail:true},{'examset/examset.info':'preexisting-teacher-examset'});
    expect(await code(print(preFail))).toEqual({code:'pc_executor_failed',pcCleanup:'done'});
    expect(await preFail.files()).toEqual(['examset/examset.info']);
    expect(await readFile(resolve(preFail.pc,'examset','examset.info'),'utf8')).toBe('preexisting-teacher-examset');
    const preTimeout=await fixture({managerTimeout:true},{'examset/examset.info':'preexisting-teacher-examset'});
    expect(await code(print(preTimeout))).toEqual({code:'pc_executor_timeout',pcCleanup:'done'});
    expect(await preTimeout.files()).toEqual(['examset/examset.info']);
    const g=await fixture({result:{result:'fail'}},{'pdf.info':'earlier','examset/examset.info':'earlier'});
    expect(await code(print(g))).toEqual({code:'pc_output_invalid',pcCleanup:'done'});
    expect(await g.files()).toEqual(sorted('examset/20261128000000001.pdf',...NATIVE_CACHE));
  });

  test('pc_paper_printList_reports_linked_pdf_via_onPdfComplete_even_on_post_link_drop_or_timeout',async()=>{
    // Connection drop (exit 255) right after link() and ACK: PDF is on disk, onPdfComplete fired at link(), and result.pdfs reports it!
    const dropAfter=await fixture({dropAfterAck:true,dropAfterAckCode:255});
    const svc1=new PaperPrintPdfService(null,dropAfter.executor,dropAfter.out,now);
    const emitted1:unknown[]=[];
    const ans1=await svc1.printList([scoreItem()],{fromExamList:false,principal:PRINCIPAL,outputPath:'dropped.pdf',name:'print-score',keyNo:TESTING,onPdfComplete:p=>emitted1.push(p)});
    expect(ans1).toMatchObject({status:'unavailable',reasonCode:'pc_unreachable',pcCleanup:'uncertain'});
    expect(emitted1).toHaveLength(1);
    expect((ans1 as any).pdfs).toEqual(emitted1);
    expect(existsSync(resolve(dropAfter.out,'dropped.pdf'))).toBe(true);

    // Timeout waiting for cleanup after link() and ACK: PDF is on disk, onPdfComplete fired at link(), and result.pdfs reports it!
    const hangAfter=await fixture({hangAfterAck:true},{},{stepTimeoutMs:100,exeWaitMs:50,deadlineMs:300,recoveryGraceMs:1000});
    const svc2=new PaperPrintPdfService(null,hangAfter.executor,hangAfter.out,now);
    const emitted2:unknown[]=[];
    const ans2=await svc2.printList([scoreItem()],{fromExamList:false,principal:PRINCIPAL,outputPath:'hung.pdf',name:'print-score',keyNo:TESTING,onPdfComplete:p=>emitted2.push(p)});
    expect(ans2).toMatchObject({status:'unavailable',pcCleanup:'uncertain'});
    expect(emitted2).toHaveLength(1);
    expect((ans2 as any).pdfs).toEqual(emitted2);
    expect(existsSync(resolve(hangAfter.out,'hung.pdf'))).toBe(true);
  });

  test('pc_paper_executor_refuses_bad_results_and_deletes_only_a_qualified_new_pdf',async()=>{
    const named=(over:Record<string,unknown>)=>({result:'ok',pdf_list:[{pdf_type:'score',pdf_file:'20261128000000001.pdf',pri_no:0,page_cnt:4,...over}]});
    const cases:[Scenario,Record<string,string>,string,string[],'done'|'incomplete'][]=[
      [{result:{...named({}),result:'fail'}},{},'pc_output_invalid',[],'done'],
      [{result:null},{},'pc_output_invalid',['examset/20261128000000001.pdf'],'done'],
      [{result:'not json'},{},'pc_output_invalid',['examset/20261128000000001.pdf'],'done'],
      [{result:named({page_cnt:0})},{},'pc_output_invalid',[],'done'],
      [{result:{result:'ok',pdf_list:[named({}).pdf_list[0],named({pdf_file:'20261128000000002.pdf'}).pdf_list[0]]},
        made:[{name:'20261128000000001.pdf',content:HARU},{name:'20261128000000002.pdf',content:HARU}]},{},'pc_output_invalid',[],'done'],
      [{result:named({pdf_file:'..\\x.pdf'})},{},'pc_output_invalid',['examset/20261128000000001.pdf'],'incomplete'],
      [{result:named({pdf_file:'20200101000000000.pdf'}),made:[]},{'examset/20200101000000000.pdf':HARU},'pc_output_invalid',['examset/20200101000000000.pdf'],'incomplete'],
      [{made:[{name:'20261128000000001.pdf',content:'%PDF-1.3\n<< /Producer (Other) >>'}]},{},'pc_output_invalid',[],'done'],
      [{made:[{name:'20261128000000001.pdf',content:'not a pdf'}]},{},'pc_output_invalid',[],'done'],
    ];
    for(const [scenario,pcFiles,want,left,cleanup] of cases){
      const f=await fixture(scenario,pcFiles);
      expect({scenario,out:await code(print(f))}).toEqual({scenario,out:{code:want,pcCleanup:cleanup}});
      expect({scenario,files:await f.files()}).toEqual({scenario,files:[...left,...NATIVE_CACHE].sort()});
      expect(existsSync(resolve(f.out,'p.pdf'))).toBe(false);
    }
  });

  test('u8_mj9_a_failed_run_with_several_new_pdfs_deletes_all_of_them_and_an_unidentified_entry_or_a_failed_deletion_is_incomplete',async()=>{
    const entry=(file:string)=>({pdf_type:'score',pdf_file:file,pri_no:0,page_cnt:2});
    const two=(extra:Record<string,unknown>[]=[])=>({result:'ok',pdf_list:[entry('20261128000000001.pdf'),entry('20261128000000002.pdf'),...extra]});
    const made=[{name:'20261128000000001.pdf',content:HARU},{name:'20261128000000002.pdf',content:HARU}];
    const f=await fixture({result:two(),made});
    const failure=await print(f).catch(e=>e) as PcExecutorError;
    expect({code:failure.message,cleanup:failure.pcCleanup,detail:failure.diagnostic?.detailCode}).toEqual({code:'pc_output_invalid',cleanup:'done',detail:'pc_pdf_not_named'});
    expect(await f.files()).toEqual([...NATIVE_CACHE].sort());
    const g=await fixture({result:two([entry('20200101000000000.pdf'),entry('..\\evil.pdf')]),made},{'examset/20200101000000000.pdf':HARU});
    expect(await code(print(g))).toEqual({code:'pc_output_invalid',pcCleanup:'incomplete'});
    expect(await g.files()).toEqual(['examset/20200101000000000.pdf',...NATIVE_CACHE].sort());
    const h=await fixture({result:two(),made,cleanupFail:true});
    expect(await code(print(h))).toEqual({code:'pc_output_invalid',pcCleanup:'incomplete'});
  });

  test('pc_paper_executor_maker_timeout_deletes_only_the_pdf_the_result_names',async()=>{
    const f=await fixture({makerTimeout:true});
    expect(await code(print(f))).toEqual({code:'pc_executor_timeout',pcCleanup:'done'});
    expect(await f.files()).toEqual(NATIVE_CACHE);
    // R13: A result naming nothing qualified deletes the paper info files and keeps the unnamed PDF.
    const g=await fixture({makerTimeout:true,result:{result:'ok',pdf_list:[]}});
    expect(await code(print(g))).toEqual({code:'pc_executor_timeout',pcCleanup:'done'});
    expect(await g.files()).toEqual(sorted('examset/20261128000000001.pdf',...NATIVE_CACHE));
  });

  test('pc_paper_executor_ownership_stale_chunked_control_and_inv2_read_only',async()=>{
    // Unchanged pre-run examset_result.info is NOT deleted pre-run and is rejected as stale.
    const staleRes=JSON.stringify({result:'ok',pdf_list:[{pdf_type:'score',pdf_file:'20261128000000001.pdf',pri_no:0,page_cnt:2}]});
    const stale=await fixture({leaveResultUnchanged:true,made:[]},{'examset/examset_result.info':staleRes});
    expect(await code(print(stale))).toEqual({code:'pc_output_invalid',pcCleanup:'done'});
    expect(await readFile(resolve(stale.pc,'examset','examset_result.info'),'utf8')).toBe(staleRes);
    // Native interference during run and at check-to-delete boundary -> 0 deletes, pc_busy/'uncertain', 0 Inv#2.
    const intRun=await fixture({nativeInterferenceDuringRun:true});
    expect(await code(print(intRun))).toEqual({code:'pc_busy',pcCleanup:'uncertain'});
    expect(existsSync(resolve(intRun.pc,'examset','20261201888888888.pdf'))).toBe(true);
    expect((await intRun.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);

    const intDel=await fixture({checkToDeleteInterference:true});
    expect(await code(print(intDel))).toEqual({code:'pc_busy',pcCleanup:'uncertain'});
    expect(existsSync(resolve(intDel.pc,'examset','20261201999999999.pdf'))).toBe(true);
    expect((await intDel.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(0);

    // > 1 MiB chunked EARLY_BEFORE, BEFORE, RESULT succeed.
    const bigCtrl=await fixture({largeEarlyBeforePad:1_100_000,largeBeforePad:1_100_000,largeResultPad:1_100_000});
    expect((await print(bigCtrl,'bigctrl.pdf')).status).toBe('rendered');

    // EOF w/o ack after __ACADEMY_END__ deletes 0 files and triggers READ-ONLY Inv#2 ('uncertain').
    const noAck=await fixture({skipAckWait:true});
    expect(await print(noAck,'noack.pdf')).toMatchObject({status:'rendered',pcCleanup:'uncertain'});
    expect(existsSync(resolve(noAck.pc,'pdf.info'))).toBe(true);
    expect((await noAck.log()).filter((e:any)=>e.inv==='inv2')).toHaveLength(1);

    // Mid-stream drop triggers READ-ONLY Inv#2 preserving intervening native PDF.
    const drop=await fixture({dropMidPdfStream:true,interveningNativePdf:'20261201777777777.pdf'});
    expect(await code(print(drop,'drop.pdf'))).toEqual({code:'pc_unreachable',pcCleanup:'uncertain'});
    expect(existsSync(resolve(drop.pc,'examset','20261201777777777.pdf'))).toBe(true);
  });

  test('pc_paper_executor_unreachable_and_host_key_mismatch',async()=>{
    const down=await fixture({sshFail:{inv1:{code:255,stderr:'ssh: connect to host pc.invalid port 22: Connection timed out\n'}}});
    expect(await code(print(down))).toEqual({code:'pc_unreachable',pcCleanup:undefined});
    const key=await fixture({sshFail:{inv1:{code:255,stderr:'Host key verification failed.\n'}}});
    expect(await code(print(key))).toEqual({code:'pc_host_key_mismatch',pcCleanup:undefined});
    const dropSent=await fixture({dropAfterSent:true,dropAfterSentCode:255,dropAfterSentStderr:'ssh: connect to host pc.invalid port 22: Connection refused\n'});
    expect(await code(print(dropSent))).toEqual({code:'pc_unreachable',pcCleanup:'uncertain'});
    const hung=await fixture({hangAfterBefore:true},{},{stepTimeoutMs:100,exeWaitMs:50,deadlineMs:400,recoveryGraceMs:5000});
    expect(await code(print(hung))).toMatchObject({code:'pc_executor_timeout',pcCleanup:'uncertain'});
    expect(existsSync(resolve(hung.out,'p.pdf'))).toBe(false);
  });

  test('pc_paper_executor_rejects_empty_end_digest',async()=>{
    const f=await fixture({emptySha:true});
    expect(await code(print(f))).toEqual({code:'pc_executor_failed',pcCleanup:'done'});
    expect(await readdir(f.out)).toEqual([]);
    expect((await f.log()).find((e:any)=>e.inv==='inv1_ack')?.ack).toBe('__ACADEMY_ACK_CLEANUP__');
  });

  test('pc_paper_executor_output_that_appeared_meanwhile_is_output_exists',async()=>{
    const f=await fixture();
    await writeFile(resolve(f.state,'scenario.json'),JSON.stringify({raceOutput:resolve(f.out,'p.pdf')}));
    expect(await code(print(f))).toEqual({code:'output_exists',pcCleanup:'done'});
    expect(await readFile(resolve(f.out,'p.pdf'),'utf8')).toBe('earlier');
    expect((await readdir(f.out)).filter(n=>n.endsWith('.tmp'))).toEqual([]);
    expect((await f.log()).find((e:any)=>e.inv==='inv1_ack')?.ack).toBe('__ACADEMY_ACK_CLEANUP__');
  });

  test('pc_paper_executor_shares_the_host_wide_lock_of_the_report_executor',async()=>{
    const f=await fixture({},{},{deadlineMs:300});
    await mkdir(f.lockDir,{recursive:true,mode:0o700});
    await writeFile(resolve(f.lockDir,'pc-executor.lock'),JSON.stringify({pid:process.pid,start:await processStartTime(process.pid),nonce:'a'.repeat(32)})+'\n');
    expect(await code(print(f))).toEqual({code:'pc_executor_timeout',pcCleanup:undefined});
    expect(await f.log()).toEqual([]);
    await rm(resolve(f.lockDir,'pc-executor.lock'));
  });

  test('pc_paper_batch_cleanup_precedence_uncertain_over_incomplete_over_done_and_onPdfComplete',async()=>{
    const root=resolve(base,'batch-cleanup','print-pdfs');
    const cleanups:('done'|'incomplete'|'uncertain')[]=['done','incomplete','uncertain'];
    let idx=0;
    const completed:unknown[]=[];
    const exec:PcPaperExecutor={
      async print(input){
        await writeFile(input.outputPath,HARU,{flag:'wx'});
        return {status:'rendered',paperType:'score',pageCount:2,sha256:sha(HARU),outputPath:input.outputPath,pcCleanup:cleanups[idx++]!};
      },
    };
    const svc=new PaperPrintPdfService(null,exec,root,now);
    const out=await svc.printList([scoreItem(),scoreItem(),scoreItem()],{fromExamList:false,principal:PRINCIPAL,outputPath:'b.pdf',name:'print-score',keyNo:TESTING,onPdfComplete:p=>completed.push(p)});
    expect(out).toMatchObject({status:'rendered',pcCleanup:'uncertain'});
    expect(completed).toHaveLength(3);
  });
});

// ---- the print items and the service of academy_paper_print_pdf_get -------------------------------------
/** An invented `getTestExamList` answer of a print case, shaped as the server answers it. */
const examListAnswer=(over:Record<string,unknown>={})=>({result:'OK',examset_title:'[Invented] 유형다지기',sub_title:'Invented sub title',examset_type:'유형다지기',
  add_comment:0,add_answer:0,add_explain:0,add_code:0,add_difficulty:1,add_pat:1,theme_type:'ganga/theme/7-test',theme_color:'1',exam_dispose_type:'d4',exam_spacer:7,
  test_code:'INV01',create_answer:1,unused_member:'x',
  exam_list:[{lecture_key:5001,stage_id:'elem',sel_type:'obj',exam_size_list:'[{"answer_height":49,"exam_height":107,"exam_type":"obj","explain_height":236,"obj_height":253}]'},
    {lecture_key:5002,stage_id:'mid',sel_type:'sbj',exam_size_list:'[]'}],...over});
function fakePaperExecutor(fails:Record<number,PcExecutorError>={}){
  const calls:PcPrintInput[]=[];
  const executor:PcPaperExecutor={async print(input){
    calls.push(input);const failure=fails[calls.length];if(failure)throw failure;
    printItemForPc(input.item,{fromExamList:input.fromExamList});
    await writeFile(input.outputPath,HARU,{flag:'wx'});
    return {status:'rendered',paperType:String(input.item.paper_type),pageCount:4,sha256:sha(HARU),outputPath:input.outputPath,pcCleanup:'done'};
  }};
  return {executor,calls};
}
function fakeBackend(over:Partial<PaperPrintBackend>={}){
  const calls:string[]=[];
  const backend:PaperPrintBackend={
    async paperPrintPrincipal(){calls.push('principal');return PRINCIPAL;},
    async readPaperPrintSource(paperNo,printCase){calls.push('paper '+paperNo+' '+printCase);return examListAnswer();},
    async readResultPrintList(testingNo,studentKey){calls.push('result '+testingNo+' '+studentKey);return [scoreItem()];},
    ...over};
  return {backend,calls};
}
async function serviceFixture(name:string,over:Partial<PaperPrintBackend>={},fails:Record<number,PcExecutorError>={}){
  const root=resolve(base,name,'print-pdfs'),b=fakeBackend(over),pc=fakePaperExecutor(fails);
  return {root,...b,pc,service:new PaperPrintPdfService(b.backend,pc.executor,root,now)};
}

describe('the print items and academy_paper_print_pdf_get',()=>{
  test('pc_paper_item_is_built_as_the_page_builds_it',()=>{
    const item=paperPrintItem(examListAnswer(),'teacher_paper','88001');
    expect(Object.keys(item)).toEqual(['print_type','paper_type','logo','examset_title','sub_title','examset_type','stage_id','add_incorrect_comment','add_answer',
      'add_explain','add_code','add_difficulty','add_pat','theme_type','theme_color','exam_dispose_type','exam_spacer','student_name','test_code','exam_list']);
    expect(item).toEqual({print_type:'each',paper_type:'test',logo:'https://storage.studyq.net/school_data/88001/88001-logo.png',examset_title:'[Invented] 유형다지기',
      sub_title:'Invented sub title',examset_type:'유형다지기',stage_id:'elem',add_incorrect_comment:0,add_answer:0,add_explain:0,add_code:0,add_difficulty:1,add_pat:1,
      theme_type:'ganga/theme/7-test',theme_color:'1',exam_dispose_type:'d4',exam_spacer:7,student_name:'',test_code:'INV01',exam_list:examListAnswer().exam_list});
    expect(paperPrintItem(examListAnswer(),'student_paper','88001').paper_type).toBe('test');
    expect(paperPrintItem(examListAnswer(),'answer_paper','88001').paper_type).toBe('answer');
    // A member the server does not send is absent, as JSON.stringify of the page drops it.
    const without=examListAnswer();delete (without as Record<string,unknown>).test_code;
    expect('test_code' in paperPrintItem(without,'teacher_paper','88001')).toBe(false);
    expect(paperPrintSourceForm('6724110','answer_paper')).toEqual({p_process:'getTestExamList',p_no:'6724110',p_option_type:'answer_paper'});
    expect(resultPrintListForm(TESTING,STUDENT)).toEqual({p_process:'getStudyResultSingleTestingSingleUser',condition:JSON.stringify({testing_no:Number(TESTING),pri_no:Number(STUDENT),student_name:'',
      score:{create:1},incorrect:{create:0},similar:{create:0},advance:{create:0},report:{create:0}})});
  });

  test('pc_paper_item_completeness_is_checked_for_each_source',async()=>{
    // paper: add_incorrect_comment comes from add_comment and is required.
    const noComment=examListAnswer();delete (noComment as Record<string,unknown>).add_comment;
    const paper=await serviceFixture('incomplete-paper',{async readPaperPrintSource(){return noComment;}});
    expect(await paper.service.get({source:'paper',paperNo:'6724110'})).toMatchObject({status:'unavailable',reasonCode:'paper_print_item_incomplete',pdfs:[]});
    expect(paper.pc.calls).toEqual([]);
    // result: the score items need no add_incorrect_comment, but every other member.
    const ok=await serviceFixture('complete-result');
    expect(await ok.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT})).toMatchObject({status:'rendered'});
    const noPat=await serviceFixture('incomplete-result',{async readResultPrintList(){return [scoreItem(),scoreItem({add_pat:undefined})];}});
    expect(await noPat.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT})).toMatchObject({status:'unavailable',reasonCode:'paper_print_item_incomplete',pdfs:[]});
    expect(noPat.pc.calls).toEqual([]);
    // clinic: the items of a write answer, checked before the first PC step.
    const clinic=await serviceFixture('incomplete-clinic');
    expect(await clinic.service.printClinicList([scoreItem(),scoreItem({exam_spacer:null})],PAPER)).toMatchObject({status:'unavailable',reasonCode:'paper_print_item_incomplete',pdfs:[]});
    expect(await clinic.service.printClinicList([],PAPER)).toMatchObject({status:'unavailable',reasonCode:'paper_print_list_empty',pdfs:[]});
    expect(clinic.pc.calls).toEqual([]);
    // exam_size_list strings become arrays; an item without exam_list is incomplete.
    expect(printItemForPc(paperPrintItem(examListAnswer(),'teacher_paper','88001'),{fromExamList:true}).exam_list).toEqual([
      {lecture_key:5001,stage_id:'elem',sel_type:'obj',exam_size_list:[{answer_height:49,exam_height:107,exam_type:'obj',explain_height:236,obj_height:253}]},
      {lecture_key:5002,stage_id:'mid',sel_type:'sbj',exam_size_list:[]}]);
    expect(()=>printItemForPc(scoreItem({exam_list:[]}),{fromExamList:false})).toThrow('paper_print_item_incomplete');
    expect(()=>printItemForPc(scoreItem({exam_list:[{exam_size_list:'{}'}]}),{fromExamList:false})).toThrow('paper_print_item_incomplete');
  });

  test('pc_paper_answers_one_entry_per_item_with_numbered_paths',async()=>{
    const f=await serviceFixture('numbered',{async readResultPrintList(){return [scoreItem(),scoreItem({paper_type:'incorrect'})];}});
    const out=await f.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT,outputPath:'score.pdf'}) as any;
    expect(out).toMatchObject({status:'rendered',source:'result',testingNo:TESTING,studentKey:STUDENT,academyWrites:0,execution:'read_only_lms_pc_executor',pcCleanup:'done'});
    expect(out.pdfs).toEqual([{paperType:'score',pageCount:4,outputPath:resolve(f.root,'score-1.pdf'),sha256:sha(HARU)},{paperType:'incorrect',pageCount:4,outputPath:resolve(f.root,'score-2.pdf'),sha256:sha(HARU)}]);
    expect(f.calls).toEqual(['principal']);
    expect(f.pc.calls.map(c=>[c.fromExamList,c.principal])).toEqual([[false,PRINCIPAL],[false,PRINCIPAL]]);
    // The paper source: one item, built from the answer of the print case, under a default name with no personal value.
    const r=await serviceFixture('result');
    await r.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT});
    expect(r.calls).toEqual(['principal','result '+TESTING+' '+STUDENT]);
    const p=await serviceFixture('paper');
    const paper=await p.service.get({source:'paper',paperNo:'6724110',printCase:'answer_paper'}) as any;
    expect(paper).toMatchObject({status:'rendered',source:'paper',paperNo:'6724110',printCase:'answer_paper'});
    expect(paper.pdfs).toEqual([{paperType:'answer',pageCount:4,outputPath:resolve(p.root,'print-answer-paper-6724110-20400116T090000Z.pdf'),sha256:sha(HARU)}]);
    expect(p.calls).toEqual(['principal','paper 6724110 answer_paper']);
    // The executor takes the item with every exam_size_list parsed into an array.
    expect(p.pc.calls[0]!.item).toEqual(printItemForPc(paperPrintItem(examListAnswer(),'answer_paper','88001'),{fromExamList:true}));
    expect(p.pc.calls[0]!.fromExamList).toBe(true);
    expect((await p.service.get({source:'paper',paperNo:'6724111'}) as any).printCase).toBe('teacher_paper');
    // An existing n-th path refuses before any PC step.
    const exists=await serviceFixture('exists',{async readResultPrintList(){return [scoreItem(),scoreItem()];}});
    await mkdir(exists.root,{recursive:true});await writeFile(resolve(exists.root,'s-2.pdf'),'kept');
    expect(await exists.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT,outputPath:'s.pdf'})).toMatchObject({status:'unavailable',reasonCode:'output_exists'});
    expect(exists.pc.calls).toEqual([]);
  });

  test('pc_paper_failed_item_keeps_the_items_before_it',async()=>{
    const f=await serviceFixture('partial',{async readResultPrintList(){return [scoreItem(),scoreItem(),scoreItem()];}},{2:new PcExecutorError('pc_busy')});
    const out=await f.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT,outputPath:'s.pdf'}) as any;
    expect(out).toMatchObject({status:'unavailable',reasonCode:'pc_busy',failure:{code:'pc_busy'}});
    expect(out.pdfs).toEqual([{paperType:'score',pageCount:4,outputPath:resolve(f.root,'s-1.pdf'),sha256:sha(HARU)}]);
    expect(f.pc.calls).toHaveLength(2);
    expect(existsSync(resolve(f.root,'s-1.pdf'))).toBe(true);
    const timeout=await serviceFixture('timeout',{},{1:new PcExecutorError('pc_executor_timeout','incomplete')});
    expect(await timeout.service.get({source:'result',testingNo:TESTING,studentKey:STUDENT})).toMatchObject({status:'unavailable',reasonCode:'pc_executor_timeout',pcCleanup:'incomplete',pdfs:[]});
  });

  test('pc_paper_without_pc_executor_is_pc_executor_not_configured',async()=>{
    const f=await serviceFixture('none');
    const service=new PaperPrintPdfService(f.backend,null,f.root,now);
    expect(await service.get({source:'paper',paperNo:'6724110'})).toMatchObject({status:'unavailable',reasonCode:'pc_executor_not_configured'});
    expect(await service.printClinicList([scoreItem()],PAPER)).toMatchObject({status:'unavailable',reasonCode:'pc_executor_not_configured'});
    expect(f.calls).toEqual([]);
  });

  test('pc_paper_input_takes_source_and_its_keys_only',()=>{
    const bad=(value:unknown)=>paperPrintPdfGetSchema.safeParse(value).success;
    expect(bad({source:'paper',paperNo:'6724110'})).toBe(true);
    expect(bad({source:'paper',paperNo:'6724110',printCase:'student_paper',outputPath:'a.pdf'})).toBe(true);
    expect(bad({source:'result',testingNo:TESTING,studentKey:STUDENT})).toBe(true);
    // U5 (PC-R1): the mode is inferred from the members; `source` is optional and ignored, a member of the other mode is ignored.
    expect(paperPrintPdfGetSchema.parse({paperNo:'6724110'})).toMatchObject({source:'paper'});
    expect(paperPrintPdfGetSchema.parse({testingNo:TESTING,studentKey:STUDENT,paperNo:'1'})).toMatchObject({source:'result'});
    for(const value of [{source:'paper'},{paperNo:'6724110',testingNo:TESTING},{source:'result',testingNo:TESTING},{paperNo:'1000000000'},{paperNo:'1',printCase:'custom_paper'},
      {mode:'exam',paperNo:'1'},{source:'paper',paperNo:'1',paperKeys:['1']},{source:'paper',paperNo:'1',selType:'obj'},
      {source:'paper',paperNo:'1',includeAnswers:true},{source:'paper',paperNo:'1',includeExplain:true}])expect({value,ok:bad(value)}).toEqual({value,ok:false});
  });

  test('pc_paper_retired_studyq_runner_option_is_dropped_unread',()=>{
    expect(withoutRetiredStudyqRunnerArguments(['--a','--studyq-runner','/no/python','x','/no/src','y','/no/assets','--b']).remainingArgs).toEqual(['--a','--b']);
    expect(()=>withoutRetiredStudyqRunnerArguments(['--studyq-runner','/no/python'])).toThrow('studyq_runner_arguments_invalid');
  });

  test('pc_paper_tool_surface_is_not_larger_than_before',()=>{
    const tool=surfaceTools.find(t=>t.name==='academy_paper_print_pdf_get')!;
    expect(Buffer.byteLength(JSON.stringify(tool),'utf8')).toBeLessThanOrEqual(795);
    expect(Object.keys((tool.inputSchema as any).properties)).toEqual(['paperNo','printCase','testingNo','attemptId','savedClinic','studentKey','studentName','outputPath']);
    const save=surfaceTools.find(t=>t.name==='academy_clinic_paper_save')!;
    expect((save.inputSchema as any).properties.printPdf).toEqual({type:'boolean'});
  });

  test('pc_paper_reads_only_read_class_routes_i1_write_forbidden',async()=>{
    // jsdom and the HTTP client load here, so a host without the module's dependencies fails only this test.
    const {AcademyHttpClient}=await import('../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts');
    const {NativeDailyRecordBackend}=await import('../src/native-dailyrecord-backend.ts');
    const login='<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
    const principal='<a href="/logout">Fictional Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="90001"></form><form name="form1"><input name="g_pri_no" value="90001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';
    let calls=0;const bodies:string[]=[];
    const guard=writeForbiddenTransport((_url,init)=>{calls++;
      if(calls===1)return new Response(login);if(calls<=3)return new Response(principal);
      const body=String(init?.body??'');bodies.push(body);
      const form=new URLSearchParams(body);
      if(form.get('p_process')==='getTestExamList')return new Response(JSON.stringify(examListAnswer()));
      return new Response(JSON.stringify({result:'OK',print_list:[scoreItem({pri_no:Number(STUDENT)})]}));});
    const admission={teacherId:'90001',teacherLabel:'Fictional Teacher',date:'2040-01-04',students:[],sourceBundleSha256:'b'.repeat(64)};
    const client=new AcademyHttpClient({teacherLabel:'Fictional Teacher',teacherKey:'90001',collegeKey:'88001'},guard.transport as never);
    const backend=new NativeDailyRecordBackend(client as never,admission,()=>({username:'fictional',password:'fictional'}));
    const pc=fakePaperExecutor();
    const service=new PaperPrintPdfService(backend as never,pc.executor,resolve(base,'i1','print-pdfs'),now);
    expect(await service.get({source:'paper',paperNo:'6724110',printCase:'student_paper'})).toMatchObject({status:'rendered'});
    expect(await service.get({source:'result',testingNo:TESTING,studentKey:STUDENT})).toMatchObject({status:'rendered'});
    expect(guard.forbidden()).toEqual([]);
    expect(guard.requests.filter(r=>r.role!=='login').map(r=>r.role)).toEqual(['read','read','read']);
    expect(bodies).toEqual([new URLSearchParams(paperPrintSourceForm('6724110','student_paper')).toString(),new URLSearchParams(resultPrintListForm(TESTING,STUDENT)).toString()]);
    expect(pc.calls.map(c=>c.principal)).toEqual([PRINCIPAL,PRINCIPAL]);
    expect(pc.calls[0]!.item.logo).toBe('https://storage.studyq.net/school_data/88001/88001-logo.png');
    // A score item that names another student is refused before any PC step.
    const other=new PaperPrintPdfService({...fakeBackend().backend,async readResultPrintList(){
      const {parseResultPrintList}=await import('../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts');
      return parseResultPrintList(JSON.stringify({result:'OK',print_list:[scoreItem({pri_no:1})]}),STUDENT);}},pc.executor,resolve(base,'i1-other','print-pdfs'),now);
    expect(await other.get({source:'result',testingNo:TESTING,studentKey:STUDENT})).toMatchObject({status:'unavailable',reasonCode:'paper_print_source_unverified'});
    expect(pc.calls).toHaveLength(2);
  });
});

// ---- printPdf of academy_clinic_paper_save -----------------------------------------------------------
const clinicPrintList=()=>[scoreItem({p_no:Number(PAPER),pri_no:Number(STUDENT),paper_type:'similar',exam_list:[{exam_no:1,lecture_key:5001,exam_size_list:'[]'}]}),
  scoreItem({p_no:Number(PAPER)+1,pri_no:Number(STUDENT),paper_type:'advance',exam_list:[{exam_no:2,lecture_key:5002,exam_size_list:'[]'}]})];
async function clinicHarness(printer:(list:readonly unknown[],keyNo:string,ledger:string)=>Promise<any>){
  const dir=await mkdtemp(join(tmpdir(),'pc-paper-clinic-'));await chmod(dir,0o700);
  const ledger=join(dir,'ledger.jsonl'),lms=fixtureLms(),seen:{list:readonly unknown[];keyNo:string}[]=[];
  lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:clinicPrintList()});
  let n=0;
  const service=new ClinicPaperService(fixturePort(lms),ledger,{now:()=>Date.parse('2040-01-16T09:00:00.000Z'),newId:()=>'id-'+(++n),expectedWireHashes:pageHashes(),
    printer:{async printClinicList(list,keyNo){seen.push({list,keyNo});return printer(list,keyNo,ledger);}}});
  const review:any=await service.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
  expect(review.status).toBe('reviewed');
  const approve=(extra:Record<string,unknown>={})=>({reviewToken:review.reviewToken,userApproved:true,change:review.change,...extra});
  const records=()=>readFileSync(ledger,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l));
  return {dir,ledger,lms,service,seen,approve,records,cleanup:()=>rm(dir,{recursive:true,force:true})};
}

describe('printPdf of academy_clinic_paper_save',()=>{
  test('clinic_save_print_pdf_prints_the_write_answer_after_the_persisted_record',async()=>{
    // Typed by assertion: an annotated null would narrow to null, the callback's assignment unseen.
    let atPrint=null as {lock:boolean;last:string}|null;
    const h=await clinicHarness(async(_list,_key,ledger)=>{
      const records=readFileSync(ledger,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)).filter((r:any)=>r.kind==='attempt');
      atPrint={lock:existsSync(ledger+'.lock'),last:records.at(-1).step+':'+records.at(-1).state};
      return {status:'rendered',pdfs:[{paperType:'similar',pageCount:2,outputPath:'/invented/a.pdf',sha256:'c'.repeat(64)}],pcCleanup:'done'};
    });
    try{
      const out:any=await h.service.save(h.approve({printPdf:true}));
      expect(out).toMatchObject({status:'saved',academyWrites:1,paperKeys:[PAPER,String(Number(PAPER)+1)],pdf:{status:'rendered',pdfs:[{paperType:'similar'}]}});
      // After the reconciled-persisted record, outside the ledger lock; the list is the write answer's, in the same call.
      expect(atPrint).toEqual({lock:false,last:'reconciled:persisted'});
      expect(h.seen).toEqual([{list:clinicPrintList(),keyNo:PAPER}]);
      expect(h.lms.writes()).toHaveLength(1);
      // The list is not stored: the ledger holds hashes and keys only.
      expect(readFileSync(h.ledger,'utf8')).not.toContain('Invented Student');
      // Without printPdf nothing is printed and the answer has no pdf member.
      const again=await clinicHarness(async()=>{throw Error('must_not_print');});
      try{
        const plain:any=await again.service.save(again.approve());
        expect(plain.status).toBe('saved');expect('pdf' in plain).toBe(false);expect(again.seen).toEqual([]);
      }finally{await again.cleanup();}
    }finally{await h.cleanup();}
  });

  test('pc_paper_answer_item_with_user_list_is_printable',async()=>{
    const SIZES=[{answer_height:40,exam_height:100,exam_type:'obj',explain_height:50,obj_height:30}];
    // The answer paper of a book write: user_list in place of exam_list, every exam_size_list string parsed into its array.
    const item=printItemForPc(answerPaper(2),{fromExamList:false});
    expect('exam_list' in item).toBe(false);
    expect((item.user_list as any[]).map(u=>u.exam_list.map((e:any)=>e.exam_size_list))).toEqual([[SIZES],[SIZES]]);
    expect({...item,user_list:null}).toEqual({...answerPaper(2),user_list:null});
    // The executor sends it alone, as the server gave it, and answers its paper type.
    const f=await fixture();
    const out=await print(f,'answer.pdf',{item:answerPaper(2)});
    expect(out).toMatchObject({status:'rendered',paperType:'answer',pcCleanup:'done'});
    const info=JSON.parse(decodeCp949(await f.seen()));
    expect(info.print_list).toHaveLength(1);
    expect(info.print_list[0].paper_type).toBe('answer');
    expect(info.print_list[0].user_list[1].exam_list[0].exam_size_list).toEqual(SIZES);
    // The save hands the whole write answer to the printer, which prints one PDF per item in print_list order.
    const h=await clinicHarness(async(list,keyNo)=>{
      const service=(await serviceFixture('answer-item')).service;
      return service.printClinicList(list,keyNo);
    });
    try{
      h.lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:answerItemPrintList(2)});
      const saved:any=await h.service.save(h.approve({printPdf:true}));
      expect(saved).toMatchObject({status:'saved',paperCount:3,pdf:{status:'rendered',pcCleanup:'done'}});
      expect(saved.pdf.pdfs.map((p:any)=>[p.paperType,p.outputPath.match(/-(\d)\.pdf$/)?.[1]])).toEqual([['incorrect','1'],['incorrect','2'],['answer','3']]);
      expect(h.seen).toEqual([{list:answerItemPrintList(2),keyNo:TESTING}]);
    }finally{await h.cleanup();}
    // An answer paper with an empty user_list, an entry without exam_list or with an empty one, a row without exam_no, a broken
    // exam_size_list or a missing member refuses before any remote step; so does any other item without exam_list.
    const refused=[answerPaper(0),answerPaper(1,{user_list:[{testing_name:'Invented testing 0'}]}),answerPaper(1,{user_list:[{exam_list:[]}]}),
      answerPaper(1,{user_list:[{exam_list:[{exam_size_list:'[]'}]}]}),answerPaper(1,{user_list:[{exam_list:[{exam_no:1,exam_size_list:'[{'}]}]}),
      answerPaper(1,{user_list:['x']}),answerPaper(1,{add_pat:undefined}),answerPaper(1,{paper_type:'incorrect'}),answerPaper(1,{exam_list:[]})];
    for(const bad of refused){
      expect(()=>printItemForPc(bad,{fromExamList:false})).toThrow('paper_print_item_incomplete');
      expect(await code(print(f,'refused.pdf',{item:bad}))).toEqual({code:'paper_print_item_incomplete',pcCleanup:undefined});
    }
    const clinic=await serviceFixture('answer-item-refused');
    expect(await clinic.service.printClinicList([...answerItemPrintList(1).slice(0,1),answerPaper(0)],PAPER)).toMatchObject({status:'unavailable',reasonCode:'paper_print_item_incomplete',pdfs:[]});
    expect(clinic.pc.calls).toEqual([]);
  });

  test('clinic_save_print_pdf_error_only_adds_a_pdf_member',async()=>{
    const h=await clinicHarness(async()=>{throw new PcExecutorError('pc_unreachable');});
    try{
      const out:any=await h.service.save(h.approve({printPdf:true}));
      expect(out).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'unavailable',reasonCode:'pc_unreachable',pdfs:[]}});
      expect(out.pdf.nextStep).toContain('academy_paper_print_pdf_get, source paper and each paperKey');
      expect(h.records().filter((r:any)=>r.kind==='attempt').at(-1)).toMatchObject({step:'reconciled',state:'persisted'});
    }finally{await h.cleanup();}
    const busy=await clinicHarness(async()=>({status:'unavailable',reasonCode:'pc_busy',pdfs:[]}));
    try{
      expect(await busy.service.save(busy.approve({printPdf:true}))).toMatchObject({status:'saved',pdf:{status:'unavailable',reasonCode:'pc_busy'}});
    }finally{await busy.cleanup();}
    // A save without a printer: the save stands and the PDF part says why.
    const dir=await mkdtemp(join(tmpdir(),'pc-paper-clinic-'));
    try{
      const lms=fixtureLms();
      const service=new ClinicPaperService(fixturePort(lms),join(dir,'ledger.jsonl'),{expectedWireHashes:pageHashes()});
      const review:any=await service.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
      expect(await service.save({reviewToken:review.reviewToken,userApproved:true,change:review.change,printPdf:true})).toMatchObject({status:'saved',pdf:{status:'unavailable',reasonCode:'pc_executor_not_configured'}});
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  test('clinic_save_unverified_or_refused_does_not_print',async()=>{
    // Pre-write readback failure refuses before any write (0 writes, no pdf).
    const hPre=await clinicHarness(async()=>{throw Error('must_not_print');});
    try{
      hPre.lms.state.scoreAnswer=()=>JSON.stringify({result:'FAIL'});
      const preRefused:any=await hPre.service.save(hPre.approve({printPdf:true}));
      expect(preRefused).toMatchObject({status:'refused',code:'clinic_response_unverified',academyWrites:0});
      expect('pdf' in preRefused).toBe(false);
      expect(hPre.seen).toEqual([]);
    }finally{await hPre.cleanup();}
    // Post-write readback failure (pre-write succeeds, post-write fails) leaves attempt unverified and never prints.
    const h=await clinicHarness(async()=>{throw Error('must_not_print');});
    try{
      const origScore=h.lms.state.scoreAnswer;
      let calls=0;
      h.lms.state.scoreAnswer=()=>{calls++;return calls===1?origScore():JSON.stringify({result:'FAIL'});};
      const out:any=await h.service.save(h.approve({printPdf:true}));
      expect(out).toMatchObject({status:'unverified',code:'clinic_readback_unverified'});
      expect('pdf' in out).toBe(false);
      expect(h.seen).toEqual([]);
      expect(await h.service.save({...h.approve({printPdf:true}),userApproved:false})).toMatchObject({status:'refused',code:'user_approval_required'});
      expect(await h.service.save(h.approve({printPdf:'yes'}))).toMatchObject({status:'refused'});
      expect(h.seen).toEqual([]);
    }finally{await h.cleanup();}
  });

  test('pc_paper_bootstrap_uses_overlapped_aca_in_and_stays_under_ssh_limit',()=>{
    const boot=pcPaperScripts.bootstrap();
    const script=pcPaperScripts.print(ROOT);
    expect(boot).toContain('public static class AcaIn');
    expect(boot).toContain('new FileStream(h,FileAccess.Read,4096,true)');
    expect(boot).toContain('[AcaIn]::ReadLine()');
    expect(boot).not.toContain('[Console]::In.ReadLine()');
    expect(script).toContain('[AcaIn]::ReadLine()');
    expect(script).not.toContain('[Console]::In.ReadLine()');
    const words=sshOptionArgv({connectTimeoutSeconds:10,identityFile:'/opt/data/id',knownHostsFile:'/opt/data/kh',noConfig:true,serverAliveIntervalSeconds:15,serverAliveCountMax:3});
    expect(assembledSshCommandLength('/usr/bin/ssh',words,TARGET,boot)).toBeLessThanOrEqual(MAX_SSH_COMMAND_CHARS);
  });

  test('pc_paper_executor_kills_manager_before_descendants_and_stops_spawned_child',async()=>{
    const script=pcPaperScripts.print(ROOT);
    const pStartIdx=script.indexOf('(Get-Process -Id $p.Id -ErrorAction Stop).StartTime');
    const stopParentIdx=script.indexOf('Stop-Process -Id $p.Id -Force');
    const waitParentIdx=script.indexOf('Wait-Process -Id $p.Id -Timeout 10');
    const childQueryIdx=script.indexOf("Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$p.Id)");
    const acaProcIdx=script.indexOf("$bp0=@(AcaProc);$br=if($bp0.Count -gt 0){'proc:'+$bp0[0].ProcessName}elseif(-not [IO.File]::Exists($i)");
    // 1) $pStart MUST be captured before stopping $p; $p MUST be stopped & waited for BEFORE enumerating ParentProcessId children; CreationDate >= $pStart and >= parent start MUST guard every kill; NEVER kill by name.
    expect(pStartIdx).toBeGreaterThan(-1);
    expect(stopParentIdx).toBeGreaterThan(pStartIdx);
    expect(waitParentIdx).toBeGreaterThan(stopParentIdx);
    expect(childQueryIdx).toBeGreaterThan(waitParentIdx);
    expect(acaProcIdx).toBeGreaterThan(childQueryIdx);
    expect(script).toContain('$_.CreationDate -ne $null');
    expect(script).toContain('$ct -ge $pStart -and $ct -ge $starts[$p.Id]');
    expect(script).toContain('$ct -ge $pStart -and $ct -ge $pCut');
    expect(script).toContain("Get-CimInstance Win32_Process -Filter ('ParentProcessId='+$pid0)");
    expect(script).not.toMatch(/Stop-Process -Name|taskkill/i);
    // Script emits structural __ACADEMY_BUSY_REASON__ words before pc-busy (lock, proc:<exe>, pdfinfo).
    expect(script).toContain('__ACADEMY_BUSY_REASON__:');

    // 2) Synthetic older orphan whose ParentProcessId equals the manager's PID MUST stay alive so AcaProc refuses pc_busy with pcDiagnostic.busyReason.
    const T0=1_700_000_000_000;
    const olderOrphanFix=await fixture({
      syntheticManagerTree:{
        managerPid:4001,
        managerStartMs:T0,
        processes:[{pid:5001,parentPid:4001,name:'ETestMaker',creationMs:T0-60_000}],
      },
    });
    const orphanErr=await print(olderOrphanFix).then(()=>null,e=>e as PcExecutorError);
    expect(orphanErr).toBeInstanceOf(PcExecutorError);
    expect({code:orphanErr!.message,pcCleanup:orphanErr!.pcCleanup,diag:orphanErr!.diagnostic})
      .toEqual({code:'pc_busy',pcCleanup:'uncertain',diag:{detailCode:'pc_busy',busyReason:'proc:ETestMaker'}});
    expect(pcDiagnosticOf(orphanErr)).toEqual({pcDiagnostic:{detailCode:'pc_busy',busyReason:'proc:ETestMaker'}});

    // 3) Older orphan grandchild under a recycled child PID (creationMs < child's creationMs) MUST also stay alive and refuse pc_busy.
    const olderGrandchildFix=await fixture({
      syntheticManagerTree:{
        managerPid:4001,
        managerStartMs:T0,
        processes:[
          {pid:4100,parentPid:4001,name:'StudyQPdfManager',creationMs:T0+100},
          {pid:5200,parentPid:4100,name:'PDFMerge',creationMs:T0+50},
        ],
      },
    });
    const grandchildErr=await print(olderGrandchildFix).then(()=>null,e=>e as PcExecutorError);
    expect({code:grandchildErr!.message,pcCleanup:grandchildErr!.pcCleanup,diag:grandchildErr!.diagnostic})
      .toEqual({code:'pc_busy',pcCleanup:'uncertain',diag:{detailCode:'pc_busy',busyReason:'proc:PDFMerge'}});

    // 4) Genuine child spawned AFTER $pStart IS stopped by PID so the print succeeds on the first try.
    const spawnedChildFix=await fixture({
      syntheticManagerTree:{
        managerPid:4001,
        managerStartMs:T0,
        processes:[{pid:4200,parentPid:4001,name:'ETestMaker',creationMs:T0+150}],
      },
    });
    const okRun=await print(spawnedChildFix);
    expect(okRun).toMatchObject({status:'rendered',pcCleanup:'done'});

    // 5) Structural busy reasons (lock, pdfinfo, proc:<exe>) flow into pcDiagnostic; untrusted/PII reasons are stripped.
    const lockBusyFix=await fixture({busy:true,busyReason:'lock'});
    const lockErr=await print(lockBusyFix).then(()=>null,e=>e as PcExecutorError);
    expect({code:lockErr!.message,pcCleanup:lockErr!.pcCleanup,diag:lockErr!.diagnostic})
      .toEqual({code:'pc_busy',pcCleanup:undefined,diag:{detailCode:'pc_busy',busyReason:'lock'}});

    const pdfInfoErr=await print(await fixture({pdfInfoMissingAfterManager:true})).then(()=>null,e=>e as PcExecutorError);
    expect({code:pdfInfoErr!.message,pcCleanup:pdfInfoErr!.pcCleanup,diag:pdfInfoErr!.diagnostic})
      .toEqual({code:'pc_busy',pcCleanup:'uncertain',diag:{detailCode:'pc_busy',busyReason:'pdfinfo'}});

    const untrustedBusyFix=await fixture({busy:true,busyReason:'proc:cmd.exe Invented Student'});
    const untrustedErr=await print(untrustedBusyFix).then(()=>null,e=>e as PcExecutorError);
    expect({code:untrustedErr!.message,diag:untrustedErr!.diagnostic}).toEqual({code:'pc_busy',diag:undefined});
    expect(sanitizePcBusyReason('proc:ETestMaker')).toBe('proc:ETestMaker');
    expect(sanitizePcBusyReason('proc:notepad')).toBeNull();
    expect(pcBusyDiagnostic('C:\\Users\\secret')).toBeUndefined();
  });

  test('pc_paper_clinic_multi_pdf_streams_commits_and_cleans_similar_and_answer',async()=>{
    const HARU_SIMILAR='%PDF-1.3\n%similar-clinic\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library 2.0.8) /Title (Similar) >>\nendobj\n%%EOF\n';
    const HARU_ANSWER='%PDF-1.3\n%answer-clinic\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library 2.0.8) /Title (Answer) >>\nendobj\n%%EOF\n';
    const twoPdfScenario:Scenario={
      made:[{name:'20261210200417001.pdf',content:HARU_SIMILAR},{name:'20261210200418002.pdf',content:HARU_ANSWER}],
      result:{result:'ok',pdf_list:[
        {pdf_type:'similar',pdf_file:'20261210200417001.pdf',pri_no:77001,page_cnt:2},
        {pdf_type:'answer',pdf_file:'20261210200418002.pdf',pri_no:77001,page_cnt:1},
      ]},
    };
    const clinicItem={...scoreItem(),pri_no:Number(STUDENT),paper_type:'similar',create_answer:1,answer_option:{add_answer:1,add_explain:0},exam_list:[{exam_no:1,lecture_key:5001,exam_size_list:'[{"exam_height":100}]'}]};

    // 1) Direct executor with allowMultiPdf: true streams both PDFs, commits both, cleans both on PC.
    const f1=await fixture(twoPdfScenario);
    const linked1:unknown[]=[];
    const out1=await f1.executor.print({
      item:clinicItem,fromExamList:false,principal:PRINCIPAL,outputPath:resolve(f1.out,'clinic.pdf'),allowMultiPdf:true,
      onPdfLinked:pdf=>linked1.push(pdf),
    });
    expect(out1.status).toBe('rendered');
    expect(out1.pcCleanup).toBe('done');
    expect(out1.pdfs).toEqual([
      {paperType:'similar',pageCount:2,outputPath:resolve(f1.out,'clinic.pdf'),sha256:sha(HARU_SIMILAR)},
      {paperType:'answer',pageCount:1,outputPath:resolve(f1.out,'clinic-2.pdf'),sha256:sha(HARU_ANSWER)},
    ]);
    expect(linked1).toEqual(out1.pdfs!);
    expect(await readFile(resolve(f1.out,'clinic.pdf'),'utf8')).toBe(HARU_SIMILAR);
    expect(await readFile(resolve(f1.out,'clinic-2.pdf'),'utf8')).toBe(HARU_ANSWER);
    // PC examset\ must retain only the native theme cache (both PDFs + info files deleted).
    expect(await readdir(resolve(f1.pc,'examset'))).toEqual(['theme']);
    expect(existsSync(resolve(f1.pc,'pdf.info'))).toBe(false);

    // 2) Full deferred clinic save + Stage 2 executePcRenderOperation + the reprint copy kept after the render.
    const dir=await mkdtemp(join(tmpdir(),'pc-paper-multi-stage2-'));
    const reprintRoot=join(dir,'clinic-write','reprint');
    await mkdir(reprintRoot,{recursive:true,mode:0o700});
    try{
      const f2=await fixture(twoPdfScenario);
      const lms=fixtureLms();
      lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:[clinicItem]});
      const backend:PaperPrintBackend={
        paperPrintPrincipal:async()=>PRINCIPAL,
        readPaperPrintSource:async()=>{throw Error('unused');},
        readResultPrintList:async()=>{throw Error('unused');},
      };
      const deferredPaper=new PaperPrintPdfService(backend,null,join(dir,'print-pdfs'),now,{deferredPcRender:true,reprintRoot});
      const clinicSvc=new ClinicPaperService(fixturePort(lms),join(dir,'ledger.jsonl'),{expectedWireHashes:pageHashes(),printer:deferredPaper,reprintRoot});
      const rev:any=await clinicSvc.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
      const saved:any=await clinicSvc.save({reviewToken:rev.reviewToken,userApproved:true,change:rev.change,printPdf:true});
      expect(saved).toMatchObject({status:'saved',reprintCached:true});
      expect(saved._pcRenderJob?.payload?.allowMultiPdf).toBe(true);
      const events:unknown[]=[];
      const stage2:any=await executePcRenderOperation(saved._pcRenderJob,{
        artifactsRoot:dir,lockDir:join(dir,'lock'),reportExecutor:null,paperExecutor:f2.executor,
        endpointIdentity:null,bundleSha256:'0'.repeat(64),now,
      },ev=>{events.push(ev);});
      expect(stage2.status).toBe('rendered');
      expect(stage2.pcCleanup).toBe('done');
      expect(stage2.pdfs.map((p:any)=>({paperType:p.paperType,pageCount:p.pageCount,sha256:p.sha256}))).toEqual([
        {paperType:'similar',pageCount:2,sha256:sha(HARU_SIMILAR)},
        {paperType:'answer',pageCount:1,sha256:sha(HARU_ANSWER)},
      ]);
      expect(events).toHaveLength(2);
      // The reprint copy is kept after the render (permanent cache, R16).
      expect(existsSync(join(reprintRoot,`${saved.attemptId}.json`))).toBe(true);

      // 3) Read-only reprint by attemptId (source: 'clinic_attempt') also accepts 2-PDF clinic result!
      saveClinicReprint(reprintRoot,{attemptId:'reprint-two-pdf-1',kind:'clinic',studentKey:STUDENT,scopeKey:'clinic:1',keyNo:TESTING,printList:[clinicItem]},now().getTime());
      const f3=await fixture(twoPdfScenario);
      const reprintSvc=new PaperPrintPdfService(backend,f3.executor,join(dir,'reprint-pdfs'),now,{reprintRoot});
      const reprinted:any=await reprintSvc.get({attemptId:'reprint-two-pdf-1',outputPath:'reprinted-clinic.pdf'});
      expect(reprinted).toMatchObject({status:'rendered',source:'clinic_attempt',attemptId:'reprint-two-pdf-1',academyWrites:0,pcCleanup:'done'});
      expect(reprinted.pdfs).toEqual([
        {paperType:'similar',pageCount:2,outputPath:resolve(dir,'reprint-pdfs','reprinted-clinic.pdf'),sha256:sha(HARU_SIMILAR)},
        {paperType:'answer',pageCount:1,outputPath:resolve(dir,'reprint-pdfs','reprinted-clinic-2.pdf'),sha256:sha(HARU_ANSWER)},
      ]);

      // 3b) R3a: a saved clinic paper by its source testing + student (source 'clinic_saved'), newest entry of that scope, same 1..8 PDF path.
      saveClinicReprint(reprintRoot,{attemptId:'saved-scope-old',kind:'clinic',studentKey:STUDENT,scopeKey:'clinic:'+TESTING,keyNo:TESTING,printList:[{...clinicItem,sub_title:'old'}]},now().getTime()-60_000);
      saveClinicReprint(reprintRoot,{attemptId:'saved-scope-new',kind:'clinic',studentKey:STUDENT,scopeKey:'clinic:'+TESTING,keyNo:TESTING,printList:[clinicItem]},now().getTime());
      saveClinicReprint(reprintRoot,{attemptId:'saved-scope-other-student',kind:'clinic',studentKey:'990001',scopeKey:'clinic:'+TESTING,keyNo:TESTING,printList:[clinicItem]},now().getTime()+1);
      expect(findClinicReprintByScope(reprintRoot,{testingNo:TESTING,studentKey:STUDENT}).attemptId).toBe('saved-scope-new');
      const f3b=await fixture(twoPdfScenario);
      const savedSvc=new PaperPrintPdfService(backend,f3b.executor,join(dir,'saved-pdfs'),now,{reprintRoot});
      const savedOut:any=await savedSvc.get({source:'clinic_saved',testingNo:TESTING,studentKey:STUDENT,outputPath:'saved-clinic.pdf'});
      expect(savedOut).toMatchObject({status:'rendered',source:'clinic_saved',testingNo:TESTING,studentKey:STUDENT,academyWrites:0,pcCleanup:'done'});
      expect(savedOut.pdfs.map((p:any)=>p.paperType)).toEqual(['similar','answer']);
      // No copy held (the LMS keeps none): a precise refusal, never a guess and never a write.
      const none:any=await savedSvc.get({source:'clinic_saved',testingNo:'2999999',studentKey:STUDENT});
      expect(none).toMatchObject({status:'unavailable',reasonCode:'clinic_paper_not_retained',pdfs:[]});
      expect(none.failure.nextAction).toContain('no paper key');
      expect(await new PaperPrintPdfService(backend,f3b.executor,join(dir,'saved-pdfs'),now,{reprintRoot:null}).get({source:'clinic_saved',testingNo:TESTING,studentKey:STUDENT}))
        .toMatchObject({status:'unavailable',reasonCode:'clinic_paper_not_retained'});
      expect(()=>paperPrintPdfGetSchema.parse({source:'clinic_saved',testingNo:TESTING})).toThrow();
      expect(()=>paperPrintPdfGetSchema.parse({source:'clinic_saved',testingNo:TESTING,studentKey:STUDENT,attemptId:'x1'})).toThrow();

      // 4) 2-item clinic list (similar + advance) where EACH item yields 2 PDFs -> 4 distinct non-colliding paths (-1, -1-2, -2, -2-2).
      const f4=await fixture(twoPdfScenario);
      const multiSvc=new PaperPrintPdfService(backend,f4.executor,join(dir,'multi-pdfs'),now);
      const multiRes:any=await multiSvc.printList([clinicItem,{...clinicItem,paper_type:'advance'}],{
        fromExamList:false,principal:PRINCIPAL,outputPath:'both.pdf',name:'print-clinic',keyNo:TESTING,allowMultiPdf:true,
      });
      expect(multiRes.status).toBe('rendered');
      expect(multiRes.pdfs.map((p:any)=>p.outputPath)).toEqual([
        resolve(dir,'multi-pdfs','both-1.pdf'),
        resolve(dir,'multi-pdfs','both-1-2.pdf'),
        resolve(dir,'multi-pdfs','both-2.pdf'),
        resolve(dir,'multi-pdfs','both-2-2.pdf'),
      ]);
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  test('pc_paper_clinic_multi_pdf_refuses_bad_second_pdf_and_non_clinic_keeps_one_pdf_contract',async()=>{
    const HARU_OK='%PDF-1.3\n%ok\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library 2.0.8) >>\nendobj\n%%EOF\n';
    const clinicItem={...scoreItem(),paper_type:'similar',create_answer:1};
    // 1) Non-clinic print (allowMultiPdf omitted / false) MUST still refuse 2-PDF result with pc_pdf_not_named!
    const fNonClinic=await fixture({
      made:[{name:'20261210200417001.pdf',content:HARU_OK},{name:'20261210200418002.pdf',content:HARU_OK}],
      result:{result:'ok',pdf_list:[
        {pdf_type:'similar',pdf_file:'20261210200417001.pdf',pri_no:0,page_cnt:2},
        {pdf_type:'answer',pdf_file:'20261210200418002.pdf',pri_no:0,page_cnt:1},
      ]},
    });
    const nonClinicErr=await fNonClinic.executor.print({
      item:clinicItem,fromExamList:false,principal:PRINCIPAL,outputPath:resolve(fNonClinic.out,'single.pdf'),
    }).then(()=>null,e=>e as PcExecutorError);
    expect(nonClinicErr).toBeInstanceOf(PcExecutorError);
    expect({code:nonClinicErr!.message,detail:nonClinicErr!.diagnostic?.detailCode,cleanup:nonClinicErr!.pcCleanup})
      .toEqual({code:'pc_output_invalid',detail:'pc_pdf_not_named',cleanup:'done'});
    expect(await readdir(resolve(fNonClinic.pc,'examset'))).toEqual(['theme']);

    // 2) Clinic multi-PDF where 2nd PDF has invalid page_cnt=0 refuses pc_page_count_invalid and cleans PC.
    const fBadPage=await fixture({
      made:[{name:'20261210200417001.pdf',content:HARU_OK},{name:'20261210200418002.pdf',content:HARU_OK}],
      result:{result:'ok',pdf_list:[
        {pdf_type:'similar',pdf_file:'20261210200417001.pdf',pri_no:0,page_cnt:2},
        {pdf_type:'answer',pdf_file:'20261210200418002.pdf',pri_no:0,page_cnt:0},
      ]},
    });
    const badPageErr=await fBadPage.executor.print({
      item:clinicItem,fromExamList:false,principal:PRINCIPAL,outputPath:resolve(fBadPage.out,'bad-page.pdf'),allowMultiPdf:true,
    }).then(()=>null,e=>e as PcExecutorError);
    expect({code:badPageErr!.message,detail:badPageErr!.diagnostic?.detailCode,cleanup:badPageErr!.pcCleanup})
      .toEqual({code:'pc_output_invalid',detail:'pc_page_count_invalid',cleanup:'done'});
    expect(await readdir(resolve(fBadPage.pc,'examset'))).toEqual(['theme']);

    // 3) Clinic multi-PDF where 2nd PDF has duplicate filename refuses pc_pdf_not_named.
    const fDup=await fixture({
      made:[{name:'20261210200417001.pdf',content:HARU_OK}],
      result:{result:'ok',pdf_list:[
        {pdf_type:'similar',pdf_file:'20261210200417001.pdf',pri_no:0,page_cnt:2},
        {pdf_type:'answer',pdf_file:'20261210200417001.pdf',pri_no:0,page_cnt:1},
      ]},
    });
    const dupErr=await fDup.executor.print({
      item:clinicItem,fromExamList:false,principal:PRINCIPAL,outputPath:resolve(fDup.out,'dup.pdf'),allowMultiPdf:true,
    }).then(()=>null,e=>e as PcExecutorError);
    expect({code:dupErr!.message,detail:dupErr!.diagnostic?.detailCode}).toEqual({code:'pc_output_invalid',detail:'pc_pdf_not_named'});

    // 4) Clinic multi-PDF where 2nd PDF fails Haru producer check preserves already-committed 1st PDF and cleans PC of both PDFs.
    const fBadProd=await fixture({
      made:[{name:'20261210200417001.pdf',content:HARU_OK},{name:'20261210200418002.pdf',content:'%PDF-1.3\n<< /Producer (Other) >>'}],
      result:{result:'ok',pdf_list:[
        {pdf_type:'similar',pdf_file:'20261210200417001.pdf',pri_no:0,page_cnt:2},
        {pdf_type:'answer',pdf_file:'20261210200418002.pdf',pri_no:0,page_cnt:1},
      ]},
    });
    const dir=await mkdtemp(join(tmpdir(),'pc-paper-bad-prod-'));
    try{
      const svc=new PaperPrintPdfService(null,fBadProd.executor,dir,now);
      const res:any=await svc.printList([clinicItem],{fromExamList:false,principal:PRINCIPAL,outputPath:'partial.pdf',name:'print-clinic',keyNo:TESTING,allowMultiPdf:true});
      expect(res).toMatchObject({status:'unavailable',reasonCode:'pc_output_invalid',pcCleanup:'done',pcDiagnostic:{detailCode:'pc_pdf_header_or_producer_invalid'}});
      expect(res.pdfs).toEqual([{paperType:'similar',pageCount:2,outputPath:resolve(dir,'partial.pdf'),sha256:sha(HARU_OK)}]);
      expect(existsSync(resolve(dir,'partial-2.pdf'))).toBe(false);
      expect(await readdir(resolve(fBadProd.pc,'examset'))).toEqual(['theme']);
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  test('clinic_save_caches_print_list_privately_and_reprints_by_attempt_id_without_lms_write',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'pc-paper-reprint-'));
    const reprintRoot=join(dir,'reprint');
    await mkdir(reprintRoot,{mode:0o700});
    try{
      const lms=fixtureLms();
      let nowMs=Date.parse('2040-01-16T09:00:00.000Z');
      // Clinic write returns print_list with NO paperKey (paperKeys: []), matching live LMS behavior.
      lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:answerItemPrintList(1)});
      const pc=await serviceFixture('reprint-print');
      const paperService=new PaperPrintPdfService(pc.service.backend,pc.service.executor,join(dir,'pdfs'),()=>new Date(nowMs),{reprintRoot});
      const failingPrinter={printClinicList:async()=>({status:'unavailable',reasonCode:'pc_executor_timeout',pdfs:[]})};
      const clinic=new ClinicPaperService(fixturePort(lms),join(dir,'ledger.jsonl'),{
        now:()=>nowMs,expectedWireHashes:pageHashes(),printer:failingPrinter,reprintRoot,
      });
      const rev:any=await clinic.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
      const saved:any=await clinic.save({reviewToken:rev.reviewToken,userApproved:true,change:rev.change,printPdf:true});
      expect(saved).toMatchObject({status:'saved',paperKeys:[],reprintCached:true,academyWrites:1,pdf:{status:'unavailable',reasonCode:'pc_executor_timeout'}});
      expect(saved.pdf.nextStep).toContain(`attemptId ${saved.attemptId}`);
      expect(saved.pdf.nextStep).toContain('0 LMS writes');
      // Cached file is 0600 inside 0700 reprintRoot, never in the ledger.
      const ledgerText=readFileSync(join(dir,'ledger.jsonl'),'utf8');
      expect(ledgerText).not.toContain('print_list');
      // Reprint read-only using attemptId (0 LMS write calls, 0 TestpageSelectExServlet calls!).
      const reprinted:any=await paperService.get({source:'clinic_attempt',attemptId:saved.attemptId});
      expect(reprinted).toMatchObject({status:'rendered',source:'clinic_attempt',attemptId:saved.attemptId,academyWrites:0,pcCleanup:'done'});
      expect(reprinted.pdfs).toHaveLength(2);
      // Mixing attemptId with paperNo or testingNo fails schema validation.
      expect(()=>paperPrintPdfGetSchema.parse({attemptId:saved.attemptId,paperNo:PAPER})).toThrow();
      expect(()=>paperPrintPdfGetSchema.parse({attemptId:saved.attemptId,testingNo:TESTING,studentKey:STUDENT})).toThrow();
      // Unknown attemptId refuses clinic_reprint_not_found.
      expect(await paperService.get({source:'clinic_attempt',attemptId:'nonexistent-attempt-1'})).toMatchObject({status:'unavailable',reasonCode:'clinic_reprint_not_found',pdfs:[]});
      // The copy is kept permanently: a year later it still reprints and stays on disk (no expiry, no pruning by age).
      nowMs+=366*24*60*60*1000;
      expect(await paperService.get({source:'clinic_attempt',attemptId:saved.attemptId})).toMatchObject({status:'rendered',academyWrites:0});
      expect(existsSync(join(reprintRoot,`${saved.attemptId}.json`))).toBe(true);
    }finally{await rm(dir,{recursive:true,force:true});}
  });

  test('clinic_reprint_cache_keeps_every_saved_print_list_permanently_and_reads_legacy_entries',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'pc-paper-reprint-keep-'));
    const reprintRoot=join(dir,'clinic-write','reprint');
    await mkdir(reprintRoot,{recursive:true,mode:0o700});
    try{
      let nowMs=Date.parse('2040-01-16T09:00:00.000Z');
      const lms=fixtureLms();
      lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:answerItemPrintList(1)});
      // 1) printPdf omitted or false: the print_list is still kept (reprintCached), 0600 in the 0700 root.
      const clinicNoPrint=new ClinicPaperService(fixturePort(lms),join(dir,'l1.jsonl'),{now:()=>nowMs,expectedWireHashes:pageHashes(),reprintRoot});
      const r1:any=await clinicNoPrint.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
      const s1:any=await clinicNoPrint.save({reviewToken:r1.reviewToken,userApproved:true,change:r1.change,printPdf:false});
      expect(s1).toMatchObject({status:'saved',reprintCached:true});
      expect('pdf' in s1).toBe(false);
      expect(await readdir(reprintRoot)).toEqual([`${s1.attemptId}.json`]);
      expect((statSync(join(reprintRoot,`${s1.attemptId}.json`)).mode&0o777)).toBe(0o600);
      expect(loadClinicReprint(reprintRoot,s1.attemptId)).not.toHaveProperty('expiresAt');

      // 2) printPdf: true with a direct render: kept too.
      const okPrinter={printClinicList:async()=>({status:'rendered',pdfs:[{paperType:'incorrect',pageCount:1,outputPath:'/tmp/a.pdf',sha256:'a'.repeat(64)}],pcCleanup:'done'})};
      const clinicDirectOk=new ClinicPaperService(fixturePort(lms),join(dir,'l2.jsonl'),{now:()=>nowMs,expectedWireHashes:pageHashes(),printer:okPrinter,reprintRoot});
      const r2:any=await clinicDirectOk.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
      const s2:any=await clinicDirectOk.save({reviewToken:r2.reviewToken,userApproved:true,change:r2.change,printPdf:true});
      expect(s2).toMatchObject({status:'saved',reprintCached:true,pdf:{status:'rendered'}});
      expect(existsSync(join(reprintRoot,`${s2.attemptId}.json`))).toBe(true);

      // 3) Deferred Stage 2: the copy stays after Stage 2 renders.
      const pc=await serviceFixture('reprint-stage2');
      const deferredPaper=new PaperPrintPdfService(pc.service.backend,null,join(dir,'print-pdfs'),()=>new Date(nowMs),{deferredPcRender:true,reprintRoot});
      const clinicDeferred=new ClinicPaperService(fixturePort(lms),join(dir,'l3.jsonl'),{now:()=>nowMs,expectedWireHashes:pageHashes(),printer:deferredPaper,reprintRoot});
      const r3:any=await clinicDeferred.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
      const s3:any=await clinicDeferred.save({reviewToken:r3.reviewToken,userApproved:true,change:r3.change,printPdf:true});
      expect(s3).toMatchObject({status:'saved',reprintCached:true});
      expect(s3._pcRenderJob?.payload?.reprintAttemptId).toBe(s3.attemptId);
      const stage2Res=await executePcRenderOperation(s3._pcRenderJob,{
        artifactsRoot:dir,lockDir:join(dir,'lock'),reportExecutor:null,paperExecutor:pc.service.executor,
        endpointIdentity:null,bundleSha256:'0'.repeat(64),now:()=>new Date(nowMs),
      });
      expect(stage2Res.status).toBe('rendered');
      expect(existsSync(join(reprintRoot,`${s3.attemptId}.json`))).toBe(true);

      // 4) Nothing is pruned by age: saving and loading long after keeps every file.
      nowMs+=400*24*60*60*1000;
      saveClinicReprint(reprintRoot,{attemptId:'later-attempt-1',kind:'clinic',studentKey:STUDENT,scopeKey:'clinic:1',keyNo:TESTING,printList:answerItemPrintList(1)},nowMs);
      expect(()=>loadClinicReprint(reprintRoot,'unrelated-attempt')).toThrow('clinic_reprint_not_found');
      expect((await readdir(reprintRoot)).sort()).toEqual([s1.attemptId,s2.attemptId,s3.attemptId,'later-attempt-1'].map(a=>a+'.json').sort());

      // 5) An entry written by 85b0d03 (expiresAt 24 h after savedAt, long past) stays readable, by attemptId and by scope.
      const legacy={schemaVersion:'academy.clinic-reprint/1',attemptId:'legacy-attempt-1',kind:'clinic',studentKey:STUDENT,scopeKey:'clinic:770077',keyNo:'770077',
        savedAt:'2039-01-01T00:00:00.000Z',expiresAt:'2039-01-02T00:00:00.000Z',printList:answerItemPrintList(1)};
      writeFileSync(join(reprintRoot,'legacy-attempt-1.json'),JSON.stringify(legacy)+'\n',{mode:0o600,flag:'wx'});
      expect(loadClinicReprint(reprintRoot,'legacy-attempt-1')).toMatchObject({attemptId:'legacy-attempt-1',expiresAt:'2039-01-02T00:00:00.000Z'});
      expect(findClinicReprintByScope(reprintRoot,{testingNo:'770077',studentKey:STUDENT}).attemptId).toBe('legacy-attempt-1');
      expect(existsSync(join(reprintRoot,'legacy-attempt-1.json'))).toBe(true);
      // The size bound stays: an entry over 8 MiB is refused.
      expect(()=>saveClinicReprint(reprintRoot,{attemptId:'too-big-1',kind:'clinic',studentKey:STUDENT,scopeKey:'clinic:2',keyNo:TESTING,printList:[{blob:'x'.repeat(8*1024*1024)}]},nowMs)).toThrow('clinic_reprint_unqualified');
    }finally{await rm(dir,{recursive:true,force:true});}
  });
});

// ---- the privacy check I6 of ./check (specs/academy-mcp/pc-paper-executor.md R18) ------------------------
const repo=resolve(import.meta.dir,'../../../../..');
const scan=(roots:string[],roster?:string)=>spawnSync('bash',[resolve(repo,'check')],{encoding:'utf8',
  env:{PATH:process.env.PATH??'/usr/bin:/bin',CHECK_I6_ROOTS:roots.join(':'),...(roster?{CHECK_STUDYQ_ROSTER:roster}:{})}});
describe('the privacy check I6',()=>{
  test('i6_check_passes_on_specs_and_the_server_sources',()=>{
    const out=scan(['specs','modules/academy-workbench/tools/academy-mcp/src','apps/academy/dc-gang-a/src']);
    expect({status:out.status,stdout:out.stdout.trim(),stderr:out.stderr}).toEqual({status:0,stdout:'i6: ok',stderr:''});
  });
  test('i6_check_fails_on_secret_values_without_printing_them',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'i6-'));
    try{
      const fixtures:Record<string,string>={'key.txt':'-----BEGIN '+'RSA PRIVATE '+'KEY-----\nabc\n','aws.txt':'id = '+'AKIA'+'ABCDEFGHIJKLMNOP\n','gh.txt':'t '+'ghp_'+'a'.repeat(36)+'\n',
        'sk.txt':'k '+'sk-'+'b'.repeat(24)+'\n','assign.json':'{"pass'+'word": "hunter2'+'hunter2"}\n','bearer.txt':'Authorization: '+'Bearer '+'c'.repeat(30)+'\n'};
      for(const [name,text] of Object.entries(fixtures)){
        const sub=join(dir,name.replace('.','_'));await mkdir(sub);await writeFile(join(sub,name),text);
        const out=scan([sub]);
        expect({name,status:out.status}).toEqual({name,status:5});
        expect(out.stderr).toContain(name);
        expect(out.stderr+out.stdout).not.toContain('hunter2');expect(out.stderr+out.stdout).not.toContain('ABCDEFGHIJKLMNOP');
      }
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  test('i6_check_skips_private_trees_and_roster_names_fail_without_being_printed',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'i6-'));
    try{
      await mkdir(join(dir,'clean','private'),{recursive:true});
      await writeFile(join(dir,'clean','a.md'),'a hash '+'d'.repeat(64)+'\n');
      await writeFile(join(dir,'clean','private','b.txt'),'password'+' = "'+'x'.repeat(12)+'"\n');
      expect(scan([join(dir,'clean')]).status).toBe(0);
      const name='Invented'+'Pupil'+'Name';
      await mkdir(join(dir,'fixture'));await writeFile(join(dir,'fixture','f.json'),'{"student": "'+name+'"}\n');
      await writeFile(join(dir,'roster.txt'),'\n'+name+'\n\n');
      const out=scan([join(dir,'fixture')],join(dir,'roster.txt'));
      expect(out.status).toBe(5);expect(out.stderr).toContain('f.json');expect(out.stderr+out.stdout).not.toContain(name);
      expect(scan([join(dir,'fixture')]).status).toBe(0);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
  test('i6_check_wiring',()=>{
    const text=readFileSync(resolve(repo,'check'),'utf8');
    expect(text).toContain('i6_scan specs modules/academy-workbench/tools/academy-mcp/src apps/academy/dc-gang-a/src');
    expect(text).not.toMatch(/studyq-linux|PYMUPDF/);
  });
});

// ---- U7b C: every pc_output_invalid names the check that failed, and the module that ran it ---------------------
describe('U7b C: pc_output_invalid carries a detail code, structural metadata and the locator of the paper executor',()=>{
  const named=(over:Record<string,unknown>={},resultWord='ok')=>({result:resultWord,pdf_list:[{pdf_type:'similar',pdf_file:'20261128000000001.pdf',pri_no:0,page_cnt:4,...over}]});
  const caught=async(promise:Promise<unknown>)=>{try{await promise;return null;}catch(error){return error as PcExecutorError;}};
  const cases:[string,Scenario,Record<string,string>,string,Record<string,unknown>][]=[
    ['result not ok',{result:named({},'fail')},{},'pc_result_not_ok',{resultStatus:'fail',pdfListCount:1,pdfTypes:['similar']}],
    ['no result file',{result:null},{},'pc_result_not_ok',{resultStatus:'absent',pdfListCount:null,pdfTypes:[]}],
    ['two pdf entries (exam and answer)',{result:{result:'ok',pdf_list:[named().pdf_list[0],named({pdf_type:'answer',pdf_file:'20261128000000002.pdf'}).pdf_list[0]]},
      made:[{name:'20261128000000001.pdf',content:HARU},{name:'20261128000000002.pdf',content:HARU}]},{},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:2,pdfTypes:['similar','answer']}],
    ['no pdf entry',{result:{result:'ok',pdf_list:[]}},{},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:0,pdfTypes:[]}],
    ['a name of another form',{result:named({pdf_file:'x.pdf'})},{},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:1,pdfTypes:['similar']}],
    ['a name listed before the run',{result:named({pdf_file:'20200101000000000.pdf'}),made:[]},{'examset/20200101000000000.pdf':HARU},'pc_pdf_not_named',{resultStatus:'ok',pdfListCount:1,pdfTypes:['similar']}],
    ['page count 0',{result:named({page_cnt:0})},{},'pc_page_count_invalid',{resultStatus:'ok',pdfListCount:1,pdfTypes:['similar']}],
    ['page count text',{result:named({page_cnt:'4'})},{},'pc_page_count_invalid',{resultStatus:'ok',pdfListCount:1,pdfTypes:['similar']}],
    ['another producer',{made:[{name:'20261128000000001.pdf',content:'%PDF-1.3\n<< /Producer (Other) >>'}]},{},'pc_pdf_header_or_producer_invalid',{resultStatus:'ok',pdfListCount:1,pdfTypes:['score']}],
    ['not a pdf',{made:[{name:'20261128000000001.pdf',content:'not a pdf'}]},{},'pc_pdf_header_or_producer_invalid',{resultStatus:'ok',pdfListCount:1,pdfTypes:['score']}],
  ];
  test('u7b_c_each_failing_check_names_its_detail_code_and_only_structural_metadata',async()=>{
    for(const [label,scenario,pcFiles,detailCode,meta] of cases){
      const f=await fixture(scenario,pcFiles);
      const error=await caught(print(f));
      expect({label,message:error?.message}).toEqual({label,message:'pc_output_invalid'});
      expect({label,diagnostic:error!.diagnostic as unknown}).toEqual({label,diagnostic:{detailCode,...meta} as unknown});
      expect({label,locator:error!.evidenceLocator}).toEqual({label,locator:'src/pc-paper-executor.ts:render'});
      // The answer of a tool: the failure of the read-failure catalog names the paper executor, not the report executor.
      const answer:any={...readFailureResult(error,'paper_print_unqualified_no_automatic_retry'),...pcDiagnosticOf(error)};
      expect({label,reasonCode:answer.reasonCode,locator:answer.failure.evidenceLocator,category:answer.failure.category}).toEqual({label,reasonCode:'pc_output_invalid',locator:'src/pc-paper-executor.ts:render',category:'contract_drift'});
      expect(answer.pcDiagnostic).toEqual(error!.diagnostic);
    }
  });
  test('u7b_c_the_size_check_has_its_own_detail_code_and_a_diagnostic_never_holds_a_name_or_a_value',()=>{
    const drift=pcOutputDiagnostic('pc_pdf_size_exceeded',{result:'ok',pdf_list:[{pdf_type:'test',pdf_file:'20261128000000001.pdf',pri_no:770011,page_cnt:4},'x',null,{pdf_type:'Invented Student 가'}]});
    expect(drift).toEqual({detailCode:'pc_pdf_size_exceeded',resultStatus:'ok',pdfListCount:4,pdfTypes:['test','non_object','non_object','string']});
    const text=JSON.stringify(pcOutputDiagnostic('pc_result_not_ok',{result:'Invented Student 가 with spaces and a very long word '.repeat(4),pdf_list:[]}));
    expect(text).not.toContain('Invented');expect(JSON.parse(text).resultStatus).toBe('string');
    expect(JSON.stringify(drift)).not.toMatch(/2026112800|770011/);
  });
  test('u7b_c_a_failed_clinic_print_names_the_check_the_locator_and_the_member_names_of_the_save',async()=>{
    const h=await clinicHarness(async()=>{throw new PcExecutorError('pc_output_invalid','done',pcOutputDiagnostic('pc_pdf_not_named',{result:'ok',pdf_list:[]}),'src/pc-paper-executor.ts:render');});
    try{
      h.lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:[{examset_key:99,pri_no:Number(STUDENT),exam_list:[{exam_no:1}]}]});
      const out:any=await h.service.save(h.approve({printPdf:true}));
      expect(out).toMatchObject({status:'saved',paperKeys:[],printListKeys:['exam_list','examset_key','pri_no'],
        pdf:{status:'unavailable',reasonCode:'pc_output_invalid',pdfs:[],pcDiagnostic:{detailCode:'pc_pdf_not_named',resultStatus:'ok',pdfListCount:0,pdfTypes:[]},
          failure:{category:'contract_drift',evidenceLocator:'src/pc-paper-executor.ts:render'}}});
      expect(JSON.stringify(out)).not.toContain('99,');
    }finally{await h.cleanup();}
  });
  test('u7b_c_the_service_answer_keeps_the_diagnostic_of_the_failing_item',async()=>{
    const error=new PcExecutorError('pc_output_invalid','done',pcOutputDiagnostic('pc_page_count_invalid',{result:'ok',pdf_list:[{pdf_type:'similar'}]}),'src/pc-paper-executor.ts:render');
    const f=await serviceFixture('diag',{},{1:error});
    const out:any=await f.service.printClinicList([scoreItem()],PAPER);
    expect(out).toMatchObject({status:'unavailable',reasonCode:'pc_output_invalid',pcCleanup:'done',pcDiagnostic:{detailCode:'pc_page_count_invalid',pdfTypes:['similar']},failure:{evidenceLocator:'src/pc-paper-executor.ts:render'}});
  });
});
