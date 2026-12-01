import {mock,setSystemTime} from 'bun:test';
import * as fs from 'node:fs';

// The clock of the recording driver in tests/eval-record.test.ts: the driver is launched with this preload and
// EVAL_CLOCK, an ISO 8601 time, outside the lesson window (specs/academy-mcp/eval-replay.md R12) unless a test
// sets one inside it. The live window rule is unchanged; no flag of the driver changes it.
// On non-root CI runners (e.g. GitHub Actions ubuntu-latest), /root is mode 0700 so lstatSync on realEduLessons
// (/root/workspace/work/edu-lessons/...) raises EACCES rather than ENOENT; map that host-layout EACCES to ENOENT
// only under EVAL_CLOCK in tests, keeping production dayFileRefuses() 100% fail-closed.
const clock=process.env.EVAL_CLOCK;
if(clock){
 setSystemTime(new Date(clock));
 const origLstatSync=fs.lstatSync;
 mock.module('node:fs',()=>({
  ...fs,
  lstatSync(path:fs.PathLike,options?:Parameters<typeof fs.lstatSync>[1]){
   try{return origLstatSync(path,options);}catch(error){
    if((error as NodeJS.ErrnoException)?.code==='EACCES'&&String(path).startsWith('/root/workspace/work/edu-lessons/')){
     const enoent=Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(path)}'`),{code:'ENOENT'});
     throw enoent;
    }
    throw error;
   }
  },
 }));
}
