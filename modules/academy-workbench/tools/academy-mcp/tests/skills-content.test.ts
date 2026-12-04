import {describe,expect,test} from 'bun:test';
import {cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

// U7 (design section 3, 5.2 and 7): the Academy skills name only the 22 tools of release/surface.json, carry no old host path, document the
// Book Report to Drive workflow and the refusal contract, and are installed from content/SHA256SUMS by scripts/install-content.sh.
// Every install here goes into a disposable directory: nothing touches /root/.agents/skills.
const root=resolve(import.meta.dir,'..'),repo=resolve(root,'../../../..');
const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {tools:{name:string}[]};
const names=new Set(surface.tools.map(t=>t.name));
const skillsDir=resolve(repo,'content/skills');
const files=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):[join(dir,e.name)]);
const allSkillFiles=files(skillsDir);
const skillMd=readdirSync(skillsDir).filter(d=>d.startsWith('academy-')).map(d=>({dir:d,text:readFileSync(join(skillsDir,d,'SKILL.md'),'utf8')}));
const script=resolve(repo,'scripts/install-content.sh');
const run=(cmd:string,args:string[],env:Record<string,string>={})=>{
  const r=spawnSync(cmd,args,{encoding:'utf8',env:{...process.env,AP_CLAUDE_SKILLS_DIR:'',AP_GEMINI_SKILLS_DIR:'',...env}});
  return {code:r.status,out:r.stdout,err:r.stderr};
};
/** A throw-away copy of the script and content/, so that a drift can be made without touching the checkout. */
const sandbox=()=>{
  const dir=mkdtempSync(join(tmpdir(),'u7-content-'));
  mkdirSync(join(dir,'scripts'));cpSync(script,join(dir,'scripts/install-content.sh'));cpSync(resolve(repo,'content'),join(dir,'content'),{recursive:true});
  return {dir,sh:join(dir,'scripts/install-content.sh')};
};

