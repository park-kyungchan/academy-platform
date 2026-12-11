import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileStudentPapers,paperTitle,parseFileArguments,type FileOptions} from '../scripts/academy-paper-file.ts';
import {removeFromDrive} from '../scripts/academy-gdrive-upload.ts';
import {encodePaperCode} from '../../../../../apps/academy/dc-gang-a/src/lms/printedPaperCode.ts';

// scripts/academy-paper-file.ts and the trash-only remove of academy-gdrive-upload against fakes of edu-ops, pdftotext and rclone:
// no LMS, no PC, no Drive. Synthetic papers 1001..1006: 1001 other unit, 1002-1003 set (1004 missing), 1005 set, 1006 other unit.
let base:string,printDir:string,state:string,folders:string,fakeEduOps:string,fakeText:string,fakeRclone:string;
const PAPERS:Record<string,{title:string;sub:string;n:number}>={
  '1001':{title:'Invented DT/ZT',sub:'2-3 Other',n:16},'1002':{title:'Invented DT/ZT',sub:'2-4 Unit',n:16},'1003':{title:'Invented DT/ZT',sub:'2-4 Unit',n:8},
  '1005':{title:'Invented DT/ZT',sub:'2-4 Unit',n:4},'1006':{title:'Invented DT/ZT',sub:'2-5 Next',n:16}};
const code=(n:string)=>encodePaperCode(n);
beforeAll(()=>{
  process.env.ACADEMY_GDRIVE_UPLOAD_TEST='1';
  base=realpathSync(mkdtempSync(join(tmpdir(),'paper-file-')));
  printDir=join(base,'print-pdfs');state=join(base,'state');for(const d of [printDir,state])mkdirSync(d,{recursive:true});
  folders=join(base,'gdrive-folders.json');writeFileSync(folders,JSON.stringify({book_report:'1TestBookReportFolderId0000000000',cism:'1TestCismFolderId0000000000000000'}),{mode:0o600});chmodSync(folders,0o600);
  writeFileSync(join(state,'papers.json'),JSON.stringify(PAPERS));
  // edu-ops paper <code> --print-case student_paper --json: decode the code with the same alphabet, answer like the real CLI.
  fakeEduOps=join(base,'edu-ops');
  writeFileSync(fakeEduOps,`#!/usr/bin/env bun
const A='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';const c=process.argv[3];let n=0;for(const ch of c.slice(1))n=n*32+A.indexOf(ch);
require('fs').appendFileSync('${state}/edu-ops.log',c+'\\n');
const p=JSON.parse(require('fs').readFileSync('${state}/papers.json','utf8'))[String(n)];
console.log(JSON.stringify(p?{ok:true,status:'ok',data:{paperNo:String(n),paperCode:c,totalCount:p.n,header:{examset_title:p.title,sub_title:p.sub}}}
  :{ok:false,status:'unavailable',causeClass:'no_data',reasonCode:'paper_not_found'}));
`);chmodSync(fakeEduOps,0o755);
  // pdftotext -f 1 -l 1 <pdf> -: the fake PDF's second line is its page-1 text.
  fakeText=join(base,'pdftotext');writeFileSync(fakeText,'#!/bin/sh\nsed -n 2p "$5"\n');chmodSync(fakeText,0o755);
  fakeRclone=join(base,'rclone');
  writeFileSync(fakeRclone,`#!/bin/sh
S=${state}
printf '%s\\n' "$*" >> $S/rclone.log
case "$1" in
  mkdir) ;;
  lsjson) if [ -f $S/remote.json ]; then cat $S/remote.json; else echo '[]'; fi ;;
  copyto) for a; do last=$a; done; n=$#; i=0; for a; do i=$((i+1)); if [ $i -eq $((n-1)) ]; then src=$a; fi; done
    name=\${last##*/}; size=$(wc -c < "$src" | tr -d ' ')
    printf '[{"Name":"%s","Size":%s,"ID":"FILEID_%s","IsDir":false}]' "$name" "$size" "$(echo "$name" | cksum | cut -d' ' -f1)" > $S/remote.json ;;
  deletefile) [ -f $S/stuck ] || echo '[]' > $S/remote.json ;;
  *) exit 3 ;;
esac
`);chmodSync(fakeRclone,0o755);
});
afterAll(()=>{rmSync(base,{recursive:true,force:true});delete process.env.ACADEMY_GDRIVE_UPLOAD_TEST;});
const printed=(paperNo:string,pageOne:string,stamp='20400116T090000Z')=>{const f=join(printDir,`print-student-paper-${paperNo}-${stamp}.pdf`);writeFileSync(f,'%PDF-1.3\n'+pageOne+'\n');return f;};
const reset=()=>{for(const f of ['remote.json','rclone.log','edu-ops.log','stuck'])rmSync(join(state,f),{force:true});rmSync(printDir,{recursive:true,force:true});mkdirSync(printDir);};
const opts=(over:Partial<FileOptions>={}):FileOptions=>({student:'Invented Student',date:'2040-01-16',version:'server',eduOpsBin:fakeEduOps,pdftotextBin:fakeText,printDir,
  upload:{rcloneBin:fakeRclone,config:join(base,'rclone.conf'),foldersConfig:folders,allowRoots:[printDir]},...over});
