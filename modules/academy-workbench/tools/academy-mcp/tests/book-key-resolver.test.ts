import {afterAll,beforeAll,describe,expect,test} from 'bun:test';
import {chmodSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ARCHIVED_BOOK_NO_CHECKED,ArchivedBookNoUnrecorded,BOOK_KEYS_CACHE_FILE,BookKeysCache,preResolvedBindingsSchema,resolveBookKey,
  type CourseRow,type LiveBookBinding,type PreResolvedBinding} from '../src/book-key-resolver.ts';
import {publicReadFailure} from '../src/read-failure.ts';

// src/book-key-resolver.ts (specs/academy-mcp/pc-executor.md PC-R2): the four layers and the owner-private cache. Invented keys only.
const SK='770011',LIVE:LiveBookBinding={studentKey:SK,courseKey:'570017',bookNo:'110023',bookLabel:'다빈치 3-2 Invented'};
const OLD:PreResolvedBinding={courseKey:'560013',bookNo:'430019',bookLabel:'가우스 1-1 Invented'};
const courses=(rows:CourseRow[]=[])=>async()=>rows;
const none={cached:[] as PreResolvedBinding[],preResolved:[] as PreResolvedBinding[],courses:courses()};
let base:string,uid:number;
beforeAll(()=>{base=realpathSync(mkdtempSync(join(tmpdir(),'book-keys-')));uid=process.getuid!();});
afterAll(()=>rmSync(base,{recursive:true,force:true}));
const owned=(name:string)=>{const dir=join(base,name);mkdirSync(dir,{mode:0o700});chmodSync(dir,0o700);return dir;};

describe('book-keys-cache.json (layer 2)',()=>{
  test('pc_executor_pcr2_cache_is_0700_dir_0600_file_atomic_and_keeps_every_observed_tuple',()=>{
    const dir=owned('ok'),cache=new BookKeysCache(dir,uid,()=>new Date('2040-01-16T09:00:00Z'));
    expect(cache.read(SK)).toEqual([]);
    expect(cache.record([LIVE,{...LIVE,courseKey:'570018',bookNo:'110024',bookLabel:'다빈치 3-3 Invented'},{...LIVE,studentKey:'770012'}])).toBe(true);
    const file=join(dir,BOOK_KEYS_CACHE_FILE),stat=lstatSync(file);
    expect(stat.mode&0o777).toBe(0o600);expect(stat.nlink).toBe(1);expect(stat.isSymbolicLink()).toBe(false);
    expect(readdirSync(dir)).toEqual([BOOK_KEYS_CACHE_FILE]);
    expect(cache.read(SK).map(b=>b.bookNo).sort()).toEqual(['110023','110024']);
    expect(cache.read('770012')).toEqual([{courseKey:LIVE.courseKey,bookNo:LIVE.bookNo,bookLabel:LIVE.bookLabel}]);
    // A second observation keeps the first time and adds nothing new; the file holds keys and book titles only.
    expect(cache.record([LIVE])).toBe(true);
    const parsed=JSON.parse(readFileSync(file,'utf8'));
    expect(parsed.schemaVersion).toBe('academy.book-keys/1');expect(parsed.entries).toHaveLength(3);
    expect(Object.keys(parsed.entries[0]).sort()).toEqual(['bookLabel','bookNo','courseKey','firstObservedAt','lastObservedAt','studentKey']);
  });

  test('pc_executor_pcr2_cache_refuses_an_unqualified_directory_or_file_and_never_removes_it',()=>{
    // A directory that is not 0700, a symbolic link, a hard-linked file, a 0644 file and a file with wrong content: unavailable, left as found.
    const loose=join(base,'loose');mkdirSync(loose,{mode:0o755});chmodSync(loose,0o755);
    const looseCache=new BookKeysCache(loose,uid);
    expect(looseCache.record([LIVE])).toBe(false);expect(looseCache.read(SK)).toEqual([]);expect(readdirSync(loose)).toEqual([]);
    const real=owned('real');symlinkSync(real,join(base,'linked'));
    expect(new BookKeysCache(join(base,'linked'),uid).record([LIVE])).toBe(false);
    const wrongOwner=new BookKeysCache(owned('wrong-owner'),uid+1);
    expect(wrongOwner.record([LIVE])).toBe(false);
    const fileMode=owned('file-mode');writeFileSync(join(fileMode,BOOK_KEYS_CACHE_FILE),'{}',{mode:0o644});chmodSync(join(fileMode,BOOK_KEYS_CACHE_FILE),0o644);
    const modeCache=new BookKeysCache(fileMode,uid);
    expect(modeCache.read(SK)).toEqual([]);expect(modeCache.record([LIVE])).toBe(false);expect(readFileSync(join(fileMode,BOOK_KEYS_CACHE_FILE),'utf8')).toBe('{}');
    const linkedFile=owned('hard-link');const target=join(base,'elsewhere.json');writeFileSync(target,'{}',{mode:0o600});linkSync(target,join(linkedFile,BOOK_KEYS_CACHE_FILE));
    expect(new BookKeysCache(linkedFile,uid).record([LIVE])).toBe(false);expect(readFileSync(target,'utf8')).toBe('{}');
    const symFile=owned('sym-file');symlinkSync(target,join(symFile,BOOK_KEYS_CACHE_FILE));
    expect(new BookKeysCache(symFile,uid).read(SK)).toEqual([]);expect(new BookKeysCache(symFile,uid).record([LIVE])).toBe(false);
    const garbage=owned('garbage');writeFileSync(join(garbage,BOOK_KEYS_CACHE_FILE),'not json',{mode:0o600});
    expect(new BookKeysCache(garbage,uid).record([LIVE])).toBe(false);expect(readFileSync(join(garbage,BOOK_KEYS_CACHE_FILE),'utf8')).toBe('not json');
  });

  test('pc_executor_pcr2_cache_ignores_tuples_that_are_not_keys',()=>{
    const cache=new BookKeysCache(owned('invalid'),uid);
    expect(cache.record([{...LIVE,bookNo:'0'},{...LIVE,courseKey:'abc'},{...LIVE,bookLabel:''},{...LIVE,studentKey:'../x'}])).toBe(true);
    expect(cache.read(SK)).toEqual([]);
  });
});

