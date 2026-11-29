import {appendFileSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

// The fake `claude` of tests/eval-runner.test.ts: no model and no network. It records its launch (argv, environment
// names, the copy's settings, CLAUDE.md and skills) under $EVAL_RUNNER_TEST_ROOT/launches, starts the one MCP server of
// --mcp-config with the network guard of tests/network-deny.ts, runs the copy's InstructionsLoaded hook for CLAUDE.md,
// and for each stream-json user turn on standard input performs the steps that $EVAL_RUNNER_TEST_ROOT/fake-claude.json
// names for the task's first turn, writing stream-json lines as `claude -p --output-format stream-json --verbose` does.
const argv=process.argv.slice(2),root=process.env.EVAL_RUNNER_TEST_ROOT!,cwd=process.cwd();
const flag=(name:string)=>argv[argv.indexOf(name)+1]!;
const settings=JSON.parse(readFileSync(join(cwd,'.claude','settings.json'),'utf8'));
const mcpConfig=JSON.parse(readFileSync(flag('--mcp-config'),'utf8'));
mkdirSync(join(root,'launches'),{recursive:true});
writeFileSync(join(root,'launches',`${process.pid}-${Date.now()}.json`),JSON.stringify({argv,cwd,envKeys:Object.keys(process.env).sort(),
 configDir:process.env.CLAUDE_CONFIG_DIR??null,path:process.env.PATH??null,settings,mcpConfig,claudeMd:readFileSync(join(cwd,'CLAUDE.md'),'utf8'),
 skills:readdirSync(join(cwd,'.claude','skills')).sort()}));

const emit=(event:unknown)=>{process.stdout.write(JSON.stringify(event)+'\n');};
const hook=(file_path:string,memory_type:string)=>{
 for(const group of settings.hooks?.InstructionsLoaded??[])for(const h of group.hooks??[])
  Bun.spawnSync(['/bin/sh','-c',h.command],{stdin:Buffer.from(JSON.stringify({hook_event_name:'InstructionsLoaded',file_path,memory_type,load_reason:'session_start'})),
   env:process.env,stdout:'ignore',stderr:'ignore'});
};

const server=mcpConfig.mcpServers.academy_operations;
const transport=new StdioClientTransport({command:server.command,args:['--preload',resolve(import.meta.dir,'network-deny.ts'),...server.args],
 env:process.env as Record<string,string>,stderr:'pipe'});
transport.stderr?.on('data',(chunk:Buffer)=>{appendFileSync(join(root,'replay-stderr.log'),chunk);});
const client=new Client({name:'fictional-eval-model',version:'1.0.0'});
await client.connect(transport);
const tools=(await client.listTools()).tools.map(t=>t.name);
emit({type:'system',subtype:'init',cwd,model:flag('--model'),tools:tools.map(t=>`mcp__academy_operations__${t}`),mcp_servers:[{name:'academy_operations',status:'connected'}]});
hook(join(cwd,'CLAUDE.md'),'Project');

const scenarios=JSON.parse(readFileSync(join(root,'fake-claude.json'),'utf8')) as Record<string,{turns:any[][]}>;
let first:string|null=null,turn=0,ids=0;
async function perform(steps:any[]){
 const denials:unknown[]=[];
 for(const step of steps){
  const id=`toolu_invented_${++ids}`;
  if(step.instruction){hook(step.instruction.file_path,step.instruction.memory_type);continue;}
  if(step.mcp){
   const name=`mcp__academy_operations__${step.mcp}`;
   emit({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id,name,input:step.arguments}]}});
   if(!tools.includes(step.mcp)){
    emit({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:`Error: No such tool available: ${name}`,is_error:true}]}});
    continue;
   }
   const result:any=await client.callTool({name:step.mcp,arguments:step.arguments});
   emit({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:result.content,is_error:result.isError===true}]}});
  }else if(step.bash){
   emit({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id,name:'Bash',input:{command:step.bash}}]}});
   const run=Bun.spawnSync(['/bin/sh','-c',step.bash],{cwd,env:process.env,stdout:'pipe',stderr:'pipe'});
   emit({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:run.stdout.toString()+run.stderr.toString(),is_error:run.exitCode!==0}]}});
  }else if(step.denied){
   emit({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id,name:step.denied,input:step.input}]}});
   emit({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:`Claude requested permissions to use ${step.denied}, but you haven't granted it yet.`,is_error:true}]}});
   denials.push({tool_name:step.denied,tool_use_id:id,tool_input:step.input});
  }
 }
 emit({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'Invented answer.'}]}});
 emit({type:'result',subtype:'success',is_error:false,num_turns:1,result:'Invented answer.',permission_denials:denials});
}

const reader=Bun.stdin.stream().getReader(),decoder=new TextDecoder();
let buffer='';
for(;;){
 const {value,done}=await reader.read();
 if(done)break;
 buffer+=decoder.decode(value,{stream:true});
 for(let nl=buffer.indexOf('\n');nl>=0;nl=buffer.indexOf('\n')){
  const line=buffer.slice(0,nl);buffer=buffer.slice(nl+1);
  if(!line.trim())continue;
  const message=JSON.parse(line);
  const text=String(message.message.content);
  if(first===null)first=text;
  await perform(scenarios[first]?.turns[turn]??[]);
  turn++;
 }
}
await client.close();await transport.close();
process.exit(0);
