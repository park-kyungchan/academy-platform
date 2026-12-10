import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmod,mkdir,mkdtemp,readFile,readdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {InMemoryTransport,McpServer} from '@modelcontextprotocol/server';
import {z} from 'zod';
import {executePcRenderOperation,parsePcRenderArgs,readPcRenderStdin,PC_RENDER_MAX_STDIN_BYTES} from '../src/pc-render-server.ts';
import {OfficialReportPdfService,officialReportTarget,outputPathSyntaxValid,qualifiedOutputRoot,type CourseBookReportBackend} from '../src/official-report-pdf.ts';
import {PaperPrintPdfService,type PaperPrintBackend} from '../src/paper-print-pdf.ts';
import {ClinicPaperService,clinicPdfNextStep} from '../src/clinic-write-tools.ts';
import {PUBLIC_PROJECTION_MAX_BYTES,publicProjectionBytes,toolResult,withToolMeta} from '../src/tool-result.ts';
import {installToolAudit} from '../src/tool-audit.ts';
import type {PcExecutor} from '../src/pc-executor.ts';
import type {PcPaperExecutor} from '../src/pc-paper-executor.ts';
import {verifyCourseBookReport} from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport.ts';
import {STUDENT,TESTING,PAPER,fixtureLms,fixturePort,incorrectPaper,pageHashes} from './gated-write-fixture-lms.ts';

const MODULE=resolve(import.meta.dir,'..');
const HARU='%PDF-1.3\n%invented\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library 2.0.8) /Title (Invented) >>\nendobj\n%%EOF\n';
const PRINCIPAL={schoolKey:'88001',teacherKey:'90001'};
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const now=()=>new Date('2040-01-16T09:00:00.123Z');

const scoreItem=(over:Record<string,unknown>={})=>({
  print_type:'each',paper_type:'score',pri_no:770011,student_name:'Invented Student',examset_title:'Invented 가 title',
  add_answer:1,add_code:0,add_difficulty:1,add_explain:0,add_pat:1,exam_dispose_type:'d2',exam_spacer:5,
  exam_list:[{lecture_key:5001,sel_type:'obj',exam_size_list:'[]'}],
  ...over,
});

let base:string,seq=0;
beforeAll(async()=>{base=await realpath(await mkdtemp(resolve(tmpdir(),'pc-decouple-')));});
afterAll(async()=>{await rm(base,{recursive:true,force:true});});

const mkDir=async(name:string)=>{
  const d=resolve(base,name+'-'+(++seq));
  await mkdir(d,{recursive:true,mode:0o700});
  return d;
};

describe('pc-render-server operations, limits, and lockDir independence',()=>{
  test('identity_output_checks_read_only_absent_root_subdir_file_parent_symlink_and_paper_vs_report',async()=>{
    const dir=await mkDir('id-checks');
    const artifacts=resolve(dir,'arts');
    const lockDir=resolve(dir,'locks');
    const ctx={artifactsRoot:artifacts,lockDir,reportExecutor:{} as PcExecutor,paperExecutor:{} as PcPaperExecutor,endpointIdentity:{status:'qualified'},bundleSha256:'a'.repeat(64),now};

    // Absent root: bare filename ok, subdir refused, 0 directories created!
    expect(await executePcRenderOperation({operation:'identity',outputPath:'r.pdf',outputKind:'report'},ctx)).toMatchObject({operation:'identity',reportReady:true,paperReady:true,outputCheck:{ok:true}});
    expect(await executePcRenderOperation({operation:'identity',outputPath:'sub/r.pdf',outputKind:'report'},ctx)).toMatchObject({outputCheck:{ok:false,reasonCode:'output_path_invalid'}});
    expect(existsSync(artifacts)).toBe(false);

    // Existing root: report checks output_exists, paper omits unsuffixed output_exists, file-parent -> output_path_invalid.
    await mkdir(resolve(artifacts,'official-reports'),{recursive:true,mode:0o700});
    await mkdir(resolve(artifacts,'print-pdfs'),{recursive:true,mode:0o700});
    await writeFile(resolve(artifacts,'official-reports','taken.pdf'),'x');
    await writeFile(resolve(artifacts,'print-pdfs','name.pdf'),'x');
    await writeFile(resolve(artifacts,'print-pdfs','fileparent'),'x');

    expect(await executePcRenderOperation({operation:'identity',outputPath:'taken.pdf',outputKind:'report'},ctx)).toMatchObject({outputCheck:{ok:false,reasonCode:'output_exists'}});
    expect(await executePcRenderOperation({operation:'identity',outputPath:'name.pdf',outputKind:'paper'},ctx)).toMatchObject({outputCheck:{ok:true}});
    expect(await executePcRenderOperation({operation:'identity',outputPath:'fileparent/a.pdf',outputKind:'paper'},ctx)).toMatchObject({outputCheck:{ok:false,reasonCode:'output_path_invalid'}});

    // Symlink root -> output_root_unqualified, target untouched.
    const realTarget=resolve(dir,'sym-target');await mkdir(realTarget,{mode:0o700});
    const symArts=resolve(dir,'sym-arts');await mkdir(symArts,{mode:0o700});
    await symlink(realTarget,resolve(symArts,'official-reports'));
    expect(await executePcRenderOperation({operation:'identity',outputPath:'a.pdf',outputKind:'report'},{...ctx,artifactsRoot:symArts})).toMatchObject({outputCheck:{ok:false,reasonCode:'output_root_unqualified'}});
    expect(await readdir(realTarget)).toEqual([]);
  });

  test('render_report_and_render_paper_emit_pdf_complete_and_lock_dir_is_independent',async()=>{
    const dir=await mkDir('render-ops');
    const artifacts=resolve(dir,'arts'),lockDir=resolve(dir,'custom-locks');
    const parsed=parsePcRenderArgs(['--artifacts-root',artifacts]);
    expect(parsed.artifactsRoot).toBe(artifacts);
    expect(parsed.lockDir).not.toBe(join(artifacts,'official-reports'));
    const explicit=parsePcRenderArgs(['--artifacts-root',artifacts,'--lock-dir',lockDir]);
    expect(explicit.lockDir).toBe(lockDir);

    const reportExec:PcExecutor={
      lockDir,
      async render(input){return this.renderUnlocked!(input);},
      async renderUnlocked(input){
        await writeFile(input.outputPath,HARU,{flag:'wx'});
        return {status:'rendered',pages:3,sha256:sha(HARU),outputPath:input.outputPath,pcCleanup:'done',escapedCharacters:0};
      },
    };
    const paperExec:PcPaperExecutor={
      lockDir,
      async print(input){return this.printUnlocked!(input);},
      async printUnlocked(input){
        await writeFile(input.outputPath,HARU,{flag:'wx'});
        return {status:'rendered',paperType:'score',pageCount:2,sha256:sha(HARU),outputPath:input.outputPath,pcCleanup:'done'};
      },
    };
    const ctx={artifactsRoot:artifacts,lockDir,reportExecutor:reportExec,paperExecutor:paperExec,endpointIdentity:null,bundleSha256:'b'.repeat(64),now};

    const repOut=await executePcRenderOperation({
      operation:'render_report',
      payload:{reportType:'course_book',keys:{},blockData:{block1:[]},outputName:'course_book',keyNo:'430019'},
    },ctx);
    expect(repOut).toMatchObject({status:'rendered',pages:3,pcCleanup:'done'});

    const events:unknown[]=[];
    const paperOut=await executePcRenderOperation({
      operation:'render_paper',
      payload:{items:[scoreItem(),scoreItem({paper_type:'incorrect'})],fromExamList:false,principal:PRINCIPAL,outputPath:'batch.pdf',name:'print-score',keyNo:'901'},
    },ctx,ev=>{events.push(ev);});
    expect(paperOut).toMatchObject({status:'rendered',pcCleanup:'done'});
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({event:'pdf_complete',pdf:{outputPath:resolve(artifacts,'print-pdfs','batch-1.pdf')}});
    expect(events[1]).toMatchObject({event:'pdf_complete',pdf:{outputPath:resolve(artifacts,'print-pdfs','batch-2.pdf')}});
    expect(existsSync(resolve(lockDir,'pc-executor.flock'))).toBe(true);
    expect(existsSync(resolve(artifacts,'pc-jobs'))).toBe(false);
  });

  test('async_stdin_accepts_up_to_32_mib_and_fails_closed_over_32_mib',async()=>{
    async function* chunks(total:number){
      const chunk=Buffer.alloc(1024*1024,0x61);
      let left=total;
      while(left>0){const n=Math.min(left,chunk.length);yield chunk.subarray(0,n);left-=n;}
    }
    const ok=await readPcRenderStdin(chunks(1024*1024),PC_RENDER_MAX_STDIN_BYTES);
    expect(ok.length).toBe(1024*1024);
    await expect(readPcRenderStdin(chunks(PC_RENDER_MAX_STDIN_BYTES+1),PC_RENDER_MAX_STDIN_BYTES)).rejects.toThrow('pc_render_stdin_too_large');
  });
});

