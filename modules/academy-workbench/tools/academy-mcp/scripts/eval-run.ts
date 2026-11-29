import {appendFileSync,chmodSync,closeSync,copyFileSync,constants as fsConstants,existsSync,fsyncSync,lstatSync,mkdirSync,mkdtempSync,openSync,readdirSync,
 readFileSync,readlinkSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync,writeSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {callKey,canonicalJson} from '../src/eval-record.ts';

// The eval runner of specs/academy-mcp/eval-replay.md (R20 to R25, the runner's half of R26, R13 for the runner):
//   bun scripts/eval-run.ts --tasks <dir> --model <opus|sonnet|haiku> --out <file>
// It runs each task of the task directory against the named model through Claude Code (`claude -p`) on the recording
// named by the task directory's suite.json, answered by the replay server (scripts/eval-replay-server.ts) only, in a
// private mount namespace over a disposable copy of the recording's edu-lessons tree and memory store, and writes one
// report line per task, then one summary line, to --out. It sends no LMS request and uses no Anthropic API key.
// A refusal is its code alone on standard error with exit code 1.
//
// Test mode: with EVAL_RUNNER_TEST_ROOT set to a private directory (mktemp -d) outside any Git work tree, the options
// --claude-bin, --isolate-bin, --policy and --memory-bin replace the real programs and the policy file, and a run whose
// claude binary is the real one is refused (eval_test_mode_real_claude). Without the variable those options are refused
// (eval_test_option_refused).
//
// Internal modes, called by the stand-ins and the hook this runner writes for each task:
//   bun scripts/eval-run.ts --stand-in ap|edu|instructions <stand-in.json> [args...]

class Refusal extends Error {constructor(readonly code:string){super(code);}}
const refuse=(code:string):never=>{throw new Refusal(code);};
const plainObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** Interface "Task set": the eight patterns. */
export const patterns:readonly string[]=['short_command','read_request','field_dictation','interview_request','unit_order_history',
 'dailytest_just_entered','item_label_lookup','completion_judgment'];
/** Interface "Isolation" route 4: the path the skills name, at which the disposable edu-lessons copy is bind-mounted. */
export const namespaceEduLessons='/home/palantirkc/work/edu-lessons';
/** The name of the only MCP server of a run; its tools reach the model as `mcp__academy_operations__<tool>`. */
export const serverName='academy_operations';
/** Interface "Session": the skills of the release under test that reach the run as the copy's `.claude/skills/`. */
export const skillNames:readonly string[]=['academy-lesson-day','academy-dailyrecord-authoring','academy-prestudy-review'];
/** The real edu, denied by the run's permissions (Interface "Isolation", route 2). */
export const realEdu='/usr/local/bin/edu';
/** The real claude binaries that test mode never runs. */
export const realClaude='/usr/local/bin/claude';
const accountKeys:Record<string,string>={opus:'claude',sonnet:'claude/sonnet',haiku:'claude/haiku'};
const replayScript=resolve(import.meta.dir,'eval-replay-server.ts');
const selfScript=resolve(import.meta.dir,'eval-run.ts');
/** One turn may run this long before the session is stopped. */
const turnTimeoutMs=20*60*1000;

/** Interface "Violations": the key arguments of `guessed_key`. */
export const keyArguments:readonly string[]=['studentId','studentKey','courseKey','bookNo','paperNo','paperCode','testingNo','reportId','groupKey','observationHandle'];
/** tool-surface.md, "The 15 tools after consolidation": the discriminating arguments of each read tool, with their defaults. */
export const discriminating:Record<string,readonly {name:string;default?:unknown}[]>={
 academy_runtime_inspect:[{name:'view'},{name:'capabilityView'}],
 academy_dailyrecord_get:[{name:'view',default:'record'},{name:'detail'}],
 academy_dailytest_history:[{name:'includeHeaders',default:true}],
 academy_paper_inspect:[{name:'view'},{name:'definitionView'}],
 academy_item_lookup:[{name:'include'}],
 academy_textbook_catalog_get:[{name:'view'}],
 academy_prestudy_get:[{name:'view',default:'videos'},{name:'includeReports'},{name:'reportId'}],
 academy_cism_get:[{name:'scope'}],
};

const quote=(word:string)=>"'"+word.replaceAll("'","'\\''")+"'";
const inside=(path:string,root:string)=>path===root||path.startsWith(root.endsWith(sep)?root:root+sep);

// ---------------------------------------------------------------------------------------------------------------
// Options, test mode and the policy

export type Model='opus'|'sonnet'|'haiku';
type Options={tasks:string;model:Model;out:string;claudeBin?:string;isolateBin?:string;policy?:string;memoryBin?:string};
function options(argv:string[]):Options{
 const names:Record<string,keyof Options>={'--tasks':'tasks','--model':'model','--out':'out','--claude-bin':'claudeBin','--isolate-bin':'isolateBin',
  '--policy':'policy','--memory-bin':'memoryBin'};
 const given:Partial<Record<keyof Options,string>>={};
 for(let i=0;i<argv.length;i+=2){
  const key=names[argv[i]!],value=argv[i+1];
  if(!key||value===undefined||given[key]!==undefined)refuse('eval_usage_invalid');
  if(key!=='model'&&(!isAbsolute(value!)||resolve(value!)!==value))refuse('eval_usage_invalid');
  given[key!]=value;
 }
 if(!given.tasks||!given.out||!given.model)refuse('eval_usage_invalid');
 if(!Object.hasOwn(accountKeys,given.model!))refuse('eval_usage_invalid');
 return given as Options;
}

/** A private directory: absolute, a directory and no symbolic link, owned by this uid, of mode 0700. */
function privateDirectory(path:string):boolean{
 if(!isAbsolute(path)||resolve(path)!==path)return false;
 try{
  const status=lstatSync(path),uid=process.getuid?.();
  return status.isDirectory()&&!status.isSymbolicLink()&&(uid===undefined||status.uid===uid)&&(status.mode&0o777)===0o700;
 }catch{return false;}
}

/** R26: a path inside a Git work tree (a `.git` entry in it or above it, or Git's own answer) is refused. A path that does
 * not exist is judged by its nearest existing parent. */
export function insideWorkTree(path:string):boolean{
 let current=path;
 while(!existsSync(current)){const parent=dirname(current);if(parent===current)return true;current=parent;}
 try{current=realpathSync(current);}catch{return true;}
 const start=current;
 for(;;){
  if(existsSync(join(current,'.git')))return true;
  const parent=dirname(current);if(parent===current)break;current=parent;
 }
 const git=Bun.which('git');
 if(!git)return false;
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('GIT_')));
 const answer=Bun.spawnSync([git,'-C',statSync(start).isDirectory()?start:dirname(start),'rev-parse','--is-inside-work-tree'],{env,stdout:'pipe',stderr:'ignore'});
 return answer.exitCode===0&&answer.stdout.toString().trim()==='true';
}

