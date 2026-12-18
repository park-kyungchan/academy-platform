import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmodSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {DEFAULT_FOLDERS_CONFIG,DEFAULT_RCLONE_CONFIG,classifyRcloneError,driveTarget,loadDriveFolders,removeFromDrive,uploadToDrive,type DriveFolders,type UploadOptions} from '../scripts/academy-gdrive-upload.ts';

// scripts/academy-gdrive-upload.ts (docs/academy-mcp/specs/pc-executor.md PC-R4) against a fake `rclone` shell script: no network, no Drive, no credential.
const script=resolve(import.meta.dir,'../scripts/academy-gdrive-upload.ts');
let base:string,root:string,outside:string,state:string,fake:string,pdf:string,foldersPath:string;
// Synthetic Drive folder IDs: the real ones live only in the host-owned config file, never in this repository.
const BOOK_ID='1TestBookReportFolderId0000000000',CISM_ID='1TestCismFolderId0000000000000000';
const FOLDERS:DriveFolders={bookReport:BOOK_ID,cism:CISM_ID,studentPaperRoot:'04-학생별'};
const savedEnv:Record<string,string|undefined>={};
const ENV_KEYS=['ACADEMY_GDRIVE_UPLOAD_TEST','RCLONE_CONFIG','ACADEMY_GDRIVE_FOLDERS_CONFIG'];
const PDF_BYTES=Buffer.from('%PDF-1.3 invented report bytes');
beforeAll(()=>{
  for(const k of ENV_KEYS){savedEnv[k]=process.env[k];delete process.env[k];}
  process.env.ACADEMY_GDRIVE_UPLOAD_TEST='1';
  base=realpathSync(mkdtempSync(join(tmpdir(),'gdrive-upload-')));
  root=join(base,'official-reports');outside=join(base,'elsewhere');state=join(base,'state');
  for(const d of [root,outside,state])mkdirSync(d,{recursive:true});
  foldersPath=join(base,'gdrive-folders.json');writeFileSync(foldersPath,JSON.stringify({book_report:BOOK_ID,cism:CISM_ID}),{mode:0o600});chmodSync(foldersPath,0o600);
  pdf=join(root,'course_book-430019-20400116T090000Z.pdf');writeFileSync(pdf,PDF_BYTES);
  // The fake keeps its calls in <state>/calls.log; <state>/mode is ok | short | none | dup; <state>/remote.json is the folder listing.
  fake=join(base,'rclone');
  writeFileSync(fake,`#!/bin/sh
S=${state}
printf '%s|%s|%s\\n' "$HOME" "$RCLONE_CONFIG" "$*" >> $S/calls.log
if [ "$1" = copyto ] && [ -f $S/sleep ]; then cat $S/stderr >&2; sleep 5; exit 1; fi
if [ "$1" = copyto ] && [ -f $S/stderr ]; then cat $S/stderr >&2; exit 1; fi
case "$1" in
  mkdir) ;;
  lsjson) if [ -f $S/remote.json ]; then cat $S/remote.json; else echo '[]'; fi ;;
  copyto)
    for a; do last=$a; done
    n=$#; i=0; for a; do i=$((i+1)); if [ $i -eq $((n-1)) ]; then src=$a; fi; done
    name=\${last#*:}; name=\${name##*/}
    size=$(wc -c < "$src" | tr -d ' ')
    mode=$(cat $S/mode 2>/dev/null || echo ok)
    [ "$mode" = short ] && size=$((size-1))
    if [ "$mode" = none ]; then :; else
      printf '[{"Name":"%s","Size":%s,"ID":"FILEID_INVENTED","IsDir":false}' "$name" "$size" > $S/remote.json
      [ "$mode" = dup ] && printf ',{"Name":"%s","Size":%s,"ID":"FILEID_TWO","IsDir":false}' "$name" "$size" >> $S/remote.json
      printf ']' >> $S/remote.json
    fi ;;
  deletefile) echo '[]' > $S/remote.json ;;
  *) exit 3 ;;
esac
`);
  chmodSync(fake,0o755);
});
afterAll(()=>{rmSync(base,{recursive:true,force:true});for(const k of ENV_KEYS){if(savedEnv[k]===undefined)delete process.env[k];else process.env[k]=savedEnv[k];}});
const reset=(mode='ok')=>{for(const f of ['calls.log','remote.json','stderr','sleep'])rmSync(join(state,f),{force:true});writeFileSync(join(state,'mode'),mode);};
const calls=()=>existsSync(join(state,'calls.log'))?readFileSync(join(state,'calls.log'),'utf8').trim().split('\n'):[];
const options=(over:Partial<UploadOptions>={}):UploadOptions=>({kind:'course_book',file:pdf,student:'Invented Student',book:'Invented Book 1-1',period:'2040.01-2040.03',version:'20400116',
  allowRoots:[root],rcloneBin:fake,foldersConfig:foldersPath,...over});

