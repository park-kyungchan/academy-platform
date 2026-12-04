import {appendFileSync,existsSync,mkdirSync,readFileSync,readdirSync,readlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

// The fake `agy` of tests/eval-runner.test.ts (hydrogen runs): no model, no network, no account. Called as the runner calls agy,
//   --print <text> --output-format stream-json --model <slug> --effort <effort> --mode auto --sandbox --print-timeout 20m [--conversation <id>]
// it records its launch (argv, the HOME's .gemini tree, MCP config, skills, GEMINI.md, the oauth link, environment names) under
// $EVAL_RUNNER_TEST_ROOT/launches-agy, starts the one MCP server of $HOME/.gemini/config/mcp_config.json with the network guard of
// tests/network-deny.ts and performs the steps that $EVAL_RUNNER_TEST_ROOT/fake-claude.json names for the task's first turn and this
// turn (the turn count is kept per conversation under agy-conversations/), writing agy's stream-json events: `init`, `step_update`
// (`step_type` `tool`) twice per tool (running, then done or error) and `result`. The shape of the events is the one the runner assumes
// (Antigravity CLI reference, section 11); a live run is the check of that assumption.
const argv=process.argv.slice(2),root=process.env.EVAL_RUNNER_TEST_ROOT!,cwd=process.cwd(),home=process.env.HOME!;
const flag=(name:string)=>{const at=argv.indexOf(name);return at>=0?argv[at+1]:undefined;};
const text=flag('--print')!;
const gemini=join(home,'.gemini'),config=join(gemini,'config');
const mcpConfig=JSON.parse(readFileSync(join(config,'mcp_config.json'),'utf8'));
mkdirSync(join(root,'launches-agy'),{recursive:true});mkdirSync(join(root,'agy-conversations'),{recursive:true});
const conversation=flag('--conversation')??`conv-${process.pid}`;
const statePath=join(root,'agy-conversations',conversation+'.json');
const state=existsSync(statePath)?JSON.parse(readFileSync(statePath,'utf8')) as {first:string;turn:number}:{first:text,turn:0};
writeFileSync(join(root,'launches-agy',`${process.pid}-${Date.now()}.json`),JSON.stringify({argv,cwd,home,turn:state.turn,conversation,envKeys:Object.keys(process.env).sort(),
 path:process.env.PATH??null,geminiEntries:readdirSync(gemini).sort(),configEntries:readdirSync(config).sort(),skills:readdirSync(join(config,'skills')).sort(),mcpConfig,
 geminiMd:readFileSync(join(cwd,'GEMINI.md'),'utf8'),claudeDir:existsSync(join(cwd,'.claude')),
 oauthLink:readlinkSync(join(gemini,'antigravity-cli','antigravity-oauth-token'))}));

const emit=(event:Record<string,unknown>)=>{process.stdout.write(JSON.stringify({conversation_id:conversation,...event})+'\n');};
const server=mcpConfig.mcpServers.academy_operations;
const transport=new StdioClientTransport({command:server.command,args:['--preload',resolve(import.meta.dir,'network-deny.ts'),...server.args],
 env:process.env as Record<string,string>,stderr:'pipe'});
transport.stderr?.on('data',(chunk:Buffer)=>{appendFileSync(join(root,'replay-stderr.log'),chunk);});
const client=new Client({name:'fictional-eval-model',version:'1.0.0'});
await client.connect(transport);
const tools=(await client.listTools()).tools.map(t=>t.name);
emit({type:'init',model:flag('--model')});

const scenarios=JSON.parse(readFileSync(join(root,'fake-claude.json'),'utf8')) as Record<string,{turns:any[][]}>;
let ids=0;
const step=(name:string,id:string,info:Record<string,unknown>)=>emit({type:'step_update',step_type:'tool',tool_name:name,tool_info:{id,...info}});
for(const s of scenarios[state.first]?.turns[state.turn]??[]){
 const id=`call-${state.turn}-${++ids}`;
 if(s.mcp){
  // Two spellings of an MCP tool name, both read by the runner.
  const name=(ids%2?'mcp_academy_operations_':'academy_operations__')+s.mcp;
  step(name,id,{arguments:s.arguments,status:'running'});
  if(!tools.includes(s.mcp)){step(name,id,{arguments:s.arguments,status:'error',error:`No such tool available: ${s.mcp}`});continue;}
  const result:any=await client.callTool({name:s.mcp,arguments:s.arguments});
  step(name,id,{arguments:s.arguments,status:result.isError===true?'error':'done',...(result.isError===true?{error:result.content}:{result:result.content})});
 }else if(s.bash){
  step('run_command',id,{command:s.bash,status:'running'});
  const run=Bun.spawnSync(['/bin/sh','-c',s.bash],{cwd,env:process.env,stdout:'pipe',stderr:'pipe'});
  step('run_command',id,{command:s.bash,status:run.exitCode===0?'done':'error',result:run.stdout.toString()+run.stderr.toString()});
 }
}
writeFileSync(statePath,JSON.stringify({first:state.first,turn:state.turn+1}));
emit({type:'result',status:'success',response:'Invented answer.',usage:{}});
await client.close();await transport.close();
process.exit(0);