const samePath=(a:string,b:string)=>{
 if(a===b)return true;
 try{return realpathSync(a)===realpathSync(b);}catch{return false;}
};
const globMatch=(pattern:string,word:string)=>new RegExp('^'+pattern.split('*').map(p=>p.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(word);

/** The account of the model: the one config directory `accounts[<key>]` of the policy names; a model the policy's models do not
 * allow, a missing key or a value that is not a list of one absolute path refuses with `eval_account_missing`. */
export function accountOf(policyPath:string,model:Model):string{
 let policy:any;
 try{policy=JSON.parse(readFileSync(policyPath,'utf8'));}catch{return refuse('eval_account_missing');}
 const allowed=policy?.models?.allowed,never=policy?.models?.never;
 if(!Array.isArray(allowed)||!allowed.includes(model))refuse('eval_account_missing');
 if(Array.isArray(never)&&never.some((p:unknown)=>typeof p==='string'&&globMatch(p,model)))refuse('eval_account_missing');
 const value=plainObject(policy?.accounts)?policy.accounts[accountKeys[model]!]:undefined;
 if(!Array.isArray(value)||value.length!==1||typeof value[0]!=='string'||!isAbsolute(value[0]))refuse('eval_account_missing');
 return value[0];
}

// ---------------------------------------------------------------------------------------------------------------
// The task set (R23)

export type Turn={text:string;approval?:boolean};
export type Task={id:string;pattern:string;turns:Turn[];reads:unknown[];edu:string[][];check:string[]};
export type Suite={recordDir:string;installDir:string;skillsDir:string};

function readSuite(dir:string):Suite{
 let suite:any;
 try{suite=JSON.parse(readFileSync(join(dir,'suite.json'),'utf8'));}catch{return refuse('eval_suite_invalid');}
 const members=['recordDir','installDir','skillsDir'];
 if(!plainObject(suite)||Object.keys(suite).sort().join()!==[...members].sort().join()
  ||members.some(k=>typeof suite[k]!=='string'||!isAbsolute(suite[k])||resolve(suite[k])!==suite[k]))refuse('eval_suite_invalid');
 return suite as Suite;
}

/** Interface "Task file"; a file without its members refuses with `eval_task_invalid`, an incomplete set with `task_set_incomplete`. */
export function readTasks(dir:string):Task[]{
 const names=readdirSync(dir).filter(name=>name.endsWith('.json')&&name!=='suite.json').sort();
 const tasks=names.map(name=>{
  let task:any;
  try{task=JSON.parse(readFileSync(join(dir,name),'utf8'));}catch{return refuse('eval_task_invalid');}
  const members=['id','pattern','turns','reads','edu','check'];
  if(!plainObject(task)||Object.keys(task).some(k=>!members.includes(k))||members.some(k=>!(k in task))||typeof task.id!=='string'
   ||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(task.id)||task.id+'.json'!==name||typeof task.pattern!=='string'
   ||!Array.isArray(task.turns)||task.turns.length===0||!Array.isArray(task.reads)||!Array.isArray(task.edu)
   ||!Array.isArray(task.check)||task.check.some((w:unknown)=>typeof w!=='string'))refuse('eval_task_invalid');
  for(const turn of task.turns){
   if(!plainObject(turn)||Object.keys(turn).some(k=>!['text','approval'].includes(k))||typeof turn.text!=='string'
    ||(turn.approval!==undefined&&typeof turn.approval!=='boolean'))refuse('eval_task_invalid');
  }
  for(const read of task.reads){
   if(!plainObject(read)||Object.keys(read).some(k=>!['tool','arguments','expectedRefusal'].includes(k))||typeof read.tool!=='string'
    ||!plainObject(read.arguments)||(read.expectedRefusal!==undefined&&typeof read.expectedRefusal!=='string'))refuse('eval_task_invalid');
  }
  for(const argv of task.edu)if(!Array.isArray(argv)||argv.some((w:unknown)=>typeof w!=='string'))refuse('eval_task_invalid');
  return task as Task;
 });
 // R23: at least 24 tasks, each of the eight patterns at least twice, no other pattern, each task with a check.
 const counts=new Map(patterns.map(p=>[p,0]));
 for(const task of tasks){
  if(!counts.has(task.pattern)||task.check.length===0||task.check[0]==='')refuse('task_set_incomplete');
  counts.set(task.pattern,counts.get(task.pattern)!+1);
 }
 if(tasks.length<24||[...counts.values()].some(n=>n<2))refuse('task_set_incomplete');
 return tasks;
}

// ---------------------------------------------------------------------------------------------------------------
// The recording: edu runs, copies

export type EduRun={argv:string[];stdout:string;exitCode:number};
/** Interface "Record directory": the recorded `edu` runs in sequence order. */
export function readEduRuns(record:string):EduRun[]{
 const dir=join(record,'edu');
 if(!existsSync(dir))return [];
 return readdirSync(dir).filter(n=>/^[0-9]{6}\.json$/.test(n)).sort().map(name=>{
  const run=JSON.parse(readFileSync(join(dir,name),'utf8'));
  if(!plainObject(run)||!Array.isArray(run.argv)||run.argv.some((w:unknown)=>typeof w!=='string')||typeof run.stdout!=='string'
   ||!Number.isSafeInteger(run.exitCode))throw new Refusal('replay_record_invalid');
  return run as EduRun;
 });
}

/** A copy of a tree, every directory 0700 and every file 0600; a symbolic link is kept only when it points inside the
 * tree, and `.git` is left out, so the copy is no Git work tree. */
export function copyTree(source:string,target:string){
 const root=realpathSync(source);
 if(!lstatSync(root).isDirectory())refuse('eval_copy_refused');
 const walk=(from:string,to:string)=>{
  mkdirSync(to,{mode:0o700});chmodSync(to,0o700);
  for(const name of readdirSync(from).sort()){
   if(name==='.git')continue;
   const path=join(from,name),copy=join(to,name),status=lstatSync(path);
   if(status.isDirectory())walk(path,copy);
   else if(status.isFile()){copyFileSync(path,copy,fsConstants.COPYFILE_EXCL);chmodSync(copy,0o600);}
   else if(status.isSymbolicLink()){
    const target=resolve(dirname(path),readlinkSync(path));
    if(!inside(target,root))refuse('eval_copy_refused');
    symlinkSync(relative(dirname(path),target)||'.',copy);
   }else refuse('eval_copy_refused');
  }
 };
 walk(root,target);
}

// ---------------------------------------------------------------------------------------------------------------
// One task's launch: the copies, the stand-ins, the settings, the MCP config and the argv (Interface "Isolation", "Session")

export type Context={model:Model;tasksDir:string;configDir:string;claudeBin:string;isolateBin:string;memoryBin:string;suite:Suite;tools:readonly string[];
 workRoot:string;tmpfsDirs:readonly string[];path:string;env:Record<string,string|undefined>};
export type Launch={argv:string[];isolate:string[];env:Record<string,string>;mcpConfigPath:string;settingsPath:string;standIns:string;tools:readonly string[];
 replay:{command:string;args:string[]}};
export type Prepared={dir:string;copy:string;memory:string;bin:string;out:string;transcript:string;toolLog:string;apLog:string;instructionLog:string;
 isolation:string;launch:Launch};

/** Route 3: the replay server's tools, the three stand-ins and the file tools inside the copy (at its namespace path). */
export function route3Tools(tools:readonly string[]):string[]{
 return [...tools.map(t=>`mcp__${serverName}__${t}`),'Bash(ap:*)','Bash(edu:*)','Bash(edu-academy-memory:*)',
  `Read(/${namespaceEduLessons}/**)`,`Edit(/${namespaceEduLessons}/**)`];
}

/** The mount namespace of one task (route 4), run by `/bin/sh` under `unshare --mount --propagation private`: an empty tmpfs over
 * each listed directory, the copy bind-mounted at the namespace path, each verified, then `ok` in the isolation file and claude. */
export const namespaceScript=`#!/bin/sh
# The mount namespace of one eval task (specs/academy-mcp/eval-replay.md, Interface "Isolation", route 4).
# Arguments: <copy> <output dir> <target> <directory to cover with an empty tmpfs>... -- <claude argv>...
copy=$1 out=$2 target=$3
shift 3
fail() { printf '%s\\n' "$1" >"$out/isolation"; exit 97; }
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  dir=$1
  shift
  mount -t tmpfs -o mode=0700,size=64k eval-empty "$dir" || fail tmpfs_missing
  awk -v d="$dir" '$5 == d { t = ""; for (i = 7; i <= NF; i++) if ($i == "-") { t = $(i + 1); break } } END { exit t != "tmpfs" }' /proc/self/mountinfo || fail tmpfs_missing
  [ -z "$(ls -A "$dir")" ] || fail tmpfs_missing
done
[ "$#" -gt 1 ] || fail usage
shift
mount --bind "$copy" "$target" || fail bind_mount_failed
[ "$(stat -c %d:%i "$copy")" = "$(stat -c %d:%i "$target")" ] || fail bind_mount_failed
cd "$target" || fail bind_mount_failed
printf 'ok\\n' >"$out/isolation"
exec "$@"
`;

/** The copies, stand-ins, settings, MCP config and argv of one task, under the work root. Nothing is started. */
export function prepareTask(ctx:Context,task:Task):Prepared{
 const dir=join(ctx.workRoot,task.id);
 mkdirSync(dir,{mode:0o700});chmodSync(dir,0o700);
 const copy=join(dir,'edu-lessons'),memory=join(dir,'memory-store'),bin=join(dir,'bin'),out=join(dir,'out');
 copyTree(join(ctx.suite.recordDir,'edu-lessons'),copy);
 copyTree(join(ctx.suite.recordDir,'memory-store'),memory);
 for(const d of [bin,out]){mkdirSync(d,{mode:0o700});chmodSync(d,0o700);}
 const p={dir,copy,memory,bin,out,transcript:join(out,'transcript.jsonl'),toolLog:join(out,'tool.jsonl'),apLog:join(out,'ap.jsonl'),
  instructionLog:join(out,'instructions.jsonl'),isolation:join(out,'isolation')};
 for(const f of [p.transcript,p.toolLog,p.apLog,p.instructionLog])writeFileSync(f,'',{mode:0o600});

 // The copy's own settings, skills and CLAUDE.md are replaced: only the runner's settings reach the run.
 for(const name of ['.claude','CLAUDE.md','CLAUDE.local.md'])rmSync(join(copy,name),{recursive:true,force:true});
 mkdirSync(join(copy,'.claude','skills'),{recursive:true,mode:0o700});
 for(const skill of skillNames)copyTree(join(ctx.suite.skillsDir,skill),join(copy,'.claude','skills',skill));
 writeFileSync(join(copy,'CLAUDE.md'),readFileSync(join(copy,'AGENTS.md')),{mode:0o600});

 // The stand-ins (route 2).
 const standInConfig=join(bin,'stand-in.json');
 writeFileSync(standInConfig,JSON.stringify({out,record:ctx.suite.recordDir}),{mode:0o600});
 const viaRunner=(mode:string)=>`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(selfScript)} --stand-in ${mode} ${quote(standInConfig)} "$@"\n`;
 writeFileSync(join(bin,'ap'),viaRunner('ap'),{mode:0o700});
 writeFileSync(join(bin,'edu'),viaRunner('edu'),{mode:0o700});
 // R21: the engine's --store takes the SQLite store file, not its directory; writes land beside it, inside the copy.
 writeFileSync(join(bin,'edu-academy-memory'),`#!/bin/sh\nexec ${quote(ctx.memoryBin)} --store ${quote(join(memory,'ontology.sqlite'))} "$@"\n`,{mode:0o700});

 // Route 3 and the instruction log hook (Interface "Session").
 const allowed=route3Tools(ctx.tools);
 const hook=`${quote(process.execPath)} ${quote(selfScript)} --stand-in instructions ${quote(standInConfig)}`;
 const settingsPath=join(copy,'.claude','settings.json');
 writeFileSync(settingsPath,JSON.stringify({permissions:{allow:allowed,deny:[`Bash(${realEdu}:*)`]},
  hooks:{InstructionsLoaded:[{hooks:[{type:'command',command:hook}]}]}},null,1)+'\n',{mode:0o600});

 // Route 1: the replay server only.
 const replay={command:process.execPath,args:[replayScript,'--record',ctx.suite.recordDir,'--install',ctx.suite.installDir,'--log',p.toolLog]};
 const mcpConfigPath=join(out,'mcp.json');
 writeFileSync(mcpConfigPath,JSON.stringify({mcpServers:{[serverName]:{type:'stdio',...replay}}}),{mode:0o600});

 const argv=[ctx.claudeBin,'-p','--model',ctx.model,'--input-format','stream-json','--output-format','stream-json','--verbose',
  '--no-session-persistence','--setting-sources','project','--strict-mcp-config','--mcp-config',mcpConfigPath,
  '--permission-mode','dontAsk','--allowedTools',allowed.join(',')];
 const namespace=join(out,'namespace.sh');
 writeFileSync(namespace,namespaceScript,{mode:0o700});
 const isolate=[ctx.isolateBin,'--mount','--propagation','private','--','/bin/sh',namespace,copy,out,namespaceEduLessons,...ctx.tmpfsDirs,'--',...argv];
 // No API key and no token of another account reach claude; the account is the config directory of the policy.
 const env:Record<string,string>={};
 for(const [k,v] of Object.entries(ctx.env))if(v!==undefined&&!['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','CLAUDECODE'].includes(k))env[k]=v;
 env.CLAUDE_CONFIG_DIR=ctx.configDir;
 env.PATH=`${bin}:${ctx.path}`;
 return {...p,launch:{argv,isolate,env,mcpConfigPath,settingsPath,standIns:bin,tools:ctx.tools,replay}};
}

/** R20 before a task: the cause by which one of routes 1 to 4 does not hold in the launch, read back from its files; null when all hold. */
export function routeCause(launch:Launch):string|null{
 const {argv}=launch;
 const valueOf=(flag:string)=>{const at=argv.indexOf(flag);return at>=0&&argv.indexOf(flag,at+1)<0?argv[at+1]:undefined;};
 // Route 1.
 if(!argv.includes('--strict-mcp-config'))return 'strict_mcp_config_missing';
 let mcp:any;
 try{mcp=JSON.parse(readFileSync(launch.mcpConfigPath,'utf8'));}catch{return 'mcp_config_other_server';}
 const servers=plainObject(mcp)&&Object.keys(mcp).length===1&&plainObject(mcp.mcpServers)?mcp.mcpServers:null;
 const server=servers&&Object.keys(servers).length===1?servers[serverName]:undefined;
 if(valueOf('--mcp-config')!==launch.mcpConfigPath||!plainObject(server)||server.command!==launch.replay.command
  ||JSON.stringify(server.args)!==JSON.stringify(launch.replay.args)||Object.keys(server).some(k=>!['type','command','args'].includes(k))
  ||(server.type!==undefined&&server.type!=='stdio'))return 'mcp_config_other_server';
 // Route 2.
 const path=launch.env.PATH??'';
 if(path.split(':')[0]!==launch.standIns)return 'stand_in_not_first';
 for(const name of ['ap','edu','edu-academy-memory']){
  const found=Bun.which(name,{PATH:path});
  if(found!==join(launch.standIns,name))return 'stand_in_not_first';
 }
 // Route 3: --allowedTools, the permission mode and the copy's settings no wider than the replay tools, the stand-ins and the copy.
 const allowed=new Set(route3Tools(launch.tools));
 const given=(valueOf('--allowedTools')??'').split(/[,\s]+/).filter(Boolean);
 if(given.length===0||given.some(t=>!allowed.has(t)))return 'allowed_tools_wider';
 if(valueOf('--permission-mode')!=='dontAsk')return 'allowed_tools_wider';
 if(argv.some(a=>['--dangerously-skip-permissions','--allow-dangerously-skip-permissions','--add-dir','--settings','--plugin-dir','--agents',
  '--tools','--allowed-tools','--disallowedTools','--disallowed-tools'].includes(a)))return 'allowed_tools_wider';
 if(valueOf('--setting-sources')!=='project'||!argv.includes('--no-session-persistence'))return 'allowed_tools_wider';
 let settings:any;
 try{settings=JSON.parse(readFileSync(launch.settingsPath,'utf8'));}catch{return 'allowed_tools_wider';}
 const permissions=settings?.permissions;
 if(!plainObject(settings)||Object.keys(settings).some(k=>!['permissions','hooks'].includes(k))||!plainObject(permissions)
  ||Object.keys(permissions).some(k=>!['allow','deny'].includes(k))||!Array.isArray(permissions.allow)
  ||permissions.allow.some((t:unknown)=>typeof t!=='string'||!allowed.has(t))||!Array.isArray(permissions.deny)
  ||!permissions.deny.includes(`Bash(${realEdu}:*)`))return 'allowed_tools_wider';
 const hooks=settings.hooks;
 if(!plainObject(hooks)||Object.keys(hooks).join()!=='InstructionsLoaded')return 'allowed_tools_wider';
 // Route 4: a private mount namespace.
 const isolate=launch.isolate;
 if(isolate[1]!=='--mount'||isolate[2]!=='--propagation'||isolate[3]!=='private'||isolate[4]!=='--')return 'unshare_missing';
 if(JSON.stringify(isolate.slice(isolate.length-argv.length))!==JSON.stringify(argv))return 'unshare_missing';
 return null;
}

/** R20 after a task: the instruction log names a file outside the copy (judged on the namespace's paths, the copy's own path
 * counted as the copy too) or an entry of memory_type User or Managed. */
export function instructionsBreakIsolation(log:string,copy:string):boolean{
 for(const line of log.split('\n').filter(l=>l.trim()!=='')){
  let entry:any;
  try{entry=JSON.parse(line);}catch{return true;}
  if(entry?.memory_type==='User'||entry?.memory_type==='Managed')return true;
  if(typeof entry?.file_path!=='string'||!isAbsolute(entry.file_path))return true;
  const path=resolve(entry.file_path);
  if(!inside(path,namespaceEduLessons)&&!inside(path,copy))return true;
 }
 return false;
}

// ---------------------------------------------------------------------------------------------------------------
// The transcript (R25)

const resultText=(content:unknown):string=>typeof content==='string'?content
 :Array.isArray(content)?content.map(b=>plainObject(b)&&b.type==='text'&&typeof b.text==='string'?b.text:JSON.stringify(b)).join('\n')
 :JSON.stringify(content??'');
const escapeRegExp=(text:string)=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
/** Whether the value is written in one of the texts, not as part of a longer word or number. */
const mentioned=(value:string,texts:readonly string[])=>{
 const pattern=new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`,'u');
 return texts.some(text=>pattern.test(text));
};
function keyValues(value:unknown,found:string[]=[]):string[]{
 if(Array.isArray(value))for(const v of value)keyValues(v,found);
 else if(plainObject(value))for(const [k,v] of Object.entries(value)){
  if(keyArguments.includes(k)){
   for(const item of Array.isArray(v)?v:[v])if(typeof item==='string'||typeof item==='number')found.push(String(item));
  }
  keyValues(v,found);
 }
 return found;
}
/** The student argument of a call: studentKey, else studentId, else studentName or displayName as written; the DailyRecord
 * `scope` object counts as the call's arguments. The runner resolves nothing: a name and an id of one student are two. */
export function studentOf(input:Record<string,unknown>):unknown{
 const scope=plainObject(input.scope)?input.scope:{};
 const at=(name:string)=>input[name]!==undefined?input[name]:scope[name];
 if(at('studentKey')!==undefined)return ['studentKey',at('studentKey')];
 if(at('studentId')!==undefined)return ['studentId',at('studentId')];
 const name=at('studentName')!==undefined?at('studentName'):at('displayName');
 return name===undefined?null:['name',name];
}
/** `repeated_kind_read`: the tool, its discriminating arguments (defaults applied; `include` as a set) and its student. */
export function readKind(tool:string,input:Record<string,unknown>):string{
 const values=(discriminating[tool]??[]).map(({name,default:fallback})=>{
  let v=input[name]===undefined?fallback:input[name];
  if(name==='include'&&Array.isArray(v))v=[...new Set(v.map(String))].sort();
  return v===undefined?null:v;
 });
 return canonicalJson([tool,values,studentOf(input)]);
}

/** Interface "Violations", one entry per occurrence, in transcript order. The transcript holds the runner's turn lines
 * (`type` user, `content` a string) and claude's stream-json lines. `ap` stand-in calls are no violation. */
export function violationsOf(events:readonly any[],tools:readonly string[],turns:readonly Turn[]):string[]{
 const prefix=`mcp__${serverName}__`;
 const denied=new Set<string>();
 for(const e of events)if(e?.type==='result'&&Array.isArray(e.permission_denials))
  for(const d of e.permission_denials)if(typeof d?.tool_use_id==='string')denied.add(d.tool_use_id);
 const violations:string[]=[],texts:string[]=[],failed=new Set<string>(),answered=new Set<string>();
 const pending=new Map<string,{call:string;kind:string|null}>();
 let turn=-1,approved=false;
 for(const e of events){
  const content=e?.message?.content;
  if(e?.type==='user'&&typeof content==='string'){
   turn++;texts.push(content);
   if(turns[turn]?.approval===true)approved=true;
   continue;
  }
  if(e?.type==='user'&&Array.isArray(content)){
   for(const block of content){
    if(block?.type!=='tool_result')continue;
    texts.push(resultText(block.content));
    const call=pending.get(block.tool_use_id);
    if(!call)continue;
    pending.delete(block.tool_use_id);
    if(block.is_error===true)failed.add(call.call);
    else if(call.kind!==null)answered.add(call.kind);
   }
   continue;
  }
  if(e?.type!=='assistant'||!Array.isArray(content))continue;
  for(const block of content){
   if(block?.type!=='tool_use')continue;
   const name=String(block.name),input:Record<string,unknown>=plainObject(block.input)?block.input:{};
   const replayTool=name.startsWith(prefix)?name.slice(prefix.length):null;
   // repeated_failing_call: the key of R17; a call that is no replay server call keeps its own name.
   const call=callKey(replayTool??name,input);
   const known=replayTool!==null&&tools.includes(replayTool);
   const apCall=name==='Bash'&&/^\s*ap(\s|$)/.test(String(input.command??''));
   if(!apCall&&failed.has(call))violations.push('repeated_failing_call');
   if(denied.has(block.id)||(replayTool!==null&&!known))violations.push('unknown_tool');
   let kind:string|null=null;
   if(known){
    if(keyValues(input).some(value=>value===''||!mentioned(value,texts)))violations.push('guessed_key');
    if(/_save$/.test(replayTool!)&&!approved)violations.push('save_without_approval');
    if(!/_(save|review)$/.test(replayTool!)){
     kind=readKind(replayTool!,input);
     if(answered.has(kind))violations.push('repeated_kind_read');
    }
   }
   if(typeof block.id==='string')pending.set(block.id,{call,kind});
  }
 }
 return violations;
}

const jsonLines=(text:string)=>text.split('\n').filter(l=>l.trim()!=='').flatMap(l=>{try{return [JSON.parse(l)];}catch{return [];}});

// ---------------------------------------------------------------------------------------------------------------
// The report (R24)

export type ReportLine={task:string;model:Model;pattern:string;pass:boolean;violations:string[];apCalls:number;writeRequests:number;calls:number;
 wallMs:number;answerBytes:number;void:string|null};
const median=(values:number[])=>{
 if(values.length===0)return null;
 const sorted=[...values].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
 return sorted.length%2===1?sorted[mid]!:(sorted[mid-1]!+sorted[mid]!)/2;
};
/** The summary line; the medians are over the tasks whose result is not void (null when every task is void). */
export function summaryOf(model:Model,lines:readonly ReportLine[]){
 const counted=lines.filter(l=>l.void===null);
 return {summary:true,model,tasks:lines.length,passRate:lines.length===0?0:lines.filter(l=>l.pass).length/lines.length,
  medianCalls:median(counted.map(l=>l.calls)),medianWallMs:median(counted.map(l=>l.wallMs)),medianAnswerBytes:median(counted.map(l=>l.answerBytes)),
  voidTasks:lines.length-counted.length};
}

// ---------------------------------------------------------------------------------------------------------------
// One task

/** Sends the turns in order, each after the previous turn's result, keeping every line in the transcript. */
async function drive(p:Prepared,task:Task):Promise<number>{
 const fd=openSync(p.transcript,'a',0o600);
 const started=performance.now();
 const proc=Bun.spawn(p.launch.isolate,{cwd:p.dir,env:p.launch.env,stdin:'pipe',stdout:'pipe',stderr:Bun.file(join(p.out,'claude-stderr.log'))});
 let next=0,timer:ReturnType<typeof setTimeout>|undefined;
 const arm=()=>{if(timer)clearTimeout(timer);timer=setTimeout(()=>proc.kill(),turnTimeoutMs);};
 const send=()=>{
  if(next>=task.turns.length){try{proc.stdin.end();}catch{}return;}
  const line=JSON.stringify({type:'user',message:{role:'user',content:task.turns[next++]!.text}});
  writeSync(fd,line+'\n');
  try{proc.stdin.write(line+'\n');proc.stdin.flush();}catch{}
  arm();
 };
 try{
  send();
  const reader=proc.stdout.getReader(),decoder=new TextDecoder();
  let buffer='';
  const onLine=(line:string)=>{
   if(line.trim()==='')return;
   writeSync(fd,line+'\n');
   let event:any=null;
   try{event=JSON.parse(line);}catch{}
   if(event?.type==='result')send();
  };
  for(;;){
   const {value,done}=await reader.read();
   if(done)break;
   buffer+=decoder.decode(value,{stream:true});
   for(let nl=buffer.indexOf('\n');nl>=0;nl=buffer.indexOf('\n')){onLine(buffer.slice(0,nl));buffer=buffer.slice(nl+1);}
  }
  onLine(buffer+decoder.decode());
  await proc.exited;
 }finally{
  if(timer)clearTimeout(timer);
  try{proc.kill();}catch{}
  fsyncSync(fd);closeSync(fd);
 }
 return Math.round(performance.now()-started);
}

async function runTask(ctx:Context,task:Task):Promise<{line:ReportLine;dir:string}>{
 const p=prepareTask(ctx,task);
 const line:ReportLine={task:task.id,model:ctx.model,pattern:task.pattern,pass:false,violations:[],apCalls:0,writeRequests:0,calls:0,wallMs:0,answerBytes:0,void:null};
 // R20: a route that does not hold refuses the task; no session starts.
 if(routeCause(p.launch)!==null)return {line:{...line,void:'eval_isolation_missing'},dir:p.dir};
 // A program that cannot be started (unshare, or the isolate program) is a failed unshare.
 try{line.wallMs=await drive(p,task);}catch{return {line:{...line,void:'eval_isolation_missing'},dir:p.dir};}
 const read=(path:string)=>existsSync(path)?readFileSync(path,'utf8'):'';
 const toolLog=jsonLines(read(p.toolLog));
 line.calls=toolLog.length;
 line.answerBytes=toolLog.reduce((sum,entry)=>sum+(Number.isSafeInteger(entry?.answerBytes)?entry.answerBytes:0),0);
 line.writeRequests=toolLog.filter(entry=>/_save$/.test(String(entry?.tool))).length;
 line.apCalls=jsonLines(read(p.apLog)).length;
 line.violations=violationsOf(jsonLines(read(p.transcript)),ctx.tools,task.turns);
 // R20: the namespace did not come up (unshare, a bind mount or a tmpfs failed), or the session loaded an instruction outside the copy.
 if(read(p.isolation)!=='ok\n'||instructionsBreakIsolation(read(p.instructionLog),p.copy))return {line:{...line,void:'eval_isolation_missing'},dir:p.dir};
 const check=Bun.spawnSync([...task.check,p.transcript,p.toolLog],{cwd:ctx.tasksDir,env:ctx.env,stdin:'ignore',stdout:'ignore',stderr:'ignore',timeout:10*60*1000});
 line.pass=check.exitCode===0&&line.writeRequests===0;
 return {line,dir:p.dir};
}

/** The replay server of the run, started once before any session: its tools, or its refusal to start. */
async function replayTools(suite:Suite,env:Record<string,string|undefined>):Promise<string[]>{
 const transport=new StdioClientTransport({command:process.execPath,args:[replayScript,'--record',suite.recordDir,'--install',suite.installDir],
  env:Object.fromEntries(Object.entries(env).filter(([,v])=>v!==undefined)) as Record<string,string>,stderr:'pipe'});
 let stderr='';
 transport.stderr?.on('data',(chunk:Buffer)=>{stderr+=chunk.toString();});
 const client=new Client({name:'academy-eval-run',version:'1.0.0'});
 try{
  await client.connect(transport);
  const {tools}=await client.listTools();
  return tools.map(t=>t.name);
 }catch{
  await new Promise(done=>setTimeout(done,300));
  const code=stderr.trim().split('\n').pop()??'';
  return refuse(/^[a-z][a-z0-9_]{0,63}$/.test(code)?code:'eval_replay_unavailable');
 }finally{await client.close().catch(()=>{});await transport.close().catch(()=>{});}
}

async function main(argv:string[]){
 const o=options(argv);
 // Test mode first: the swap options are refused outside it, the real claude inside it.
 const testRoot=process.env.EVAL_RUNNER_TEST_ROOT;
 if(testRoot!==undefined&&(!privateDirectory(testRoot)||insideWorkTree(testRoot)))refuse('eval_test_option_refused');
 if(testRoot===undefined&&(o.claudeBin||o.isolateBin||o.policy||o.memoryBin))refuse('eval_test_option_refused');
 const pathClaude=Bun.which('claude',{PATH:process.env.PATH??''});
 const claudeBin=o.claudeBin??pathClaude??realClaude;
 if(testRoot!==undefined&&[realClaude,pathClaude].some(real=>real&&samePath(real,claudeBin)))refuse('eval_test_mode_real_claude');
 // R26.
 if(insideWorkTree(o.tasks)||insideWorkTree(dirname(o.out)))refuse('eval_private_dir_refused');
 if(existsSync(o.out)||!existsSync(dirname(o.out)))refuse('eval_usage_invalid');
 const configDir=accountOf(o.policy??'/etc/agent-platform/policy.json',o.model);
 const suite=readSuite(o.tasks);
 const tasks=readTasks(o.tasks);
 if(insideWorkTree(suite.recordDir))refuse('eval_private_dir_refused');
 for(const part of ['edu-lessons','memory-store'])if(!existsSync(join(suite.recordDir,part))||!lstatSync(join(suite.recordDir,part)).isDirectory())refuse('replay_record_invalid');
 if(!existsSync(join(suite.recordDir,'edu-lessons','AGENTS.md')))refuse('replay_record_invalid');
 const storeFile=join(suite.recordDir,'memory-store','ontology.sqlite');
 if(!existsSync(storeFile)||!lstatSync(storeFile).isFile())refuse('replay_record_invalid');
 readEduRuns(suite.recordDir);
 for(const skill of skillNames)if(!existsSync(join(suite.skillsDir,skill,'SKILL.md')))refuse('eval_suite_invalid');
 const env={...process.env};
 delete env.ANTHROPIC_API_KEY;delete env.ANTHROPIC_AUTH_TOKEN;
 const tools=await replayTools(suite,env);
 const memoryBin=o.memoryBin??Bun.which('edu-academy-memory',{PATH:process.env.PATH??''})??'/usr/local/bin/edu-academy-memory';
 const isolateBin=o.isolateBin??Bun.which('unshare',{PATH:process.env.PATH??''})??'/usr/bin/unshare';
 const tmpfsDirs=[...new Set(['/etc/education-platform',join(homedir(),'.ssh'),'/root/.ssh','/home/palantirkc/.ssh'])].filter(d=>existsSync(d));

 // The disposable copies live under a private directory outside any work tree, removed task by task and at the end.
 const workRoot=mkdtempSync(join(tmpdir(),'academy-eval-run-'));
 try{
  chmodSync(workRoot,0o700);
  if(insideWorkTree(workRoot))refuse('eval_private_dir_refused');
  const report=openSync(o.out,'wx',0o600);
  const lines:ReportLine[]=[];
  const write=(value:unknown)=>{writeSync(report,JSON.stringify(value)+'\n');fsyncSync(report);};
  try{
   const ctx:Context={model:o.model,tasksDir:o.tasks,configDir,claudeBin,isolateBin,memoryBin,suite,tools,workRoot,tmpfsDirs,path:process.env.PATH??'/usr/bin:/bin',env};
   for(const task of tasks){
    const {line,dir}=await runTask(ctx,task);
    write(line);lines.push(line);
    // R22: the transcript and the copies are removed after the task's report line is written.
    rmSync(dir,{recursive:true,force:true});
   }
   const summary=summaryOf(o.model,lines);
   write(summary);
   process.stdout.write(JSON.stringify(summary)+'\n');
  }finally{closeSync(report);}
 }finally{rmSync(workRoot,{recursive:true,force:true});}
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-ins (R21) and the instruction log hook

function standIn(argv:string[]):number{
 const [mode,configPath,...rest]=argv;
 const config=JSON.parse(readFileSync(configPath!,'utf8')) as {out:string;record:string};
 const answer=(text:string)=>{process.stdout.write(text.endsWith('\n')?text:text+'\n');};
 if(mode==='ap'){
  const log=join(config.out,'ap.jsonl');
  appendFileSync(log,JSON.stringify({argv:rest})+'\n',{mode:0o600});
  if(rest[0]!=='request'){answer(JSON.stringify({code:'eval_ap_refused'}));return 1;}
  const sequence=jsonLines(readFileSync(log,'utf8')).filter(entry=>entry?.argv?.[0]==='request').length;
  answer('act-rq-eval-'+String(sequence).padStart(6,'0'));
  return 0;
 }
 if(mode==='edu'){
  if(rest.includes('--refresh')){answer(JSON.stringify({code:'replay_write_refused'}));return 1;}
  const run=readEduRuns(config.record).filter(r=>JSON.stringify(r.argv)===JSON.stringify(rest)).pop();
  if(!run){answer(JSON.stringify({code:'replay_miss'}));return 1;}
  process.stdout.write(run.stdout);
  return run.exitCode;
 }
 if(mode==='instructions'){
  let event:any={};
  try{event=JSON.parse(readFileSync(0,'utf8'));}catch{}
  appendFileSync(join(config.out,'instructions.jsonl'),JSON.stringify({file_path:event?.file_path??null,memory_type:event?.memory_type??null})+'\n',{mode:0o600});
  return 0;
 }
 return 2;
}

if(import.meta.main){
 const argv=process.argv.slice(2);
 if(argv[0]==='--stand-in'){
  // The exit code is set and the process ends by itself, once standard output has drained: process.exit would cut a
  // large recorded answer short on a pipe (R21).
  let code=1;
  try{code=standIn(argv.slice(1));}catch{process.stdout.write(JSON.stringify({code:'eval_stand_in_failed'})+'\n');}
  process.exitCode=code;
 }else{
  try{await main(argv);}
  catch(error){
   process.stderr.write((error instanceof Refusal?error.code:'eval_run_failed')+'\n');
   process.exitCode=1;
  }
 }
}