describe('academy skills content',()=>{
  test('skills_cite_only_tools_of_the_22_tool_surface',()=>{
    expect(names.size).toBe(22);
    expect(skillMd.length).toBeGreaterThanOrEqual(4);
    for(const {dir,text} of skillMd){
      const words=new Set(text.match(/\b(?:class2_)?academy_[a-z0-9_]+\b/g)??[]);
      expect({dir,unknown:[...words].filter(w=>w!=='academy_operations'&&!names.has(w))}).toEqual({dir,unknown:[]});
    }
    for(const f of allSkillFiles.filter(f=>f.endsWith('.md'))){
      const words=readFileSync(f,'utf8').match(/\b(?:class2_)?academy_[a-z0-9_]+\b/g)??[];
      expect({f,unknown:words.filter(w=>w!=='academy_operations'&&!names.has(w))}).toEqual({f,unknown:[]});
    }
  });
  test('skills_name_no_retired_tool_and_no_old_host_path',()=>{
    const retired=['academy_runtime_inspect','academy_student_resolve','academy_dailytest_history','academy_paper_inspect','academy_textbook_section_results_get','academy_clinic_paper_status_get','academy_item_lookup','academy_lms_schedule_get','academy_student_history_get'];
    for(const f of allSkillFiles){
      const text=readFileSync(f,'utf8');
      for(const word of retired)expect({f,word,found:text.includes(word)}).toEqual({f,word,found:false});
      expect({f,found:text.includes('/home/')}).toEqual({f,found:false});
    }
  });
  test('skills_hold_no_credential_or_private_identifier',()=>{
    for(const f of allSkillFiles){
      const text=readFileSync(f,'utf8');
      expect({f,found:/(?:password|secret|token|refresh_token|client_secret)\s*[=:]\s*\S{8,}/i.test(text)}).toEqual({f,found:false});
      expect({f,found:/\b01[016789]-?\d{3,4}-?\d{4}\b/.test(text)}).toEqual({f,found:false});
      // U8 BL-1: no e-mail address and no Drive folder ID (a 28 to 44 character base64url word that starts with `1`) in a skill; the IDs live in the host-owned config file.
      expect({f,found:/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(text)}).toEqual({f,found:false});
      expect({f,found:/(?<![A-Za-z0-9_-])1[A-Za-z0-9_-]{27,43}(?![A-Za-z0-9_-])/.test(text)}).toEqual({f,found:false});
    }
  });
  test('lesson_day_skill_documents_the_book_report_to_drive_workflow',()=>{
    const text=skillMd.find(s=>s.dir==='academy-lesson-day')!.text;
    for(const word of ['academy_book_report_pdf_get','academy-gdrive-upload','--config /root/.config/rclone/rclone.conf','[gdrive-academy]','01-학원/01-리포트/01-교재 학습','<configured-drive-folder-id>','/root/.config/academy-mcp/gdrive-folders.json','gdrive_folders_config_missing','교재 학습 리포트 <학생이름> <교재명> <기간> (<버전/날짜>).pdf','`Size`','completed','Google Drive connector'])expect(text).toContain(word);
  });
  test('u7b_lesson_day_skill_reads_the_dailyrecord_with_academy_dailyrecord_get_and_names_the_blocked_edu_lesson',()=>{
    const text=skillMd.find(s=>s.dir==='academy-lesson-day')!.text;
    expect(text).toContain('### DailyRecord reads');
    expect(text).toMatch(/A lesson's DailyRecord is read with `academy_dailyrecord_get`, the primary path/);
    expect(text).toMatch(/\| `dailyrecord` \|[^\n]*`academy_dailyrecord_get`[^\n]*the primary read[^\n]*owner_shared_account_path_refused/);
    for(const term of ['owner_shared_account_path_refused','lead-edu-lesson-day-owner-root-refused'])expect({term,found:text.includes(term)}).toEqual({term,found:true});
    // No section tells the session to start a lesson with edu lesson: the primary row never names `edu lesson record` as the way.
    expect(text).not.toContain('DailyRecord through `edu lesson`');
    for(const other of skillMd.filter(s=>s.dir!=='academy-lesson-day'))expect({dir:other.dir,found:other.text.includes('DailyRecord through `edu lesson`')}).toEqual({dir:other.dir,found:false});
  });
  test('u7b_lesson_day_skill_names_the_drive_folder_of_each_kind_the_lesson_order_and_the_clinic_filters',()=>{
    const text=skillMd.find(s=>s.dir==='academy-lesson-day')!.text;
    for(const term of ['01-학원/01-리포트/01-교재 학습','02-주간 학습 현황','04-학생별/<학생이름>/<YYYY-MM-DD>','--kind student_paper','--kind course_book','--kind cism','--date <YYYY-MM-DD>',
      'unitCode','sectionKind','clinicEligible','wrongCount','unscoredItems','clinic_no_wrong_items','clinic_nothing_created','pcDiagnostic'])
      expect({term,found:text.includes(term)}).toEqual({term,found:true});
    // The order: wrong-note or similar clinic, then the teacher's completion, then the DailyTest.
    const at=(w:string)=>text.indexOf(w,text.indexOf('### Lesson order'));
    expect(text).toContain('### Lesson order: clinic, completion, DailyTest');
    expect(at('Wrong-note paper or similar clinic first')).toBeGreaterThan(0);
    expect(at('The teacher\'s completion')).toBeGreaterThan(at('Wrong-note paper or similar clinic first'));
    expect(at('DailyTest.')).toBeGreaterThan(at('The teacher\'s completion'));
  });
  test('lesson_day_skill_documents_the_refusal_and_partial_result_contract',()=>{
    const text=skillMd.find(s=>s.dir==='academy-lesson-day')!.text;
    for(const word of ['causeClass','checked','nextAction','coverage','reasonCode','system_error','parser_drift','permission_block','no_data','invalid_input','archived_book_no_unrecorded'])expect(text).toContain(word);
  });
  test('skill_markdown_in_other_skills_points_to_the_contract_members',()=>{
    for(const dir of ['academy-prestudy-review','academy-dailyrecord-authoring'])for(const w of ['causeClass','nextAction'])expect(skillMd.find(s=>s.dir===dir)!.text).toContain(w);
  });
});

describe('content/SHA256SUMS and scripts/install-content.sh',()=>{
  test('the_manifest_lists_every_file_under_content_skills_once',()=>{
    const lines=readFileSync(resolve(repo,'content/SHA256SUMS'),'utf8').trim().split('\n');
    for(const l of lines)expect(l).toMatch(/^[0-9a-f]{64} {2}skills\/academy-[a-z0-9-]+\/[A-Za-z0-9._\/-]+$/);
    const listed=lines.map(l=>l.slice(66)).sort();
    expect(listed).toEqual(allSkillFiles.map(f=>f.slice(resolve(repo,'content').length+1)).sort());
    expect(new Set(listed).size).toBe(listed.length);
  });
  test('check_passes_on_the_checkout',()=>{
    const r=run(script,['--check']);
    expect({code:r.code,err:r.err}).toEqual({code:0,err:''});
    expect(r.out).toContain('check ok');
  });
  test('check_fails_on_a_changed_file_an_uncovered_file_and_a_missing_file',()=>{
    const a=sandbox();
    try{
      expect(run(a.sh,['--check']).code).toBe(0);
      writeFileSync(join(a.dir,'content/skills/academy-lesson-day/SKILL.md'),readFileSync(join(a.dir,'content/skills/academy-lesson-day/SKILL.md'),'utf8')+'\ndrift\n');
      const changed=run(a.sh,['--check']);
      expect(changed.code).toBe(1);expect(changed.err).toContain('drift');
      cpSync(resolve(repo,'content/skills/academy-lesson-day/SKILL.md'),join(a.dir,'content/skills/academy-lesson-day/SKILL.md'));
      expect(run(a.sh,['--check']).code).toBe(0);
      writeFileSync(join(a.dir,'content/skills/academy-lesson-day/extra.md'),'new\n');
      const extra=run(a.sh,['--check']);
      expect(extra.code).toBe(1);expect(extra.err).toContain('not covered by the manifest: skills/academy-lesson-day/extra.md');
      rmSync(join(a.dir,'content/skills/academy-lesson-day/extra.md'));
      rmSync(join(a.dir,'content/skills/academy-counseling/SKILL.md'));
      expect(run(a.sh,['--check']).code).toBe(1);
    }finally{rmSync(a.dir,{recursive:true,force:true});}
  });
  test('install_into_a_temp_dir_is_atomic_verified_and_leaves_unmanaged_skills_alone',()=>{
    const a=sandbox(),t=mkdtempSync(join(tmpdir(),'u7-target-'));
    try{
      mkdirSync(join(t,'herdr'));writeFileSync(join(t,'herdr/SKILL.md'),'unmanaged\n');
      mkdirSync(join(t,'academy-retired'));writeFileSync(join(t,'academy-retired/SKILL.md'),'old\n');
      writeFileSync(join(t,'.academy-content-paths'),'academy-retired\n');
      mkdirSync(join(t,'academy-lesson-day'));writeFileSync(join(t,'academy-lesson-day/SKILL.md'),'stale\n');
      const r=run(a.sh,['--target',t]);
      expect({code:r.code,err:r.err}).toEqual({code:0,err:''});
      expect(r.out).toContain('skills=4 retired=1');
      for(const f of allSkillFiles){
        const rel=f.slice(skillsDir.length+1);
        expect(readFileSync(join(t,rel),'utf8')).toBe(readFileSync(f,'utf8'));
      }
      expect(readFileSync(join(t,'herdr/SKILL.md'),'utf8')).toBe('unmanaged\n');
      expect(existsSync(join(t,'academy-retired'))).toBe(false);
      expect(readdirSync(t).filter(n=>n.startsWith('.new-')||n.startsWith('.old-'))).toEqual([]);
      expect(readFileSync(join(t,'.academy-content-paths'),'utf8').trim().split('\n')).toEqual(['academy-counseling','academy-dailyrecord-authoring','academy-lesson-day','academy-prestudy-review']);
      // A second install is the same content and changes nothing; no link is made without --sync-links.
      expect(run(a.sh,['--target',t]).code).toBe(0);
      expect(readdirSync(t).sort()).toEqual(['.academy-content-paths','academy-counseling','academy-dailyrecord-authoring','academy-lesson-day','academy-prestudy-review','herdr']);
    }finally{rmSync(a.dir,{recursive:true,force:true});rmSync(t,{recursive:true,force:true});}
  });
  test('install_refuses_a_drifted_content_and_changes_nothing',()=>{
    const a=sandbox(),t=mkdtempSync(join(tmpdir(),'u7-target-'));
    try{
      mkdirSync(join(t,'academy-lesson-day'));writeFileSync(join(t,'academy-lesson-day/SKILL.md'),'kept\n');
      writeFileSync(join(a.dir,'content/skills/academy-prestudy-review/SKILL.md'),'tampered\n');
      const r=run(a.sh,['--target',t]);
      expect(r.code).toBe(1);
      expect(readFileSync(join(t,'academy-lesson-day/SKILL.md'),'utf8')).toBe('kept\n');
      expect(readdirSync(t)).toEqual(['academy-lesson-day']);
    }finally{rmSync(a.dir,{recursive:true,force:true});rmSync(t,{recursive:true,force:true});}
  });
  test('sync_links_links_only_managed_skills_into_disposable_cli_dirs',()=>{
    const a=sandbox(),t=mkdtempSync(join(tmpdir(),'u7-target-'));
    const claude=join(t,'cli/claude'),gemini=join(t,'cli/gemini'),dst=join(t,'skills');
    try{
      mkdirSync(claude,{recursive:true});mkdirSync(join(claude,'lead'));
      const r=run(a.sh,['--target',dst,'--sync-links'],{AP_CLAUDE_SKILLS_DIR:claude,AP_GEMINI_SKILLS_DIR:gemini});
      expect({code:r.code,err:r.err}).toEqual({code:0,err:''});
      for(const dir of [claude,gemini]){
        expect(lstatSync(join(dir,'academy-lesson-day')).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(dir,'academy-lesson-day'))).toBe(join(dst,'academy-lesson-day'));
      }
      expect(lstatSync(join(claude,'lead')).isDirectory()).toBe(true);
    }finally{rmSync(a.dir,{recursive:true,force:true});rmSync(t,{recursive:true,force:true});}
  });
  test('install_never_touches_the_live_skills_directory_when_a_target_is_given',()=>{
    const text=readFileSync(script,'utf8');
    expect(text).toContain("DEFAULT_TARGET=/root/.agents/skills");
    expect(text.match(/\/root\/\.agents\/skills/g)!.length).toBeLessThanOrEqual(3);
  });
});
