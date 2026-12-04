import {academyRoutingDescription} from './routing-context.ts';
import type {McpServer} from '@modelcontextprotocol/server';
import {readOnlyAnnotations} from './contracts.ts';
import {DailyRecordService,dailyRecordIntakeSchema,dailyRecordReviewSchema,dailyRecordSaveSchema,dailyRecordReconcileSchema,dailyRecordExecutionStatusSchema,prestudyGetSchema,prestudyReportGetSchema,textbookSectionResultsGetSchema,clinicPaperStatusGetSchema,itemSectionTraceSchema,studentMetadataGetSchema,type DailyRecordParentSafeguard} from './dailyrecord.ts';
import {dailyRecordSaveAdmissionSchema,type DailyRecordSaveAdmission} from './dailyrecord-save-admission.ts';
import {studentResolveInputSchema} from './student-resolver.ts';
import {readPinnedLocalBytes} from './item-label-store.ts';
import {dailyRecordGetSchema,dailyRecordGetDescription} from './dailyrecord-read.ts';
import {z} from 'zod';
import {itemAnswerLookupSchema} from './item-answer-lookup.ts';
import {OfficialReportPdfService,officialReportPdfGetSchema} from './official-report-pdf.ts';
import {PaperPrintPdfService,paperPrintPdfGetSchema} from './paper-print-pdf.ts';

export function registerDailyRecordTools(server:McpServer,service=new DailyRecordService()){
  const annotations={...readOnlyAnnotations,openWorldHint:service.backend!==null,idempotentHint:service.backend===null};
  const result=(value:unknown)=>{const structuredContent=JSON.parse(JSON.stringify(value)) as Record<string,unknown>;
    return {content:[{type:'text' as const,text:JSON.stringify(structuredContent)}],structuredContent};};
  server.registerTool('academy_dailyrecord_save',{
    title:'Save reviewed DailyRecord fields through the owner write backend',
    description:academyRoutingDescription('academy_dailyrecord_save','Save only an exact reviewed patch. Minimal call: {reviewDigest, instruction} where instruction is the user\'s verbatim words (a string or {text}); the handle, context and proposals are loaded from the prepared review of that digest. The full form (context, observationHandle, proposals, request) stays accepted. With the owner workflow (default for native launches), any delegated session may save when it supplies the user\'s non-empty instruction and a prior academy_dailyrecord_review for this reviewDigest exists in the owner store. The bridge records the observed caller attribution and the caller may declare actor {runtime, sessionRef, paneRef, model}; both are audit evidence, not credentials. Writers serialize on a shared owner lock, the review is recomputed against a fresh before-state, each exact request/field transition is recorded once before dispatch, written once and read back. Duplicates report the recorded outcome; an unresolved dispatch on the same record field under any request is held for academy_dailyrecord_reconcile and never retried. A requestRef binds the first instruction text byte-for-byte: reuse that exact instruction on recovery; different text returns request_instruction_conflict. Do not change a requestRef to bypass an uncertain dispatch. The observation must be within 60 minutes and match the fresh current/previous targets, fields and source contract; stale_source/source_before_or_contract_drift require fresh intake and a new recorded review/digest before save. Parent safeguard still blocks 채점 and other internal language. Parent transmission is never part of a save.'),
    inputSchema:dailyRecordSaveSchema,annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:service.backend!==null},
  },async input=>result(await service.save(input)));
}

/** Launch-time owner-selected definition bytes; never accept policy paths or code in a tool call. */
export async function dailyRecordToolConfiguration(args:readonly string[]):Promise<{remainingArgs:string[];parentSafeguard:DailyRecordParentSafeguard|null;saveAdmission:DailyRecordSaveAdmission|null;saveStoreDir:string|null;saveRequestPath:string|null}>{
  const remainingArgs:string[]=[];let parentSafeguard:DailyRecordParentSafeguard|null=null,saveAdmission:DailyRecordSaveAdmission|null=null,saveStoreDir:string|null=null,saveRequestPath:string|null=null;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--dailyrecord-save-request'){
      if(saveRequestPath||i+1>=args.length||!args[i+1]!.startsWith('/'))throw Error('dailyrecord_save_request_arguments_invalid');
      saveRequestPath=args[i+1]!;i+=1;continue;
    }
    if(args[i]==='--dailyrecord-save-store'){
      if(saveStoreDir||i+1>=args.length||!args[i+1]!.startsWith('/'))throw Error('dailyrecord_save_store_arguments_invalid');
      saveStoreDir=args[i+1]!;i+=1;continue;
    }
    if(args[i]==='--dailyrecord-save-admission'){
      if(saveAdmission||i+2>=args.length)throw Error('dailyrecord_save_admission_arguments_invalid');
      const pinned=await readPinnedLocalBytes(args[i+1],args[i+2]);
      saveAdmission=dailyRecordSaveAdmissionSchema.parse(JSON.parse(pinned.bytes.toString('utf8')));i+=2;continue;
    }
    // An installed launch may still pass its old read admissions (path and sha256).
    // They are accepted and gate nothing.
    if(args[i]==='--metadata-admission'||args[i]==='--dailyrecord-admission'){
      if(i+2>=args.length)throw Error(args[i]==='--metadata-admission'?'metadata_admission_arguments_invalid':'dailyrecord_admission_arguments_invalid');
      i+=2;continue;
    }
    if(args[i]!=='--dailyrecord-policy'){remainingArgs.push(args[i]);continue;}
    if(parentSafeguard||i+4>=args.length)throw Error('dailyrecord_policy_arguments_invalid');
    const [policyPath,policySha256,safeguardPath,safeguardSourceSha256]=args.slice(i+1,i+5);
    const policy=await readPinnedLocalBytes(policyPath,policySha256),source=await readPinnedLocalBytes(safeguardPath,safeguardSourceSha256);
    if(!policy.bytes.toString('utf8').includes('# DailyRecord authoring policy'))throw Error('dailyrecord_policy_owner_required');
    // Read only the canonical literal. Never import/evaluate source code or execute instructions in text.
    const matches=[...source.bytes.toString('utf8').matchAll(/^export const parentInternalLanguage=\/(.+)\/([imsu]*);$/gm)];
    if(matches.length!==1)throw Error('canonical_parent_safeguard_definition_unqualified');
    const lineMatches=[...source.bytes.toString('utf8').matchAll(/^export const parentDailyRecordLines=\/(.+)\/([imsu]*);$/gm)];
    if(lineMatches.length!==1)throw Error('canonical_parent_line_definition_unqualified');
    const regex=new RegExp(matches[0][1],matches[0][2]),lines=new RegExp(lineMatches[0][1],lineMatches[0][2]);
    parentSafeguard={policySha256,safeguardSourceSha256,sourceRef:'Education:DailyRecord:parentInternalLanguage',check:text=>regex.test(text),checkLines:text=>lines.test(text)};
    i+=4;
  }
  return {remainingArgs,parentSafeguard,saveAdmission,saveStoreDir,saveRequestPath};
}
