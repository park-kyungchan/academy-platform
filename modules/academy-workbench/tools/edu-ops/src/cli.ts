import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  OwnerSessionCache,
  type AcademyCredential,
  type AcademyPrincipal,
  type SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import type { ExpectedExamWireHashes } from '../../../../../apps/academy/dc-gang-a/src/lms/examPaperWrite.ts';
import type {
  AlimtalkLedgerFence,
  DailyReportAlimtalkTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import type {
  MonthlyExamAssignLedgerFence,
  MonthlyExamAssignTransport,
  MonthlyExamSaveLedgerFence,
  MonthlyExamSaveTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/monthlyExamCuration.ts';
import type { PaperPrintCase } from '../../../../../apps/academy/dc-gang-a/src/lms/paperPrintRead.ts';
import type { TextbookSchoolLevel } from '../../../../../apps/academy/dc-gang-a/src/lms/textbookCatalogRead.ts';
import {
  runAlimtalkCancel,
  runAlimtalkPlan,
  selectReportTarget,
  runAlimtalkSend,
  type AlimtalkCommandRuntime,
} from './alimtalk.ts';
import { AcademyReadCache, type OntIndexRunner } from './cache.ts';
import {
  runExamAssign,
  runExamCurate,
  runExamDraft,
  runExamSave,
  type ExamCommandRuntime,
} from './exam.ts';
import { formatCliOutput } from './format.ts';
import { PDF_FLAG_SPEC, runPdfSubcommand, type PdfCliDeps } from './pdf.ts';
import {
  readItemBankCategories,
  readItemBankLectures,
  readItemBankList,
  readItemBankTypes,
  readItemBankUsage,
} from './item-bank.ts';
import {
  parseStudentSelectorArg,
  readAlimtalkList,
  readAssessments,
  readAttendance,
  readBookReport,
  readBrief,
  readCatalog,
  readCism,
  readDailyRecord,
  readItems,
  readOfficialReport,
  readPaper,
  readPrestudy,
  readStudent,
  readTextbookResults,
  runSync,
  withReadOnlyLmsClient,
  type AssessmentType,
  type ReaderRuntime,
} from './readers.ts';
import {
  CANONICAL_LOCK_PATH,
  DEFAULT_SESSION_CACHE_PATH,
  DEFAULT_STORE_DIR,
  consumeCredentialFromEnv,
  inspectRuntimeHealth,
  loadPrincipalFromEnv,
} from './runner.ts';
import { delegateToIsolatedWorker, shouldDelegateToWorker } from './delegate.ts';
import {
  EDU_OPS_VERSION,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  EduOpsError,
  SCHEMA_VERSION,
  refuse,
  toRefusal,
  type CacheMeta,
  type CliSuccess,
  type OutputFormat,
} from './types.ts';

export interface CliRuntimeOverrides {
  storeDir?: string;
  spoolDir?: string;
  sqlitePath?: string;
  lockPath?: string;
  sessionCachePath?: string;
  principal?: AcademyPrincipal;
  credential?: () => AcademyCredential;
  transport?: SourceTransport;
  now?: () => number;
  tier2TtlMs?: number;
  ontRunner?: OntIndexRunner | null;
  env?: Record<string, string | undefined>;
  alimtalkTransport?: DailyReportAlimtalkTransport;
  alimtalkLedgerFence?: AlimtalkLedgerFence;
  examSaveTransport?: MonthlyExamSaveTransport;
  examAssignTransport?: MonthlyExamAssignTransport;
  examSaveLedgerFence?: MonthlyExamSaveLedgerFence;
  examAssignLedgerFence?: MonthlyExamAssignLedgerFence;
  expectedExamWireHashes?: ExpectedExamWireHashes;
  pdfDeps?: PdfCliDeps;
}

export interface CliOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ParsedFlagSpec {
  booleans: ReadonlySet<string>;
  values: ReadonlySet<string>;
  repeatable?: ReadonlySet<string>;
}

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

const GLOBAL_BOOLEANS = new Set(['json', 'fresh', 'cache-only', 'no-session-cache', 'help', 'h', 'version', 'V']);
const GLOBAL_VALUES = new Set(['format', 'store-dir', 'session-cache']);

function parseFlagsStrict(argv: readonly string[], spec: ParsedFlagSpec): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  const allBooleans = new Set([...GLOBAL_BOOLEANS, ...spec.booleans]);
  const allValues = new Set([...GLOBAL_VALUES, ...spec.values]);
  const repeatable = spec.repeatable ?? new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-V') {
      flags.version = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const name = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (allBooleans.has(name)) {
        if (inlineValue !== undefined) {
          refuse('invalid_input', 'boolean_flag_takes_no_value', [`--${name}`], `Flag --${name} does not accept a value.`);
        }
        flags[name] = true;
        continue;
      }
      if (allValues.has(name)) {
        let val = inlineValue;
        if (val === undefined) {
          if (i + 1 >= argv.length) {
            refuse('invalid_input', 'missing_flag_value', [`--${name}`], `Flag --${name} requires a value.`);
          }
          val = argv[++i]!;
        }
        if (repeatable.has(name)) {
          const prev = Array.isArray(flags[name]) ? (flags[name] as string[]) : [];
          flags[name] = [...prev, val];
        } else {
          flags[name] = val;
        }
        continue;
      }
      refuse('invalid_input', 'unknown_flag', [`--${name}`], `Unknown flag "--${name}". Run "edu-ops --help".`);
    }
    if (token.startsWith('-') && token.length > 1) {
      refuse('invalid_input', 'unknown_flag', [token], `Unknown short flag "${token}". Run "edu-ops --help".`);
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

function strFlag(flags: ParsedArgs['flags'], name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

function boolFlag(flags: ParsedArgs['flags'], name: string): boolean {
  return flags[name] === true;
}

function intFlag(flags: ParsedArgs['flags'], name: string): number | undefined {
  const raw = strFlag(flags, name);
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    refuse('invalid_input', `${name.replaceAll('-', '_')}_invalid`, [`--${name}`], `Flag --${name} must be an integer.`);
  }
  return Number(raw);
}

function resolveOutputFormat(flags: ParsedArgs['flags']): OutputFormat {
  const fmt = strFlag(flags, 'format');
  if (fmt === undefined) return 'json';
  if (fmt !== 'json' && fmt !== 'table') {
    refuse('invalid_input', 'format_invalid', ['--format'], 'Use --format json or --format table.');
  }
  return fmt;
}

function assertMaxPositionals(positionals: readonly string[], max: number, cmd: string): void {
  if (positionals.length > max) {
    refuse(
      'invalid_input',
      'unexpected_positional_arguments',
      [cmd],
      `Too many positional arguments for "${cmd}". Run "edu-ops ${cmd} --help".`,
    );
  }
}

export function renderHelp(topic?: string): string {
  const general = `edu-ops v${EDU_OPS_VERSION} — CLI-agnostic Academy Operations & 3-Tier academy_read@3 Cache

Usage:
  edu-ops <command> [subcommand] [args] [flags]

Core & Cache Commands:
  doctor | status                       Inspect lock, session cache, academy_read@3 store, and sql_cache_tier_health
  sync [--tier 0|1|2|all]               Incremental watermark sync into academy_read@3 SQLite + atomic 0600 spool

Direct-API Read Commands (strictly read-only, 0 writes; pass --teacher <teacherKey> for colleague/transfer reads on student, brief, dailyrecord get, textbook-results, assessments, prestudy, cism get):
  student [list|show] [<student>]       Roster list or single student courses/workbooks/class status (--teacher <k>)
  brief <student>                       Composite student brief (<10ms local cache fast path; --teacher <k>)
  textbook-results <student>            Textbook wrong-note & O/X section results (--teacher <k>; alias: textbook results)
  assessments [<student>]               Assessment history (ass_no 1000,1001,1002,1005; --teacher <k>)
  paper [show] --paper-no <n>           Paper exam rows & score list (or --paper-code <#code>)
  items [info] <labels...>              Item metadata & direct storage.studyq.net preview URLs (alias: item info)
  catalog [--school-level middle]       Tier 0 textbook PDF catalog (elementary|middle|high)
  prestudy [<student>]                  Tier 2 (10m TTL) pre-study videos & expired AI reports (--teacher <k>)
  dailyrecord get <student>             DailyRecord (Tier 1 past / Tier 2 today; --for-write bypasses cache; --teacher <k>)
  cism get [--date|--month]             Tier 1 weekly/monthly CISM report (--teacher <k> colleague scope)
  attendance [--date|--month]           Tier 2 (10m TTL) monthly/window attendance log
  alimtalk list [<student>]             Tier 1 read-only Alimtalk dispatch history (keys & status only)
  report book <student>                 Direct JSON course book report (block1..12)
  report official --view <v>            Direct JSON ReportViewServlet read

Parent StudyReport & Alimtalk Dispatch Commands (single-gate --dry-run -> --approve):
  alimtalk plan --date <d> (--student <name|key> | --target <report_seq>) [--reserve "YYYY-MM-DD HH:mm"] [--allow-resend]
                                        Dry-run plan + dedup check -> emits planSha256 (0 writes; refuses alimtalk_already_sent without --allow-resend)
  alimtalk send --plan <f> --approve <sha256> [--allow-resend]
                                        SetDailyReportData (opt.) + sendMultiStudyReport (immediate/scheduled/batch; 0 auto-retries)
  alimtalk cancel --alim-key <k>        Cancel scheduled (reserved) Alimtalk (--dry-run | --approve; delivered -> alimtalk_not_cancellable)

Interactive Monthly Exam Commands (fa testgubun: 1161=현행 월말평가, 1260=선행 월말평가; decoupled Save/Assign):
  exam draft --test-name <n> --test-gubun <1161|1260> [--target-count <n>]
                                        Create local JSON blueprint (max 60 items) with preview URLs & balance (0 writes)
  exam curate --draft <f> [--ops <f>]   Deterministic add/remove/swap/reorder/set_points curation (max 60 items, 100-pt check; 0 writes)
  exam save --draft <f> [--dry-run]     Decoupled Steps A+B ONLY -> returns paperNo (0 TestHangServlet calls)
  exam assign --paper-no <n> [targets]  Decoupled Step C ONLY -> student-only iden=1 (class targets -> class_target_deferred)

2-Tier Exact Vendor .exe PDF Router Commands (local PC primary -> GCP Seoul Windows VM fallback; never Linux HTML):
  pdf status [--check-gcp]              Probe Tier 1 local PC and optional Tier 2 GCP VM readiness
  pdf report --report-type <t> --output <pdf> [--target <auto|pc|gcp>]
                                        Render StudyQReport.exe PDF (Haru PDF verified; --target pc offline -> pc_unreachable)
  pdf paper --output <pdf> [--target <auto|pc|gcp>]
                                        Render StudyQPdfManager.exe / ETestMaker.exe PDF (Haru PDF verified)
  pdf vm-start | vm-stop                Explicitly start or stop Tier 2 GCP Seoul Windows VM (15m idle auto-stop)

Key Refusal Codes (structured JSON with causeClass/reasonCode/checked/nextAction; never auto-retry unchanged):
  alimtalk_already_sent      Duplicate StudyReport dispatch blocked unless --allow-resend is explicitly approved
  alimtalk_not_cancellable   Already-delivered Alimtalk cannot be cancelled (only scheduled/reserved rows)
  class_target_deferred      Class-wide exam assign is refused; pass individual student keys (iden=1)
  pc_unreachable             Tier 1 PC offline (--target pc) or both tiers unreachable; use --target auto|gcp / pdf status --check-gcp

Direct-DB Item Bank Commands (Tier 0 cached, 0 writes):
  item-bank categories [--cl1..--cl4]   CategoryList curriculum tree
  item-bank types --cl1 --cl2 --cl3     GetTypeTotal pattern counts (alias: item-bank totals)
  item-bank list --cl1 --cl2 [filters]  GetExamList (50/page) + difficulty filter + storage.studyq.net PNG URLs
  item-bank lectures <keys...>          GetLectureList selected item details
  item-bank usage --date --memo <keys>  GetLectureListLog usage history

Global Flags:
  --json                 Structured JSON output (default)
  --format json|table    Output format (json or compact Markdown table)
  --fresh                Bypass cache and read live from LMS
  --cache-only           Forbid LMS HTTP calls; answer from local academy_read@3 cache only
  --store-dir <dir>      Override academy_read@3 store directory (default: /var/lib/academy-read)
  --session-cache <path> Override owner session cache file path
  --no-session-cache     Do not read/write owner session cache
  -V, --version          Print version JSON
  -h, --help             Show help
`;
  if (!topic) return general;
  return `Help for "edu-ops ${topic}":\n\n${general}`;
}


/** The installed release this process runs (the root front and the worker run the same bundle). */
function readReleaseProvenance(): { entry: string | null; release: string | null; sourceCommit: string | null } {
  const entryArg = process.argv[1] ?? null;
  let entry: string | null = null;
  try {
    entry = entryArg ? realpathSync(entryArg) : null;
  } catch {
    entry = entryArg;
  }
  const release = entry && entry.startsWith('/opt/edu-ops/releases/') ? dirname(entry) : null;
  let sourceCommit: string | null = null;
  if (release) {
    try {
      const p = JSON.parse(readFileSync(join(release, 'provenance.json'), 'utf8')) as { sourceCommit?: unknown };
      sourceCommit = typeof p.sourceCommit === 'string' && /^[0-9a-f]{40}$/.test(p.sourceCommit) ? p.sourceCommit : null;
    } catch {
      sourceCommit = null;
    }
  }
  return { entry, release, sourceCommit };
}

export async function runCli(
  argv: readonly string[],
  overrides: CliRuntimeOverrides = {},
): Promise<CliOutput> {
  const env = overrides.env ?? process.env;
  let format: OutputFormat = 'json';

  try {
    // Handle empty args or top-level --help / --version before opening SQLite store.
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      return { exitCode: EXIT_OK, stdout: renderHelp(argv[1]), stderr: '' };
    }
    if (argv.includes('--version') || argv.includes('-V')) {
      const payload: CliSuccess = {
        ok: true,
        status: 'ok',
        schemaVersion: SCHEMA_VERSION,
        command: 'version',
        data: { version: EDU_OPS_VERSION, academyReadSchemaVersion: 3 },
      };
      return { exitCode: EXIT_OK, stdout: formatCliOutput(payload, 'json'), stderr: '' };
    }

    const cmd = argv[0]!;
    const rest = argv.slice(1);
    if (rest.includes('--help') || rest.includes('-h')) {
      return { exitCode: EXIT_OK, stdout: renderHelp(cmd), stderr: '' };
    }

    // Extract global store/session paths early (validated strictly per command below).
    const preStoreDir =
      rest.find((a) => a.startsWith('--store-dir='))?.slice('--store-dir='.length) ??
      (rest.indexOf('--store-dir') >= 0 ? rest[rest.indexOf('--store-dir') + 1] : undefined) ??
      overrides.storeDir ??
      env.EDU_OPS_STORE_DIR ??
      DEFAULT_STORE_DIR;

    const preSessionPath =
      rest.find((a) => a.startsWith('--session-cache='))?.slice('--session-cache='.length) ??
      (rest.indexOf('--session-cache') >= 0 ? rest[rest.indexOf('--session-cache') + 1] : undefined) ??
      overrides.sessionCachePath ??
      env.EDU_OPS_SESSION_CACHE ??
      DEFAULT_SESSION_CACHE_PATH;

    // Lazily open SQLite academy_read@3 cache ONLY for commands that actually read/write the cache.
    // Commands like `pdf`, `exam draft|curate`, or fail-closed argument errors stay completely decoupled from SQLite.
    const cacheHolder: { instance: AcademyReadCache | null } = { instance: null };
    const getCache = (): AcademyReadCache => {
      if (!cacheHolder.instance) {
        cacheHolder.instance = new AcademyReadCache({
          storeDir: preStoreDir,
          spoolDir: overrides.spoolDir,
          sqlitePath: overrides.sqlitePath,
          now: overrides.now,
          tier2TtlMs: overrides.tier2TtlMs,
          ontRunner: overrides.ontRunner ?? null,
        });
      }
      return cacheHolder.instance;
    };

    try {
      // One worker may log in more than once (stale cache, several cache misses); the env copy is scrubbed
      // on first read, so the pair is kept in this closure for the life of the process only.
      let memoCredential: AcademyCredential | null = null;
      const resolvePrincipalAndCredential = () => {
        const injected =
          overrides.credential ??
          overrides.transport ??
          overrides.alimtalkTransport ??
          overrides.examSaveTransport ??
          overrides.examAssignTransport;
        // Only tests inject these; the real CLI (bin/edu-ops, the worker bundle) never does.
        if (process.getuid?.() === 0 && injected === undefined) {
          // R2 fail-closed, before any OwnerSessionCache is built: as root its uid check would unlink the
          // shared uid 10000 session file, and a cached cookie would reach the LMS without the account lock.
          throw new EduOpsError(
            EXIT_REFUSED,
            'permission_block',
            'uid_isolation_required',
            ['runner', 'setpriv'],
            'This command reached the LMS as root; run it through edu-ops as root (it delegates) or as uid 10000.',
          );
        }
        const principal = overrides.principal ?? loadPrincipalFromEnv(env);
        const credentialProvider =
          overrides.credential ??
          (() => {
            if (memoCredential) return memoCredential;
            if (process.getuid?.() === 0) {
              // R2 fail-closed: root never logs in to the LMS itself; LMS commands run in the uid 10000 worker.
              throw new EduOpsError(
                EXIT_REFUSED,
                'permission_block',
                'uid_isolation_required',
                ['runner', 'setpriv'],
                'This command reached the LMS as root; run it through edu-ops as root (it delegates) or as uid 10000.',
              );
            }
            const cred = consumeCredentialFromEnv(env);
            if (cred) memoCredential = cred;
            if (!cred) {
              throw new EduOpsError(
                EXIT_UNAVAILABLE,
                'system_error',
                'lms_credentials_unavailable',
                ['env'],
                'Run through the sanctioned uid 10000 account wrapper or pass --cache-only.',
              );
            }
            return cred;
          });
        return {
          principal: principal ?? { teacherKey: '0', teacherLabel: 'unconfigured', collegeKey: '0' },
          credential: credentialProvider,
        };
      };

      const buildRuntime = (flags: ParsedArgs['flags']): ReaderRuntime => {
        const { principal, credential } = resolvePrincipalAndCredential();
        const noSessionCache = boolFlag(flags, 'no-session-cache');
        const sessionCache =
          noSessionCache || overrides.transport
            ? null
            : new OwnerSessionCache({
                sessionPath: preSessionPath,
                now: overrides.now,
              });
        return {
          cache: getCache(),
          principal,
          credential,
          transport: overrides.transport,
          sessionCache,
          noSessionCache,
          fresh: boolFlag(flags, 'fresh'),
          cacheOnly: boolFlag(flags, 'cache-only'),
        };
      };

      const buildAlimtalkRuntime = (flags: ParsedArgs['flags']): AlimtalkCommandRuntime => {
        const { principal, credential } = resolvePrincipalAndCredential();
        const noSessionCache = boolFlag(flags, 'no-session-cache');
        const sessionCache =
          noSessionCache || overrides.transport || overrides.alimtalkTransport
            ? null
            : new OwnerSessionCache({
                sessionPath: preSessionPath,
                now: overrides.now,
              });
        return {
          principal,
          credential,
          transport: overrides.transport,
          sessionCache,
          noSessionCache,
          alimtalkTransport: overrides.alimtalkTransport,
          ledgerFence: overrides.alimtalkLedgerFence,
          now: overrides.now,
        };
      };

      const buildExamRuntime = (): ExamCommandRuntime => {
        const { principal, credential } = resolvePrincipalAndCredential();
        return {
          principal,
          credential,
          transport: overrides.transport,
          examSaveTransport: overrides.examSaveTransport,
          examAssignTransport: overrides.examAssignTransport,
          saveLedgerFence: overrides.examSaveLedgerFence,
          assignLedgerFence: overrides.examAssignLedgerFence,
          expectedWireHashes: overrides.expectedExamWireHashes,
          now: overrides.now,
        };
      };

      const finish = (
        commandName: string,
        data: Record<string, unknown>,
        cacheMeta?: CacheMeta,
      ): CliOutput => {
        const result: CliSuccess = {
          ok: true,
          status: 'ok',
          schemaVersion: SCHEMA_VERSION,
          command: commandName,
          ...(cacheMeta ? { cache: cacheMeta } : {}),
          data,
        };
        return { exitCode: EXIT_OK, stdout: formatCliOutput(result, format), stderr: '' };
      };

      // ---- doctor / status ----
      if (cmd === 'doctor' || cmd === 'status') {
        const parsed = parseFlagsStrict(rest, { booleans: new Set(), values: new Set() });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, cmd);
        const started = performance.now();
        const cache = getCache();
        const health = inspectRuntimeHealth({
          storeDir: cache.storeDir,
          sqlitePath: cache.sqlitePath,
          spoolDir: cache.spoolDir,
          lockPath: overrides.lockPath ?? CANONICAL_LOCK_PATH,
          sessionCachePath: preSessionPath,
          env,
        });
        const watermarks = cache.sqlCacheTierHealth();
        return finish(
          cmd,
          {
            ...health,
            release: readReleaseProvenance(),
            academyReadSchemaVersion: 3,
            sqlCacheTierHealth: watermarks,
            watermarkCount: watermarks.length,
          },
          {
            tier: 'none',
            hit: true,
            source: 'local_cache',
            lmsCalls: 0,
            latencyMs: Math.round((performance.now() - started) * 100) / 100,
          },
        );
      }

      // ---- sync ----
      if (cmd === 'sync') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(),
          values: new Set(['tier', 'student', 'since', 'date', 'school-level', 'cl1', 'cl2', 'cl3', 'pat-no']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, 'sync');
        const tierRaw = strFlag(parsed.flags, 'tier') ?? 'all';
        const tiers: Array<0 | 1 | 2> =
          tierRaw === 'all'
            ? [0, 1, 2]
            : tierRaw.split(',').map((t) => {
                if (t !== '0' && t !== '1' && t !== '2') {
                  refuse('invalid_input', 'tier_invalid', ['--tier'], 'Use --tier 0, 1, 2, comma-list, or all.');
                }
                return Number(t) as 0 | 1 | 2;
              });
        const res = await runSync(buildRuntime(parsed.flags), {
          tiers,
          studentKey: strFlag(parsed.flags, 'student'),
          since: strFlag(parsed.flags, 'since'),
          date: strFlag(parsed.flags, 'date'),
          schoolLevel: strFlag(parsed.flags, 'school-level') as TextbookSchoolLevel | undefined,
          cl1: intFlag(parsed.flags, 'cl1'),
          cl2: intFlag(parsed.flags, 'cl2'),
          cl3: intFlag(parsed.flags, 'cl3'),
          patNo: strFlag(parsed.flags, 'pat-no'),
        });
        return finish('sync', res.data, res.cache);
      }

      // ---- student [list|show] [<student>] ----
      if (cmd === 'student') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(['branch-wide', 'reserved', 'units']),
          values: new Set(['teacher', 'course-key', 'student-key', 'student-name']),
        });
        format = resolveOutputFormat(parsed.flags);
        const pos = [...parsed.positionals];
        let sub: 'list' | 'show' | undefined;
        if (pos[0] === 'list' || pos[0] === 'show') {
          sub = pos.shift() as 'list' | 'show';
        }
        assertMaxPositionals(pos, 1, 'student');
        const sel = parseStudentSelectorArg(pos[0]);
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        if (sub === 'show' && !sel.studentKey && !sel.studentName) {
          refuse('invalid_input', 'student_selector_required', ['student'], 'student show requires <student>.');
        }
        const res = await readStudent(buildRuntime(parsed.flags), {
          ...sel,
          teacherKey: strFlag(parsed.flags, 'teacher'),
          branchWide: boolFlag(parsed.flags, 'branch-wide'),
          includeReserved: boolFlag(parsed.flags, 'reserved'),
          courseKey: strFlag(parsed.flags, 'course-key'),
          includeUnits: boolFlag(parsed.flags, 'units'),
        });
        return finish('student', res.data, res.cache);
      }

      // ---- brief <student> ----
      if (cmd === 'brief') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(),
          values: new Set(['date', 'days', 'book', 'teacher', 'student-key', 'student-name']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'brief');
        const sel = parseStudentSelectorArg(parsed.positionals[0]);
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        if (!sel.studentKey && !sel.studentName) {
          refuse('invalid_input', 'student_selector_required', ['brief'], 'Pass <student> key or name.');
        }
        const res = await readBrief(buildRuntime(parsed.flags), {
          ...sel,
          date: strFlag(parsed.flags, 'date'),
          assessmentDays: intFlag(parsed.flags, 'days'),
          bookLabel: strFlag(parsed.flags, 'book'),
          teacherKey: strFlag(parsed.flags, 'teacher'),
        });
        return finish('brief', res.data, res.cache);
      }

      // ---- textbook-results / textbook results ----
      if (cmd === 'textbook-results' || cmd === 'textbook') {
        const subRest = cmd === 'textbook' ? (rest[0] === 'results' ? rest.slice(1) : null) : rest;
        if (subRest === null) {
          refuse('invalid_input', 'unknown_subcommand', ['textbook'], 'Use "edu-ops textbook results <student>".');
        }
        const parsed = parseFlagsStrict(subRest, {
          booleans: new Set(),
          values: new Set(['book', 'book-no', 'course-key', 'unit', 'section-kind', 'teacher', 'student-key', 'student-name']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'textbook-results');
        const sel = parseStudentSelectorArg(parsed.positionals[0]);
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        if (!sel.studentKey && !sel.studentName) {
          refuse('invalid_input', 'student_selector_required', ['textbook-results'], 'Pass <student> key or name.');
        }
        const res = await readTextbookResults(buildRuntime(parsed.flags), {
          ...sel,
          bookLabel: strFlag(parsed.flags, 'book'),
          bookNo: strFlag(parsed.flags, 'book-no'),
          courseKey: strFlag(parsed.flags, 'course-key'),
          unitCode: strFlag(parsed.flags, 'unit'),
          sectionKind: strFlag(parsed.flags, 'section-kind'),
          teacherKey: strFlag(parsed.flags, 'teacher'),
        });
        return finish('textbook-results', res.data, res.cache);
      }

      // ---- assessments [<student>] ----
      if (cmd === 'assessments') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(['answers']),
          values: new Set([
            'since',
            'start-date',
            'end-date',
            'type',
            'testing-no',
            'paper-no',
            'unit',
            'teacher',
            'student-key',
            'student-name',
          ]),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'assessments');
        const sel = parseStudentSelectorArg(parsed.positionals[0]);
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        const res = await readAssessments(buildRuntime(parsed.flags), {
          ...sel,
          startDate: strFlag(parsed.flags, 'start-date') ?? strFlag(parsed.flags, 'since'),
          endDate: strFlag(parsed.flags, 'end-date'),
          testType: strFlag(parsed.flags, 'type') as AssessmentType | undefined,
          testingNo: strFlag(parsed.flags, 'testing-no'),
          paperNo: strFlag(parsed.flags, 'paper-no'),
          unitCode: strFlag(parsed.flags, 'unit'),
          teacherKey: strFlag(parsed.flags, 'teacher'),
          includeAnswers: boolFlag(parsed.flags, 'answers'),
        });
        return finish('assessments', res.data, res.cache);
      }

      // ---- paper [show] ----
      if (cmd === 'paper') {
        const subRest = rest[0] === 'show' ? rest.slice(1) : rest;
        const parsed = parseFlagsStrict(subRest, {
          booleans: new Set(),
          values: new Set(['paper-no', 'paper-code', 'print-case', 'testing-no', 'student']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'paper');
        const paperNoArg = strFlag(parsed.flags, 'paper-no') ?? parsed.positionals[0];
        const sel = parseStudentSelectorArg(strFlag(parsed.flags, 'student'));
        const res = await readPaper(buildRuntime(parsed.flags), {
          ...sel,
          paperNo: paperNoArg?.startsWith('#') ? undefined : paperNoArg,
          paperCode: strFlag(parsed.flags, 'paper-code') ?? (paperNoArg?.startsWith('#') ? paperNoArg : undefined),
          printCase: strFlag(parsed.flags, 'print-case') as PaperPrintCase | '1' | '2' | '3' | undefined,
          testingNo: strFlag(parsed.flags, 'testing-no'),
        });
        return finish('paper', res.data, res.cache);
      }

      // ---- items [info] <labels...> / item info <labels...> ----
      if (cmd === 'items' || cmd === 'item') {
        const subRest =
          cmd === 'item'
            ? rest[0] === 'info'
              ? rest.slice(1)
              : null
            : rest[0] === 'info'
              ? rest.slice(1)
              : rest;
        if (subRest === null) {
          refuse('invalid_input', 'unknown_subcommand', ['item'], 'Use "edu-ops item info <labels...>".');
        }
        const parsed = parseFlagsStrict(subRest, { booleans: new Set(), values: new Set() });
        format = resolveOutputFormat(parsed.flags);
        const res = await readItems(buildRuntime(parsed.flags), parsed.positionals);
        return finish('items', res.data, res.cache);
      }

      // ---- catalog ----
      if (cmd === 'catalog') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(),
          values: new Set(['book', 'unit', 'query', 'school-level', 'kind']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, 'catalog');
        const res = await readCatalog(buildRuntime(parsed.flags), {
          book: strFlag(parsed.flags, 'book'),
          unit: strFlag(parsed.flags, 'unit'),
          query: strFlag(parsed.flags, 'query'),
          schoolLevel: strFlag(parsed.flags, 'school-level') as TextbookSchoolLevel | undefined,
          documentKind: strFlag(parsed.flags, 'kind') as
            | 'sample'
            | 'answer'
            | 'repair'
            | 'daily'
            | 'other'
            | 'all'
            | undefined,
        });
        return finish('catalog', res.data, res.cache);
      }

      // ---- prestudy [<student>] ----
      if (cmd === 'prestudy') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(),
          values: new Set(['status', 'prestudy-key', 'analysis-key', 'teacher', 'student-key', 'student-name']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'prestudy');
        const sel = parseStudentSelectorArg(parsed.positionals[0]);
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        const res = await readPrestudy(buildRuntime(parsed.flags), {
          ...sel,
          status: strFlag(parsed.flags, 'status') as 'all' | 'waiting' | 'completed' | undefined,
          prestudyKey: strFlag(parsed.flags, 'prestudy-key'),
          analysisKey: strFlag(parsed.flags, 'analysis-key'),
          teacherKey: strFlag(parsed.flags, 'teacher'),
        });
        return finish('prestudy', res.data, res.cache);
      }

      // ---- dailyrecord get <student> ----
      if (cmd === 'dailyrecord') {
        const sub = rest[0];
        if (sub !== 'get') {
          refuse(
            'invalid_input',
            'unknown_subcommand',
            ['dailyrecord'],
            'Wave 1 supports "edu-ops dailyrecord get <student>".',
          );
        }
        const parsed = parseFlagsStrict(rest.slice(1), {
          booleans: new Set(['for-write']),
          values: new Set(['date', 'dates', 'teacher', 'student-key', 'student-name']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'dailyrecord get');
        const sel = parseStudentSelectorArg(parsed.positionals[0]);
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        if (!sel.studentKey && !sel.studentName) {
          refuse('invalid_input', 'student_selector_required', ['dailyrecord get'], 'Pass <student> key or name.');
        }
        const datesCsv = strFlag(parsed.flags, 'dates');
        const res = await readDailyRecord(buildRuntime(parsed.flags), {
          ...sel,
          date: strFlag(parsed.flags, 'date'),
          dates: datesCsv ? datesCsv.split(',').map((d) => d.trim()).filter(Boolean) : undefined,
          teacherKey: strFlag(parsed.flags, 'teacher'),
          forWrite: boolFlag(parsed.flags, 'for-write'),
        });
        return finish('dailyrecord get', res.data, res.cache);
      }

      // ---- cism get ----
      if (cmd === 'cism') {
        if (rest[0] !== 'get') {
          refuse('invalid_input', 'unknown_subcommand', ['cism'], 'Wave 1 supports "edu-ops cism get".');
        }
        const parsed = parseFlagsStrict(rest.slice(1), {
          booleans: new Set(),
          values: new Set(['date', 'month', 'teacher']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, 'cism get');
        const res = await readCism(buildRuntime(parsed.flags), {
          date: strFlag(parsed.flags, 'date'),
          month: strFlag(parsed.flags, 'month'),
          teacherKey: strFlag(parsed.flags, 'teacher'),
        });
        return finish('cism get', res.data, res.cache);
      }

      // ---- attendance ----
      if (cmd === 'attendance') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(),
          values: new Set(['date', 'month', 'start-date', 'end-date', 'group-key']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, 'attendance');
        const res = await readAttendance(buildRuntime(parsed.flags), {
          date: strFlag(parsed.flags, 'date'),
          month: strFlag(parsed.flags, 'month'),
          startDate: strFlag(parsed.flags, 'start-date'),
          endDate: strFlag(parsed.flags, 'end-date'),
          groupKey: strFlag(parsed.flags, 'group-key'),
        });
        return finish('attendance', res.data, res.cache);
      }

      // ---- alimtalk list|plan|send|cancel ----
      if (cmd === 'alimtalk') {
        const sub = rest[0];
        const subRest = rest.slice(1);

        if (sub === 'list') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['since', 'start-date', 'end-date', 'student-key', 'student-name']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'alimtalk list');
          const sel = parseStudentSelectorArg(parsed.positionals[0]);
          if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
          if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
          const res = await readAlimtalkList(buildRuntime(parsed.flags), {
            ...sel,
            startDate: strFlag(parsed.flags, 'start-date') ?? strFlag(parsed.flags, 'since'),
            endDate: strFlag(parsed.flags, 'end-date'),
          });
          return finish('alimtalk list', res.data, res.cache);
        }

        if (sub === 'plan') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run', 'allow-resend']),
            values: new Set(['date', 'student', 'target', 'targets', 'all-seq', 'all-seqs', 'reserve', 'report-input', 'out']),
            repeatable: new Set(['target', 'targets', 'all-seq', 'all-seqs']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'alimtalk plan');
          const targets = [
            ...(Array.isArray(parsed.flags.target) ? (parsed.flags.target as string[]) : []),
            ...(Array.isArray(parsed.flags.targets) ? (parsed.flags.targets as string[]) : []),
          ];
          // --student resolves the report_seq from that date's DailyRecord row (fresh read, 0 writes).
          const student = strFlag(parsed.flags, 'student');
          let targetSource: Record<string, unknown> | undefined;
          let reportDate = strFlag(parsed.flags, 'date') ?? '';
          if (student !== undefined) {
            if (targets.length > 0 || !reportDate) {
              refuse(
                'invalid_input',
                'alimtalk_plan_invalid',
                ['alimtalk plan'],
                'Pass --student <name|key> with --date YYYY-MM-DD, and no --target/--targets.',
              );
            }
            const sel = parseStudentSelectorArg(student);
            const dr = await readDailyRecord(buildRuntime(parsed.flags), { ...sel, date: reportDate, forWrite: true });
            const records = Array.isArray(dr.data.records) ? (dr.data.records as Record<string, unknown>[]) : [];
            const picked = selectReportTarget(records, ['alimtalk plan', 'dailyrecord get']);
            const resolved = (dr.data.student ?? {}) as Record<string, unknown>;
            // The plan uses the date the DailyRecord read resolved ('today' and the like), never the raw flag.
            const dates = Array.isArray(dr.data.dates) ? (dr.data.dates as string[]) : [];
            reportDate = dates[0] ?? reportDate;
            targets.push(picked.reportSeq);
            targetSource = {
              from: 'dailyrecord get',
              studentKey: typeof resolved.studentKey === 'string' ? resolved.studentKey : null,
              recordKeys: picked.recordKeys,
              reportSeq: picked.reportSeq,
            };
          }
          const allSeqs = [
            ...(Array.isArray(parsed.flags['all-seq']) ? (parsed.flags['all-seq'] as string[]) : []),
            ...(Array.isArray(parsed.flags['all-seqs']) ? (parsed.flags['all-seqs'] as string[]) : []),
          ];
          const data = await runAlimtalkPlan(buildAlimtalkRuntime(parsed.flags), {
            reportDate,
            targetReportSeqs: targets,
            allReportSeqs: allSeqs.length > 0 ? allSeqs : undefined,
            reserveDateTime: strFlag(parsed.flags, 'reserve'),
            allowResend: boolFlag(parsed.flags, 'allow-resend'),
            reportInputPath: strFlag(parsed.flags, 'report-input'),
            outPath: strFlag(parsed.flags, 'out'),
            // An unresolved student key ('') can never match the page, so --student always gets the check.
            ...(targetSource
              ? { expectedStudentKey: typeof targetSource.studentKey === 'string' ? targetSource.studentKey : '' }
              : {}),
          });
          return finish('alimtalk plan', {
            ...(data as unknown as Record<string, unknown>),
            ...(targetSource ? { targetSource } : {}),
          });
        }

        if (sub === 'send') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run', 'allow-resend']),
            values: new Set([
              'plan',
              'approve',
              'date',
              'target',
              'targets',
              'all-seq',
              'all-seqs',
              'reserve',
              'report-input',
              'out',
            ]),
            repeatable: new Set(['target', 'targets', 'all-seq', 'all-seqs']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'alimtalk send');
          const targets = [
            ...(Array.isArray(parsed.flags.target) ? (parsed.flags.target as string[]) : []),
            ...(Array.isArray(parsed.flags.targets) ? (parsed.flags.targets as string[]) : []),
          ];
          const allSeqs = [
            ...(Array.isArray(parsed.flags['all-seq']) ? (parsed.flags['all-seq'] as string[]) : []),
            ...(Array.isArray(parsed.flags['all-seqs']) ? (parsed.flags['all-seqs'] as string[]) : []),
          ];
          const data = await runAlimtalkSend(buildAlimtalkRuntime(parsed.flags), {
            planPath: strFlag(parsed.flags, 'plan'),
            reportDate: strFlag(parsed.flags, 'date'),
            targetReportSeqs: targets.length > 0 ? targets : undefined,
            allReportSeqs: allSeqs.length > 0 ? allSeqs : undefined,
            reserveDateTime: strFlag(parsed.flags, 'reserve'),
            allowResend: boolFlag(parsed.flags, 'allow-resend'),
            reportInputPath: strFlag(parsed.flags, 'report-input'),
            dryRun: boolFlag(parsed.flags, 'dry-run'),
            approve: strFlag(parsed.flags, 'approve'),
            outPath: strFlag(parsed.flags, 'out'),
          });
          return finish('alimtalk send', data as unknown as Record<string, unknown>);
        }

        if (sub === 'cancel') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run']),
            values: new Set(['alim-key', 'approve', 'date', 'target', 'targets', 'all-seq', 'all-seqs']),
            repeatable: new Set(['target', 'targets', 'all-seq', 'all-seqs']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'alimtalk cancel');
          const alimKey = strFlag(parsed.flags, 'alim-key') ?? parsed.positionals[0] ?? '';
          const targets = [
            ...(Array.isArray(parsed.flags.target) ? (parsed.flags.target as string[]) : []),
            ...(Array.isArray(parsed.flags.targets) ? (parsed.flags.targets as string[]) : []),
          ];
          const allSeqs = [
            ...(Array.isArray(parsed.flags['all-seq']) ? (parsed.flags['all-seq'] as string[]) : []),
            ...(Array.isArray(parsed.flags['all-seqs']) ? (parsed.flags['all-seqs'] as string[]) : []),
          ];
          const data = await runAlimtalkCancel(buildAlimtalkRuntime(parsed.flags), {
            alimKey,
            reportDate: strFlag(parsed.flags, 'date'),
            targetReportSeqs: targets.length > 0 ? targets : undefined,
            allReportSeqs: allSeqs.length > 0 ? allSeqs : undefined,
            dryRun: boolFlag(parsed.flags, 'dry-run'),
            approve: strFlag(parsed.flags, 'approve'),
          });
          return finish('alimtalk cancel', data as unknown as Record<string, unknown>);
        }

        refuse(
          'invalid_input',
          'unknown_subcommand',
          ['alimtalk'],
          'Use "edu-ops alimtalk list|plan|send|cancel".',
        );
      }

      // ---- exam draft|curate|save|assign ----
      if (cmd === 'exam') {
        const sub = rest[0];
        const subRest = rest.slice(1);

        if (sub === 'draft') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['no-boost-wrong', 'preserve-order']),
            values: new Set([
              'test-name',
              'test-gubun',
              'candidates',
              'wrong-history',
              'target-count',
              'max-items',
              'private-chk',
              'out',
            ]),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'exam draft');
          const data = runExamDraft({
            testName: strFlag(parsed.flags, 'test-name') ?? '',
            testgubunNo: strFlag(parsed.flags, 'test-gubun') ?? '',
            candidatesPath: strFlag(parsed.flags, 'candidates') ?? '',
            wrongHistoryPath: strFlag(parsed.flags, 'wrong-history'),
            targetCount: intFlag(parsed.flags, 'target-count'),
            maxItems: intFlag(parsed.flags, 'max-items'),
            boostWrongHistory: !boolFlag(parsed.flags, 'no-boost-wrong'),
            preserveInputOrder: boolFlag(parsed.flags, 'preserve-order'),
            privateChk: strFlag(parsed.flags, 'private-chk'),
            outPath: strFlag(parsed.flags, 'out'),
          });
          return finish('exam draft', data as unknown as Record<string, unknown>);
        }

        if (sub === 'curate') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['reorder-omr', 'in-place']),
            values: new Set(['draft', 'blueprint', 'ops', 'op-json', 'remove', 'set-points', 'out']),
            repeatable: new Set(['op-json', 'remove', 'set-points']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'exam curate');
          const data = runExamCurate({
            draftPath: strFlag(parsed.flags, 'draft') ?? strFlag(parsed.flags, 'blueprint') ?? '',
            opsPath: strFlag(parsed.flags, 'ops'),
            opJsonStrings: Array.isArray(parsed.flags['op-json']) ? (parsed.flags['op-json'] as string[]) : undefined,
            removeKeys: Array.isArray(parsed.flags.remove) ? (parsed.flags.remove as string[]) : undefined,
            setPointsPairs: Array.isArray(parsed.flags['set-points']) ? (parsed.flags['set-points'] as string[]) : undefined,
            reorderOmr: boolFlag(parsed.flags, 'reorder-omr'),
            outPath: strFlag(parsed.flags, 'out'),
            inPlace: boolFlag(parsed.flags, 'in-place'),
          });
          return finish('exam curate', data as unknown as Record<string, unknown>);
        }

        if (sub === 'save') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run', 'allow-non-100-points']),
            values: new Set(['draft', 'blueprint', 'plan', 'plan-out', 'approve']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'exam save');
          const data = await runExamSave(buildExamRuntime(), {
            draftPath: strFlag(parsed.flags, 'draft') ?? strFlag(parsed.flags, 'blueprint') ?? '',
            planPath: strFlag(parsed.flags, 'plan'),
            planOutPath: strFlag(parsed.flags, 'plan-out'),
            allowNon100Points: boolFlag(parsed.flags, 'allow-non-100-points'),
            dryRun: boolFlag(parsed.flags, 'dry-run'),
            approve: strFlag(parsed.flags, 'approve'),
          });
          return finish('exam save', data as unknown as Record<string, unknown>);
        }

        if (sub === 'assign') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run']),
            values: new Set([
              'plan',
              'plan-out',
              'draft',
              'blueprint',
              'paper-no',
              'test-no',
              'test-name',
              'munhang-count',
              'targets',
              'target-json',
              'start',
              'end',
              'minutes',
              'testing-minutes',
              'approve',
            ]),
            repeatable: new Set(['target-json']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'exam assign');
          const data = await runExamAssign(buildExamRuntime(), {
            planPath: strFlag(parsed.flags, 'plan'),
            planOutPath: strFlag(parsed.flags, 'plan-out'),
            draftPath: strFlag(parsed.flags, 'draft') ?? strFlag(parsed.flags, 'blueprint'),
            paperNo: strFlag(parsed.flags, 'paper-no') ?? strFlag(parsed.flags, 'test-no'),
            testName: strFlag(parsed.flags, 'test-name'),
            munhangCount: intFlag(parsed.flags, 'munhang-count'),
            targetsPath: strFlag(parsed.flags, 'targets'),
            targetJsonStrings: Array.isArray(parsed.flags['target-json'])
              ? (parsed.flags['target-json'] as string[])
              : undefined,
            start: strFlag(parsed.flags, 'start'),
            end: strFlag(parsed.flags, 'end'),
            testingMinutes: intFlag(parsed.flags, 'minutes') ?? intFlag(parsed.flags, 'testing-minutes'),
            dryRun: boolFlag(parsed.flags, 'dry-run'),
            approve: strFlag(parsed.flags, 'approve'),
          });
          return finish('exam assign', data as unknown as Record<string, unknown>);
        }

        refuse(
          'invalid_input',
          'unknown_subcommand',
          ['exam'],
          'Use "edu-ops exam draft|curate|save|assign".',
        );
      }

      // ---- pdf status|report|paper|vm-start|vm-stop ----
      if (cmd === 'pdf') {
        const sub = rest[0];
        const parsed = parseFlagsStrict(rest.slice(1), PDF_FLAG_SPEC);
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, `pdf ${sub ?? ''}`.trim());
        const data = await runPdfSubcommand(sub, parsed.flags, {
          ...(overrides.env !== undefined ? { env: overrides.env } : {}),
          ...overrides.pdfDeps,
        });
        return finish(`pdf ${sub}`, data);
      }

      // ---- report book|official ----
      if (cmd === 'report') {
        const sub = rest[0];
        if (sub === 'book') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['course-key', 'book-no', 'student-name']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'report book');
          const studentKey = parsed.positionals[0] ?? '';
          const res = await readBookReport(buildRuntime(parsed.flags), {
            studentKey,
            studentName: strFlag(parsed.flags, 'student-name'),
            courseKey: strFlag(parsed.flags, 'course-key') ?? '',
            bookNo: strFlag(parsed.flags, 'book-no') ?? '',
          });
          return finish('report book', res.data, res.cache);
        }
        if (sub === 'official') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['view', 'param']),
            repeatable: new Set(['param']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'report official');
          const rawParams = Array.isArray(parsed.flags.param) ? (parsed.flags.param as string[]) : [];
          const params: Record<string, string> = {};
          for (const kv of rawParams) {
            const eq = kv.indexOf('=');
            if (eq <= 0) refuse('invalid_input', 'param_invalid', ['--param'], 'Use --param key=value.');
            params[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
          const res = await readOfficialReport(buildRuntime(parsed.flags), {
            view: strFlag(parsed.flags, 'view') ?? '',
            params,
          });
          return finish('report official', res.data, res.cache);
        }
        refuse('invalid_input', 'unknown_subcommand', ['report'], 'Use "edu-ops report book" or "edu-ops report official".');
      }

      // ---- item-bank categories|types|totals|list|lectures|usage ----
      if (cmd === 'item-bank') {
        const sub = rest[0];
        const subRest = rest.slice(1);
        const makeDeps = (flags: ParsedArgs['flags']) => {
          const rt = buildRuntime(flags);
          return {
            cache: rt.cache,
            withLmsClient: <T>(fn: (c: Parameters<Parameters<typeof withReadOnlyLmsClient<T>>[1]>[0]) => Promise<T>) =>
              withReadOnlyLmsClient(rt, fn),
            fresh: rt.fresh,
            cacheOnly: rt.cacheOnly,
          };
        };

        if (sub === 'categories') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['cl1', 'cl2', 'cl3', 'cl4']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'item-bank categories');
          const res = await readItemBankCategories(makeDeps(parsed.flags), {
            cl1: intFlag(parsed.flags, 'cl1'),
            cl2: intFlag(parsed.flags, 'cl2'),
            cl3: intFlag(parsed.flags, 'cl3'),
            cl4: intFlag(parsed.flags, 'cl4'),
          });
          return finish('item-bank categories', res.data, res.cache);
        }

        if (sub === 'types' || sub === 'totals') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['cl1', 'cl2', 'cl3', 'cl4']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, `item-bank ${sub}`);
          const res = await readItemBankTypes(makeDeps(parsed.flags), {
            cl1: intFlag(parsed.flags, 'cl1'),
            cl2: intFlag(parsed.flags, 'cl2'),
            cl3: intFlag(parsed.flags, 'cl3'),
            cl4: intFlag(parsed.flags, 'cl4'),
          });
          return finish('item-bank types', res.data, res.cache);
        }

        if (sub === 'list') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['cl1', 'cl2', 'cl3', 'cl4', 'pat-no', 'pattern', 'type', 'difficulty', 'page', 'limit', 'offset']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'item-bank list');
          const patNo =
            strFlag(parsed.flags, 'pat-no') ?? strFlag(parsed.flags, 'pattern') ?? strFlag(parsed.flags, 'type');
          const res = await readItemBankList(makeDeps(parsed.flags), {
            cl1: intFlag(parsed.flags, 'cl1'),
            cl2: intFlag(parsed.flags, 'cl2'),
            cl3: intFlag(parsed.flags, 'cl3'),
            cl4: intFlag(parsed.flags, 'cl4'),
            patNo,
            difficulty: strFlag(parsed.flags, 'difficulty'),
            page: intFlag(parsed.flags, 'page'),
            limit: intFlag(parsed.flags, 'limit'),
            offset: intFlag(parsed.flags, 'offset'),
          });
          return finish('item-bank list', res.data, res.cache);
        }

        if (sub === 'lectures') {
          const parsed = parseFlagsStrict(subRest, { booleans: new Set(), values: new Set() });
          format = resolveOutputFormat(parsed.flags);
          const res = await readItemBankLectures(makeDeps(parsed.flags), parsed.positionals);
          return finish('item-bank lectures', res.data, res.cache);
        }

        if (sub === 'usage') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['date', 'memo']),
          });
          format = resolveOutputFormat(parsed.flags);
          const res = await readItemBankUsage(makeDeps(parsed.flags), {
            lectureKeys: parsed.positionals,
            date: strFlag(parsed.flags, 'date') ?? '',
            memo: strFlag(parsed.flags, 'memo') ?? '',
          });
          return finish('item-bank usage', res.data, res.cache);
        }

        refuse(
          'invalid_input',
          'unknown_subcommand',
          ['item-bank'],
          'Use item-bank categories|types|totals|list|lectures|usage.',
        );
      }

      return refuse('invalid_input', 'unknown_command', [cmd], `Unknown command "${cmd}". Run "edu-ops --help".`);
    } finally {
      cacheHolder.instance?.close();
    }
  } catch (error) {
    const refusal = toRefusal(error);
    return {
      exitCode: refusal.exitCode,
      stdout: formatCliOutput(refusal, 'json'),
      stderr: '',
    };
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let result: CliOutput;
  if (shouldDelegateToWorker(argv, process.getuid?.() ?? null)) {
    try {
      result = delegateToIsolatedWorker(argv, process.env);
    } catch (error) {
      result = { exitCode: toRefusal(error).exitCode, stdout: formatCliOutput(toRefusal(error), 'json'), stderr: '' };
    }
  } else {
    result = await runCli(argv);
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
