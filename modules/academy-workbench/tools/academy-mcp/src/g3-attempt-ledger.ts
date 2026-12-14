import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';

/**
 * Read-only view of the attempt ledger of edu-ops gate G3 (specs/edu-ops/dailyrecord-g3.md R3): one file per physical record field,
 * <root>/attempts/<studentKey>-<field>-<effectRecordKey>.json, open until its effect is settled. The legacy save holds on an open G3
 * attempt of the same record field exactly as on an unresolved dispatch of its own store (unresolvedOnField), so neither path can
 * write a field the other left unsettled.
 *
 * The ledger is consulted only when it is injected (DailyRecordWorkflow.g3Ledger): the native launch of dailyrecord-server.ts injects
 * G3_LEDGER_ROOT_DEFAULT; no other launch and no test reads a host path by default. Both writers run as uid 10000 (the edu-ops worker
 * creates the ledger 0700 under its own store; the native endpoint runs as uid 10000 through setpriv, and /var/lib/academy-read gives
 * that uid traverse access), so no permission is granted for it. Nothing is written here.
 */
export const G3_LEDGER_ROOT_DEFAULT='/var/lib/academy-read/edu-ops/edu-ops-dailyrecord';
export interface G3Ledger {
  readonly root:string;
  /** Tests only: the file reader (default readFileSync), to model a ledger that cannot be read. */
  readonly read?:(path:string)=>string;
}
/** absent: no attempt (no file, no ledger); open: an attempt not settled (or a file whose content cannot be parsed);
 * settled: settled; unreadable: the ledger or the file cannot be read (EACCES and every error but ENOENT), never taken for either. */
export type G3AttemptState='absent'|'open'|'settled'|'unreadable';
export function g3AttemptState(ledger:G3Ledger,studentKey:string,field:string,effectRecordKey:string):G3AttemptState{
  if(!/^[1-9][0-9]{0,15}$/.test(studentKey)||!/^[A-Za-z]{1,40}$/.test(field)||!/^[1-9][0-9]{0,15}$/.test(effectRecordKey))return 'absent';
  let text:string;
  try{text=(ledger.read??((p:string)=>readFileSync(p,'utf8')))(resolve(ledger.root,'attempts',studentKey+'-'+field+'-'+effectRecordKey+'.json'));}
  catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?'absent':'unreadable';}
  try{return (JSON.parse(text) as {status?:unknown}).status==='settled'?'settled':'open';}catch{return 'open';}
}
