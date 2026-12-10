import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {paperPrintInputRefusal,savedClinicStudentKey} from '../src/paper-print-input.ts';

describe('academy_paper_print_pdf_get mode checks before any LMS read (pc-paper-executor R3, R3a)',()=>{
  test('paper_print_input_refuses_every_wrong_mix_savedClinic_included',()=>{
    const code=(a:Record<string,unknown>)=>paperPrintInputRefusal(a)?.reasonCode??null;
    expect(code({savedClinic:true,testingNo:'901',studentKey:'770011'})).toBeNull();
    expect(code({savedClinic:true,testingNo:'901',attemptId:'a-1'})).toBe('paper_print_mode_conflict');
    expect(code({savedClinic:true,testingNo:'901',paperNo:'5'})).toBe('paper_print_mode_conflict');
    expect(code({savedClinic:true,testingNo:'901',printCase:'teacher_paper'})).toBe('paper_print_mode_conflict');
    expect(paperPrintInputRefusal({savedClinic:true,attemptId:'a-1',paperNo:'5',printCase:'student_paper'})?.checked).toEqual(['savedClinic','attemptId','paperNo','printCase']);
    expect(code({savedClinic:true,studentKey:'770011'})).toBe('required_member_missing:testingNo');
    expect(code({attemptId:'a-1',testingNo:'901'})).toBe('paper_print_mode_conflict');
    expect(code({paperNo:'5',testingNo:'901'})).toBe('paper_no_testing_no_conflict');
    expect(code({paperNo:'5'})).toBeNull();
    expect(code({attemptId:'a-1'})).toBeNull();
  });

  test('saved_clinic_with_a_student_key_reads_no_roster',async()=>{
    let reads=0;const resolve=async()=>{reads++;return {studentKey:'770099'};};
    expect(await savedClinicStudentKey({studentKey:'770011'},resolve)).toBe('770011');
    expect(await savedClinicStudentKey({studentKey:'770011',studentName:''},resolve)).toBe('770011');
    expect(reads).toBe(0);
    expect(await savedClinicStudentKey({studentName:'Invented Student'},resolve)).toBe('770099');
    expect(await savedClinicStudentKey({studentKey:'770011',studentName:'Invented Student'},resolve)).toBe('770099');
    expect(reads).toBe(2);
  });

  test('both_the_entity_surface_and_the_neutral_bridge_use_the_shared_check',()=>{
    for(const f of ['entity-surface-tools.ts','neutral-server.ts']){
      expect(readFileSync(join(import.meta.dir,'../src',f),'utf8')).toContain('paperPrintInputRefusal(');
    }
  });
});
