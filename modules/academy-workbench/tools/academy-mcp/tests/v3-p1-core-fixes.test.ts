import {describe,expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EduAcademyMemoryBindingReader} from '../src/historical-binding-reader.ts';
import {NativeDailyRecordBackend} from '../src/native-dailyrecord-backend.ts';
import {persistTextbookPdf} from '../../../../../apps/academy/dc-gang-a/src/lms/textbookCatalogRead';

describe('v3-p1-core-fixes: H2, H3, and textbook PDF persistence',()=>{
  test('h2_historical_binding_reader_supports_studentKey_only_and_skips_empty',async()=>{
    const calls:(readonly string[])[]=[];
    const reader=new EduAcademyMemoryBindingReader(async args=>{
      calls.push(args);
      if(args[0]==='roster')return 'stu-a\tInvented A\n';
      if(args[0]==='show')return 'name: Invented A\nstudent_id: 77001\n';
      if(args[0]==='due')return JSON.stringify({bindings:[{book_no:'2558',course_key:'502',book_label:'Invented Book'}]});
      throw Error('unexpected');
    },()=>'2040-01-15');
    expect(await reader.activeBindings(undefined,undefined)).toEqual([]);
    expect(calls).toHaveLength(0);
    const byKey=await reader.activeBindings(undefined,'77001');
    expect(byKey).toEqual([{bookNo:'2558',courseKey:'502',bookLabel:'Invented Book'}]);
    expect(calls.map(c=>c[0])).toEqual(['roster','show','due']);
  });

  test('h3_native_backend_registerResolvedStudent_and_default_textbook_pdfs_dir',()=>{
    const backend=new NativeDailyRecordBackend(
      {authenticate:async()=>({}),execute:async()=>({dayRecords:[]})} as never,
      {teacherId:'99001',teacherLabel:'Invented Teacher',students:[]} as never,
      ()=>({username:'u',password:'p'}),
    );
    expect(backend.textbookPdfDir.endsWith('/textbook-pdfs')).toBe(true);
    expect(()=>backend.registerResolvedStudent('entity-read-1','77001','Invented Off-Admission','2040-01-15')).not.toThrow();
    expect(()=>backend.registerResolvedStudent('','77001','Invented')).toThrow('native_dailyrecord_scope_refused');
  });

  test('lr7_persistTextbookPdf_atomic_idempotent_and_rejects_symlinks_and_bad_digest',()=>{
    const dir=mkdtempSync(join(tmpdir(),'v3-p1-pdf-'));
    try{
      const bytes=new Uint8Array(Buffer.from('%PDF-1.4\ninvented\n%%EOF\n'));
      const sha256=createHash('sha256').update(bytes).digest('hex');
      const first=persistTextbookPdf(dir,{bytes,sha256,filename:'../sample book.pdf'});
      expect(readFileSync(first)).toEqual(Buffer.from(bytes));
      // Idempotent on identical SHA-256
      const second=persistTextbookPdf(dir,{bytes,sha256,filename:'../sample book.pdf'});
      expect(second).toBe(first);
      // Digest mismatch rejected
      expect(()=>persistTextbookPdf(dir,{bytes,sha256:'0'.repeat(64),filename:'a.pdf'})).toThrow('textbook_pdf_digest_rejected');
      // Symlink directory rejected
      const linkDir=join(dir,'sym');
      symlinkSync(dir,linkDir);
      expect(()=>persistTextbookPdf(linkDir,{bytes,sha256,filename:'a.pdf'})).toThrow('textbook_artifact_directory_rejected');
    }finally{
      rmSync(dir,{recursive:true,force:true});
    }
  });
});