describe('Stage 1 decoupling, 4/8 MiB caps, compaction, and _pcRenderJob isolation',()=>{
  test('qualifiedOutputRoot_symlink_untouched_and_officialReportTarget_file_parent_invalid',async()=>{
    const dir=await mkDir('paths');
    const target=resolve(dir,'target');await mkdir(target,{mode:0o700});
    const link=resolve(dir,'link');await symlink(target,link);
    await expect(qualifiedOutputRoot(resolve(link,'nested'))).rejects.toThrow('output_root_unqualified');
    expect(await readdir(target)).toEqual([]);

    const root=await qualifiedOutputRoot(resolve(dir,'root'));
    await writeFile(resolve(root,'notadir'),'x');
    await expect(officialReportTarget(root,'notadir/x.pdf','course_book','1',now())).rejects.toThrow('output_path_invalid');
  });

  test('300_kib_boundLabel_and_title_compact_within_507904_and_preserve_tool_audit_meta',async()=>{
    const bigLabel='가'.repeat(100_000);
    const bigTitle='책'.repeat(100_000);
    const raw={block1:[{'1':bigTitle,'2':'2040-01-01','3':'2040-03-01','4':'Invented Student'}],block2:[{'1':1,'3':80,'4':70,'5':'c'}],block5:[],bunit_list:[],block9:[],block10:[],block11:[],block12:[]};
    const report=verifyCourseBookReport(raw,{studentName:'Invented Student',studentKey:'770011',courseKey:'560013',bookNo:'430019'});
    const backend:CourseBookReportBackend={
      async readCourseBookReportByName(){
        return {kind:'report',student:{studentId:'770011',displayName:'Invented Student'},courseKey:'560013',bookNo:'430019',
          bookSelection:{requested:bigLabel,boundLabel:bigLabel,matchedBy:'exact'} as any,report};
      },
    };
    const svc=new OfficialReportPdfService(backend,null,'/nonexistent',now,{deferredPcRender:true});
    const ans=await svc.get({reportType:'course_book',studentName:'Invented Student',renderPdf:true}) as any;
    expect(ans.status).toBe('pending_pc_render');
    expect(ans._pcRenderJob.operation).toBe('render_report');
    expect(publicProjectionBytes(ans)).toBeLessThanOrEqual(PUBLIC_PROJECTION_MAX_BYTES);
    // _pcRenderJob is omitted from content[0].text and excluded from 512 KB withToolMeta cap!
    const tr=toolResult(ans);
    expect(tr.content[0]!.text).not.toContain('_pcRenderJob');
    expect(tr.structuredContent._pcRenderJob).toBeDefined();
    const audited=withToolMeta(tr,{'academy/audit':{occurrence:'occ-1',status:'pending_pc_render'}});
    expect((audited as any)._meta?.['academy/audit']?.occurrence).toBe('occ-1');

    // Verify tool-audit accepts pending_pc_render and preserves _meta['academy/audit'] even when _pcRenderJob > 512 KB.
    const server=new McpServer({name:'audit-test',version:'1.0.0'});
    installToolAudit(server,{endpoint:'dailyrecord'});
    server.registerTool('academy_book_report_get',{inputSchema:z.object({}).strict(),annotations:{readOnlyHint:false}},async()=>toolResult({...ans,_pcRenderJob:{operation:'render_report',payload:{pad:'x'.repeat(700_000)}}}));
    const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
    const auditClient=new Client({name:'audit-client',version:'1.0.0'});
    await server.connect(serverTransport);
    await auditClient.connect(clientTransport);
    try{
      const out:any=await auditClient.callTool({name:'academy_book_report_get',arguments:{}});
      expect(out._meta?.['academy/audit']?.status).toBe('pending_pc_render');
      expect(out._meta?.['academy/audit']?.occurrence).toMatch(/^[0-9a-f-]{36}$/);
      expect(out.content[0].text).not.toContain('_pcRenderJob');
    }finally{await auditClient.close();await server.close();}
  });

  test('over_4_mib_cp949_and_over_8_mib_envelope_refuse_pc_input_unencodable_and_clinic_stays_saved',async()=>{
    // Report > 4 MiB CP949
    const hugeRaw={block1:[{'1':'Book','2':'2040-01-01','3':'2040-03-01','4':'Invented Student'}],block2:[{'1':1,'3':80,'4':70,'5':'c'}],block5:[],bunit_list:[],block9:[],block10:[],block11:[],block12:[],huge:'a'.repeat(4*1024*1024+100)};
    const hugeReport=verifyCourseBookReport(hugeRaw,{studentName:'Invented Student',studentKey:'770011',courseKey:'560013',bookNo:'430019'});
    const repSvc=new OfficialReportPdfService({async readCourseBookReportByName(){return {kind:'report',student:{studentId:'770011',displayName:'Invented Student'},courseKey:'560013',bookNo:'430019',report:hugeReport};}},null,'/nonexistent',now,{deferredPcRender:true});
    const repFail=await repSvc.get({reportType:'course_book',studentName:'Invented Student',renderPdf:true}) as any;
    expect(repFail).toMatchObject({status:'unavailable',reasonCode:'pc_input_unencodable',failure:{code:'pc_input_unencodable'}});

    // Paper > 8 MiB envelope (3 items * 3 MiB each = 9 MiB > 8 MiB, each item < 4 MiB CP949)
    const threeMbItem=scoreItem({examset_title:'x'.repeat(3*1024*1024)});
    const paperBackend:PaperPrintBackend={
      async paperPrintPrincipal(){return PRINCIPAL;},
      async readPaperPrintSource(){throw Error('unused');},
      async readResultPrintList(){return [threeMbItem,threeMbItem,threeMbItem];},
    };
    const paperSvc=new PaperPrintPdfService(paperBackend,null,'/nonexistent',now,{deferredPcRender:true});
    const paperFail=await paperSvc.get({source:'result',testingNo:TESTING,studentKey:STUDENT}) as any;
    expect(paperFail).toMatchObject({status:'unavailable',reasonCode:'pc_input_unencodable',pdfs:[]});

    // Clinic save with > 8 MiB print_list stays saved + academyWrites: 1 with pdf.reasonCode === pc_input_unencodable.
    const dir=await mkDir('clinic-cap');
    const lms=fixtureLms();
    lms.state.writeAnswer=()=>JSON.stringify({result:'OK',print_list:[
      {...incorrectPaper(0),p_no:Number(PAPER),examset_title:'x'.repeat(3*1024*1024)},
      {...incorrectPaper(1),p_no:Number(PAPER)+1,examset_title:'y'.repeat(3*1024*1024)},
      {...incorrectPaper(2),p_no:Number(PAPER)+2,examset_title:'z'.repeat(3*1024*1024)},
    ]});
    const clinic=new ClinicPaperService(fixturePort(lms),resolve(dir,'ledger.jsonl'),{expectedWireHashes:pageHashes(),printer:paperSvc});
    const rev:any=await clinic.review({kind:'clinic',studentKey:STUDENT,testingNo:TESTING,clinicMode:'multiply',createSimilar:true});
    const saved:any=await clinic.save({reviewToken:rev.reviewToken,userApproved:true,change:rev.change,printPdf:true});
    expect(saved).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'unavailable',reasonCode:'pc_input_unencodable',pdfs:[]}});
    expect(saved.pdf.nextStep).toContain('academy_paper_print_pdf_get, source paper and each paperKey');
    expect(saved.pdf.nextStep).toContain('paperNo');
    expect(clinicPdfNextStep(['123'])).toContain('paperNo');
    expect(clinicPdfNextStep([])).toContain('cannot be repeated');
  });
});

