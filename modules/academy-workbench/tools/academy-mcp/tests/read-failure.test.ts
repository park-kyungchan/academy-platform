import {expect,test} from 'bun:test';
import {z} from 'zod';
import {publicReadFailure,publicFailureFromData,coverageNotice,structuredFailure,type CauseClass,type CoverageNotice} from '../src/read-failure.ts';
import {StaleSessionError} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {qualifyExamRequest} from '../../../../../apps/academy/dc-gang-a/src/lms/examPaperWrite.ts';
import {DailyRecordService} from '../src/dailyrecord.ts';
import {backend,context} from './dailyrecord-fixture.ts';
import {installStdioDiagnostics} from '../src/stdio-diagnostics.ts';
test('typed public categories survive service serialization without arbitrary exception payloads',async()=>{
 for(const [message,category] of [['script_digest_drift','contract_drift'],['native_metadata_method_unavailable','endpoint_absence'],['native_dailyrecord_scope_refused','policy_denial'],['native_dated_name_ambiguous','identity_ambiguity'],['private_secret_snake_case','upstream_unavailable']] as const){
  const service=new DailyRecordService(backend(()=>{throw Error(message);}));const result=await service.intake({context:context()});
  expect(result.sourceAvailability).toBe('unavailable');expect(result.blockers[0]).toBe(message==='private_secret_snake_case'?'dailyrecord_source_unqualified_no_automatic_retry':message);expect(JSON.stringify(result)).not.toContain('private_secret_snake_case');expect(publicReadFailure(Error(message)).category).toBe(category);
 }
 expect(publicReadFailure(new SyntaxError('PRIVATE_PAYLOAD'))).toMatchObject({category:'malformed_response',causeClass:'parser_drift'});
});
test('stdio diagnostics are explicit, bounded and never include exception contents',()=>{
 const server:{onerror?:(error:Error)=>void}={},lines:string[]=[];installStdioDiagnostics(server,s=>lines.push(s));
 for(let i=0;i<30;i++)server.onerror!(Error('PRIVATE_FRAME_CANARY'));
 expect(lines).toHaveLength(16);expect(lines.join('')).not.toContain('PRIVATE_FRAME_CANARY');expect(JSON.parse(lines[0]).category).toBe('protocol');
});
test('tool_surface_r5_structured_refusal_cause_classes maps every failure class cleanly without F02 drift',()=>{
 const cases:[unknown,CauseClass,string][]=[
  [new StaleSessionError('direct_stale_session'),'system_error','authentication_required'],
  [Error('authentication_required'),'system_error','authentication_required'],
  [Error('roster_answer_malformed'),'parser_drift','roster_answer_malformed'],
  [Error('json_envelope_malformed'),'parser_drift','json_envelope_malformed'],
  [new SyntaxError('bad json'),'parser_drift','source_response_malformed'],
  [z.string().safeParse(123).error,'parser_drift','source_response_malformed'],
  [Error('archived_book_no_unrecorded'),'no_data','archived_book_no_unrecorded'],
  [Error('item_label_not_found'),'no_data','item_label_not_found'],
  [Error('unknown_item_label'),'no_data','unknown_item_label'],
  [Error('tool_input_invalid'),'invalid_input','tool_input_invalid'],
  [Error('prior_teacher_scope_forbidden'),'permission_block','prior_teacher_scope_forbidden'],
  [Error('write_forbidden'),'permission_block','write_forbidden'],
 ];
 for(const [err,causeClass,code] of cases){
  const out=publicReadFailure(err);
  expect(out.causeClass).toBe(causeClass);
  expect(out.code).toBe(code);
  expect(Array.isArray(out.checked)&&out.checked.length>0).toBe(true);
  expect(typeof out.nextAction==='string'&&out.nextAction.length>0).toBe(true);
  expect(out.automaticRetryAllowed).toBe(false);
 }
 expect(publicFailureFromData({code:'archived_book_no_unrecorded',checked:['GetMyCourseList','book-keys-cache']})).toMatchObject({
  causeClass:'no_data',
  code:'archived_book_no_unrecorded',
  checked:['GetMyCourseList','book-keys-cache'],
 });
 const notice:CoverageNotice=coverageNotice('assessments',['new_diag'],true);
 expect(notice).toEqual({complete:false,scope:'assessments',omissions:['new_diag'],truncated:true});
 expect(structuredFailure({causeClass:'no_data',reasonCode:'archived_book_no_unrecorded',checked:['GetMyCourseList'],nextAction:'Supply bookNo'})).toEqual({
  status:'refused',
  causeClass:'no_data',
  reasonCode:'archived_book_no_unrecorded',
  checked:['GetMyCourseList'],
  nextAction:'Supply bookNo',
  automaticRetryAllowed:false,
 });
});
test('examPaperWrite invalid inputs report examPaperWrite.ts locator and invalid_input without leaking clinicPaperWrite.ts',()=>{
 let caught:unknown;
 try{qualifyExamRequest({family:'fa',testName:'Test',testgubunNo:1,start:'2040-01-16T09:00',end:'2040-01-16T10:00',testingMinutes:30,items:[{key:'1',type:'obj'}]});}catch(e){caught=e;}
 const failure=publicReadFailure(caught);
 expect(failure.evidenceLocator).toBe('apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:qualifyExamRequest');
 expect(failure.evidenceLocator).not.toContain('clinicPaperWrite.ts');
 expect(failure.causeClass).toBe('invalid_input');
});