describe('resolveBookKey (layers 1 to 4)',()=>{
  test('pc_executor_pcr2_layer_1_explicit_keys_are_candidates_to_verify',async()=>{
    expect(await resolveBookKey({explicit:{courseKey:'1',bookNo:'2'},live:[]},none)).toMatchObject({kind:'historical',courseKey:'1',bookNo:'2',source:'explicit'});
    expect(await resolveBookKey({explicit:{courseKey:LIVE.courseKey,bookNo:LIVE.bookNo},live:[LIVE]},none)).toMatchObject({kind:'live',binding:LIVE});
  });

  test('pc_executor_pcr2_layer_2_live_rows_then_the_cache_after_the_book_left_the_live_list',async()=>{
    expect(await resolveBookKey({bookLabel:'다빈치 3-2',live:[LIVE]},none)).toMatchObject({kind:'live',binding:LIVE});
    expect(await resolveBookKey({bookLabel:'가우스 1-1',live:[LIVE]},{...none,cached:[OLD]})).toMatchObject({kind:'historical',courseKey:OLD.courseKey,bookNo:OLD.bookNo,source:'book_keys_cache',label:OLD.bookLabel});
    // A course key alone: the cache holds its number.
    expect(await resolveBookKey({explicit:{courseKey:OLD.courseKey},live:[LIVE]},{...none,cached:[OLD]})).toMatchObject({kind:'historical',bookNo:OLD.bookNo,source:'book_keys_cache'});
    // Several live books and no label: the teacher is asked, never a guess.
    expect(await resolveBookKey({live:[LIVE,{...LIVE,bookNo:'110099',courseKey:'570099',bookLabel:'다빈치 3-3 Invented'}]},none)).toMatchObject({kind:'interview'});
  });

  test('pc_executor_pcr2_layer_3_forwarded_memory_bindings',async()=>{
    expect(await resolveBookKey({bookLabel:'가우스 1-1',live:[]},{...none,preResolved:[OLD]})).toMatchObject({kind:'historical',bookNo:OLD.bookNo,source:'edu_academy_memory'});
    // The in-process reader (tests, direct launches) is only a fallback source of the same layer.
    expect(await resolveBookKey({bookLabel:'가우스 1-1',live:[]},{...none,memory:async()=>[OLD]})).toMatchObject({kind:'historical',bookNo:OLD.bookNo,source:'edu_academy_memory'});
    // One book number under two courses cannot be told apart.
    await expect(resolveBookKey({bookLabel:'가우스 1-1',live:[]},{...none,cached:[OLD],preResolved:[{...OLD,courseKey:'560099'}]})).rejects.toThrow('historical_binding_ambiguous');
    // Two recorded books that the label fits: asked, not guessed.
    expect(await resolveBookKey({bookLabel:'가우스 1-1',live:[]},{...none,cached:[OLD,{courseKey:'560014',bookNo:'430020',bookLabel:'가우스 1-1 Invented B'}]})).toMatchObject({kind:'interview'});
  });

  test('pc_executor_pcr2_missing_archived_book_no_fails_explicitly',async()=>{
    const done:CourseRow[]=[{courseKey:'560013',courseName:'가우스 1-1 Invented',courseStatus:'2'},{courseKey:'570017',courseName:'다빈치 3-2 Invented',courseStatus:'1'}];
    // A completed course of the LMS whose number no source holds, by its course key and by its name.
    for(const request of [{explicit:{courseKey:'560013'},live:[]},{bookLabel:'가우스 1-1',live:[]}]){
      const error=await resolveBookKey(request,{...none,courses:courses(done)}).catch(e=>e);
      expect(error).toBeInstanceOf(ArchivedBookNoUnrecorded);
      expect(error.message).toBe('archived_book_no_unrecorded');
      expect(error.checked).toEqual(['GetMyCourseList','getTextBookProgress','book-keys-cache','edu-academy-memory']);
      expect(error.nextAction).toBe('Supply bookNo alongside courseKey or verify textbook number in LMS.');
    }
    expect([...ARCHIVED_BOOK_NO_CHECKED]).toEqual(['GetMyCourseList','getTextBookProgress','book-keys-cache','edu-academy-memory']);
    // The public failure the tools answer: no_data with the four checked sources and the next action.
    expect(publicReadFailure(new ArchivedBookNoUnrecorded('560013'),'x')).toMatchObject({code:'archived_book_no_unrecorded',causeClass:'no_data',
      checked:['GetMyCourseList','getTextBookProgress','book-keys-cache','edu-academy-memory'],nextAction:'Supply bookNo alongside courseKey or verify textbook number in LMS.'});
    // A course the LMS does not list at all, or an active one outside the live list, is not "archived".
    await expect(resolveBookKey({explicit:{courseKey:'999'},live:[]},{...none,courses:courses(done)})).rejects.toThrow('historical_binding_missing');
    await expect(resolveBookKey({explicit:{courseKey:'570017'},live:[]},{...none,courses:courses(done)})).rejects.toThrow('historical_binding_missing');
    // With the number recorded the same request resolves.
    expect(await resolveBookKey({explicit:{courseKey:'560013'},live:[]},{...none,courses:courses(done),cached:[OLD]})).toMatchObject({kind:'historical',bookNo:OLD.bookNo});
  });

  test('pc_executor_pcr2_pre_resolved_bindings_are_keys_and_a_title_only',()=>{
    expect(preResolvedBindingsSchema.safeParse([OLD]).success).toBe(true);
    for(const bad of [[{...OLD,bookNo:'0'}],[{...OLD,extra:1}],[{...OLD,bookLabel:''}],[{courseKey:'1',bookNo:'2'}],Array.from({length:257},()=>OLD)])
      expect(preResolvedBindingsSchema.safeParse(bad).success).toBe(false);
  });
});
