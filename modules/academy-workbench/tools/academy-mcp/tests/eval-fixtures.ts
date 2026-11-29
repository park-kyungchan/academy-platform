import {chmod,mkdir,mkdtemp,readFile,rename,writeFile} from 'node:fs/promises';
import {lstatSync,readdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

// Shared fixtures of the eval tests (specs/academy-mcp/eval-replay.md): a synthetic install of invented
// endpoints (tests/eval-fixture-endpoint.ts) in a mktemp -d directory outside the work tree, the bridge over
// it, and the reads of the recorded tools. Invented values only; no LMS, network or host path.
export const moduleRoot=resolve(import.meta.dir,'..');
export const bridgeEntry=resolve(moduleRoot,'src/neutral-server.ts');
export const denyPreload=resolve(import.meta.dir,'network-deny.ts');
export const neutralityPreload=resolve(import.meta.dir,'eval-neutrality-preload.ts');
export const clockPreload=resolve(import.meta.dir,'eval-clock-preload.ts');
export const endpointFixture=resolve(import.meta.dir,'eval-fixture-endpoint.ts');
export const fakeBridge=resolve(import.meta.dir,'eval-fake-bridge.ts');
export const recordScript=resolve(moduleRoot,'scripts/eval-record.ts');
export const replayScript=resolve(moduleRoot,'scripts/eval-replay-server.ts');
export const sha256=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
export const basePath=()=>process.env.PATH??'/usr/bin:/bin';

/** A private directory (0700) under the system's temporary directory. */
export async function scratch(prefix:string){const dir=await mkdtemp(join(tmpdir(),prefix));await chmod(dir,0o700);return dir;}
export async function privateDir(path:string){await mkdir(path,{recursive:true,mode:0o700});await chmod(path,0o700);return path;}

export type Install={base:string;events:string;lms:string;busy:string;generation:string;surfaceSha256:string|null;preloads:string[]};
/** The surface of the install: release/surface.json with invented instructions that hold the date placeholder. */
export const surfaceBytes=()=>JSON.stringify({...JSON.parse(readFileSync(resolve(moduleRoot,'release/surface.json'),'utf8')),
 instructions:'Invented instructions of the eval fixture; DailyRecord dates: {{admittedDates}}.'},null,1)+'\n';
const preloadArgs=(preloads:readonly string[])=>preloads.flatMap(p=>['--preload',p]);

/** A v1 install: endpoints.json, routing.json and the discovered registry.json under releases/<generation>/, the surface pinned
 * (or not), the pointer release.json; with `launcher`, also the bundled bridge (server.mjs, bridge-pin.json) and the stable launcher. */
export async function makeInstall(base:string,opts:{bridge?:string;preloads?:string[];surface?:boolean;generation?:string;launcher?:boolean}={}):Promise<Install>{
 const preloads=opts.preloads??[],bridge=opts.bridge??bridgeEntry,generation=opts.generation??'eval-fixture-1';
 await privateDir(base);
 const events=join(base,'events.txt'),lms=join(base,'lms.txt'),busy=join(base,'busy');
 await writeFile(events,'');await writeFile(lms,'');
 const endpoint=(name:string)=>({command:process.execPath,args:[...preloadArgs(preloads),'--preload',denyPreload,endpointFixture,name,events,lms,busy]});
 await writeFile(join(base,'endpoints.json'),JSON.stringify({dailyrecord:endpoint('dailyrecord'),paper1:endpoint('paper1'),saved:endpoint('saved')}),{mode:0o600});
 await writeFile(join(base,'routing.json'),'{}',{mode:0o600});
 const discovery=Bun.spawn([process.execPath,...preloadArgs(preloads),'--preload',denyPreload,bridge,'--discover'],
  {env:{PATH:basePath(),HOME:base,ACADEMY_MCP_INSTALL_DIR:base},stdout:'pipe',stderr:'pipe'});
 if(await discovery.exited!==0)throw Error('fixture_discovery_failed: '+await new Response(discovery.stderr).text());
 const release=join(base,'releases',generation);
 await privateDir(release);
 const pin=async(name:string,bytes:string|Buffer)=>{const path=join(release,name);await writeFile(path,bytes,{mode:0o600});return {path,sha256:sha256(bytes)};};
 const pointer:Record<string,unknown>={schemaVersion:'academy.mcp-release/1',generation,
  routing:await pin('routing.json',await readFile(join(base,'routing.json'))),endpoints:await pin('endpoints.json',await readFile(join(base,'endpoints.json'))),
  registry:await pin('registry.json',await readFile(join(base,'registry.json')))};
 if(opts.surface!==false)pointer.surface=await pin('surface.json',surfaceBytes());
 if(opts.launcher){
  const build=(entry:string,out:string)=>{
   const built=Bun.spawnSync([process.execPath,'build',entry,'--target=bun','--outfile='+out],{cwd:moduleRoot,stdout:'pipe',stderr:'pipe'});
   if(built.exitCode!==0)throw Error('fixture_build_failed: '+built.stderr.toString());
  };
  build(bridge,join(release,'server.mjs'));
  await chmod(join(release,'server.mjs'),0o600);
  await pin('bridge-pin.json',JSON.stringify({path:join(release,'server.mjs'),sha256:sha256(await readFile(join(release,'server.mjs')))}));
  build(resolve(moduleRoot,'src/stable-launcher.ts'),join(base,'launcher.mjs'));
  await chmod(join(base,'launcher.mjs'),0o600);
 }
 await writeFile(join(base,'.release.tmp'),JSON.stringify(pointer,null,2)+'\n',{mode:0o600});
 await rename(join(base,'.release.tmp'),join(base,'release.json'));
 return {base,events,lms,busy,generation,surfaceSha256:(pointer.surface as {sha256:string}|undefined)?.sha256??null,preloads};
}

/** The bridge of an install, launched from source with the install's preloads and the network guard. */
export async function connectBridge(install:Install,env:Record<string,string>={},bridge=bridgeEntry){
 const transport=new StdioClientTransport({command:process.execPath,args:[...preloadArgs(install.preloads),'--preload',denyPreload,bridge],
  env:{PATH:basePath(),HOME:install.base,ACADEMY_MCP_INSTALL_DIR:install.base,...env},stderr:'pipe'});
 const client=new Client({name:'fictional-eval-client',version:'1.0.0'});
 await client.connect(transport);
 return {client,close:async()=>{await client.close();await transport.close();}};
}
/** The lines a file gained since `before` bytes. */
export const linesSince=(path:string,before:number)=>readFileSync(path,'utf8').slice(before).split('\n').filter(Boolean);
export const sizeOf=(path:string)=>readFileSync(path,'utf8').length;

export type Read={tool:string;arguments:Record<string,unknown>};
const scope={sourceNamespace:'academy.lms.dayrecord',teacherId:'99001',studentId:'77001',lessonDate:'2040-01-16'};
/** One read of every recorded tool (Interface "Recorded tools"), each answered without a tool error by the fixture. */
export const recordedReads:Read[]=[
 {tool:'academy_runtime_inspect',arguments:{view:'capabilities',capabilityView:'operations',offset:0,limit:5}},
 {tool:'academy_runtime_inspect',arguments:{view:'source_contracts',studentId:'77001',kind:'printed_code'}},
 {tool:'academy_runtime_inspect',arguments:{view:'paper_contracts',studentId:'77001'}},
 {tool:'academy_dailyrecord_get',arguments:{view:'intake',...scope}},
 {tool:'academy_dailyrecord_get',arguments:{view:'status',scope}},
 {tool:'academy_student_resolve',arguments:{displayName:'Invented Student'}},
 {tool:'academy_dailytest_history',arguments:{includeHeaders:false,studentId:'77001',periods:['11']}},
 {tool:'academy_dailytest_history',arguments:{includeHeaders:false,studentName:'Invented Student',periods:['11']}},
 {tool:'academy_paper_inspect',arguments:{view:'headers',studentId:'77001',paperCodes:['#23']}},
 {tool:'academy_paper_inspect',arguments:{view:'definition',studentId:'77001',paperCode:'#23',definitionView:'header'}},
 {tool:'academy_paper_inspect',arguments:{view:'attempt',studentId:'77001',paperCode:'#23',period:{from:'2040-01-01',through:'2040-01-16'}}},
 {tool:'academy_textbook_section_results_get',arguments:{displayName:'Invented Student'}},
 {tool:'academy_clinic_paper_status_get',arguments:{displayName:'Invented Student'}},
 {tool:'academy_item_lookup',arguments:{include:['section','answer'],displayName:'Invented Student',labels:['101'],view:'compact'}},
 {tool:'academy_textbook_catalog_get',arguments:{view:'catalog',query:'가우스',limit:5}},
 {tool:'academy_textbook_catalog_get',arguments:{view:'toc',book:'가우스 5-1-2',unit:'6'}},
 {tool:'academy_prestudy_get',arguments:{view:'videos',displayName:'Invented Student'}},
 {tool:'academy_prestudy_get',arguments:{view:'teacher_summary',displayName:'Invented Student',includeReports:true,reportId:'5002'}},
 {tool:'academy_cism_get',arguments:{scope:'week',date:'2040-01-16'}},
 {tool:'academy_cism_get',arguments:{scope:'month',month:'2040-01'}},
 {tool:'academy_lms_schedule_get',arguments:{view:'attendance'}},
];
/** The reads of the neutrality fixture: the recorded reads, the identity view (bridge-only) and two compositions whose fixture answer is a refusal. */
export const neutralityReads:Read[]=[...recordedReads,{tool:'academy_runtime_inspect',arguments:{view:'identity'}},
 {tool:'academy_dailyrecord_get',arguments:{view:'record',displayName:'Invented Student'}},
 {tool:'academy_dailytest_history',arguments:{studentName:'Invented Student',lessonDate:'2040-01-16',periods:['11']}}];

/** A task file of the Interface "Task file". */
export function task(id:string,reads:(Read&{expectedRefusal?:string})[],edu:string[][]=[]){
 return {id,pattern:'read_request',turns:[{text:'Invented prompt'}],reads,edu,check:['/bin/true']};
}
export async function writeTasks(dir:string,tasks:ReturnType<typeof task>[]){
 await privateDir(dir);
 await writeFile(join(dir,'suite.json'),JSON.stringify({recordDir:'/invented/record',installDir:'/invented/install',skillsDir:'/invented/skills'}));
 for(const t of tasks)await writeFile(join(dir,t.id+'.json'),JSON.stringify(t));
}

/** Every regular file under a directory with its sha256, symbolic links and directories left out. */
export function snapshot(root:string):Map<string,string>{
 const files=new Map<string,string>();
 const walk=(dir:string)=>{for(const name of readdirSync(dir)){
  const path=join(dir,name),status=lstatSync(path);
  if(status.isDirectory())walk(path);else if(status.isFile())files.set(path,sha256(readFileSync(path)));
 }};
 walk(root);
 return files;
}
/** The record files of a directory, in sequence order. */
export const recordFiles=(dir:string)=>readdirSync(dir).filter(n=>/^[0-9]{6}-[a-z0-9_]+\.json$/.test(n)).sort();
export const modeOf=(path:string)=>lstatSync(path).mode&0o777;
