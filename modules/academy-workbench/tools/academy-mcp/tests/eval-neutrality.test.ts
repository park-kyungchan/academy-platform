import {afterAll,beforeAll,expect,test} from 'bun:test';
import {rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {bridgeEntry,neutralityReads,privateDir,recordFiles,scratch} from './eval-fixtures.ts';
import {neutralityRun} from './eval-neutrality-scenario.ts';

// specs/academy-mcp/eval-replay.md R6 and R7, on the neutrality fixture (tests/eval-neutrality-scenario.ts): the
// bridge and every endpoint process load tests/eval-neutrality-preload.ts, so the clock, performance.now and every
// random function are fixed. The LMS requests are those the fixture endpoints record (tests/eval-fixture-endpoint.ts),
// as in tool-surface.md R4.
//
// The golden transcript tests/fixtures/eval-neutrality/requests.txt is the request transcript of the 22-tool surface: each read of
// neutralityReads reaches endpoint `dailyrecord` under its own tool name with its arguments unchanged (no composition, no
// routing, no added member), and the bridge's own academy_runtime_identity reaches no endpoint. U6 regenerates it with
//   bun tests/eval-neutrality-golden.ts src/neutral-server.ts tests/fixtures/eval-neutrality/requests.txt
// (run in modules/academy-workbench/tools/academy-mcp) when the replay upgrade changes the reads.
const golden=resolve(import.meta.dir,'fixtures/eval-neutrality/requests.txt');
let S:string;
beforeAll(async()=>{S=await scratch('academy-eval-neutrality-');});
afterAll(async()=>{await rm(S,{recursive:true,force:true});});

/** The attribution members pid, ppid and parentCommand masked, also inside a JSON text. */
function mask(value:unknown):unknown{
 if(Array.isArray(value))return value.map(mask);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,
  ['pid','ppid','parentCommand'].includes(k)?'masked':k==='text'&&typeof v==='string'?maskText(v):mask(v)]));
 return value;
}
function maskText(text:string){try{return JSON.stringify(mask(JSON.parse(text)));}catch{return text;}}
const identityView=(a:{tool:string;arguments:Record<string,unknown>})=>a.tool==='academy_runtime_identity';

test('eval_neutral_requests_without_record_dir_equal_the_golden_transcript',async()=>{
 const run=await neutralityRun(join(S,'golden'),bridgeEntry);
 expect(run.requests.length).toBeGreaterThan(0);
 expect(run.requests).toBe(readFileSync(golden,'utf8'));
},180000);

test('eval_neutral_answers_equal_with_and_without_record_dir',async()=>{
 const record=await privateDir(join(S,'record'));
 const unset=await neutralityRun(join(S,'unset'),bridgeEntry);
 const set=await neutralityRun(join(S,'set'),bridgeEntry,{ACADEMY_MCP_RECORD_DIR:record});
 expect(recordFiles(record)).toHaveLength(neutralityReads.length);
 expect(set.requests).toBe(unset.requests);
 const bytes=(run:typeof set)=>run.answers.filter(a=>!identityView(a)).map(a=>({tool:a.tool,arguments:a.arguments,answer:JSON.stringify(mask(a.answer))}));
 expect(bytes(set)).toEqual(bytes(unset));
 expect(bytes(set)).toHaveLength(neutralityReads.length-1);
},180000);
