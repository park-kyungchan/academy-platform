import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

/**
 * Read-only view of the attempt ledger of edu-ops gate G3 (specs/edu-ops/dailyrecord-g3.md R3): one file per physical record field,
 * <root>/attempts/<studentKey>-<field>-<effectRecordKey>.json, open until its effect is settled. The legacy save holds on an open G3
 * attempt of the same record field exactly as on an unresolved dispatch of its own store (unresolvedOnField), so neither path can
 * write a field the other left unsettled. The root is the worker store's edu-ops-dailyrecord directory; EDU_OPS_DAILYRECORD_LEDGER_ROOT
 * names another one (tests). Nothing is written.
 */
export const G3_LEDGER_ROOT_DEFAULT='/var/lib/academy-read/edu-ops/edu-ops-dailyrecord';
export function g3AttemptOpen(studentKey:string,field:string,effectRecordKey:string,root:string=process.env.EDU_OPS_DAILYRECORD_LEDGER_ROOT||G3_LEDGER_ROOT_DEFAULT):boolean{
  if(!/^[1-9][0-9]{0,15}$/.test(studentKey)||!/^[A-Za-z]{1,40}$/.test(field)||!/^[1-9][0-9]{0,15}$/.test(effectRecordKey))return false;
  let text:string;
  try{text=readFileSync(resolve(root,'attempts',studentKey+'-'+field+'-'+effectRecordKey+'.json'),'utf8');}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    // No file (or no ledger at all): no G3 attempt. Any other read failure is not proof of a settled effect.
    return !(code==='ENOENT'||code==='ENOTDIR');
  }
  try{return (JSON.parse(text) as {status?:unknown}).status!=='settled';}catch{return true;}
}