const log=(f:string)=>existsSync(join(state,f))?readFileSync(join(state,f),'utf8').trim().split('\n'):[];

describe('academy-paper-file',()=>{
  test('a set is the run of codes with the same title and sub_title around one code; missing codes are listed, not filed',async()=>{
    reset();for(const n of ['1002','1003','1005'])printed(n,'Invented '+code(n));
    const a=await fileStudentPapers(opts({set:code('1003').slice(1).toLowerCase(),dryRun:true}));
    expect(a.status).toBe('planned');
    expect(a.files.map(f=>f.paperNo)).toEqual(['1002','1003','1005']);
    expect(a.notFound).toEqual([code('1004')]);
    expect(a.files[0]!.title).toBe(code('1002')+' Invented DT/ZT 2-4 Unit 16문항');
    expect(log('rclone.log')).toEqual([]);
  });
  test('files each code with a canonical name and readback, stops at a PDF whose page 1 shows another code, before any upload',async()=>{
    reset();printed('1002','Invented '+code('1002'));printed('1003','Invented '+code('1002'));
    const bad=await fileStudentPapers(opts({codes:[code('1002'),code('1003')]}));
    expect(bad).toMatchObject({status:'failed',stoppedAt:code('1003')});
    expect(bad.files[1]).toMatchObject({status:'failed',reasonCode:'pdf_code_mismatch'});
    expect(log('rclone.log')).toEqual([]);
    printed('1003','Invented '+code('1003'),'20400116T100000Z');
    const ok=await fileStudentPapers(opts({codes:[code('1002'),code('1003')]}));
    expect(ok.status).toBe('done');
    expect(ok.files.map(f=>f.fileName)).toEqual([`Invented Student ${code('1002')} Invented DT-ZT 2-4 Unit 16문항 (server).pdf`,`Invented Student ${code('1003')} Invented DT-ZT 2-4 Unit 8문항 (server).pdf`]);
    expect(ok.files[1]!.pdf).toEndWith('20400116T100000Z.pdf');
  });
  test('an unprinted paper refuses with the print call; an unknown code refuses before anything',async()=>{
    reset();
    const none=await fileStudentPapers(opts({codes:[code('1002')]}));
    expect(none.files[0]).toMatchObject({status:'failed',reasonCode:'pdf_not_printed'});
    expect(none.files[0]!.hint).toContain('academy_paper_print_pdf_get with paperNo 1002 and printCase student_paper');
    expect((await fileStudentPapers(opts({codes:[code('1004')]}))).files[0]).toMatchObject({reasonCode:'paper_not_found'});
    expect((await fileStudentPapers(opts({codes:['IO1']}))).files[0]).toMatchObject({reasonCode:'paper_code_invalid'});
    expect((await fileStudentPapers(opts({codes:[code('1002')],set:code('1002')}))).files[0]).toMatchObject({reasonCode:'codes_or_set_required'});
  });
  test('replace: the new file is read back before the wrong one goes to the trash by exact name and ID',async()=>{
    reset();printed('1002','Invented '+code('1002'));
    const wrong='Invented Student wrong paper (server).pdf';
    const a=await fileStudentPapers(opts({codes:[code('1002')],replaceName:wrong,replaceId:'FILEID_0123456789'}));
    // the fake folder lists only the new file, so the old name is not found: nothing is moved
    expect(a.status).toBe('failed');expect(a.files[0]!.status).toBe('uploaded');
    expect(a.replaced).toMatchObject({status:'failed',reasonCode:'drive_target_mismatch',matches:0});
    expect(log('rclone.log').some(l=>l.startsWith('deletefile'))).toBe(false);
    expect((await fileStudentPapers(opts({codes:[code('1002'),code('1003')],replaceName:wrong,replaceId:'FILEID_0123456789'}))).files.at(-1)).toMatchObject({reasonCode:'replace_needs_one_code'});
  });
  test('the arguments: test overrides need the test variable; required members are named',()=>{
    expect(parseFileArguments(['--student','S','--date','2040-01-16','--version','v','--codes','#3','--print-dir','/x'],{})).toEqual({error:'test_override_refused'});
    expect(parseFileArguments(['--student','S','--version','v','--codes','#3'],{})).toEqual({error:'date_required'});
    expect(parseFileArguments(['--student','S','--date','2040-01-16','--version','v','--codes','#3, 8e9sb ','--dry-run'],{})).toMatchObject({options:{codes:['#3','8e9sb'],dryRun:true}});
    expect(paperTitle({code:'#3',paperNo:'1',title:'T',subTitle:'',items:0})).toBe('#3 T');
  });
});