describe('academy-gdrive-upload (PC-R4)',()=>{
  test('pc_executor_pcr4_gdrive_upload_pins_rclone_config_and_verifies_size',async()=>{
    reset();
    const savedConfig=process.env.RCLONE_CONFIG;delete process.env.RCLONE_CONFIG;
    // AGY: a HOME of its own account. The pinned config path is passed anyway, so both sessions read the same config.
    const agyHome=join(base,'agy-home-b');mkdirSync(agyHome);
    const result=await uploadToDrive(options({env:{HOME:agyHome}}));
    if(savedConfig!==undefined)process.env.RCLONE_CONFIG=savedConfig;
    const sha=createHash('sha256').update(PDF_BYTES).digest('hex');
    const name='교재 학습 리포트 Invented Student Invented Book 1-1 2040.01-2040.03 (20400116).pdf';
    expect(result).toEqual({status:'uploaded',driveFileId:'FILEID_INVENTED',fileName:name,folderId:BOOK_ID,bytes:PDF_BYTES.length,sha256:sha});
    const log=calls();
    expect(log.map(l=>l.split('|')[2]!.split(' ')[0])).toEqual(['lsjson','copyto','lsjson']);
    for(const line of log){
      const [home,config,args]=line.split('|');
      expect(config).toBe(DEFAULT_RCLONE_CONFIG);
      expect(args).toContain('--config '+DEFAULT_RCLONE_CONFIG);
      expect(args).toContain('--drive-root-folder-id '+BOOK_ID);
      expect(args).toContain('gdrive-academy:');
      expect(home).toBe(agyHome);
    }
    expect(log[1]).toContain('gdrive-academy:'+name);
  });

  test('pc_executor_pcr4_config_is_overridable_for_tests',async()=>{
    reset();
    const config=join(base,'test.conf');
    const result=await uploadToDrive(options({config}));
    expect(result.status).toBe('uploaded');
    expect(calls().every(l=>l.split('|')[1]===config&&l.includes('--config '+config))).toBe(true);
  });

  test('pc_executor_pcr4_size_mismatch_fails_and_names_both_sizes',async()=>{
    reset('short');
    expect(await uploadToDrive(options())).toMatchObject({status:'failed',reasonCode:'drive_size_mismatch',bytes:PDF_BYTES.length,remoteBytes:PDF_BYTES.length-1});
    reset('none');
    expect(await uploadToDrive(options())).toMatchObject({status:'failed',reasonCode:'drive_readback_missing'});
    reset('dup');
    expect(await uploadToDrive(options())).toMatchObject({status:'failed',reasonCode:'drive_readback_duplicate'});
  });

  test('pc_executor_pcr4_existing_drive_name_is_never_overwritten',async()=>{
    reset();
    expect((await uploadToDrive(options())).status).toBe('uploaded');
    const before=calls().length;
    expect(await uploadToDrive(options())).toMatchObject({status:'failed',reasonCode:'drive_file_exists'});
    expect(calls().slice(before).map(l=>l.split('|')[2]!.split(' ')[0])).toEqual(['lsjson']);
  });

  test('pc_executor_pcr4_source_must_be_a_pdf_under_an_allowed_root',async()=>{
    reset();
    const stray=join(outside,'x.pdf');writeFileSync(stray,PDF_BYTES);
    const link=join(root,'link.pdf');symlinkSync(stray,link);
    const notPdf=join(root,'not.pdf');writeFileSync(notPdf,'plain text, not a pdf');
    const txt=join(root,'x.txt');writeFileSync(txt,PDF_BYTES);
    for(const [file,reasonCode] of [[stray,'source_outside_allowed_roots'],[link,'source_not_regular_file'],[notPdf,'source_not_pdf'],[txt,'source_path_invalid'],
      [join(root,'missing.pdf'),'source_missing'],['relative.pdf','source_path_invalid'],[join(root,'..','elsewhere','x.pdf'),'source_outside_allowed_roots']] as const)
      expect({file,...(await uploadToDrive(options({file})))}).toMatchObject({file,status:'failed',reasonCode});
    // Nothing reached rclone for any of them.
    expect(calls()).toEqual([]);
  });

  test('pc_executor_pcr4_default_roots_are_the_owner_artifacts_and_tmp',async()=>{
    const {DEFAULT_ALLOW_ROOTS}=await import('../scripts/academy-gdrive-upload.ts');
    expect([...DEFAULT_ALLOW_ROOTS]).toEqual(['/opt/data/profiles/dc-gang-a-dev/artifacts/official-reports','/opt/data/profiles/dc-gang-a-dev/artifacts/print-pdfs','/tmp']);
  });

  test('pc_executor_pcr4_drive_names_and_folders_by_kind',()=>{
    expect(driveTarget({kind:'course_book',student:'A',book:'B',period:'P',version:'V'},FOLDERS)).toEqual({fileName:'교재 학습 리포트 A B P (V).pdf',folderId:BOOK_ID});
    expect(driveTarget({kind:'cism',period:'2040-W03',version:'V'},FOLDERS)).toEqual({fileName:'CISM 주간 리포트 2040-W03 (V).pdf',folderId:CISM_ID});
    expect(driveTarget({kind:'student_paper',student:'A',title:'T',version:'V'},FOLDERS)).toEqual({fileName:'A T (V).pdf',folderPath:'04-학생별/A'});
    // a paper title 'DT/ZT' is not a path: '/' becomes '-' in the title only
    expect(driveTarget({kind:'student_paper',student:'A',title:'#3 DT/ZT 2-4',version:'V'},FOLDERS)).toEqual({fileName:'A #3 DT-ZT 2-4 (V).pdf',folderPath:'04-학생별/A'});
    expect(()=>driveTarget({kind:'student_paper',student:'A/B',title:'T',version:'V'},FOLDERS)).toThrow('student_invalid');
    for(const title of ['../x','.hidden/a','a/../b','T:1'])expect(()=>driveTarget({kind:'student_paper',student:'A',title,version:'V'},FOLDERS)).toThrow('title_invalid');
    for(const bad of [{student:'../A'},{student:'A/B'},{student:'.hidden'},{student:'A\nB'},{student:''},{student:'x'.repeat(81)},{book:'B:C'}])
      expect(()=>driveTarget({kind:'course_book',student:'A',book:'B',period:'P',version:'V',...bad},FOLDERS)).toThrow();
    expect(()=>driveTarget({kind:'course_book',student:'A',book:'B',period:'P'},FOLDERS)).toThrow('version_required');
  });

  test('pc_executor_pcr4_student_paper_goes_to_the_student_folder_path',async()=>{
    reset();
    const result=await uploadToDrive(options({kind:'student_paper',student:'Invented Student',title:'Invented Paper',version:'20400116',book:undefined,period:undefined}));
    expect(result).toMatchObject({status:'uploaded',folderId:'04-학생별',fileName:'Invented Student Invented Paper (20400116).pdf'});
    const log=calls();
    expect(log.map(l=>l.split('|')[2]!.split(' ')[0])).toEqual(['mkdir','lsjson','copyto','lsjson']);
    expect(log[2]).toContain('gdrive-academy:04-학생별/Invented Student/Invented Student Invented Paper (20400116).pdf');
    expect(log.some(l=>l.includes('--drive-root-folder-id'))).toBe(false);
  });

  test('pc_executor_pcr4_class_html_goes_under_05_sicheomji_and_only_as_html',async()=>{
    reset();
    const html=join(root,'view.html');writeFileSync(html,'<!doctype html><html><body>invented</body></html>');
    expect(driveTarget({kind:'class_html',folder:'월말평가/2040/2040-01 3학년',title:'T/1',version:'V'},FOLDERS)).toEqual({fileName:'T-1 (V).html',folderPath:'05-시험지/월말평가/2040/2040-01 3학년'});
    for(const folder of ['','../x','a//b','a/b/c/d/e','/abs','a/.hidden'])expect(()=>driveTarget({kind:'class_html',folder,title:'T',version:'V'},FOLDERS)).toThrow();
    const result=await uploadToDrive(options({kind:'class_html',file:html,folder:'월말평가/2040',title:'Invented View',version:'V1',student:undefined,book:undefined,period:undefined}));
    expect(result).toMatchObject({status:'uploaded',fileName:'Invented View (V1).html',folderId:'05-시험지/월말평가/2040'});
    expect(calls()[2]).toContain('gdrive-academy:05-시험지/월말평가/2040/Invented View (V1).html');
    expect(await uploadToDrive(options({kind:'class_html',file:pdf,folder:'a',title:'T',version:'V',student:undefined,book:undefined,period:undefined}))).toMatchObject({status:'failed',reasonCode:'source_path_invalid'});
    const fake_html=join(root,'fake.html');writeFileSync(fake_html,'%PDF-1.4 not html');
    expect(await uploadToDrive(options({kind:'class_html',file:fake_html,folder:'a',title:'T',version:'V',student:undefined,book:undefined,period:undefined}))).toMatchObject({status:'failed',reasonCode:'source_not_html'});
    expect(await uploadToDrive(options({kind:'course_book',file:html}))).toMatchObject({status:'failed',reasonCode:'source_path_invalid'});
  });

  test('class_pdf_goes_under_05_sicheomji_as_pdf_and_class_files_can_be_trashed_by_exact_name_and_id',async()=>{
    reset();
    expect(driveTarget({kind:'class_pdf',folder:'월말평가/2040/2040-01 3학년',title:'T/1',version:'V'},FOLDERS)).toEqual({fileName:'T-1 (V).pdf',folderPath:'05-시험지/월말평가/2040/2040-01 3학년'});
    for(const folder of ['','../x','a//b','a/b/c/d/e','/abs','a/.hidden'])expect(()=>driveTarget({kind:'class_pdf',folder,title:'T',version:'V'},FOLDERS)).toThrow();
    const result=await uploadToDrive(options({kind:'class_pdf',file:pdf,folder:'월말평가/2040',title:'Invented Exam',version:'V1',student:undefined,book:undefined,period:undefined}));
    expect(result).toMatchObject({status:'uploaded',fileName:'Invented Exam (V1).pdf',folderId:'05-시험지/월말평가/2040'});
    expect(calls()[2]).toContain('gdrive-academy:05-시험지/월말평가/2040/Invented Exam (V1).pdf');
    const html=join(root,'view2.html');writeFileSync(html,'<!doctype html><html></html>');
    expect(await uploadToDrive(options({kind:'class_pdf',file:html,folder:'a',title:'T',version:'V',student:undefined,book:undefined,period:undefined}))).toMatchObject({status:'failed',reasonCode:'source_path_invalid'});
    // trash: exact file name and ID in the class folder, then gone
    const id=(result as {driveFileId:string}).driveFileId;
    const ro=(over:Record<string,unknown>={})=>({kind:'class_pdf' as const,folder:'월말평가/2040',fileName:'Invented Exam (V1).pdf',driveFileId:id,rcloneBin:fake,foldersConfig:foldersPath,...over});
    expect(await removeFromDrive(ro({driveFileId:'WRONGID_0123456789'}))).toMatchObject({status:'failed',reasonCode:'drive_target_mismatch',matches:1});
    expect(await removeFromDrive(ro({fileName:'Invented Exam (V1).html'}))).toMatchObject({status:'failed',reasonCode:'file_name_invalid'});
    expect(await removeFromDrive(ro({folder:'../x'}))).toMatchObject({status:'failed'});
    expect(await removeFromDrive(ro())).toMatchObject({status:'trashed',driveFileId:id,folderPath:'05-시험지/월말평가/2040'});
    const log=calls();expect(log.some(l=>l.includes('deletefile --drive-use-trash=true')&&l.includes('gdrive-academy:05-시험지/월말평가/2040/Invented Exam (V1).pdf'))).toBe(true);
    // a class_html file is trashed the same way, and only with a .html name
    reset();
    const h=await uploadToDrive(options({kind:'class_html',file:html,folder:'월말평가/2040',title:'Invented View',version:'V1',student:undefined,book:undefined,period:undefined}));
    const hid=(h as {driveFileId:string}).driveFileId;
    expect(await removeFromDrive({kind:'class_html',folder:'월말평가/2040',fileName:'Invented View (V1).pdf',driveFileId:hid,rcloneBin:fake,foldersConfig:foldersPath})).toMatchObject({status:'failed',reasonCode:'file_name_invalid'});
    expect(await removeFromDrive({kind:'class_html',folder:'월말평가/2040',fileName:'Invented View (V1).html',driveFileId:hid,rcloneBin:fake,foldersConfig:foldersPath})).toMatchObject({status:'trashed'});
  });

  test('pc_executor_pcr4_student_paper_with_a_date_goes_to_the_date_folder_of_the_student',async()=>{
    expect(driveTarget({kind:'student_paper',student:'A',title:'T',version:'V',date:'2040-01-16'},FOLDERS)).toEqual({fileName:'A T (V).pdf',folderPath:'04-학생별/A/2040-01-16'});
    for(const date of ['2040-1-16','2040-13-01','2040-01-32','20400116','2040-01-16/x','../x',''])
      expect({date,threw:(()=>{try{driveTarget({kind:'student_paper',student:'A',title:'T',version:'V',date},FOLDERS);return false;}catch(e){return (e as Error).message;}})()}).toEqual({date,threw:'date_invalid'});
    reset();
    const result=await uploadToDrive(options({kind:'student_paper',student:'Invented Student',title:'Invented Paper',version:'20400116',date:'2040-01-16',book:undefined,period:undefined}));
    expect(result).toMatchObject({status:'uploaded',folderId:'04-학생별',fileName:'Invented Student Invented Paper (20400116).pdf'});
    const log=calls();
    expect(log[0]).toContain('mkdir');expect(log[0]).toContain('gdrive-academy:04-학생별/Invented Student/2040-01-16');
    expect(log[2]).toContain('gdrive-academy:04-학생별/Invented Student/2040-01-16/Invented Student Invented Paper (20400116).pdf');
    // The kinds with a fixed folder id never make a folder.
    reset();await uploadToDrive(options());
    expect(calls().some(l=>l.split('|')[2]!.startsWith('mkdir'))).toBe(false);
    reset();
    expect(await uploadToDrive(options({kind:'student_paper',student:'S',title:'T',date:'2040-13-01',book:undefined,period:undefined}))).toMatchObject({status:'failed',reasonCode:'date_invalid'});
    // a refused name part carries the rule that fixes it
    const refused=await uploadToDrive(options({kind:'student_paper',student:'S',title:'T:1',book:undefined,period:undefined}));
    expect(refused).toMatchObject({status:'failed',reasonCode:'title_invalid'});
    expect((refused as {hint?:string}).hint).toContain('"/" is turned into "-"');
    expect(calls()).toEqual([]);
  });

  test('pc_executor_pcr4_cli_test_overrides_need_the_test_env_and_output_is_one_json_line',async()=>{
    reset();
    const args=['--kind','course_book','--file',pdf,'--student','Invented Student','--book','Invented Book 1-1','--period','2040.01-2040.03','--version','20400116'];
    const run=async(extra:string[],env:Record<string,string>)=>{
      const p=Bun.spawn(['bun',script,...args,...extra],{env:{PATH:process.env.PATH!,...env},stdout:'pipe',stderr:'pipe'});
      return {code:await p.exited,out:(await new Response(p.stdout).text()).trim()};
    };
    const refused=await run(['--allow-root',root,'--rclone-bin',fake],{});
    expect(refused.code).toBe(1);expect(JSON.parse(refused.out)).toEqual({status:'failed',reasonCode:'test_override_refused'});
    // BL-2: the rclone config path and the folders config path cannot be replaced outside the test mode, by flag or by variable.
    for(const [extra,env,reasonCode] of [
      [['--config',join(base,'x.conf')],{},'test_override_refused'],[[],{RCLONE_CONFIG:join(base,'x.conf')},'test_override_refused'],
      [['--folders-config',foldersPath],{},'gdrive_folders_config_override_forbidden'],[[],{ACADEMY_GDRIVE_FOLDERS_CONFIG:foldersPath},'gdrive_folders_config_override_forbidden']] as const){
      const r=await run([...extra],{...env});
      expect({extra,code:r.code,out:JSON.parse(r.out)}).toEqual({extra,code:1,out:{status:'failed',reasonCode}});
    }
    const bad=await run(['--nonsense','x'],{});
    expect(JSON.parse(bad.out)).toEqual({status:'failed',reasonCode:'usage'});
    const ok=await run(['--allow-root',root,'--rclone-bin',fake,'--config',join(base,'test.conf'),'--folders-config',foldersPath],{ACADEMY_GDRIVE_UPLOAD_TEST:'1'});
    expect(ok.code).toBe(0);expect(JSON.parse(ok.out)).toMatchObject({status:'uploaded',driveFileId:'FILEID_INVENTED',folderId:BOOK_ID,bytes:PDF_BYTES.length});
    expect(ok.out.split('\n')).toHaveLength(1);
  });

  test('pc_executor_pcr4_bl2_config_and_rclone_config_are_refused_without_the_test_variable',async()=>{
    reset();
    const was=process.env.ACADEMY_GDRIVE_UPLOAD_TEST;delete process.env.ACADEMY_GDRIVE_UPLOAD_TEST;
    try{
      // The option, the variable, and the other test-only overrides: refused before any folder config, source or rclone is touched.
      expect(await uploadToDrive(options({config:join(base,'x.conf')}))).toEqual({status:'failed',reasonCode:'gdrive_folders_config_override_forbidden'});
      expect(await uploadToDrive(options({foldersConfig:undefined,config:join(base,'x.conf')}))).toEqual({status:'failed',reasonCode:'test_override_refused'});
      process.env.RCLONE_CONFIG=join(base,'x.conf');
      expect(await uploadToDrive(options({foldersConfig:undefined,allowRoots:undefined,rcloneBin:undefined}))).toEqual({status:'failed',reasonCode:'test_override_refused'});
      delete process.env.RCLONE_CONFIG;
      expect(await uploadToDrive(options({foldersConfig:undefined,config:undefined}))).toEqual({status:'failed',reasonCode:'test_override_refused'});
      process.env.ACADEMY_GDRIVE_FOLDERS_CONFIG=foldersPath;
      expect(await uploadToDrive(options({foldersConfig:undefined,allowRoots:undefined,rcloneBin:undefined}))).toEqual({status:'failed',reasonCode:'gdrive_folders_config_override_forbidden'});
      delete process.env.ACADEMY_GDRIVE_FOLDERS_CONFIG;
      expect(calls()).toEqual([]);
    }finally{delete process.env.RCLONE_CONFIG;delete process.env.ACADEMY_GDRIVE_FOLDERS_CONFIG;if(was!==undefined)process.env.ACADEMY_GDRIVE_UPLOAD_TEST=was;}
    // With the test variable the same options work (the earlier tests rely on it).
    expect((await uploadToDrive(options({config:join(base,'x.conf')}))).status).toBe('uploaded');
  });

  test('pc_executor_pcr4_bl1_folder_ids_come_only_from_a_secure_host_owned_config_file',async()=>{
    reset();
    expect(DEFAULT_FOLDERS_CONFIG).toBe('/root/.config/edu-ops/gdrive-folders.json');
    const write=(name:string,content:string,mode:number)=>{const f=join(base,name);writeFileSync(f,content,{mode});chmodSync(f,mode);return f;};
    const good=JSON.stringify({book_report:BOOK_ID,cism:CISM_ID});
    expect(loadDriveFolders(write('ok.json',good,0o600))).toEqual({bookReport:BOOK_ID,cism:CISM_ID,studentPaperRoot:'04-학생별'});
    expect(loadDriveFolders(write('ok400.json',good,0o400)).bookReport).toBe(BOOK_ID);
    expect(loadDriveFolders(write('root.json',JSON.stringify({book_report:BOOK_ID,cism:CISM_ID,student_paper_root:'04-학생별/Invented'}),0o600)).studentPaperRoot).toBe('04-학생별/Invented');
    const code=(f:string)=>{try{loadDriveFolders(f);return 'loaded';}catch(e){return (e as Error).message;}};
    expect(code(join(base,'does-not-exist.json'))).toBe('gdrive_folders_config_missing');
    expect(code(write('g.json',good,0o640))).toBe('gdrive_folders_config_insecure');
    expect(code(write('o.json',good,0o604))).toBe('gdrive_folders_config_insecure');
    const real=write('real.json',good,0o600);const link=join(base,'link.json');symlinkSync(real,link);
    expect(code(link)).toBe('gdrive_folders_config_insecure');
    expect(code(base)).toBe('gdrive_folders_config_insecure');
    for(const [name,content] of [['bad1.json','{not json'],['bad2.json','[]'],['bad3.json','null'],['bad4.json',JSON.stringify({book_report:BOOK_ID})],
      ['bad5.json',JSON.stringify({book_report:'',cism:CISM_ID})],['bad6.json',JSON.stringify({book_report:BOOK_ID,cism:7})],['bad7.json',JSON.stringify({book_report:'has space/..',cism:CISM_ID})],
      ['bad8.json',JSON.stringify({book_report:BOOK_ID,cism:CISM_ID,student_paper_root:'../x'})],['bad9.json',JSON.stringify({book_report:BOOK_ID,cism:CISM_ID,student_paper_root:'/abs'})]] as const)
      expect({name,code:code(write(name,content,0o600))}).toEqual({name,code:'gdrive_folders_config_invalid'});
    // Through the upload: a refusal never reaches rclone, and nothing of the file is echoed.
    for(const [foldersConfig,reasonCode] of [[join(base,'does-not-exist.json'),'gdrive_folders_config_missing'],[join(base,'g.json'),'gdrive_folders_config_insecure'],[join(base,'bad4.json'),'gdrive_folders_config_invalid']] as const)
      expect(await uploadToDrive(options({foldersConfig}))).toEqual({status:'failed',reasonCode});
    expect(calls()).toEqual([]);
    // The folder id of the file is the one used.
    const other=write('other.json',JSON.stringify({book_report:'1TestOtherBookFolder0000000000',cism:CISM_ID}),0o600);
    expect(await uploadToDrive(options({foldersConfig:other}))).toMatchObject({status:'uploaded',folderId:'1TestOtherBookFolder0000000000'});
    expect(calls().every(l=>l.includes('--drive-root-folder-id 1TestOtherBookFolder0000000000'))).toBe(true);
  });

  test('pc_executor_pcr4_bl1_the_script_source_holds_no_account_or_drive_id',()=>{
    const text=readFileSync(script,'utf8');
    expect(/@[a-z0-9-]+\.[a-z]{2,}/i.test(text)).toBe(false);
    expect(/['"`]1[A-Za-z0-9_-]{27,43}['"`]/.test(text)).toBe(false);
  });
});

describe('academy-gdrive-upload Drive error codes (PC-R4)',()=>{
  // Invented rclone stderr in the shapes rclone prints after its 3 retries (no real account, path or ID).
  const LOG=(msg:string)=>[1,2,3].map(n=>`2040/01/16 09:00:0${n} ERROR : Invented file.pdf: Failed to copy: ${msg}`).join('\n')+'\n2040/01/16 09:00:04 ERROR : Attempt 3/3 failed with 1 errors and: '+msg+'\n';
  const CASES:[string,string][]=[
    ['googleapi: Error 403: The user\'s Drive storage quota has been exceeded., storageQuotaExceeded','drive_quota_exceeded'],
    ['googleapi: Error 403: User Rate Limit Exceeded. Rate of requests for user exceed configured project quota., userRateLimitExceeded','drive_rate_limited'],
    ['googleapi: Error 429: Too many requests, rateLimitExceeded','drive_rate_limited'],
    // The API's per-minute query quota is a rate limit, not a full Drive.
    ['googleapi: Error 403: Quota exceeded for quota metric \'Queries\' and limit \'Queries per minute\' of service \'drive.googleapis.com\', quotaExceeded','drive_rate_limited'],
    ['googleapi: Error 429: Quota exceeded for quota metric \'Queries\', quotaExceeded','drive_rate_limited'],
    ['couldn\'t fetch token: invalid_grant: maybe token expired? - try refreshing with "rclone config reconnect gdrive-academy:"','drive_auth_failed'],
    ['googleapi: Error 401: Invalid Credentials, authError','drive_auth_failed'],
    ['directory not found','drive_not_found'],
    ['googleapi: Error 404: File not found: 1InventedFolderId000., notFound','drive_not_found'],
    ['unexpected EOF','rclone_failed'],
  ];
  test('pc_executor_pcr4_rclone_stderr_maps_to_fixed_drive_codes',async()=>{
    for(const [msg,code] of CASES){
      expect(classifyRcloneError(LOG(msg))).toBe(code);
      reset();writeFileSync(join(state,'stderr'),LOG(msg));
      const result=await uploadToDrive(options());
      expect(result.status).toBe('failed');
      expect((result as {reasonCode:string}).reasonCode).toBe(code);
      // Only the code: no stderr text, no path, no Drive message.
      const text=JSON.stringify(result);
      for(const leak of ['Invented file','ERROR','googleapi','Attempt',root,base,'rclone config'])expect(text).not.toContain(leak);
    }
    expect(classifyRcloneError('')).toBe('rclone_failed');
  });

  test('pc_executor_pcr4_a_killed_rclone_is_rclone_failed_whatever_its_stderr',async()=>{
    reset();writeFileSync(join(state,'stderr'),LOG('googleapi: Error 429: Too many requests, rateLimitExceeded'));writeFileSync(join(state,'sleep'),'1');
    const result=await uploadToDrive({...options(),timeoutMs:500});
    expect(result).toMatchObject({status:'failed',reasonCode:'rclone_failed'});
    expect(JSON.stringify(result)).not.toContain('googleapi');
  });
});