describe('install/pc-render-endpoint.py security & uid handling',()=>{
  test('pc_render_endpoint_py_enforces_o_nonblock_fstat_o_nofollow_sha256_and_euid',async()=>{
    const pyScript=resolve(MODULE,'install/pc-render-endpoint.py');
    const dir=await mkDir('py-launcher');
    const bundle=resolve(dir,'pc-render-server.mjs');
    await writeFile(bundle,'console.log("ok");\n');
    const bundleSha=sha(await readFile(bundle));
    const manifest=resolve(dir,'manifest.json');
    await writeFile(manifest,'{"ok":true}\n');
    const manifestSha=sha(await readFile(manifest));
    const sym=resolve(dir,'sym.mjs');
    await symlink(bundle,sym);
    const fifo=resolve(dir,'fifo');
    spawnSync('mkfifo',[fifo]);

    const runPy=(code:string)=>spawnSync('python3',['-c',code],{encoding:'utf8'});
    const load=`import importlib.util, json; spec=importlib.util.spec_from_file_location('p', ${JSON.stringify(pyScript)}); mod=importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)\n`;

    // euid 0 -> setpriv 10000:10000 --clear-groups bun (legacy /1 and v2 --runtime-identity)
    const ok0=runPy(load+`exe,cmd,env=mod.launch_plan(json.dumps({'argv':['--no-env-file',${JSON.stringify(bundle)},'--runtime-identity',${JSON.stringify(manifest)},${JSON.stringify(manifestSha)}],'pins':{${JSON.stringify(bundle)}:${JSON.stringify(bundleSha)},${JSON.stringify(manifest)}:${JSON.stringify(manifestSha)}}}),0); print(json.dumps({'exe':exe,'cmd':cmd,'env':env}))`);
    expect(ok0.status).toBe(0);
    const p0=JSON.parse(ok0.stdout);
    expect(p0.exe).toBe('/usr/bin/setpriv');
    expect(p0.cmd.slice(0,5)).toEqual(['/usr/bin/setpriv','--reuid=10000','--regid=10000','--clear-groups','/usr/local/bin/bun']);
    expect(p0.env).toEqual({HOME:'/opt/data/profiles/dc-gang-a-dev',HERMES_HOME:'/opt/data/profiles/dc-gang-a-dev',PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8'});

    // euid 10000 -> bun direct
    const ok10000=runPy(load+`exe,cmd,_=mod.launch_plan(json.dumps({'argv':['--no-env-file',${JSON.stringify(bundle)}],'pins':{${JSON.stringify(bundle)}:${JSON.stringify(bundleSha)}}}),10000); print(json.dumps({'exe':exe,'cmd':cmd}))`);
    expect(ok10000.status).toBe(0);
    expect(JSON.parse(ok10000.stdout).exe).toBe('/usr/local/bin/bun');

    // Other euid -> refused
    const badUid=runPy(load+`mod.launch_plan(json.dumps({'argv':['--no-env-file',${JSON.stringify(bundle)}],'pins':{${JSON.stringify(bundle)}:${JSON.stringify(bundleSha)}}}),1000)`);
    expect(badUid.status).toBe(1);
    expect(badUid.stderr).toContain('pc_render_uid_refused');

    // Symlink (O_NOFOLLOW) -> refused
    const badSym=runPy(load+`mod.verify_pin(${JSON.stringify(sym)},${JSON.stringify(bundleSha)})`);
    expect(badSym.status).toBe(1);

    // FIFO (O_NONBLOCK + S_ISREG) -> refused immediately without hanging!
    const badFifo=runPy(load+`mod.verify_pin(${JSON.stringify(fifo)},${JSON.stringify(bundleSha)})`);
    expect(badFifo.status).toBe(1);
    expect(badFifo.stderr).toContain('pc_render_pin_not_regular');

    // SHA-256 mismatch -> refused
    const badSha=runPy(load+`mod.verify_pin(${JSON.stringify(bundle)},${JSON.stringify('0'.repeat(64))})`);
    expect(badSha.status).toBe(1);
    expect(badSha.stderr).toContain('pc_render_pin_hash_mismatch');
  });
});

describe('neutral-server 2-stage orchestration, 0 s LMS flock, clinic isolation & teardown',()=>{
  const makeStage1Fixture=(stateDir:string)=>String.raw`
import {McpServer} from ${JSON.stringify(fileURLToPath(import.meta.resolve('@modelcontextprotocol/server')))};
import {StdioServerTransport} from ${JSON.stringify(fileURLToPath(import.meta.resolve('@modelcontextprotocol/server/stdio')))};
import {appendFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {z} from ${JSON.stringify(fileURLToPath(import.meta.resolve('zod')))};
import {toolResult} from ${JSON.stringify(resolve(MODULE,'src/tool-result.ts'))};
import {installToolAudit} from ${JSON.stringify(resolve(MODULE,'src/tool-audit.ts'))};

const stateDir=${JSON.stringify(stateDir)};
const cfg=()=>existsSync(stateDir+'/cfg.json')?JSON.parse(readFileSync(stateDir+'/cfg.json','utf8')):{};
const log=(line:string)=>appendFileSync(stateDir+'/events.log',line+'\n');
const server=new McpServer({name:'stage1-fake',version:'1.0.0'});
const origSet=server.server.setRequestHandler.bind(server.server);
server.server.setRequestHandler=((method:string,handler:any)=>{
  if(method!=='tools/call')return (origSet as any)(method,handler);
  return (origSet as any)(method,async(request:any,ctx:any)=>{
    if(request.params?.name==='academy_book_report_get'&&cfg().stage1IsError){
      log('stage1:academy_book_report_get');
      return {isError:true,content:[{type:'text',text:'upstream_failure_reconcile_dispatch'}],structuredContent:{status:'pending_pc_render',_pcRenderJob:{operation:'render_report',payload:{shouldNotRun:true}}}};
    }
    return handler(request,ctx);
  });
}) as typeof server.server.setRequestHandler;
installToolAudit(server,{endpoint:'dailyrecord'});

server.registerTool('academy_student_get',{inputSchema:z.object({studentName:z.string().optional()}).strict(),annotations:{readOnlyHint:true}},async()=>{
  log('stage1:academy_student_get');
  // Deliberately inject _pcRenderJob on an unrelated read tool: bridge MUST strip it & never spawn pc_render!
  return toolResult({status:'observed',students:[],_pcRenderJob:{operation:'render_report',payload:{injected:true}}});
});

server.registerTool('academy_book_report_get',{inputSchema:z.object({studentName:z.string().optional(),renderPdf:z.boolean().optional(),outputPath:z.string().optional()}).strict(),annotations:{readOnlyHint:false}},async(input:any)=>{
  log('stage1:academy_book_report_get');
  const c=cfg();
  if(c.stage1DelayMs)await new Promise(r=>setTimeout(r,c.stage1DelayMs));
  if(c.stage1IsError){
    return {isError:true,content:[{type:'text',text:'boom'}],structuredContent:{status:'pending_pc_render',_pcRenderJob:{operation:'render_report',payload:{shouldNotRun:true}}}};
  }
  if(c.mismatchOp){
    return toolResult({status:'pending_pc_render',_pcRenderJob:{operation:'render_paper',payload:{wrongOp:true}}});
  }
  if(!input.renderPdf&&!input.outputPath){
    return toolResult({status:'observed',decoded:{ok:true},_pcRenderJob:{operation:'render_report',payload:{shouldNotRun:true}}});
  }
  return toolResult({status:'pending_pc_render',reportType:'course_book',courseKey:'560013',bookNo:'430019',academyWrites:0,
    _pcRenderJob:{operation:'render_report',payload:{reportType:'course_book',keys:{},blockData:{block1:[]},...(input.outputPath?{outputPath:input.outputPath}:{}),outputName:'course_book',keyNo:'430019'}}});
});

server.registerTool('academy_paper_print_pdf_get',{inputSchema:z.object({paperNo:z.string().optional(),testingNo:z.string().optional(),studentKey:z.string().optional(),outputPath:z.string().optional()}).strict(),annotations:{readOnlyHint:false}},async(input:any)=>{
  log('stage1:academy_paper_print_pdf_get');
  const count=Number(cfg().paperItemCount??2);
  const items=Array.from({length:count},(_,idx)=>({paper_type:idx===0?'score':'incorrect'}));
  return toolResult({status:'pending_pc_render',source:input.testingNo?'result':'paper',academyWrites:0,
    _pcRenderJob:{operation:'render_paper',payload:{items,fromExamList:false,principal:{schoolKey:'88001',teacherKey:'90001'},...(input.outputPath?{outputPath:input.outputPath}:{}),name:'print-score',keyNo:'901'}}});
});

server.registerTool('academy_clinic_paper_save',{inputSchema:z.object({reviewToken:z.string(),userApproved:z.boolean(),change:z.record(z.string(),z.unknown()),printPdf:z.boolean().optional()}).strict(),annotations:{readOnlyHint:false}},async(input:any)=>{
  log('stage1:academy_clinic_paper_save');
  const c=cfg();
  if(c.swapDuringStage1){
    const p=stateDir+'/base/release.json';
    const rel=JSON.parse(readFileSync(p,'utf8'));
    rel.generation='swapped-gen-1';
    writeFileSync(p,JSON.stringify(rel),{mode:0o600});
  }
  if(c.clinicStage1AlreadyUnavailable){
    return toolResult({status:'saved',academyWrites:1,paperKeys:['7001'],pdf:{status:'unavailable',reasonCode:'pc_input_unencodable',pdfs:[],nextStep:'kept'}});
  }
  return toolResult({status:'saved',academyWrites:1,paperKeys:['7001','7002'],attemptId:'attempt-synthetic-1',reprintCached:true,...(input.printPdf?{_pcRenderJob:{operation:'render_paper',payload:{items:[{paper_type:'similar'},{paper_type:'advance'}],fromExamList:false,principal:{schoolKey:'88001',teacherKey:'90001'},name:'print-clinic',keyNo:'7001'}}}:{})});
});

await server.connect(new StdioServerTransport());
`;

  const makeStage2Fixture=(stateDir:string)=>String.raw`
import {appendFileSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';

const stateDir=${JSON.stringify(stateDir)};
const cfg=()=>existsSync(stateDir+'/cfg.json')?JSON.parse(readFileSync(stateDir+'/cfg.json','utf8')):{};
const log=(line:string)=>appendFileSync(stateDir+'/events.log',line+'\n');
const chunks:Buffer[]=[];
for await(const ch of process.stdin)chunks.push(Buffer.from(ch));
const req=JSON.parse(Buffer.concat(chunks).toString('utf8'));
const c=cfg();
log('stage2:'+req.operation);

if(req.operation==='identity'){
  if(c.identityNotReady){
    process.stdout.write(JSON.stringify({operation:'identity',sha256:'c'.repeat(64),endpointIdentity:null,reportReady:false,paperReady:false})+'\n');
    process.exit(0);
  }
  if(req.outputPath==='taken.pdf'&&req.outputKind==='report'){
    process.stdout.write(JSON.stringify({operation:'identity',sha256:'c'.repeat(64),endpointIdentity:null,reportReady:true,paperReady:true,outputCheck:{ok:false,reasonCode:'output_exists'}})+'\n');
    process.exit(0);
  }
  if(req.outputPath==='fileparent/a.pdf'){
    process.stdout.write(JSON.stringify({operation:'identity',sha256:'c'.repeat(64),endpointIdentity:null,reportReady:true,paperReady:true,outputCheck:{ok:false,reasonCode:'output_path_invalid'}})+'\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({operation:'identity',sha256:'c'.repeat(64),endpointIdentity:null,reportReady:true,paperReady:true,outputCheck:{ok:true}})+'\n');
  process.exit(0);
}

// Verify 0 s LMS flock during Stage 2!
const lockProbe=spawnSync('flock',['--nonblock',stateDir+'/lms.lock','true']);
log('stage2_lms_lock_free:'+(lockProbe.status===0?'yes':'no'));

if(c.stage2PidFile)writeFileSync(c.stage2PidFile,String(process.pid));
if(c.stage2HangMs){
  process.stdout.write(JSON.stringify({event:'pdf_complete',pdf:{paperType:'score',pageCount:3,outputPath:'/out/p-1.pdf',sha256:'1'.repeat(64)}})+'\n');
  await new Promise(r=>setTimeout(r,c.stage2HangMs));
}
if(c.swapDuringStage2){
  const p=stateDir+'/base/release.json';
  const rel=JSON.parse(readFileSync(p,'utf8'));
  rel.generation='swapped-gen-2';
  writeFileSync(p,JSON.stringify(rel),{mode:0o600});
}
if(c.stage2Fail){
  process.stdout.write(JSON.stringify({event:'pdf_complete',pdf:{paperType:'similar',pageCount:2,outputPath:'/out/c-1.pdf',sha256:'2'.repeat(64)}})+'\n');
  process.exit(1);
}
if(req.operation==='render_report'){
  process.stdout.write(JSON.stringify({status:'rendered',outputPath:'/out/rep.pdf',sha256:'a'.repeat(64),pages:5,pcCleanup:'done',escapedCharacters:0})+'\n');
  process.exit(0);
}
if(req.operation==='render_paper'){
  const p1={paperType:'score',pageCount:2,outputPath:'/out/'+(req.payload.outputPath?req.payload.outputPath.replace(/\.pdf$/,'-1.pdf'):'p-1.pdf'),sha256:'1'.repeat(64)};
  const p2={paperType:'incorrect',pageCount:3,outputPath:'/out/'+(req.payload.outputPath?req.payload.outputPath.replace(/\.pdf$/,'-2.pdf'):'p-2.pdf'),sha256:'2'.repeat(64)};
  process.stdout.write(JSON.stringify({event:'pdf_complete',pdf:p1})+'\n');
  process.stdout.write(JSON.stringify({event:'pdf_complete',pdf:p2})+'\n');
  process.stdout.write(JSON.stringify({status:'rendered',pdfs:[p1,p2],pcCleanup:'done'})+'\n');
  process.exit(0);
}
`;

  async function bridgeHarness(opts:{includePcRender?:boolean;useReleaseV1?:boolean;extraEnv?:Record<string,string>;preload?:string}={}){
    const stateDir=await mkDir('bridge');
    const installBase=resolve(stateDir,'base');
    await mkdir(installBase,{recursive:true,mode:0o700});
    const s1=resolve(stateDir,'stage1.ts'),s2=resolve(stateDir,'stage2.ts');
    await writeFile(s1,makeStage1Fixture(stateDir));
    await writeFile(s2,makeStage2Fixture(stateDir));
    const eps:Record<string,unknown>={
      dailyrecord:{command:'flock',args:['--wait','5',resolve(stateDir,'lms.lock'),process.execPath,s1]},
      ...(opts.includePcRender!==false?{pc_render:{command:process.execPath,args:[s2]}}:{}),
    };
    const epPath=resolve(installBase,'endpoints.json');
    await writeFile(epPath,JSON.stringify(eps),{mode:0o600});
    const entry=resolve(MODULE,'src/neutral-server.ts');
    const env={PATH:process.env.PATH??'/usr/local/bin:/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:installBase,...(opts.extraEnv??{})};
    const disc=spawnSync(process.execPath,[entry,'--discover'],{env,encoding:'utf8'});
    expect(disc.status).toBe(0);

    if(opts.useReleaseV1){
      const routPath=resolve(installBase,'routing.json');
      await writeFile(routPath,'{}',{mode:0o600});
      const regPath=resolve(installBase,'registry.json');
      const rel={
        schemaVersion:'academy.mcp-release/1',
        generation:'gen-1',
        routing:{path:routPath,sha256:sha(await readFile(routPath))},
        endpoints:{path:epPath,sha256:sha(await readFile(epPath))},
        registry:{path:regPath,sha256:sha(await readFile(regPath))},
      };
      await writeFile(resolve(installBase,'release.json'),JSON.stringify(rel),{mode:0o600});
    }

    const preloadPath=opts.preload?resolve(stateDir,'preload.ts'):null;
    if(preloadPath)await writeFile(preloadPath,opts.preload!.replaceAll('__STATE_DIR__',JSON.stringify(stateDir)));

    const client=new Client({name:'decouple-client',version:'1.0.0'});
    const bridgeArgs=preloadPath?['--preload',preloadPath,entry]:[entry];
    const transport=new StdioClientTransport({command:process.execPath,args:bridgeArgs,env,stderr:'pipe'});
    await client.connect(transport);
    const setCfg=(c:Record<string,unknown>)=>writeFile(resolve(stateDir,'cfg.json'),JSON.stringify(c));
    const events=async()=>existsSync(resolve(stateDir,'events.log'))?(await readFile(resolve(stateDir,'events.log'),'utf8')).trim().split('\n').filter(Boolean):[];
    const clearEvents=async()=>{if(existsSync(resolve(stateDir,'events.log')))await rm(resolve(stateDir,'events.log'));};
    const receipts=async()=>{
      const rdir=resolve(installBase,'receipts');
      const files=(await readdir(rdir)).filter(n=>n.endsWith('-result.json')).sort();
      return Promise.all(files.map(async f=>JSON.parse(await readFile(resolve(rdir,f),'utf8'))));
    };
    return {stateDir,installBase,client,transport,setCfg,events,clearEvents,receipts,close:async()=>{await client.close();await transport.close();}};
  }

  test('pre_lms_checks_zero_lms_flock_5_part_gate_and_receipt_timings',async()=>{
    const h=await bridgeHarness();
    try{
      // 1. paperNo + testingNo refused pre-PC with 0 LMS & 0 pc_render, via finish(...) (isError !== true).
      const conflict:any=await h.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12',testingNo:'34',studentKey:'770011'}});
      expect(conflict.isError).not.toBe(true);
      expect(conflict.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'paper_no_testing_no_conflict',checked:['paperNo','testingNo']});
      expect(await h.events()).toEqual([]);

      // 2. Pre-LMS bad syntax, file-parent, report-existing -> 0 LMS!
      const badPath:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',outputPath:'../evil.pdf'}});
      expect(badPath.isError).not.toBe(true);
      expect(badPath.structuredContent).toMatchObject({status:'unavailable',reasonCode:'output_path_invalid'});
      expect(await h.events()).toEqual([]);

      const taken:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',outputPath:'taken.pdf'}});
      expect(taken.isError).not.toBe(true);
      expect(taken.structuredContent).toMatchObject({status:'unavailable',reasonCode:'output_exists'});
      expect(await h.events()).toEqual(['stage2:identity']);
      await h.clearEvents();

      const fileParent:any=await h.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12',outputPath:'fileparent/a.pdf'}});
      expect(fileParent.structuredContent).toMatchObject({status:'unavailable',reasonCode:'output_path_invalid'});
      expect(await h.events()).toEqual(['stage2:identity']);
      await h.clearEvents();

      // 3. identity returning reportReady: false -> pc_executor_not_configured via finish(...) with 0 LMS!
      await h.setCfg({identityNotReady:true});
      const notReady:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}});
      expect(notReady.isError).not.toBe(true);
      expect(notReady.structuredContent).toMatchObject({status:'unavailable',reasonCode:'pc_executor_not_configured'});
      expect(await h.events()).toEqual(['stage2:identity']);
      await h.setCfg({});await h.clearEvents();

      // 4. 5-part gate: JSON-only report, unrelated read injecting _pcRenderJob, mismatched op, isError: true -> stripped & 0 pc_render!
      const jsonOnly:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented'}});
      expect(jsonOnly.structuredContent).toEqual({status:'observed',decoded:{ok:true}});
      expect(jsonOnly.content[0].text).not.toContain('_pcRenderJob');
      expect(await h.events()).toEqual(['stage1:academy_book_report_get']);
      await h.clearEvents();

      const unrelated:any=await h.client.callTool({name:'academy_student_get',arguments:{studentName:'Invented'}});
      expect(unrelated.structuredContent._pcRenderJob).toBeUndefined();
      expect(await h.events()).toEqual(['stage1:academy_student_get']);
      await h.clearEvents();

      await h.setCfg({mismatchOp:true});
      const mismatch:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}});
      expect(mismatch.structuredContent._pcRenderJob).toBeUndefined();
      expect(await h.events()).toEqual(['stage2:identity','stage1:academy_book_report_get']);
      await h.clearEvents();

      await h.setCfg({stage1IsError:true});
      const isErr:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}});
      expect(isErr.isError).toBe(true);
      expect(isErr.structuredContent._pcRenderJob).toBeUndefined();
      expect(await h.events()).toEqual(['stage2:identity','stage1:academy_book_report_get']);
      await h.setCfg({});await h.clearEvents();

      // 5. Happy 2-stage report & paper (name.pdf -> -1.pdf / -2.pdf), verifying 0 s LMS flock during Stage 2 & timings!
      const rep:any=await h.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}});
      expect(rep.structuredContent).toMatchObject({status:'rendered',outputPath:'/out/rep.pdf',pages:5,pcCleanup:'done'});
      expect(await h.events()).toEqual(['stage2:identity','stage1:academy_book_report_get','stage2:render_report','stage2_lms_lock_free:yes']);
      await h.clearEvents();

      const pap:any=await h.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12',outputPath:'name.pdf'}});
      expect(pap.structuredContent).toMatchObject({status:'rendered',pdfs:[{outputPath:'/out/name-1.pdf'},{outputPath:'/out/name-2.pdf'}]});
      expect(await h.events()).toEqual(['stage2:identity','stage1:academy_paper_print_pdf_get','stage2:render_paper','stage2_lms_lock_free:yes']);

      // Verify lmsElapsedMs and pcElapsedMs in -result.json receipts.
      const recs=await h.receipts();
      const repRec=recs.find((r:any)=>r.tool==='academy_book_report_get'&&r.status==='rendered');
      expect(typeof repRec.lmsElapsedMs).toBe('number');
      expect(typeof repRec.pcElapsedMs).toBe('number');
    }finally{await h.close();}

    // Missing pc_render in endpoints.json -> pc_executor_not_configured via finish(...) with 0 LMS!
    const noPc=await bridgeHarness({includePcRender:false});
    try{
      const ans:any=await noPc.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}});
      expect(ans.isError).not.toBe(true);
      expect(ans.structuredContent).toMatchObject({status:'unavailable',reasonCode:'pc_executor_not_configured'});
      expect(await noPc.events()).toEqual([]);
    }finally{await noPc.close();}
  },30000);

  test('clinic_paper_save_isolation_across_happy_stage2_err_and_stage1_stage2_release_swaps',async()=>{
    // 1. Happy path + Stage 2 error (with retained pdf_complete) + Stage 1 already-unavailable pdf
    const h=await bridgeHarness();
    try{
      const happy:any=await h.client.callTool({name:'academy_clinic_paper_save',arguments:{reviewToken:'tok',userApproved:true,change:{k:1},printPdf:true}});
      expect(happy.isError).not.toBe(true);
      expect(happy.structuredContent).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'rendered',pdfs:[{paperType:'score'},{paperType:'incorrect'}]}});
      // The reprint copy is kept after a rendered Stage 2 (R16): reprintCached stays in the answer.
      expect(happy.structuredContent.reprintCached).toBe(true);

      await h.setCfg({stage2Fail:true});
      const err2:any=await h.client.callTool({name:'academy_clinic_paper_save',arguments:{reviewToken:'tok',userApproved:true,change:{k:1},printPdf:true}});
      expect(err2.isError).not.toBe(true);
      expect(err2.structuredContent).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'unavailable',reasonCode:'pc_executor_failed',pdfs:[{paperType:'similar'}]}});
      expect(err2.structuredContent.pdf.nextStep).toContain('academy_paper_print_pdf_get, source paper and each paperKey');

      await h.setCfg({clinicStage1AlreadyUnavailable:true});
      const keepS1:any=await h.client.callTool({name:'academy_clinic_paper_save',arguments:{reviewToken:'tok',userApproved:true,change:{k:1},printPdf:true}});
      expect(keepS1.structuredContent).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'unavailable',reasonCode:'pc_input_unencodable',nextStep:'kept'}});
    }finally{await h.close();}

    // 2. Stage 1 release swap (/1) -> clinic still saved + academyWrites: 1!
    const swap1=await bridgeHarness({useReleaseV1:true});
    try{
      await swap1.setCfg({swapDuringStage1:true});
      const ans:any=await swap1.client.callTool({name:'academy_clinic_paper_save',arguments:{reviewToken:'tok',userApproved:true,change:{k:1},printPdf:true}});
      expect(ans.isError).not.toBe(true);
      expect(ans.structuredContent).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'unavailable',reasonCode:'release_pointer_changed'}});
    }finally{await swap1.close();}

    // 3. Stage 2 release swap (/1) -> clinic still saved + academyWrites: 1!
    const swap2=await bridgeHarness({useReleaseV1:true});
    try{
      await swap2.setCfg({swapDuringStage2:true});
      const ans:any=await swap2.client.callTool({name:'academy_clinic_paper_save',arguments:{reviewToken:'tok',userApproved:true,change:{k:1},printPdf:true}});
      expect(ans.isError).not.toBe(true);
      expect(ans.structuredContent).toMatchObject({status:'saved',academyWrites:1,pdf:{status:'unavailable',reasonCode:'release_pointer_changed'}});
      const recs=await swap2.receipts();
      expect(recs.at(-1)).toMatchObject({tool:'academy_clinic_paper_save',status:'saved',academyWrites:1});
    }finally{await swap2.close();}
  },30000);

  test('stage2_fixed_deadline_formula_ignores_env_override_retains_pdf_complete_and_tears_down_on_close',async()=>{
    // Test-only preload observes the exact setTimeout delays passed by unmodified neutral-server.ts
    // and optionally accelerates >= 600_000 ms Stage 2 timers without any runtime env override in neutral-server.ts.
    const timerProbePreload=`
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
const stateDir=__STATE_DIR__;
const origSetTimeout=globalThis.setTimeout;
(globalThis as any).setTimeout=(fn:any,ms?:number,...rest:any[])=>{
  if(typeof ms==='number'&&ms>=600_000&&(new Error().stack??'').includes('runPcRenderEndpoint')){
    appendFileSync(stateDir+'/stage2-timeouts.log',String(ms)+'\\n');
    const cfg=existsSync(stateDir+'/cfg.json')?JSON.parse(readFileSync(stateDir+'/cfg.json','utf8')):{};
    if(cfg.accelerateStage2TimeoutMs)return origSetTimeout(fn,cfg.accelerateStage2TimeoutMs,...rest);
  }
  return origSetTimeout(fn,ms,...rest);
};
`;
    // 1. Verify ACADEMY_MCP_PC_RENDER_TIMEOUT_MS is NOT accepted in neutral-server.ts and exact max(600s, itemCount*330s+30s) formula holds!
    const nsSource=await readFile(resolve(MODULE,'src/neutral-server.ts'),'utf8');
    expect(nsSource).not.toContain('ACADEMY_MCP_PC_RENDER_TIMEOUT_MS');

    const t=await bridgeHarness({extraEnv:{ACADEMY_MCP_PC_RENDER_TIMEOUT_MS:'100'},preload:timerProbePreload});
    try{
      // 1-item report with 250 ms Stage 2 delay succeeds despite ACADEMY_MCP_PC_RENDER_TIMEOUT_MS=100, and schedules 600_000 ms.
      await t.setCfg({stage2HangMs:250});
      const rep:any=await t.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}});
      expect(rep.structuredContent).toMatchObject({status:'rendered'});

      // 2-item paper schedules max(600_000, 2*330_000+30_000) = 690_000 ms; 3-item paper schedules 1_020_000 ms.
      await t.setCfg({paperItemCount:2});
      expect(((await t.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12'}})) as any).structuredContent.status).toBe('rendered');
      await t.setCfg({paperItemCount:3});
      expect(((await t.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12'}})) as any).structuredContent.status).toBe('rendered');

      // Real Stage 2 timeout retains pdf_complete entries!
      await t.setCfg({paperItemCount:2,stage2HangMs:10_000,accelerateStage2TimeoutMs:300});
      const ans:any=await t.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12'}});
      expect(ans.structuredContent).toMatchObject({status:'unavailable',reasonCode:'pc_executor_timeout',pdfs:[{paperType:'score',outputPath:'/out/p-1.pdf'}]});

      const recorded=(await readFile(resolve(t.stateDir,'stage2-timeouts.log'),'utf8')).trim().split('\n').map(Number);
      expect(recorded).toEqual([600_000,690_000,1_020_000,690_000]);
    }finally{await t.close();}

    // 2. Bridge SIGTERM kills live Stage 2 pgid!
    const killTest=await bridgeHarness();
    const pidFile=resolve(killTest.stateDir,'stage2.pid');
    await killTest.setCfg({stage2HangMs:30_000,stage2PidFile:pidFile});
    const pendingCall=killTest.client.callTool({name:'academy_paper_print_pdf_get',arguments:{paperNo:'12'}}).catch(()=>null);
    for(let i=0;i<50&&!existsSync(pidFile);i++)await new Promise(r=>setTimeout(r,50));
    expect(existsSync(pidFile)).toBe(true);
    const stage2Pid=Number(await readFile(pidFile,'utf8'));
    const bridgePid=(killTest.transport as any).pid as number|undefined;
    if(bridgePid)process.kill(bridgePid,'SIGTERM');
    else await killTest.close();
    await pendingCall;
    // Wait briefly and confirm Stage 2 pid is dead!
    let alive=true;
    for(let i=0;i<40;i++){
      try{process.kill(stage2Pid,0);await new Promise(r=>setTimeout(r,50));}catch{alive=false;break;}
    }
    expect(alive).toBe(false);
    await killTest.close().catch(()=>{});

    // 3. Bridge close mid-Stage-1 sets closing=true and spawns 0 Stage 2!
    const mid=await bridgeHarness();
    await mid.setCfg({stage1DelayMs:300});
    const inflight=mid.client.callTool({name:'academy_book_report_get',arguments:{studentName:'Invented',renderPdf:true}}).catch(()=>null);
    await new Promise(r=>setTimeout(r,120));
    await mid.close();
    await inflight;
    await new Promise(r=>setTimeout(r,400));
    const evs=await mid.events();
    expect(evs.filter(e=>e==='stage2:render_report')).toEqual([]);
  },30000);
});