describe('academy-gdrive-upload --remove (trash only)',()=>{
  const ro=(over={})=>({kind:'student_paper' as const,student:'Invented Student',date:'2040-01-16',fileName:'Invented Student x (v).pdf',driveFileId:'FILEID_0123456789',
    rcloneBin:fakeRclone,config:join(base,'rclone.conf'),foldersConfig:folders,...over});
  const listed=(rows:object[])=>writeFileSync(join(state,'remote.json'),JSON.stringify(rows));
  test('moves exactly one file of that name and ID to the trash, pinned --drive-use-trash=true, and reads back that it is gone',async()=>{
    reset();listed([{Name:'Invented Student x (v).pdf',Size:9,ID:'FILEID_0123456789',IsDir:false}]);
    expect(await removeFromDrive(ro())).toMatchObject({status:'trashed',driveFileId:'FILEID_0123456789',folderPath:'04-학생별/Invented Student/2040-01-16'});
    expect(log('rclone.log').find(l=>l.startsWith('deletefile'))).toContain('--drive-use-trash=true');
  });
  test('refuses a name/ID mismatch, two files of the name, a bad name, and a file still listed after the move',async()=>{
    reset();listed([{Name:'Invented Student x (v).pdf',Size:9,ID:'FILEID_OTHER00000',IsDir:false}]);
    expect(await removeFromDrive(ro())).toMatchObject({status:'failed',reasonCode:'drive_target_mismatch',matches:1});
    listed([{Name:'Invented Student x (v).pdf',Size:9,ID:'FILEID_0123456789'},{Name:'Invented Student x (v).pdf',Size:9,ID:'FILEID_0123456789'}]);
    expect(await removeFromDrive(ro())).toMatchObject({reasonCode:'drive_target_mismatch',matches:2});
    expect(log('rclone.log').some(l=>l.startsWith('deletefile'))).toBe(false);
    for(const fileName of ['../x.pdf','a/b.pdf','x.txt','.x.pdf'])expect(await removeFromDrive(ro({fileName}))).toMatchObject({reasonCode:'file_name_invalid'});
    expect(await removeFromDrive(ro({driveFileId:'short'}))).toMatchObject({reasonCode:'drive_file_id_invalid'});
    listed([{Name:'Invented Student x (v).pdf',Size:9,ID:'FILEID_0123456789'}]);writeFileSync(join(state,'stuck'),'1');
    expect(await removeFromDrive(ro())).toMatchObject({reasonCode:'drive_remove_readback_present'});
  });
});
