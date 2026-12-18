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
import { runStudyReportBranch, runStudyReportPlan, runStudyReportSave } from './studyreport.ts';
import { runStudyReportView } from './studyreport-view.ts';
import {
  loadCismPlan,
  runCismPlan,
  runCismReconcile,
  runCismSave,
  type CismBackend,
  type CismCommandOptions,
} from './cism.ts';
import { AcademyReadCache, type OntIndexRunner } from './cache.ts';
import {
  runExamAssign,
  runExamCurate,
  runExamDraft,
  runExamPoolSave,
  runExamSave,
  type ExamCommandRuntime,
} from './exam.ts';
import { formatCliOutput } from './format.ts';
import { writeAllSync } from './stdout.ts';
import {
  PDF_FLAG_SPEC,
  PDF_MERGE_FLAG_SPEC,
  extractOrderedMergeSources,
  runPdfMerge,
  runPdfSubcommand,
  type PdfCliDeps,
} from './pdf.ts';
import {
  readItemBankCategories,
  readItemBankLectures,
  readItemBankList,
  readItemBankTypes,
  readItemBankUsage,
} from './item-bank.ts';
import { consumeVisionFromEnv, createVertexVisionExtractor, readItemText, validateItemTextInput, type VisionExtractor } from './item-text.ts';
import {
  parseStudentSelectorArg,
  readAlimtalkList,
  readAssessments,
  readAttendance,
  readBookReport,
  readPrintedReport,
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
import type { PaperLabelsResult } from './paper-labels.ts';
import { readPaperLabels } from './paper-labels-reader.ts';
import { classifyPaperHeader } from './paper-kind.ts';
import { computePaperSet } from './paper-set.ts';
import { isValidPaperSearchKind, searchCachedPapers } from './paper-search.ts';
import { DEFAULT_WORKER_STORE_DIR, WORKER_FILES_DIR, delegateToIsolatedWorker, shouldDelegateToWorker } from './delegate.ts';
import {
  DAILYRECORD_LEDGER_ROOT,
  LEGACY_WORKFLOW_STORE,
  loadDailyRecordDraft,
  runDailyRecordApply,
  runDailyRecordDraft,
  runDailyRecordReconcile,
  verifyDraftApproval,
  type DraftReaders,
  type JournalOpener,
} from './dailyrecord-g3.ts';
import { runDailyRecordCheck } from './dailyrecord-check.ts';
import {
  applyLessonLms,
  approvedClinics,
  defaultLessonOutDir,
  lessonApprovalsDir,
  lessonApplyAnswer,
  loadLessonPlan,
  renderLessonOutputs,
  runLessonPlan,
  writeNewFile,
  LESSON_STAGE_SCHEMA,
  type ClinicServiceOptions,
  type LessonStage,
} from './lesson.ts';
import {
  createPcIppTransport,
  resolvePrintConfig,
  runPrintApply,
  runPrintPlan,
  runPrintStatus,
  type IppTransport,
} from './print.ts';
import type { CommandRunner } from './raster-pdf.ts';
import type { ClinicPaperBackend } from './clinic-service.ts';
import {
  clinicApprovalsDir,
  loadClinicPlan,
  parseCustomPatListJson,
  runClinicPlan,
  runClinicReconcile,
  runClinicSave,
  type ClinicCommandOptions,
} from './clinic.ts';
import type { ClinicMode, ExpectedWireHashes } from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts';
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
  poolSaveRunner?: ExamCommandRuntime['poolSaveRunner'];
  examSaveLedgerFence?: MonthlyExamSaveLedgerFence;
  examAssignLedgerFence?: MonthlyExamAssignLedgerFence;
  expectedExamWireHashes?: ExpectedExamWireHashes;
  pdfDeps?: PdfCliDeps;
  /** Tests only: `item-bank text` card fetch and vision model. */
  itemCardFetch?: (url: string) => Promise<Uint8Array>;
  visionExtractor?: () => VisionExtractor;
  /** Tests only: the effective uid `pdf merge` decides its root path by (default process.getuid()). */
  euid?: number;
  /** Tests only: the uid 10000 worker launch `pdf merge` uses for `--paper-no` reads as root. */
  isolatedWorker?: typeof delegateToIsolatedWorker;
  /** Tests only: the gated clinic write port, its ledger and reprint/evidence directories of `lesson`. */
  lesson?: {
    ledgerPath?: string | null;
    reprintRoot?: string | null;
    evidenceRoot?: string | null;
    clinicBackend?: ClinicPaperBackend;
    /** Where root's `lesson apply` expects the worker's stage file (default the worker files directory). */
    stageDir?: string;
  };
  /** Tests only: the reads, the LMS journal port and the clinic ledgers of `dailyrecord draft|apply|reconcile`. */
  dailyrecord?: {
    readers?: Partial<DraftReaders>;
    journal?: JournalOpener;
    ledgerPath?: string | null;
    reprintRoot?: string | null;
    /** The G3 approval and attempt ledger root (default DAILYRECORD_LEDGER_ROOT). */
    ledgerRoot?: string;
    /** The legacy MCP workflow store read for open dispatches (default LEGACY_WORKFLOW_STORE; null: not read). */
    legacyStore?: string | null;
  };
  /** Tests only: CISM write store and backend overrides for `cism plan|save|reconcile`. */
  cism?: {
    storeRoot?: string;
    backend?: CismBackend;
  };
  /** Tests only: standalone `clinic plan|save|reconcile` overrides. */
  clinic?: {
    ledgerPath?: string | null;
    reprintRoot?: string | null;
    evidenceRoot?: string | null;
    approvalsDir?: string;
    backend?: ClinicPaperBackend;
    expectedWireHashes?: ExpectedWireHashes;
  };
  /** Tests only: the IPP transport, clock, sleep, poppler runner and config files of `print`. */
  print?: {
    transport?: IppTransport;
    sleep?: (ms: number) => Promise<void>;
    run?: CommandRunner;
    skipPrinterState?: boolean;
    envFilePath?: string | null;
    usePdfEnvFile?: boolean;
    busyBackoffMs?: number[];
    pollIntervalMs?: number;
    pollTimeoutMs?: number;
  };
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

const GLOBAL_FLAGS_SHORT = `Global Flags:
  --json                 Structured JSON output (default)
  --format json|table    Output format (json or compact Markdown table)
  --fresh                Bypass cache and read live from LMS
  --cache-only           Forbid LMS HTTP calls; answer from local academy_read@3 cache only
  --store-dir <dir>      Override academy_read@3 store directory (default: /var/lib/academy-read)
  --session-cache <path> Override owner session cache file path
  --no-session-cache     Do not read/write owner session cache
  -h, --help             Show help`;

const COMMAND_HELP: Readonly<Record<string, string>> = {
  doctor: `Usage: edu-ops doctor | status [global flags]

Inspect the canonical LMS account lock, owner session cache, academy_read@3 SQLite store, release provenance, and sql_cache_tier_health watermarks. Runs strictly locally (0 LMS calls).`,
  status: `Usage: edu-ops status | doctor [global flags]

Alias for "edu-ops doctor". Inspects lock, session cache, academy_read@3 store, and watermark health (0 LMS calls).`,
  sync: `Usage: edu-ops sync [--tier 0|1|2|all] [flags]

Incremental watermark sync into academy_read@3 SQLite + atomic 0600 spool.

Flags:
  --tier <0|1|2|all>     Comma-list of tiers or "all" (default: all)
  --student <key>        Limit sync to one student key
  --since <YYYY-MM-DD>   Start date for incremental sync
  --date <YYYY-MM-DD>    Target date
  --items                Also hydrate item-level attempt O/X and item labels into object_attempt_item
  --school-level <lvl>   Catalog school level (elementary|middle|high)
  --cl1..--cl3 <int>     Item-bank curriculum levels
  --pat-no <n>           Item-bank pattern number`,
  student: `Usage: edu-ops student [list|show] [<student>] [flags]

Roster list (no student) or single student courses, workbooks, and class status (0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --teacher <teacherKey> Colleague/transfer read scope
  --course-key <key>     Filter/inspect a specific course
  --branch-wide          Search across the whole branch
  --reserved             Include reserved students
  --units                Include course units`,
  brief: `Usage: edu-ops brief <student> [flags]

Composite student lesson brief (<10ms local cache fast path; 0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --date <YYYY-MM-DD>    Lesson date (default: today)
  --days <int>           Assessment lookback days
  --book <label>         Include book report summary for matching book label
  --teacher <teacherKey> Colleague/transfer read scope`,
  'textbook-results': `Usage: edu-ops textbook-results <student> [flags]
Alias: edu-ops textbook results <student> [flags]

Textbook wrong-note and per-section O/X results with item labels (0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --book <label>         Textbook label
  --book-no <n>          Explicit numeric book_no
  --course-key <key>     Explicit numeric course_key
  --unit <code>          Unit filter (e.g. 4, 4-5)
  --section-kind <kind>  Section kind filter
  --items                Also fetch missing Tier 0 paper metadata (patNo, per-item maxScore/score)
  --out <file>           Write the whole answer to a new 0600 file (as root under /var/lib/academy-read/edu-ops/files/);
                         stdout then carries a short receipt (out, bytes, sections)
  --teacher <teacherKey> Colleague/transfer read scope`,
  textbook: `Usage: edu-ops textbook results <student> [flags]

Subcommands:
  results <student>      Textbook wrong-note and O/X section results (alias for textbook-results)

Flags:
  --book <label> | --book-no <n> | --course-key <key> | --unit <code> | --section-kind <k> | --items | --out <file> | --teacher <k>`,
  assessments: `Usage: edu-ops assessments [<student>] [flags]

Assessment history (DA/FA/NA/DailyTest/NewDiag) and item-level O/X attempt results (0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --since / --start-date <YYYY-MM-DD>
  --end-date <YYYY-MM-DD>
  --type <all|da|fa|na|dailytest|new_diag>
  --testing-no <n>       Filter to one testing_no and hydrate canonical attemptDetail (items, O/X, labels)
  --paper-no <n>         Filter by paper_no (also used with --testing-no without <student>)
  --unit <code>          Filter by unit code
  --items                Batch-hydrate item-level O/X and item labels (lectureKey, patNo, score) for all rows
  --out <file>           Write the whole answer to a new 0600 file (as root under /var/lib/academy-read/edu-ops/files/);
                         stdout then carries a short receipt (out, bytes, totalCount, itemDetail)
  --teacher <teacherKey> Colleague/transfer read scope
  --answers              Include per-item answer sheet

A plain read (no --testing-no, no --items) that leaves rows without items answers data.itemDetail
(status not_read, testingNos, nextAction): their correct_count/wrong_ordinals are null because the items
were not read, not because the LMS lacks them.`,
  paper: `Usage: edu-ops paper [show] [<paperNo|code>] [flags]
       edu-ops paper set <paperNo|code>                       The server set around a paper (same title and sub_title, +-8) and its kind
       edu-ops paper search [--unit <u>] [--query <q>] [--kind <k>] [--grade <g>] [--limit <n>]
                                                              Tier-0 offline search across locally cached papers (0 LMS calls)
       edu-ops paper labels --paper-no <n> [--book <name>]   Labels of a book-linked paper (title, sub_title, per-item 소단원 badge),
                                                              cached per paper; section papers of the unit come from the cache

Paper exam rows, score weights, and optional item-level attempt detail (0 writes).

Flags:
  --paper-no <n>         Numeric paper number
  --paper-code <code>    Printed paper code, # optional (#8E9SB or 8E9SB); a positional of digits only is a paperNo
  --print-case <case>    teacher_paper|student_paper|answer_paper (or 1|2|3)
  --testing-no <n>       Include item-level attemptDetail ({items, correctCount, wrongOrdinals, wrongLectureKeys})
  --student <key|name>   Student selector when querying --testing-no (resolves via pri_no)
  --student-key <key>    Explicit numeric student key for --testing-no
  --student-name <name>  Explicit student name for --testing-no`,
  items: `Usage: edu-ops items [info] <labels...> [global flags]
Alias: edu-ops item info <labels...>

Official answers, unit/pattern metadata, and direct storage.studyq.net preview URLs (0 writes).`,
  item: `Usage: edu-ops item info <labels...> [global flags]

Subcommands:
  info <labels...>       Item metadata & storage.studyq.net preview URLs (alias for items)`,
  catalog: `Usage: edu-ops catalog [flags]

Tier 0 textbook PDF catalog and TOC lookup (0 writes).

Flags:
  --book <name>          Textbook name
  --unit <code>          Unit code
  --query <text>         Search query
  --school-level <lvl>   elementary|middle|high
  --kind <kind>          sample|answer|repair|daily|other|all`,
  prestudy: `Usage: edu-ops prestudy [<student>] [flags]

Tier 2 (10m TTL) pre-study videos and AI reports (0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --status <all|waiting|completed>
  --prestudy-key <k>     Specific pre-study record key
  --analysis-key <k>     Specific AI analysis key
  --teacher <teacherKey> Colleague/transfer read scope`,
  dailyrecord: `Usage: edu-ops dailyrecord get|draft|check|apply|reconcile [flags]

Subcommands (gate G3, specs/edu-ops/dailyrecord-g3.md):
  get <student>          Read DailyRecord (Tier 1 past / Tier 2 today; 0 writes)
  draft <student>        0 writes: fresh for-write read, 직전 수업일 + LMS pairing, lines from server facts with canonical
                         labels, teacher words from --teacher-notes verbatim, code suggestions, validators, diff, planSha256
  check --file <f>       The validators on any text (plain text of one field, fields JSON or a draft); exit 2 with rule codes
  apply --plan <f> --approve <sha>
                         Single-use approval, drift refusal, legacy native save per field, readback; prints memory + G4
  reconcile --plan <f>   Read-only: classify an uncertain save (persisted / not_persisted / conflict); never writes

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --date <YYYY-MM-DD>    Single date (default: today)
  --dates <d1,d2,...>    Comma-separated dates
  --for-write            Bypass cache and read live authoritative state
  --teacher <teacherKey> Colleague/transfer read scope`,
  'dailyrecord draft': `Usage: edu-ops dailyrecord draft <student> [--date d] [--teacher-notes <file>] [--out <file>]

Gate G3 draft (0 writes). Notes file sections (teacher words, kept verbatim):
  [progress] [homework] [lessonMemo]   lines added after the composed lines, byte for byte
  [<field>:replace] [<field>:only]     the teacher's word to replace stored text / the teacher's lines only
  [codes]  attendance = Y              a code the teacher asks for; "suggested" takes the draft's suggestion
  [given]  homework | progress | omit  where the day's clinic and DT/ZT papers are written (default homework)
Refusal codes: teacher_notes_invalid, teacher_notes_unreadable, student_not_found, student_name_unavailable.`,
  'dailyrecord check': `Usage: edu-ops dailyrecord check --file <f> [--field progress|homework|lessonMemo] [--notes <f>] [--original <f>]

Runs the writing-rules validators (content/skills/academy-dailyrecord-authoring/references/writing-rules.md, "Validators").
Exit 0 when no error; exit 2 (dailyrecord_rules_failed) with the rule codes in "checked". No LMS request.`,
  'dailyrecord apply': `Usage: edu-ops dailyrecord apply --plan <draft file> --approve <planSha256>

Refusal codes: user_approval_required, approval_plan_mismatch, approval_expired (15 minutes), dailyrecord_rules_failed,
dailyrecord_no_change, approval_already_used, dailyrecord_attempt_unsettled, dailyrecord_drift. An uncertain save answers status unverified (exit 3):
run dailyrecord reconcile, never apply again.`,
  'dailyrecord reconcile': `Usage: edu-ops dailyrecord reconcile --plan <draft file>

Read-only: classifies each planned field by a fresh read (persisted, not_persisted, conflict, unsettled). 0 LMS writes.
An unsettled field (record changed, or the old value after an uncertain transport) stays open; on the teacher's explicit word:
  edu-ops dailyrecord reconcile --plan <f> --resolve <field> --teacher-confirmed persisted|not_persisted --approve <resolutionSha256>`,
  'dailyrecord get': `Usage: edu-ops dailyrecord get <student> [flags]

Read DailyRecord for one student (0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --date <YYYY-MM-DD>    Single date (default: today)
  --dates <d1,d2,...>    Comma-separated dates
  --for-write            Bypass cache and fetch live authoritative record + reportSeq
  --teacher <teacherKey> Colleague/transfer read scope
  --out <file>           Write the whole answer to a new 0600 file; stdout carries a short receipt`,
  cism: `Usage: edu-ops cism <get|plan|save|reconcile> [flags]

Subcommands:
  get                    Read Tier 1 weekly/monthly CISM report (0 writes)
  plan                   Live CISM read + change validation -> emits planSha256 (0 writes)
  save                   Single-gate CISM write (--plan <f> --approve <sha256>; 0 auto-retries, readback)
  reconcile              Read-only dispatch reconciliation against live CISM (--plan <f> | --date <d>)`,
  'cism get': `Usage: edu-ops cism get [flags]

Read Tier 1 weekly/monthly CISM report (0 writes).

Flags:
  --date <YYYY-MM-DD>    Date inside target week
  --month <YYYY-MM>      Target month
  --teacher <teacherKey> Colleague/transfer read scope`,
  'cism plan': `Usage: edu-ops cism plan --date <YYYY-MM-DD> --input <changes.json> [--out <plan.json>]

Read live CISM report (0 writes), validate changes & existing-value preservation, check legacy and v4 dispatches, and emit planSha256 (valid 15 minutes).

Flags:
  --date <YYYY-MM-DD>    Date inside target week (required)
  --input <file>         JSON file {instruction, requestRef?, changes: [{fieldRef|fieldName, after, before?, edit?, evidenceRefs}]}
  --out <file>           Write plan to a new 0600 file`,
  'cism save': `Usage: edu-ops cism save --plan <plan.json> --approve <planSha256>

Persist approved CISM weekly changes (fresh write session, durable pre-POST dispatch, 1 POST/field, 0 auto-retries, live readback).

Flags:
  --plan <file>          CISM plan file produced by "edu-ops cism plan"
  --approve <sha256>     64-hex planSha256 approved by the teacher`,
  'cism reconcile': `Usage: edu-ops cism reconcile (--plan <plan.json> | --date <YYYY-MM-DD>) [--abandon <dispatchFile> --approve <abandonSha256>]

Read-only reconciliation of legacy and v4 CISM dispatches against live CISM state (0 LMS writes).
An uncertain dispatch lists its abandonSha256; after the teacher checked the LMS page and approved it,
--abandon closes that one dispatch with a local receipt so the field can be planned again (0 LMS writes).

Flags:
  --plan <file>          CISM plan file to reconcile
  --date <YYYY-MM-DD>    Target week date to reconcile
  --abandon <file>       dispatchFile of one uncertain dispatch to close (needs --approve)
  --approve <sha256>     its abandonSha256 as printed by this command`,
  attendance: `Usage: edu-ops attendance [flags]

Tier 2 (10m TTL) monthly/window attendance log (0 writes).

Flags:
  --date <YYYY-MM-DD>    Single date
  --month <YYYY-MM>      Month selector
  --start-date <d>       Window start date
  --end-date <d>         Window end date
  --group-key <key>      Filter by class/group key`,
  studyreport: `Usage: edu-ops studyreport <plan|save|view|branch> [flags]

Single-gate StudyReport creation (SetDailyReportData, report_seq 0 -> positive report_seq), read-only diagnostic view, and branch cache seed/inspect. Sends NOTHING to parents.

Subcommands:
  plan                   Forced live DailyRecord read + #dailyForm preview -> emits planSha256 (0 writes)
  save                   Single-gate SetDailyReportData save (--plan <f> --approve <sha256>; 0 auto-retries, readback)
  view                   Strictly read-only diagnostic (0 writes, 0 cache/ledger writes): DayRecord row + scripts OR guarded /servlet/controller.cct. GET
  branch                 Inspect or seed the per-collegeKey 0600 clg_name_out cache (0 LMS writes)

Run "edu-ops studyreport <subcommand> --help" for subcommand flags.`,
  'studyreport branch': `Usage:
  edu-ops studyreport branch
  edu-ops studyreport branch --clg-from-html <file>
  edu-ops studyreport branch --clg-from-date <YYYY-MM-DD> --student <name|key>

Inspect or explicitly seed the per-collegeKey 0600 branch cache (<storeDir>/studyreport-branch.json) without needing a target-date StudyReport plan (0 LMS writes).
Inspect and --clg-from-html make 0 LMS HTTP calls; --clg-from-date performs one guarded read-only DailyReport GET for an existing report_seq > 0 (never opens report_seq 0).

Flags:
  --clg-from-html <file>    Saved #dailyForm HTML of an existing StudyReport (report_seq > 0, from studyreport view)
  --clg-from-date <date>    Date with an existing created StudyReport (report_seq > 0)
  --student <name|key>      Student selector for --clg-from-date (required with --clg-from-date)

Refusal codes: studyreport_branch_invalid, studyreport_branch_unverified, studyreport_branch_cache_unsafe, study_report_not_created, prior_teacher_scope_forbidden.`,
  'studyreport view': `Usage:
  edu-ops studyreport view --date <YYYY-MM-DD> --student <name|key> --out <file>
  edu-ops studyreport view --report-seq <n> --get <path-and-query> --out <file>

Strictly read-only diagnostic (0 writes, 0 auto-retries, 0 cache/ledger writes).
Mode 1 (--date, --student, --out): live DailyRecord row keys, 6 fields, and allowlisted inline <script> function sources written to a new 0600 file; stdout prints a short receipt only.
Mode 2 (--report-seq, --get, --out): single guarded read-only GET under /servlet/controller.cct. (refuses full URLs, external hosts, non-GET, mutating reqCmd/p_process, and any route the read guard classifies as non-read); raw body written to a new 0600 file; stdout prints HTTP receipt and form structure only (never values).

Flags:
  --date <YYYY-MM-DD>    Lesson date (Mode 1)
  --student <name|key>   Student key or name (Mode 1)
  --report-seq <n>       Positive numeric report_seq (Mode 2)
  --get <path-and-query> Server-relative /servlet/controller.cct.* path+query (Mode 2)
  --out <file>           New 0600 output file; refuses existing file (as root under /var/lib/academy-read/edu-ops/files/)

Refusal codes: studyreport_view_invalid, studyreport_view_path_invalid, studyreport_view_path_forbidden, write_forbidden, output_exists, no_record_on_date, report_target_ambiguous.`,
  'studyreport plan': `Usage: edu-ops studyreport plan --date <YYYY-MM-DD> --student <name|key> --total-eval <A+|A|B|C|1|2|3|4> [flags]

Forced live DailyRecord read + 14-field #dailyForm prefill & validation -> emits planSha256 bound to form, row snapshot, and 15m expiresAt (0 writes).
Prefills verbatim text fields (progress_class, today_homework, word_delivere) and observed code renderings (homework_rate: 4 -> A; daily_test: 0 -> 미실시) from the row; refuses ungrounded codes/fields rather than guessing.
Sends NOTHING to parents.

Flags:
  --date <YYYY-MM-DD>       Lesson date (required)
  --student <name|key>      Student key or name (required)
  --total-eval <choice>     Teacher's explicit overall evaluation every time: A+|A|B|C or 1|2|3|4 (1=A+, 2=A, 3=B, 4=C; 0/-선택- refused; may also be supplied in --report-input)
  --report-input <file>     Optional JSON file for ungrounded assessment codes, clg_name_out, total_eval, or explicit teacher overrides
  --clg-from-html <file>    Saved #dailyForm HTML of an existing StudyReport (report_seq > 0, from studyreport view) to extract & cache clg_name_out on plan success (0 extra LMS calls)
  --clg-from-date <date>    Date with an existing created StudyReport (report_seq > 0) to read clg_name_out once via guarded DailyReport GET and cache on plan success (never opens report_seq 0)
  --clg-from-student <s|k>  Optional student selector for --clg-from-date (default: --student)
  --out <file>              Save plan JSON (mode 0600)

Prints all 14 fields, branchSource provenance (value, sourceKind, sourceReportSeq, observedAt), fieldSources (byField, grounded, teacherSupplied), and non-blocking DailyRecord writingRules/warnings.
Refusal codes: no_record_on_date, study_report_already_created, dailyrecord_not_saved, report_control_missing, report_target_drift, report_field_needs_teacher, daily_report_form_invalid, studyreport_branch_unverified.`,
  'studyreport save': `Usage: edu-ops studyreport save --plan <file> --approve <planSha256>

Single-gate SetDailyReportData save (report_seq 0 -> positive report_seq; 0 auto-retries, DailyReportView + live DailyRecord readback).
Sends NOTHING to parents; prints "edu-ops alimtalk plan" on success as a separate approval gate.

Flags:
  --plan <file>          Saved plan JSON from "studyreport plan --out" (required)
  --approve <sha256>     64-hex planSha256 approved by teacher (required)

Refusal codes: user_approval_required, approval_plan_mismatch, approval_expired, study_report_already_created, report_target_drift.`,
  alimtalk: `Usage: edu-ops alimtalk <list|plan|send|cancel> [flags]

Subcommands:
  list [<student>]       Read-only Alimtalk dispatch history (0 writes)
  plan                   Dry-run plan + dedup check -> emits planSha256 (0 writes)
  send                   Single-gate send (--plan <f> --approve <sha256>; 0 auto-retries)
  cancel                 Cancel scheduled (reserved) Alimtalk (--dry-run | --approve <sha256>)

Run "edu-ops alimtalk <subcommand> --help" for subcommand flags.`,
  'alimtalk list': `Usage: edu-ops alimtalk list [<student>] [flags]

Tier 1 read-only Alimtalk dispatch history (keys & status only; 0 writes).

Flags:
  --student-key <key>    Explicit numeric student key
  --student-name <name>  Explicit student name
  --since / --start-date <YYYY-MM-DD>
  --end-date <YYYY-MM-DD>`,
  'alimtalk plan': `Usage: edu-ops alimtalk plan --date <YYYY-MM-DD> (--student <name|key> | --target <report_seq>) [flags]

Dry-run plan + live dedup check -> emits deterministic planSha256 (0 writes).

Flags:
  --date <YYYY-MM-DD>    Report date (required)
  --student <name|key>   Resolve report_seq from DailyRecord (exclusive with --target/--targets)
  --target <report_seq>  Target report_seq (repeatable)
  --targets <s1,s2>      Comma-separated target report_seqs (repeatable)
  --all-seq / --all-seqs Optional full report_seq list for send page
  --reserve "YYYY-MM-DD HH:mm"  Schedule reserved send instead of immediate send
  --allow-resend         Allow resending already-sent target (bound into planSha256)
  --report-input <file>  Optional SetDailyReportData JSON to pre-validate
  --out <file>           Save plan JSON (mode 0600)

Refusal codes: alimtalk_already_sent, alimtalk_target_not_found, study_report_not_created.`,
  'alimtalk send': `Usage: edu-ops alimtalk send --plan <file> --approve <planSha256> [flags]

Single-gate StudyReport save (optional) + Alimtalk dispatch (0 auto-retries, mandatory readback).
Live send requires --plan <file> so the approved planSha256 (including bound 15m expiresAt) is verified offline with 0 HTTP calls.

Flags:
  --plan <file>          Saved plan JSON from "alimtalk plan --out" (required for live send)
  --approve <sha256>     64-hex planSha256 approved by teacher (required unless --dry-run)
  --dry-run              Preview/verify plan without writing (0 writes)
  --date <YYYY-MM-DD>    Report date (--dry-run preview without --plan)
  --target / --targets   Target report_seq(s) (--dry-run preview without --plan)
  --all-seq / --all-seqs Full report_seq list (--dry-run preview without --plan)
  --reserve "YYYY-MM-DD HH:mm"  Scheduled send datetime (--dry-run preview)
  --allow-resend         Allow resending already-sent target (--dry-run preview)
  --report-input <file>  Optional SetDailyReportData JSON (saved + verified before send)
  --out <file>           Save dry-run plan JSON

Refusal codes: user_approval_required, approval_plan_mismatch, approval_expired, alimtalk_plan_invalid, alimtalk_already_sent.`,
  'alimtalk cancel': `Usage: edu-ops alimtalk cancel --alim-key <key> (--dry-run | --approve <planSha256>) [flags]

Cancel a scheduled (reserved) Alimtalk dispatch (0 auto-retries, mandatory readback).

Flags:
  --alim-key <key>       Numeric alim_key (or positional arg)
  --dry-run              Compute deterministic planSha256 (0 HTTP calls)
  --approve <sha256>     64-hex planSha256 approved by teacher
  --date <YYYY-MM-DD>    Optional report date for page cross-check
  --target / --targets   Optional report_seq(s)
  --all-seq / --all-seqs Optional full report_seq list

Refusal codes: alimtalk_not_cancellable, user_approval_required, approval_plan_mismatch.`,
  exam: `Usage: edu-ops exam <draft|curate|save|assign> [flags]

Interactive monthly exam workflow (fa testgubun: 1161=현행 월말평가, 1260=선행 월말평가; decoupled Save/Assign).

Subcommands:
  draft                  Create local JSON blueprint (max 60 items, 0 writes)
  curate                 Apply add/remove/swap/reorder/set_points to blueprint (0 writes)
  save                   Decoupled Steps A+B ONLY -> paperNo (0 TestHangServlet calls)
  pool-save              Save 24-item exam to reusable test pool (TestPoolServlet / etest) -> poolNo
  assign                 Decoupled Step C ONLY -> student-only iden=1 (0 TestPageRegServlet calls)

Run "edu-ops exam <subcommand> --help" for subcommand flags.`,
  'exam draft': `Usage: edu-ops exam draft --test-name <name> --test-gubun <id> --candidates <file> [flags]

Create local monthly_exam_blueprint_v4 JSON with preview URLs & balance report (0 writes).

Flags:
  --test-name <name>     Exam title (required)
  --test-gubun <id>      Pinned fa testgubun (1161, 1260, 1180, 1261, 1162, 1163, 1550, 1190, 2030)
  --candidates <file>    Candidates JSON file (required)
  --wrong-history <file> Optional wrong-history JSON array
  --target-count <int>   Target item count
  --max-items <int>      Item cap (default: 60)
  --no-boost-wrong       Disable wrong-history prioritization
  --preserve-order       Keep candidate input order instead of OMR grouping
  --private-chk <1>      Must be 1 (private scope; 0 -> public_scope_forbidden)
  --out <file>           Write blueprint JSON (mode 0600)`,
  'exam curate': `Usage: edu-ops exam curate --draft <file> [flags]

Deterministic blueprint curation (0 writes).

Flags:
  --draft / --blueprint <file>  Input blueprint JSON (required)
  --ops <file>           JSON file of curation ops
  --op-json <json>       Inline JSON curation op (repeatable)
  --remove <itemKey>     Remove item by key (repeatable)
  --set-points <k>=<pt>  Set points for item key (repeatable)
  --reorder-omr          Sort items in obj -> sbj -> des OMR order
  --out <file>           Output blueprint path
  --in-place             Overwrite --draft in place`,
  'exam save': `Usage: edu-ops exam save --draft <file> (--dry-run | --approve <planSha256>) [flags]

Decoupled Steps A+B ONLY (Auto -> SaveMunhang -> CheckMunhang -> Save; 0 TestHangServlet calls).

Flags:
  --draft / --blueprint <file>  Blueprint JSON (required)
  --dry-run              Emit deterministic planSha256 with 0 HTTP calls
  --plan-out <file>      Save dry-run plan JSON
  --plan <file>          Saved plan JSON to execute
  --approve <sha256>     64-hex planSha256 approved by teacher
  --allow-non-100-points Allow total points != 100`,
  'exam pool-save': `Usage: edu-ops exam pool-save --draft <file> --title2 <subtitle> (--dry-run | --approve <planSha256>) [flags]

Save a 24-item exam to the reusable test pool (TestPoolServlet / etest; SaveTestPool + membership/Main readback).

Flags:
  --draft / --blueprint <file>  Blueprint JSON with 24 sbj/des items and outerLectureKey (required)
  --title1 <text>               Pool title 1 (defaults to blueprint testName)
  --title2 <text>               Pool title 2 / subtitle (required)
  --keyword-title <text>        Optional keyword_title (default: empty string)
  --dry-run                     Emit deterministic planSha256 with 0 HTTP calls
  --plan-out <file>             Save dry-run plan JSON
  --plan <file>                 Saved plan JSON to execute
  --dispatch-out <file>         Durable dispatch journal path written before POST
  --approve <sha256>            64-hex planSha256 approved by teacher`,
  'exam assign': `Usage: edu-ops exam assign --paper-no <n> (--targets <file> | --target-json <json>) --start <dt> --end <dt> --minutes <n> (--dry-run | --approve <sha256>)

Decoupled Step C ONLY (TestHangServlet Main -> Validate -> Save -> Validate readback; student-only iden=1).

Flags:
  --paper-no / --test-no <n>     Numeric paper number
  --draft / --blueprint <file>   Optional blueprint for testName & munhangCount defaults
  --test-name <name>             Exam title
  --munhang-count <int>          Item count
  --targets <file>               Student targets JSON file
  --target-json <json>           Inline student target JSON (repeatable)
  --start <YYYY-MM-DDTHH:MM>     Assignment start datetime
  --end <YYYY-MM-DDTHH:MM>       Assignment end datetime
  --minutes / --testing-minutes <int>  Duration in minutes (1..300)
  --plan <file>                  Saved assign plan JSON
  --plan-out <file>              Save dry-run plan JSON
  --dry-run                      Emit deterministic planSha256 with 0 HTTP calls
  --approve <sha256>             64-hex planSha256 approved by teacher

Refusal codes: class_target_deferred, public_scope_forbidden, assign_duplicate.`,
  pdf: `Usage: edu-ops pdf <status|report|paper|merge|vm-start|vm-stop> [flags]

2-Tier exact vendor .exe PDF router (local PC primary -> GCP Seoul Windows VM fallback; 0 LMS flock).

Subcommands:
  status [--check-gcp]           Probe local PC and optional GCP VM readiness
  report --report-type <t> --input <json> --output <pdf> [--target auto|pc|gcp]
  paper --input <json> --output <pdf> --school-key <k> --teacher-key <k> [print options]
  merge --clinic <id> ... [--paper-no <n> ...] [--dispose line|d2|d4|d6] [--variant student|answer|both] --output <pdf>
  vm-start | vm-stop             Start or stop Tier 2 GCP Seoul Windows VM

Run "edu-ops pdf <subcommand> --help" for subcommand flags.`,
  'pdf status': `Usage: edu-ops pdf status [--check-gcp] [endpoint flags]

Probe Tier 1 local Windows PC (3s SSH) and optionally Tier 2 GCP Seoul VM (--check-gcp).`,
  'pdf report': `Usage: edu-ops pdf report --report-type <t> --input <json> --output <pdf> [flags]

Render an official StudyQReport.exe PDF (Haru PDF verified, atomic write).

Flags:
  --report-type <type>   course_book|cism|diag|new_diag|formative|ganga|na_score|smart_book
  --input <json>         Input JSON file with keys & blockData
  --output / --output-path <pdf>  Destination PDF path (never overwritten)
  --target / --backend <auto|pc|gcp>  Tier selector (default: auto)
  --no-fallback-on-busy  Refuse pc_busy instead of falling back to GCP`,
  'pdf paper': `Usage: edu-ops pdf paper --input <json> --output <pdf> --school-key <k> --teacher-key <k> [flags]

Render a StudyQPdfManager.exe + ETestMaker.exe PDF (Haru PDF verified, atomic write).
Supports multi-PDF outputs (e.g. create_answer=1 yielding similar + answer -> <out>.pdf, <out>-2.pdf).

Flags:
  --input <json>                     Print item JSON file
  --output / --output-path <pdf>     Destination PDF path (never overwritten)
  --school-key <key>                 Numeric school key (sk)
  --teacher-key <key>                Numeric teacher key (uk)
  --from-exam-list                   Require add_incorrect_comment (getTestExamList shape)
  --dispose / --exam-dispose-type <line|d2|d4|d6>  Native layout (2/4/6 per page or continuous line)
  --spacer / --exam-spacer <0..20>   Item vertical spacing in line/explain mode (unit = 5mm)
  --add-answer <0|1>                 Include answers inline
  --add-explain <0|1>                Include explanations inline
  --add-pat <0|1>                    Show pattern name (| pat_name |)
  --add-code <0|1>                   Show item code + QR
  --add-difficulty <0|1>             Show difficulty badge
  --add-part <0|1>                   Show dedicated exam_part badge
  --create-answer <0|1>              Request native answer sheet PDF alongside paper
  --target / --backend <auto|pc|gcp> Tier selector (default: auto)
  --no-fallback-on-busy              Refuse pc_busy instead of falling back to GCP`,
  'pdf merge': `Usage: edu-ops pdf merge (--clinic <id> | --scope <testingNo> | --paper-no <n> | --input <file> | --source <spec>)... [flags]

Merge saved clinic papers (read-only reprint cache) and/or existing papers into ONE printable paper in exact order given.
Automatically derives and stamps per-item section labels across ALL books (Gauss, Davinci, Gauss Plus workbook, DT/ZT, 단원평가, 학력인증평가)
using ETestMaker.exe's dedicated exam_part + add_part badge (with automatic pat_name prefix fallback on sel_type=des items).

Sources (repeatable, order preserved):
  --clinic <attemptId[,...]>         Saved clinic paper from owner-private reprint cache (read-only)
  --scope <testingNo[,...]>          Newest saved clinic for clinic:<testingNo> (use --student-key if ambiguous)
  --paper-no <paperNo[,...]>         Existing LMS paper (Tier 0 cache or read-only getTestExamList)
  --input <jsonPath>                 Local reprint/print-item/paper JSON file
  --source <clinic:id|scope:n|paper:n|file:path>  Explicitly typed ordered source
  --preview-testing <testingNo>      Preview expected multiply x1 similar count from cached attempt (1 per distinct wrong pat_no)
  --multiply <1..20>                 Multiply factor for --preview-testing (default: 1)

Layout & Output Flags:
  --variant <student|answer|both>    Which PDF version(s) to build/render (default: student; auto both with --answer-output)
  --dispose / --exam-dispose-type <line|d2|d4|d6>  Student layout (default: d4)
  --answer-dispose <line|d2|d4|d6>   Answer/explanation layout (default: line)
  --spacer / --exam-spacer <0..20>   Spacing in line/explain mode (default: 5; unit = 5mm)
  --answer-spacer <0..20>            Spacing override for answer/explanation version
  --add-answer <0|1>                 Student version add_answer (default: 0)
  --add-explain <0|1>                Student version add_explain (default: 0)
  --add-pat <0|1>                    Show pattern name (default: 1)
  --add-code <0|1>                   Show item code + QR (default: 1)
  --add-difficulty <0|1>             Show difficulty badge (default: 1)
  --add-part <0|1>                   Show dedicated exam_part badge (default: 1)
  --section-stamp <auto|exam_part|pat_name|both|none>  Per-item section badge strategy (default: auto)
  --book-labels                      Label ONE book-linked LMS paper (--paper-no) from the pinned book structure: title = book (grade,
                                     term, volume) + kind; sub_title = 대단원 (+ 중단원); per-item badge = the item's 소단원 (unit total, by
                                     pat_no in the unit's section papers; no badge when not exactly one). Each fact once; replaces the derived label.
  --no-render-cache                  Always render on the PC: skip the rendered-PDF reuse (student papers of LMS papers are stored once by
                                     their print item; clinics and student-named papers never are). EDU_OPS_PDF_RENDER_EPOCH bumps it.
  --book <name>                      With --book-labels: the structure book (e.g. "가우스 중1-1-1") when the paper fits several
  --title <text>                     Override examset_title
  --sub-title <text>                 Override sub_title
  --answer-title <text>              Override answer/explanation examset_title
  --output / --output-path <pdf>     Student PDF path (or answer PDF when --variant answer)
  --answer-output <pdf>              Answer/explanation PDF path (default for --variant both: <out>-answer.pdf)
  --out-json <file>                  Write merged print-item JSON (0600, no overwrite)
  --dry-run / --preview              Return count preview & merged JSON without rendering on PC
  --reprint-dir <dir>                Override clinic reprint cache directory (read-only)
  --target / --backend <auto|pc|gcp> Tier selector (default: auto)
  --no-fallback-on-busy              Refuse pc_busy instead of falling back to GCP`,
  'pdf vm-start': `Usage: edu-ops pdf vm-start [--gcp-project <p> --gcp-zone <z> --gcp-instance <i>]

Explicitly start Tier 2 GCP Seoul Windows VM and wait for Tailscale SSH readiness.`,
  'pdf vm-stop': `Usage: edu-ops pdf vm-stop [--gcp-project <p> --gcp-zone <z> --gcp-instance <i>]

Explicitly stop Tier 2 GCP Seoul Windows VM.`,
  report: `Usage: edu-ops report <book|official> [flags]

Subcommands:
  book <studentKey> --course-key <k> --book-no <n> [--student-name <name>] [--out <file>]
  formative <studentKey> --testing-no <n> [--class-no 0] [--student-name <name>] [--out <file>]
  official --view <viewName> [--param key=value ...]`,
  'report formative': `Usage: edu-ops report formative <studentKey> --testing-no <n> [--class-no 0] [--student-name <name>] [--out <file>]

The report of one attempt as the LMS prints it (0 writes): the report type the LMS report request names (16 ganga, 17 formative,
18 na_score, 20 diag) and the ReportViewServlet view of that type.
  --out <file>           Also write the PDF input (reportType, keys, blockData; new file, mode 0600) for
                         "edu-ops pdf report --input <file> --output <pdf>".`,
  'report book': `Usage: edu-ops report book <studentKey> --course-key <k> --book-no <n> [--student-name <name>] [--out <file>]

Direct JSON course book report (block1..12; 0 writes). The report is verified against the student's
roster name; without --student-name the name is read from the branch roster by key.
  --out <file>           Also write the PDF input (reportType course_book, keys {}, blockData = the
                         report as the server sent it) for "edu-ops pdf report --input <file> --output <pdf>".
                         As root, use a new path under /var/lib/academy-read/edu-ops/files/.`,
  'report official': `Usage: edu-ops report official --view <viewName> [--param key=value ...]

Direct JSON ReportViewServlet read (0 writes). --param is repeatable.`,
  lesson: `Usage: edu-ops lesson plan <student> [flags] | edu-ops lesson apply --plan <f> --gate G1 --approve <sha> [flags]

One student's lesson run with two gates (specs/edu-ops/lesson-and-print.md).
  plan <student>        Read-only: previous lesson + homework verbatim, prestudy waiting, item-level section results,
                        clinic candidates (distinct wrong pat_no per section, newest first), DT/ZT papers not yet taken.
                        Emits G1 (clinic saves) and G2 (print list), each with its planSha256.
    --date <YYYY-MM-DD>       Lesson date (default: today, Asia/Seoul)
    --since <YYYY-MM-DD>      Clinic candidate window start (default: date - 14 days)
    --clinic-items <min>-<max> Take whole sections newest first up to this many predicted items
    --clinic-mode multiply|divide  Clinic generation mode for G1 (default: multiply)
    --clinic-count <n>        Count per clinic (multiply: 1..20 default 1; divide: 1..100 default 10)
    --no-dt-clinics           Exclude DT/ZT attempts from clinic candidates and G1
    --dt-max-reads <n>        Paper headers read at most for the DT/ZT search (default 16; cache first)
    --out <file>              Write the plan (new 0600 file; as root under /var/lib/academy-read/edu-ops/files/)
  apply --plan <f> --gate G1 --approve <G1 planSha256>
                        Per clinic: fresh review, then the gated save (printPdf false) with read-only readback;
                        then one merged clinic paper (section labels, student + answer) and every DT/ZT paper per
                        paper (student_paper + answer_paper originals, never merged). Lists the PDFs for G2.
    --only <testingNo,...>    A subset of the approved G1 clinics
    --out-dir <dir>           Where the PDFs go (default: next to the plan)
    --dispose d4|d2|d6|line   Merged clinic layout (default d4)
    --target auto|pc|gcp      PDF router target
    --no-render               Save the clinics only`,
  clinic: `Usage: edu-ops clinic <plan|save|reconcile> [flags]

Gated clinic (multiply|divide|custom) and wrong-note (book_incorrect) paper writes (specs/edu-ops/clinic-paper.md).

Subcommands:
  plan                   Read-only review & plan -> emits planSha256 (0 writes; honors shared gated-write ledger)
  save                   Single-gate save (--plan <f> --approve <sha256>; 1 POST, 0 auto-retries, readback, reprint cache)
  reconcile              Read-only reconciliation of open attempts on the shared ledger (--plan <f>)

Run "edu-ops clinic <subcommand> --help" for subcommand flags.`,
  'clinic plan': `Usage:
  edu-ops clinic plan <student> --testing-no <n> [--mode multiply|divide|custom] [--similar-count <n>] [--pat-list <json> | --pat-list-json <json>] [--advance] [--advance-count <n>] [--no-similar] [--out <plan.json>]
  edu-ops clinic plan <student> --course-key <k> --book-no <n> [--testing-nos <n1,n2,...>] [--out <plan.json>]

Read-only clinic/wrong-note review (0 writes): validates scope, checks shared ledger, observes wire hash, and writes planSha256 (valid 15 minutes).`,
  'clinic save': `Usage: edu-ops clinic save --plan <plan.json> --approve <planSha256>

Execute approved clinic/wrong-note save (1 POST, 0 auto-retries, read-only readback, permanent reprint cache).`,
  'clinic reconcile': `Usage: edu-ops clinic reconcile --plan <plan.json>

Strictly read-only reconciliation of open attempts on the shared gated-write ledger (0 writes).`,
  print: `Usage: edu-ops print plan --file <pdf>... | print apply --plan <f> --approve <sha> | print status [--printer]

Prints local PDFs on the academy IPP printer through the teacher PC (specs/edu-ops/lesson-and-print.md).
  plan --file <pdf>... [--sides one-sided|two-sided-long-edge|two-sided-short-edge] [--color color|monochrome] [--copies n] [--plan-out f]
                        Rasterizes every PDF at 300 dpi into an image-only PDF and emits planSha256 (0 print jobs).
                        Defaults: two-sided-long-edge, color, 1 copy.
  apply --plan <f> --approve <planSha256> [--resend-uncertain]
                        Persistent host queue: one job at a time, 0x0507 busy retried with backoff, job-state polled to
                        completed/aborted; a re-run resumes and never resends a completed job.
  status [--batch <sha>] [--printer]
                        Queue rows; --printer adds Get-Printer-Attributes and Get-Jobs (read-only).
Config: EDU_OPS_PRINT_PRINTER_HOST (or /etc/agent-platform/edu-ops-print.env); the PC from the pc-executor config.`,
  'item-bank': `Usage: edu-ops item-bank <categories|types|totals|list|lectures|text|usage> [flags]

Direct-DB item bank commands (Tier 0 cached, 0 writes).

Subcommands:
  categories [--cl1..--cl4]                CategoryList curriculum tree
  types | totals --cl1 --cl2 --cl3 [--cl4] GetTypeTotal pattern counts
  list --cl1 --cl2 [filters]               GetExamList (50/page) + preview PNG URLs
  text <keys...> [--type]                 Item stem/choices/answer/explanation as text (Tier 0, no LMS)
  lectures <keys...>                       GetLectureList selected item details
  usage --date <d> --memo <m> <keys...>    GetLectureListLog usage history

Run "edu-ops item-bank <subcommand> --help" for subcommand flags.`,
  'item-bank categories': `Usage: edu-ops item-bank categories [--cl1 <n>] [--cl2 <n>] [--cl3 <n>] [--cl4 <n>]

Fetch CategoryList curriculum tree (0 writes).`,
  'item-bank types': `Usage: edu-ops item-bank types --cl1 <n> --cl2 <n> --cl3 <n> [--cl4 <n>]
Alias: edu-ops item-bank totals

Fetch GetTypeTotal pattern counts (0 writes).`,
  'item-bank totals': `Usage: edu-ops item-bank totals --cl1 <n> --cl2 <n> --cl3 <n> [--cl4 <n>]

Alias for "edu-ops item-bank types".`,
  'item-bank list': `Usage: edu-ops item-bank list --cl1 <n> --cl2 <n> [--cl3 <n>] [--cl4 <n>] [flags]

Fetch GetExamList items with storage.studyq.net PNG preview URLs (0 writes).

Flags:
  --pat-no / --pattern / --type <n>  Pattern filter
  --difficulty <d>                   Difficulty filter
  --page <int>                       Page number (50/page)
  --limit <int>                      Result cap
  --offset <int>                     Result offset`,
  'item-bank lectures': `Usage: edu-ops item-bank lectures <lectureKeys...>

Fetch GetLectureList details for selected item keys (0 writes).`,
  'item-bank text': `Usage: edu-ops item-bank text <lectureKeys...> [--type obj|sbj|des] [--cache-only] [--fresh]

Stem, choices, a one-line figure note, answer and explanation of each item, transcribed once from its public
card image by a vision model (Vertex AI) and kept in the Tier 0 cache of this host. Sends no LMS request.`,
  'item-bank usage': `Usage: edu-ops item-bank usage --date <YYYY-MM-DD> --memo <text> <lectureKeys...>

Fetch GetLectureListLog usage history for item keys (0 writes).`,
};

export function renderHelp(topic?: string, subtopic?: string): string {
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
  cism get|plan|save|reconcile          Weekly/monthly CISM read (--teacher <k>) and gated write (plan -> approve -> save)
  attendance [--date|--month]           Tier 2 (10m TTL) monthly/window attendance log
  alimtalk list [<student>]             Tier 1 read-only Alimtalk dispatch history (keys & status only)
  report book <student>                 Direct JSON course book report (block1..12)
  report official --view <v>            Direct JSON ReportViewServlet read

Parent StudyReport & Alimtalk Dispatch Commands (single-gate --dry-run -> --approve):
  studyreport plan --date <d> --student <name|key> --total-eval <A+|A|B|C|1|2|3|4> [--report-input <f>] [--clg-from-html <f>|--clg-from-date <d>] [--out <f>]
                                        Forced live read + grounded #dailyForm prefill -> planSha256 (0 writes; sends nothing)
  studyreport save --plan <f> --approve <sha256>
                                        Create StudyReport (SetDailyReportData, 0 auto-retries, readback; sends nothing) -> alimtalk plan
  studyreport branch [--clg-from-html <f> | --clg-from-date <d> --student <name|key>]
                                        Inspect or seed the per-collegeKey 0600 clg_name_out cache (0 LMS writes)
  studyreport view (--date <d> --student <name|key> | --report-seq <n> --get <path>) --out <f>
                                        Read-only diagnostic (0 writes): DayRecord row + scripts OR guarded /servlet/controller.cct. GET -> new 0600 file
  alimtalk plan --date <d> (--student <name|key> | --target <report_seq>) [--reserve "YYYY-MM-DD HH:mm"] [--allow-resend]
                                        Dry-run plan + dedup check -> emits planSha256 (0 writes; refuses alimtalk_already_sent without --allow-resend)
  alimtalk send --plan <f> --approve <sha256> [--allow-resend]
                                        SetDailyReportData (opt.) + sendMultiStudyReport (immediate/scheduled/batch; 0 auto-retries)
  alimtalk cancel --alim-key <k>        Cancel scheduled (reserved) Alimtalk (--dry-run | --approve; delivered -> alimtalk_not_cancellable)

Interactive Monthly Exam Commands (fa testgubun: 1161=현행 월말평가, 1260=선행 월말평가; decoupled Save/Assign):
  clinic plan|save|reconcile            Gated clinic (multiply|divide|custom) and wrong-note paper writes (plan -> approve -> save)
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
                                        Render StudyQPdfManager.exe / ETestMaker.exe PDF (Haru PDF verified; multi-PDF & layout flags)
  pdf merge --clinic <id> ... --output <pdf> [--variant <student|answer|both>]
                                        Merge saved clinic papers & existing papers with section badges and layout options
  pdf vm-start | vm-stop                Explicitly start or stop Tier 2 GCP Seoul Windows VM (15m idle auto-stop)

Lesson Run & Printing (gated):
  lesson plan <student> [--out f]       Read-only S0-S3, S7 plan with gates G1 (clinics) and G2 (print list); names G3
  dailyrecord draft <student> --teacher-notes f --out f
                                        G3 DailyRecord draft: diff, validators, planSha256 (0 writes)
  dailyrecord apply --plan f --approve <sha>
                                        G3 save (single-use, drift refusal, readback) -> memory command, G4 alimtalk plan
  lesson apply --plan f --gate G1 --approve <sha>
                                        Clinic saves (gated write path) + merged clinic PDF + DT/ZT originals per paper
  print plan --file <pdf>...            Rasterized print batch -> planSha256 (defaults two-sided-long-edge, color)
  print apply --plan f --approve <sha>  Host print queue (one job at a time, busy backoff, resume, no resend)
  print status [--printer]              Queue rows and printer jobs (read-only IPP)

Key Refusal Codes (structured JSON with causeClass/reasonCode/checked/nextAction; never auto-retry unchanged):
  study_report_already_created StudyReport already exists on this DailyRecord row (update out of scope; use alimtalk plan)
  report_field_needs_teacher   One or more ungrounded/required #dailyForm fields (total_eval, clg_name_out, or unobserved assessment codes) need teacher input
  alimtalk_already_sent      Duplicate StudyReport dispatch blocked unless --allow-resend is explicitly approved
  alimtalk_not_cancellable   Already-delivered Alimtalk cannot be cancelled (only scheduled/reserved rows)
  class_target_deferred      Class-wide exam assign is refused; pass individual student keys (iden=1)
  pc_unreachable             Tier 1 PC offline (--target pc) or both tiers unreachable; use --target auto|gcp / pdf status --check-gcp

Direct-DB Item Bank Commands (Tier 0 cached, 0 writes):
  item-bank categories [--cl1..--cl4]   CategoryList curriculum tree
  item-bank types --cl1 --cl2 --cl3     GetTypeTotal pattern counts (alias: item-bank totals)
  item-bank list --cl1 --cl2 [filters]  GetExamList (50/page) + difficulty filter + storage.studyq.net PNG URLs
  item-bank lectures <keys...>          GetLectureList selected item details
  item-bank text <keys...>              Item stem/choices/answer/explanation text (Tier 0)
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
  if (!topic || topic.startsWith('-')) return general;
  const cleanSub = subtopic && !subtopic.startsWith('-') ? subtopic : undefined;
  const subKey = cleanSub ? `${topic} ${cleanSub}` : undefined;
  const specific = (subKey ? COMMAND_HELP[subKey] : undefined) ?? COMMAND_HELP[topic];
  if (specific) {
    const label = subKey && COMMAND_HELP[subKey] ? subKey : topic;
    return `edu-ops ${label} — help\n\n${specific}\n\n${GLOBAL_FLAGS_SHORT}\n`;
  }
  return `Unknown command "${topic}".\n\n${general}`;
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

/**
 * Rows of `assessments` whose item detail this read did not fill (no `items`): their
 * `correct_count`/`wrong_ordinals` are null because the items were not read, not because the
 * LMS lacks them. Names the read that fills them (spec cli-and-cache.md R3c). Null when every row has items.
 */
export function assessmentItemDetail(results: unknown): Record<string, unknown> | null {
  if (!Array.isArray(results)) return null;
  const rows = results as Array<Record<string, unknown>>;
  const missing = rows
    .filter((r) => !Array.isArray(r.items) && r.testing_no !== undefined && r.testing_no !== null && r.testing_no !== '')
    .map((r) => String(r.testing_no));
  if (missing.length === 0) return null;
  return {
    status: 'not_read',
    rowsWithItems: rows.length - missing.length,
    rowsWithoutItems: missing.length,
    testingNos: missing.slice(0, 20),
    meaning: 'correct_count and wrong_ordinals are null on these rows because their items were not read, not because the LMS lacks them',
    nextAction: 'edu-ops assessments <student> --testing-no <n> for one attempt, or --items for every row',
  };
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
      return { exitCode: EXIT_OK, stdout: renderHelp(argv[1], argv[2]), stderr: '' };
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
      const sub = rest.find((a) => !a.startsWith('-'));
      return { exitCode: EXIT_OK, stdout: renderHelp(cmd, sub), stderr: '' };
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
          overrides.examAssignTransport ??
          overrides.poolSaveRunner;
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
          cache: overrides.alimtalkTransport && preStoreDir === DEFAULT_STORE_DIR && !overrides.sqlitePath ? undefined : getCache,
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
          poolSaveRunner: overrides.poolSaveRunner,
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

      const finishWrite = (
        commandName: string,
        data: Record<string, unknown>,
        uncertainReasonCode: string | null,
        uncertainNextAction?: string,
      ): CliOutput => {
        if (uncertainReasonCode === null) {
          return finish(commandName, data);
        }
        const payload = {
          ok: false as const,
          status: 'unverified' as const,
          schemaVersion: SCHEMA_VERSION,
          exitCode: EXIT_UNAVAILABLE,
          command: commandName,
          causeClass: 'system_error' as const,
          reasonCode: uncertainReasonCode,
          effectStatus: 'uncertain' as const,
          automaticRetryAllowed: false as const,
          checked: [commandName],
          nextAction:
            uncertainNextAction ??
            'Write effect is uncertain; reconcile via read-only commands before taking further action. Never retry an uncertain write unchanged.',
          data,
        };
        return {
          exitCode: EXIT_UNAVAILABLE,
          stdout: JSON.stringify(payload, null, 2) + '\n',
          stderr: '',
        };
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
          booleans: new Set(['items']),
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
          includeItems: boolFlag(parsed.flags, 'items'),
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
          booleans: new Set(['items']),
          values: new Set(['book', 'book-no', 'course-key', 'unit', 'section-kind', 'teacher', 'student-key', 'student-name', 'out']),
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
          includeItems: boolFlag(parsed.flags, 'items'),
        });
        const tbOut = strFlag(parsed.flags, 'out');
        if (tbOut) {
          // Like assessments --out: the whole answer to a new 0600 file, stdout a short receipt.
          const body = JSON.stringify({ ok: true, status: 'ok', schemaVersion: SCHEMA_VERSION, command: 'textbook-results', cache: res.cache, data: res.data }, null, 2) + '\n';
          writeNewFile(tbOut, body);
          const sections = Array.isArray(res.data.sections) ? res.data.sections.length : null;
          return finish('textbook-results', { out: tbOut, bytes: Buffer.byteLength(body), sections }, res.cache);
        }
        return finish('textbook-results', res.data, res.cache);
      }

      // ---- assessments [<student>] ----
      if (cmd === 'assessments') {
        const parsed = parseFlagsStrict(rest, {
          booleans: new Set(['answers', 'items']),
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
            'out',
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
          includeItems: boolFlag(parsed.flags, 'items'),
        });
        // With --testing-no the attempt's items were asked for; a row still without items is answered by attemptDetail, not a hint to ask again.
        const itemDetail = strFlag(parsed.flags, 'testing-no') ? null : assessmentItemDetail(res.data.results);
        const data = itemDetail ? { ...res.data, itemDetail } : res.data;
        const assessOut = strFlag(parsed.flags, 'out');
        if (assessOut) {
          // Large answers (--items is often > 200 KB) go to a new 0600 file; stdout carries a short receipt.
          const body = JSON.stringify({ ok: true, status: 'ok', schemaVersion: SCHEMA_VERSION, command: 'assessments', cache: res.cache, data }, null, 2) + '\n';
          writeNewFile(assessOut, body);
          return finish(
            'assessments',
            { out: assessOut, bytes: Buffer.byteLength(body), totalCount: res.data.totalCount ?? null, ...(itemDetail ? { itemDetail } : {}) },
            res.cache,
          );
        }
        return finish('assessments', data, res.cache);
      }

      // ---- paper labels --paper-no <n> [--book <name>] ----
      if (cmd === 'paper' && rest[0] === 'labels') {
        const parsed = parseFlagsStrict(rest.slice(1), { booleans: new Set(), values: new Set(['paper-no', 'book']) });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'paper labels');
        const paperNoArg = strFlag(parsed.flags, 'paper-no') ?? parsed.positionals[0];
        if (!paperNoArg || !/^[1-9][0-9]{0,8}$/.test(paperNoArg.trim())) {
          refuse('invalid_input', 'paper_no_invalid', ['--paper-no'], 'Pass --paper-no <n> (digits).');
        }
        const res = await readPaperLabels(buildRuntime(parsed.flags), { paperNo: paperNoArg.trim(), bookName: strFlag(parsed.flags, 'book') });
        return finish('paper labels', res.data as unknown as Record<string, unknown>, res.cache);
      }

      // ---- paper set <code|paperNo> ----
      if (cmd === 'paper' && rest[0] === 'set') {
        const parsed = parseFlagsStrict(rest.slice(1), { booleans: new Set(), values: new Set(['paper-no', 'paper-code']) });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'paper set');
        const arg = strFlag(parsed.flags, 'paper-no') ?? parsed.positionals[0];
        const asCode = strFlag(parsed.flags, 'paper-no') === undefined && arg !== undefined && !/^[0-9]+$/.test(arg.trim());
        const rt = buildRuntime(parsed.flags);
        const started = performance.now();
        let lmsCalls = 0;
        const readOne = async (input: { paperNo?: string; paperCode?: string }): Promise<Record<string, unknown> | null> => {
          try {
            const r = await readPaper({ ...rt, fresh: false }, { ...input, printCase: 'student_paper' });
            lmsCalls += r.cache.lmsCalls;
            return r.data;
          } catch (err) {
            if (err instanceof EduOpsError && err.reasonCode === 'paper_not_found') return null;
            throw err;
          }
        };
        const target = await readOne({
          paperNo: asCode ? undefined : arg,
          paperCode: strFlag(parsed.flags, 'paper-code') ?? (asCode ? arg : undefined),
        });
        if (!target) refuse('no_data', 'paper_not_found', ['paper set'], 'The LMS has no such paper.');
        const data = await computePaperSet({ paperNo: String(target.paperNo) }, { readPaper: (n) => (n === String(target.paperNo) ? Promise.resolve(target) : readOne({ paperNo: n })) });
        return finish('paper set', data as unknown as Record<string, unknown>, {
          tier: 'tier0_immutable',
          hit: lmsCalls === 0,
          source: lmsCalls > 0 ? 'lms_live' : 'local_cache',
          lmsCalls,
          latencyMs: Math.round((performance.now() - started) * 100) / 100,
        });
      }

      // ---- paper search (Tier-0 offline cache search, 0 LMS calls) ----
      if (cmd === 'paper' && rest[0] === 'search') {
        const parsed = parseFlagsStrict(rest.slice(1), {
          booleans: new Set(),
          values: new Set(['unit', 'query', 'kind', 'grade', 'limit']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, 'paper search');
        const kindRaw = strFlag(parsed.flags, 'kind');
        if (kindRaw !== undefined && !isValidPaperSearchKind(kindRaw)) {
          refuse(
            'invalid_input',
            'paper_kind_invalid',
            ['--kind'],
            'Use all, server_dt_zt, book_linked, server_unit_test, certification, monthly_exam, daily_test, or unclassified.',
          );
        }
        const limit = intFlag(parsed.flags, 'limit');
        if (limit !== undefined && (limit < 1 || limit > 500)) {
          refuse('invalid_input', 'limit_invalid', ['--limit'], 'Use --limit 1..500.');
        }
        const started = performance.now();
        const storeDir = strFlag(parsed.flags, 'store-dir') ?? overrides.storeDir ?? env.EDU_OPS_STORE_DIR ?? DEFAULT_STORE_DIR;
        const cache = new AcademyReadCache({ storeDir, now: overrides.now });
        try {
          const data = searchCachedPapers(cache, {
            unit: strFlag(parsed.flags, 'unit'),
            query: strFlag(parsed.flags, 'query'),
            kind: kindRaw,
            grade: strFlag(parsed.flags, 'grade'),
            limit,
          });
          return finish('paper search', data as unknown as Record<string, unknown>, {
            tier: 'tier0_immutable',
            hit: true,
            source: 'local_cache',
            lmsCalls: 0,
            latencyMs: Math.round((performance.now() - started) * 100) / 100,
          });
        } finally {
          cache.close();
        }
      }

      // ---- paper [show] ----
      if (cmd === 'paper') {
        const subRest = rest[0] === 'show' ? rest.slice(1) : rest;
        const parsed = parseFlagsStrict(subRest, {
          booleans: new Set(),
          values: new Set(['paper-no', 'paper-code', 'print-case', 'testing-no', 'student', 'student-key', 'student-name']),
        });
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 1, 'paper');
        const paperNoArg = strFlag(parsed.flags, 'paper-no') ?? parsed.positionals[0];
        const positionalIsCode =
          strFlag(parsed.flags, 'paper-no') === undefined && paperNoArg !== undefined && !/^[0-9]+$/.test(paperNoArg.trim());
        const sel = parseStudentSelectorArg(strFlag(parsed.flags, 'student'));
        if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
        if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
        const res = await readPaper(buildRuntime(parsed.flags), {
          ...sel,
          // --paper-no is always a paperNo; a positional of digits only is a paperNo, any other (#8E9SB, 8E9SB) a printed code.
          paperNo: positionalIsCode ? undefined : paperNoArg,
          paperCode: strFlag(parsed.flags, 'paper-code') ?? (positionalIsCode ? paperNoArg : undefined),
          printCase: strFlag(parsed.flags, 'print-case') as PaperPrintCase | '1' | '2' | '3' | undefined,
          testingNo: strFlag(parsed.flags, 'testing-no'),
        });
        return finish('paper', { ...res.data, ...classifyPaperHeader(res.data.header as Record<string, unknown> | undefined) }, res.cache);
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

      // ---- dailyrecord get|draft|check|apply|reconcile ----
      if (cmd === 'dailyrecord') {
        const sub = rest[0];
        if (sub === 'check') {
          const parsed = parseFlagsStrict(rest.slice(1), { booleans: new Set(), values: new Set(['file', 'field', 'notes', 'original']) });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'dailyrecord check');
          const res = runDailyRecordCheck({
            file: strFlag(parsed.flags, 'file'),
            field: strFlag(parsed.flags, 'field'),
            notes: strFlag(parsed.flags, 'notes'),
            original: strFlag(parsed.flags, 'original'),
          });
          if (res.ok) return finish('dailyrecord check', res as unknown as Record<string, unknown>);
          const payload = {
            ok: false as const,
            status: 'refused' as const,
            schemaVersion: SCHEMA_VERSION,
            exitCode: EXIT_REFUSED,
            command: 'dailyrecord check',
            causeClass: 'invalid_input' as const,
            reasonCode: 'dailyrecord_rules_failed',
            checked: [...new Set(res.violations.filter((x) => x.severity === 'error').map((x) => x.rule))],
            nextAction: 'Rewrite the named lines by content/skills/academy-dailyrecord-authoring/references/writing-rules.md (each rule code names its rule) and check again.',
            data: res,
          };
          return { exitCode: EXIT_REFUSED, stdout: JSON.stringify(payload, null, 2) + '\n', stderr: '' };
        }
        const drOpts = {
          ...(overrides.dailyrecord?.readers ? { readers: overrides.dailyrecord.readers } : {}),
          ...(overrides.dailyrecord?.journal ? { journal: overrides.dailyrecord.journal } : {}),
          ...(overrides.dailyrecord && 'ledgerPath' in overrides.dailyrecord ? { ledgerPath: overrides.dailyrecord.ledgerPath } : {}),
          ...(overrides.dailyrecord && 'reprintRoot' in overrides.dailyrecord ? { reprintRoot: overrides.dailyrecord.reprintRoot } : {}),
        };
        if (sub === 'draft') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['date', 'teacher-notes', 'out', 'student-key', 'student-name']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'dailyrecord draft');
          const sel = parseStudentSelectorArg(parsed.positionals[0]);
          if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
          if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
          if (!sel.studentKey && !sel.studentName) {
            refuse('invalid_input', 'student_selector_required', ['dailyrecord draft'], 'Pass <student> key or name.');
          }
          const date = strFlag(parsed.flags, 'date');
          if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) refuse('invalid_input', 'date_invalid', ['--date'], 'Use --date YYYY-MM-DD.');
          const notesPath = strFlag(parsed.flags, 'teacher-notes');
          let notesText: string | null = null;
          if (notesPath) {
            try {
              notesText = readFileSync(notesPath, 'utf8');
            } catch {
              refuse('invalid_input', 'teacher_notes_unreadable', ['--teacher-notes'], 'The notes file cannot be read (as root put it under /var/lib/academy-read/edu-ops/files/, owned by uid 10000).');
            }
          }
          const out = strFlag(parsed.flags, 'out');
          const draft = await runDailyRecordDraft(
            buildRuntime(parsed.flags),
            { ...sel, date, notesText },
            { ...drOpts, lessonApprovalsDir: lessonApprovalsDir(preStoreDir) },
          );
          if (out) {
            writeNewFile(out, JSON.stringify(draft, null, 2) + '\n');
            return finish('dailyrecord draft', {
              out,
              date: draft.date,
              studentKey: draft.student.studentKey,
              previousLesson: draft.previousLesson,
              pairing: draft.pairing,
              diff: draft.diff,
              needsTeacher: draft.needsTeacher,
              refusals: draft.refusals,
              unmapped: draft.unmapped,
              suggestions: draft.suggestions,
              validators: draft.validators,
              planSha256: draft.planSha256,
              expiresAt: draft.expiresAt,
              next: draft.next,
              lmsCalls: draft.lmsCalls,
              ...(draft.unavailable ? { unavailable: draft.unavailable } : {}),
            });
          }
          return finish('dailyrecord draft', draft as unknown as Record<string, unknown>);
        }
        // The G3 approval and attempt ledger is canonical (the worker store), never chosen by --store-dir.
        const drLedgerRoot = overrides.dailyrecord?.ledgerRoot ?? DAILYRECORD_LEDGER_ROOT;
        if (sub === 'apply' || sub === 'reconcile') {
          const parsed = parseFlagsStrict(rest.slice(1), { booleans: new Set(), values: new Set(sub === 'apply' ? ['plan', 'approve'] : ['plan', 'resolve', 'teacher-confirmed', 'approve']) });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, `dailyrecord ${sub}`);
          const planPath = strFlag(parsed.flags, 'plan');
          if (!planPath) refuse('invalid_input', 'dailyrecord_plan_required', ['--plan'], 'Pass --plan <draft file of edu-ops dailyrecord draft --out>.');
          const plan = loadDailyRecordDraft(planPath);
          if (sub === 'reconcile') {
            const resolveField = strFlag(parsed.flags, 'resolve');
            const resolve = resolveField !== undefined
              ? { field: resolveField, outcome: strFlag(parsed.flags, 'teacher-confirmed') ?? '', approve: strFlag(parsed.flags, 'approve') ?? '' }
              : undefined;
            if (!resolve && (strFlag(parsed.flags, 'teacher-confirmed') !== undefined || strFlag(parsed.flags, 'approve') !== undefined)) {
              refuse('invalid_input', 'resolution_field_required', ['--resolve'], 'A teacher resolution names its field: --resolve <field> --teacher-confirmed persisted|not_persisted --approve <resolutionSha256>.');
            }
            // A teacher resolution sends no LMS request, so it builds no LMS runtime.
            const rtR = resolve ? (null as unknown as ReturnType<typeof buildRuntime>) : buildRuntime(parsed.flags);
            const data = await runDailyRecordReconcile(rtR, plan, { ...drOpts, ledgerRoot: drLedgerRoot, ...(resolve ? { resolve } : {}), ...(overrides.now ? { now: overrides.now } : {}) });
            return finish('dailyrecord reconcile', data);
          }
          const approve = strFlag(parsed.flags, 'approve') ?? '';
          // Every refusal of the plan and the approval comes before any LMS request.
          verifyDraftApproval(plan, approve, (overrides.now ?? Date.now)());
          const data = await runDailyRecordApply(buildRuntime(parsed.flags), plan, approve, {
            ...drOpts,
            ledgerRoot: drLedgerRoot,
            legacyStore: overrides.dailyrecord && 'legacyStore' in overrides.dailyrecord ? overrides.dailyrecord.legacyStore : LEGACY_WORKFLOW_STORE,
            ...(overrides.now ? { now: overrides.now } : {}),
          });
          if (data.status === 'not_saved') {
            const payload = {
              ok: false as const,
              status: 'refused' as const,
              schemaVersion: SCHEMA_VERSION,
              exitCode: EXIT_REFUSED,
              command: 'dailyrecord apply',
              causeClass: 'invalid_input' as const,
              reasonCode: String(data.reasonCode ?? 'dailyrecord_not_saved'),
              checked: ['dailyrecord apply'],
              nextAction: String(data.nextAction ?? 'Nothing was written; draft again.'),
              data,
            };
            return { exitCode: EXIT_REFUSED, stdout: JSON.stringify(payload, null, 2) + '\n', stderr: '' };
          }
          return finishWrite('dailyrecord apply', data, data.status === 'unverified' ? 'dailyrecord_save_unverified' : null);
        }
        if (sub !== 'get') {
          refuse(
            'invalid_input',
            'unknown_subcommand',
            ['dailyrecord'],
            'Use "edu-ops dailyrecord get|draft|check|apply|reconcile".',
          );
        }
        const parsed = parseFlagsStrict(rest.slice(1), {
          booleans: new Set(['for-write']),
          values: new Set(['date', 'dates', 'teacher', 'student-key', 'student-name', 'out']),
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
        const drOut = strFlag(parsed.flags, 'out');
        if (drOut) {
          const body = JSON.stringify({ ok: true, status: 'ok', schemaVersion: SCHEMA_VERSION, command: 'dailyrecord get', cache: res.cache, data: res.data }, null, 2) + '\n';
          writeNewFile(drOut, body);
          return finish(
            'dailyrecord get',
            { out: drOut, bytes: Buffer.byteLength(body), totalCount: res.data.totalCount ?? null },
            res.cache,
          );
        }
        return finish('dailyrecord get', res.data, res.cache);
      }

      // ---- cism get|plan|save|reconcile ----
      if (cmd === 'cism') {
        const sub = rest[0];
        const cismOpts: CismCommandOptions = {
          ...(overrides.cism?.storeRoot !== undefined ? { storeRoot: overrides.cism.storeRoot } : {}),
          ...(overrides.cism?.backend !== undefined ? { backend: overrides.cism.backend } : {}),
          ...(overrides.now ? { now: overrides.now } : {}),
        };
        if (sub === 'get') {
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
        if (sub === 'plan') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['date', 'input', 'out']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'cism plan');
          const date = strFlag(parsed.flags, 'date');
          const inputPath = strFlag(parsed.flags, 'input');
          if (!date) refuse('invalid_input', 'cism_date_rejected', ['--date'], 'Pass --date YYYY-MM-DD.');
          if (!inputPath) refuse('invalid_input', 'cism_input_invalid', ['--input'], 'Pass --input <changes.json>.');
          let rawInput: unknown;
          try {
            rawInput = JSON.parse(readFileSync(inputPath, 'utf8'));
          } catch {
            refuse('invalid_input', 'cism_input_invalid', [inputPath], 'The --input file cannot be read as JSON.');
          }
          const plan = await runCismPlan(
            buildRuntime(parsed.flags),
            { date, rawInput, outPath: strFlag(parsed.flags, 'out') },
            cismOpts,
          );
          return finish('cism plan', plan as unknown as Record<string, unknown>);
        }
        if (sub === 'save') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['plan', 'approve']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'cism save');
          const planPath = strFlag(parsed.flags, 'plan');
          if (!planPath) refuse('invalid_input', 'cism_plan_invalid', ['--plan'], 'Pass --plan <cism plan file>.');
          const approve = strFlag(parsed.flags, 'approve') ?? '';
          const plan = loadCismPlan(planPath);
          const outcome = await runCismSave(buildRuntime(parsed.flags), plan, approve, cismOpts);
          return finishWrite(
            'cism save',
            outcome as unknown as Record<string, unknown>,
            outcome.status === 'unverified' ? (outcome.reasonCode ?? 'cism_save_unverified') : null,
          );
        }
        if (sub === 'reconcile') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['plan', 'date', 'abandon', 'approve']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'cism reconcile');
          const planPath = strFlag(parsed.flags, 'plan');
          const date = strFlag(parsed.flags, 'date');
          const abandon = strFlag(parsed.flags, 'abandon');
          const approveAbandon = strFlag(parsed.flags, 'approve');
          if ((abandon && !approveAbandon) || (!abandon && approveAbandon)) {
            refuse('invalid_input', 'cism_abandon_target_invalid', ['cism reconcile', '--abandon', '--approve'], 'Pass --abandon <dispatchFile> together with --approve <abandonSha256>.');
          }
          if (!planPath && !date) {
            refuse('invalid_input', 'cism_reconcile_target_required', ['cism reconcile'], 'Pass --plan <file> or --date <YYYY-MM-DD>.');
          }
          const plan = planPath ? loadCismPlan(planPath) : undefined;
          const res = await runCismReconcile(
            buildRuntime(parsed.flags),
            { plan, date, ...(abandon ? { abandon } : {}), ...(approveAbandon ? { approve: approveAbandon } : {}) },
            cismOpts,
          );
          return finish('cism reconcile', res);
        }
        refuse('invalid_input', 'unknown_subcommand', ['cism'], 'Use "edu-ops cism get|plan|save|reconcile".');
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

      // ---- studyreport plan|save ----
      if (cmd === 'studyreport') {
        const sub = rest[0];
        const subRest = rest.slice(1);

        if (sub === 'plan') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run']),
            values: new Set([
              'date',
              'student',
              'total-eval',
              'report-input',
              'clg-from-html',
              'clg-from-date',
              'clg-from-student',
              'out',
            ]),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'studyreport plan');
          const data = await runStudyReportPlan(
            {
              reader: () => buildRuntime(parsed.flags),
              alimtalk: buildAlimtalkRuntime(parsed.flags),
              storeDir: preStoreDir,
            },
            {
              date: strFlag(parsed.flags, 'date') ?? '',
              student: strFlag(parsed.flags, 'student') ?? '',
              totalEval: strFlag(parsed.flags, 'total-eval'),
              reportInputPath: strFlag(parsed.flags, 'report-input'),
              clgFromHtmlPath: strFlag(parsed.flags, 'clg-from-html'),
              clgFromDate: strFlag(parsed.flags, 'clg-from-date'),
              clgFromStudent: strFlag(parsed.flags, 'clg-from-student'),
              outPath: strFlag(parsed.flags, 'out'),
            },
          );
          return finish('studyreport plan', data as unknown as Record<string, unknown>);
        }

        if (sub === 'save') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['plan', 'approve']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'studyreport save');
          const data = await runStudyReportSave(
            {
              reader: () => buildRuntime(parsed.flags),
              alimtalk: buildAlimtalkRuntime(parsed.flags),
            },
            {
              planPath: strFlag(parsed.flags, 'plan') ?? '',
              approve: strFlag(parsed.flags, 'approve'),
            },
          );
          const uncertainReason = data.status === 'unverified' ? data.reasonCode : null;
          const uncertainNext =
            data.status === 'unverified'
              ? `StudyReport save effect is unknown (${data.reasonCode}); NEVER retry unchanged. Read the DailyRecord row first: ${data.readRowCommand}`
              : undefined;
          return finishWrite(
            'studyreport save',
            data as unknown as Record<string, unknown>,
            uncertainReason,
            uncertainNext,
          );
        }

        if (sub === 'branch') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['clg-from-html', 'clg-from-date', 'student']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'studyreport branch');
          const data = await runStudyReportBranch(
            {
              reader: () => buildRuntime(parsed.flags),
              alimtalk: buildAlimtalkRuntime(parsed.flags),
              storeDir: preStoreDir,
            },
            {
              clgFromHtmlPath: strFlag(parsed.flags, 'clg-from-html'),
              clgFromDate: strFlag(parsed.flags, 'clg-from-date'),
              student: strFlag(parsed.flags, 'student'),
            },
          );
          return finish('studyreport branch', data as unknown as Record<string, unknown>);
        }

        if (sub === 'view') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['date', 'student', 'report-seq', 'get', 'out']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'studyreport view');
          const { principal, credential } = resolvePrincipalAndCredential();
          const data = await runStudyReportView(
            {
              principal,
              credential,
              transport: overrides.transport,
              alimtalkTransport: overrides.alimtalkTransport,
              cacheOnly: boolFlag(parsed.flags, 'cache-only'),
              now: overrides.now,
            },
            {
              date: strFlag(parsed.flags, 'date'),
              student: strFlag(parsed.flags, 'student'),
              reportSeq: strFlag(parsed.flags, 'report-seq'),
              get: strFlag(parsed.flags, 'get'),
              outPath: strFlag(parsed.flags, 'out'),
            },
          );
          return finish('studyreport view', data as unknown as Record<string, unknown>);
        }

        refuse(
          'invalid_input',
          'unknown_subcommand',
          ['studyreport'],
          'Use "edu-ops studyreport plan|save|view|branch".',
        );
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
          const uncertainReason =
            !data.dryRun && data.studyReport?.status === 'uncertain'
              ? data.studyReport.reasonCode
              : !data.dryRun && data.dispatch && data.dispatch.effectStatus === 'uncertain'
                ? data.dispatch.reasonCode
                : null;
          // A dispatch whose POST answered OK may have landed: name the one read that settles it for the reader.
          const dispatchNextAction =
            uncertainReason !== null && data.dispatch
              ? 'Never resend: the send POST ran once. Read the live list once: edu-ops alimtalk list --fresh --since <send date, YYYY-MM-DD>; ' +
                'the row whose alim_key is in data.dispatch.sentAlimKeys (when empty: the one row of the send date with template_kind 스터디 리포트 and this student) ' +
                'with status sent (immediate) or scheduled (reserved) means delivered; ' +
                'a second alimtalk plan for the same report refuses alimtalk_already_sent once the target page shows sent_alim_key.'
              : undefined;
          return finishWrite('alimtalk send', data as unknown as Record<string, unknown>, uncertainReason, dispatchNextAction);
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
          const uncertainReason =
            !data.dryRun && data.cancel && data.cancel.effectStatus === 'uncertain'
              ? data.cancel.reasonCode
              : null;
          return finishWrite('alimtalk cancel', data as unknown as Record<string, unknown>, uncertainReason);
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
          const uncertainReason =
            !data.dryRun && data.result && data.result.effectStatus === 'uncertain'
              ? data.result.reasonCode
              : null;
          return finishWrite('exam save', data as unknown as Record<string, unknown>, uncertainReason);
        }

        if (sub === 'pool-save') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(['dry-run']),
            values: new Set(['draft', 'blueprint', 'title1', 'title2', 'keyword-title', 'plan', 'plan-out', 'dispatch-out', 'approve']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'exam pool-save');
          const data = await runExamPoolSave(buildExamRuntime(), {
            draftPath: strFlag(parsed.flags, 'draft') ?? strFlag(parsed.flags, 'blueprint') ?? '',
            title1: strFlag(parsed.flags, 'title1'),
            title2: strFlag(parsed.flags, 'title2') ?? '',
            keywordTitle: strFlag(parsed.flags, 'keyword-title'),
            planPath: strFlag(parsed.flags, 'plan'),
            planOutPath: strFlag(parsed.flags, 'plan-out'),
            dispatchOutPath: strFlag(parsed.flags, 'dispatch-out'),
            dryRun: boolFlag(parsed.flags, 'dry-run'),
            approve: strFlag(parsed.flags, 'approve'),
          });
          const uncertainReason =
            !data.dryRun && data.result && data.result.effectStatus === 'uncertain'
              ? (data.result.reasonCode ?? 'reusable_pool_save_uncertain')
              : null;
          return finishWrite('exam pool-save', data as unknown as Record<string, unknown>, uncertainReason);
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
          const uncertainReason =
            !data.dryRun && data.result && data.result.effectStatus === 'uncertain'
              ? data.result.reasonCode
              : null;
          return finishWrite('exam assign', data as unknown as Record<string, unknown>, uncertainReason);
        }

        refuse(
          'invalid_input',
          'unknown_subcommand',
          ['exam'],
          'Use "edu-ops exam draft|curate|save|assign".',
        );
      }

      // ---- pdf status|report|paper|merge|vm-start|vm-stop ----
      if (cmd === 'pdf') {
        const sub = rest[0];
        if (sub === 'merge') {
          const subRest = rest.slice(1);
          const parsed = parseFlagsStrict(subRest, PDF_MERGE_FLAG_SPEC);
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'pdf merge');
          const orderedSpecs = extractOrderedMergeSources(subRest);
          // As root, `pdf merge` stays credential-free and SQLite-free (R9, R12): it opens no academy_read store
          // (the root store is not the worker's Tier 0 store, and the worker's store is uid 10000's), and resolves
          // `--paper-no` only through a read-only `paper` read in the uid 10000 worker against the worker's own store.
          const mergeEuid = overrides.euid ?? process.getuid?.() ?? -1;
          const rootMerge = mergeEuid === 0 && !overrides.transport && !overrides.credential;
          if (rootMerge) {
            const explicitStore = strFlag(parsed.flags, 'store-dir');
            if (explicitStore !== undefined && explicitStore.replace(/\/+$/, '') !== DEFAULT_WORKER_STORE_DIR) {
              refuse(
                'invalid_input',
                'pdf_merge_store_dir_unsupported',
                ['--store-dir'],
                `As root, pdf merge reads papers only through the uid 10000 worker store ${DEFAULT_WORKER_STORE_DIR}.`,
              );
            }
          }
          const cacheOnlyMerge = boolFlag(parsed.flags, 'cache-only');
          const freshMerge = boolFlag(parsed.flags, 'fresh');
          const fetchPaper = async (paperNo: string): Promise<Record<string, unknown>> => {
            // As root, the read-only LMS paper read runs in the uid 10000 worker (its own store, its own lock); the
            // spawn is synchronous, so the LMS lock is released before any PC render begins (R9).
            if (rootMerge) {
              const workerArgs = ['paper', paperNo, '--print-case', 'student_paper', '--json'];
              if (cacheOnlyMerge) workerArgs.push('--cache-only');
              else if (freshMerge) workerArgs.push('--fresh');
              const workerRes = (overrides.isolatedWorker ?? delegateToIsolatedWorker)(workerArgs, env, {
                storeDir: DEFAULT_WORKER_STORE_DIR,
              });
              if (workerRes.exitCode !== 0) {
                let reason = 'paper_source_unavailable';
                try {
                  const errObj = JSON.parse(workerRes.stdout) as { reasonCode?: unknown };
                  if (typeof errObj.reasonCode === 'string' && errObj.reasonCode) reason = errObj.reasonCode;
                } catch {
                  // keep fallback code
                }
                refuse('system_error', reason, ['paper', paperNo], `Failed to read paper ${paperNo} via read-only worker.`);
              }
              const parsedOut = JSON.parse(workerRes.stdout) as { ok?: boolean; data?: Record<string, unknown> };
              if (parsedOut.ok !== true || !parsedOut.data) {
                refuse('parser_drift', 'paper_source_unavailable', ['paper', paperNo], `Unexpected worker response for paper ${paperNo}.`);
              }
              return parsedOut.data;
            }
            const res = await readPaper(buildRuntime(parsed.flags), {
              paperNo,
              printCase: 'student_paper',
            });
            return res.data;
          };
          const fetchPaperLabels = async (paperNo: string, book?: string): Promise<PaperLabelsResult> => {
            // As root the whole read (cached plan, else the cached section papers of the unit) is ONE worker call.
            if (rootMerge) {
              const workerArgs = ['paper', 'labels', '--paper-no', paperNo, '--json'];
              if (book) workerArgs.push('--book', book);
              if (cacheOnlyMerge) workerArgs.push('--cache-only');
              else if (freshMerge) workerArgs.push('--fresh');
              const workerRes = (overrides.isolatedWorker ?? delegateToIsolatedWorker)(workerArgs, env, { storeDir: DEFAULT_WORKER_STORE_DIR });
              let out: { ok?: boolean; data?: PaperLabelsResult; reasonCode?: string; causeClass?: string; nextAction?: string } = {};
              try {
                out = JSON.parse(workerRes.stdout);
              } catch {
                // keep the empty answer: refused below
              }
              if (workerRes.exitCode !== 0 || out.ok !== true || !out.data) {
                refuse(
                  out.causeClass === 'invalid_input' ? 'invalid_input' : 'system_error',
                  out.reasonCode ?? 'paper_source_unavailable',
                  ['paper', 'labels', paperNo],
                  out.nextAction ?? `Failed to read the labels of paper ${paperNo} via the read-only worker.`,
                );
              }
              const d = out.data as Partial<PaperLabelsResult>;
              if (typeof d.title !== 'string' || typeof d.subTitle !== 'string' || typeof d.badgeByPat !== 'object' || d.badgeByPat === null) {
                // A worker release older than `paper labels` answers the plain paper: never take that for labels.
                refuse('system_error', 'paper_labels_worker_outdated', ['paper', 'labels', paperNo], 'The installed worker release has no "paper labels": install the release that has it (install-worker.sh from merged main).');
              }
              return out.data;
            }
            const res = await readPaperLabels(buildRuntime(parsed.flags), { paperNo, bookName: book });
            return res.data;
          };
          const data = await runPdfMerge(orderedSpecs, parsed.flags, {
            ...(overrides.env !== undefined ? { env: overrides.env } : {}),
            pdfDeps: overrides.pdfDeps,
            ...(rootMerge ? {} : { getCache }),
            fetchPaper,
            fetchPaperLabels,
            cacheOnly: cacheOnlyMerge,
            fresh: freshMerge,
            allowHostPrincipalDefault: overrides.env === undefined,
          });
          return finish('pdf merge', data);
        }
        const parsed = parseFlagsStrict(rest.slice(1), PDF_FLAG_SPEC);
        format = resolveOutputFormat(parsed.flags);
        assertMaxPositionals(parsed.positionals, 0, `pdf ${sub ?? ''}`.trim());
        const data = await runPdfSubcommand(sub, parsed.flags, {
          ...(overrides.env !== undefined ? { env: overrides.env } : {}),
          ...overrides.pdfDeps,
        });
        return finish(`pdf ${sub}`, data);
      }

      // ---- lesson plan|apply|apply-lms ----
      if (cmd === 'lesson') {
        const sub = rest[0];
        const lessonOpts: ClinicServiceOptions = {
          ...(overrides.lesson && 'ledgerPath' in overrides.lesson ? { ledgerPath: overrides.lesson.ledgerPath } : {}),
          ...(overrides.lesson && 'reprintRoot' in overrides.lesson ? { reprintRoot: overrides.lesson.reprintRoot } : {}),
          ...(overrides.lesson && 'evidenceRoot' in overrides.lesson ? { evidenceRoot: overrides.lesson.evidenceRoot } : {}),
          ...(overrides.lesson?.clinicBackend ? { backend: overrides.lesson.clinicBackend } : {}),
          ...(overrides.now ? { now: overrides.now } : {}),
        };
        if (sub === 'plan') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(['no-dt-clinics']),
            values: new Set(['date', 'since', 'clinic-items', 'clinic-mode', 'clinic-count', 'dt-max-reads', 'out', 'student-key', 'student-name']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'lesson plan');
          const sel = parseStudentSelectorArg(parsed.positionals[0]);
          if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
          if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
          if (!sel.studentKey && !sel.studentName) {
            refuse('invalid_input', 'student_selector_required', ['lesson plan'], 'Pass <student> key or name.');
          }
          const since = strFlag(parsed.flags, 'since');
          if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) refuse('invalid_input', 'since_invalid', ['--since'], 'Use --since YYYY-MM-DD.');
          const rangeRaw = strFlag(parsed.flags, 'clinic-items');
          let range: { min: number; max: number } | undefined;
          if (rangeRaw !== undefined) {
            const m = /^(\d{1,3})-(\d{1,3})$/.exec(rangeRaw);
            if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) refuse('invalid_input', 'clinic_items_invalid', ['--clinic-items'], 'Use --clinic-items <min>-<max>, e.g. 10-15.');
            range = { min: Number(m[1]), max: Number(m[2]) };
          }
          const clinicModeRaw = strFlag(parsed.flags, 'clinic-mode');
          let clinicMode: 'multiply' | 'divide' | undefined;
          if (clinicModeRaw !== undefined) {
            if (clinicModeRaw !== 'multiply' && clinicModeRaw !== 'divide') {
              refuse('invalid_input', 'clinic_mode_invalid', ['--clinic-mode'], 'Use --clinic-mode multiply|divide (for custom pattern lists use "edu-ops clinic plan --mode custom").');
            }
            clinicMode = clinicModeRaw;
          }
          const clinicCount = intFlag(parsed.flags, 'clinic-count');
          const out = strFlag(parsed.flags, 'out');
          const plan = await runLessonPlan(buildRuntime(parsed.flags), {
            ...sel,
            date: strFlag(parsed.flags, 'date'),
            since,
            range,
            clinicMode,
            clinicCount,
            excludeDtClinics: boolFlag(parsed.flags, 'no-dt-clinics'),
            dtMaxReads: intFlag(parsed.flags, 'dt-max-reads'),
            ...('ledgerPath' in lessonOpts ? { ledgerPath: lessonOpts.ledgerPath } : {}),
            ...('reprintRoot' in lessonOpts ? { reprintRoot: lessonOpts.reprintRoot } : {}),
          });
          if (out) {
            writeNewFile(out, JSON.stringify(plan, null, 2) + '\n');
            return finish('lesson plan', {
              out,
              date: plan.date,
              studentKey: plan.student.studentKey,
              previousLesson: plan.s0.previousLesson ?? null,
              prestudyWaiting: plan.s1.waitingCount,
              clinics: plan.gates.G1.clinics.map((c) => ({ testingNo: c.testingNo, label: c.label, predictedItems: c.predictedItems, wrongOrdinals: c.wrongOrdinals })),
              dtPapers: plan.s7.papers.map((p) => ({ paperNo: p.paperNo, paperCode: p.paperCode, section: p.section, variant: p.variant })),
              dtNotFound: plan.s7.notFound,
              G1: { planSha256: plan.gates.G1.planSha256, expiresAt: plan.gates.G1.expiresAt },
              G2: { planSha256: plan.gates.G2.planSha256, docs: plan.gates.G2.docs.length },
              lmsCalls: plan.lmsCalls,
            });
          }
          return finish('lesson plan', plan as unknown as Record<string, unknown>);
        }
        if (sub === 'apply' || sub === 'apply-lms') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(['no-render', 'no-fallback-on-busy']),
            values: new Set(['plan', 'gate', 'approve', 'only', 'out', 'out-dir', 'dispose', 'target', 'backend']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, `lesson ${sub}`);
          const planPath = strFlag(parsed.flags, 'plan');
          if (!planPath) refuse('invalid_input', 'lesson_plan_required', ['--plan'], 'Pass --plan <lesson plan file>.');
          const plan = loadLessonPlan(planPath);
          const onlyRaw = strFlag(parsed.flags, 'only');
          const only = onlyRaw ? onlyRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
          const gate = strFlag(parsed.flags, 'gate') ?? '';
          const approve = strFlag(parsed.flags, 'approve') ?? '';
          const nowMs = (overrides.now ?? Date.now)();
          // Every refusal from the plan, the gate and the approval comes before any LMS request or worker launch.
          const clinics = approvedClinics(plan, gate, approve, only, nowMs);
          if (sub === 'apply-lms') {
            const stage = await applyLessonLms(buildRuntime(parsed.flags), plan, clinics, { ...lessonOpts, approvalsDir: lessonApprovalsDir(preStoreDir) });
            const out = strFlag(parsed.flags, 'out');
            if (out) writeNewFile(out, JSON.stringify(stage) + '\n');
            return finishWrite('lesson apply-lms', { ...(stage as unknown as Record<string, unknown>), ...(out ? { out } : {}) }, stage.uncertain ? 'clinic_save_unverified' : null);
          }
          const euidLesson = overrides.euid ?? process.getuid?.() ?? -1;
          const rootLesson = euidLesson === 0 && !overrides.transport && !overrides.credential && !overrides.lesson?.clinicBackend;
          let stage: LessonStage;
          if (rootLesson) {
            // As root the LMS part runs in the uid 10000 worker (account lock, owner session, ledger of uid 10000);
            // the lock is released before any PC render, which root runs credential-free like pdf merge.
            const stagePath = `${overrides.lesson?.stageDir ?? WORKER_FILES_DIR}/lesson-stage-${plan.gates.G1.planSha256.slice(0, 12)}-${nowMs}.json`;
            const workerArgs = ['lesson', 'apply-lms', '--plan', planPath, '--gate', gate, '--approve', approve, ...(onlyRaw ? ['--only', onlyRaw] : []), '--out', stagePath, '--json'];
            const res = (overrides.isolatedWorker ?? delegateToIsolatedWorker)(workerArgs, env, { storeDir: DEFAULT_WORKER_STORE_DIR });
            if (res.exitCode !== 0) return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
            try {
              stage = JSON.parse(readFileSync(stagePath, 'utf8')) as LessonStage;
            } catch {
              return refuse('system_error', 'lesson_stage_unreadable', [stagePath], 'The worker answered but its stage file cannot be read; inspect it before any retry (never re-run the saves).');
            }
            if (stage.schema !== LESSON_STAGE_SCHEMA || stage.planG1 !== plan.gates.G1.planSha256) {
              refuse('parser_drift', 'lesson_stage_unreadable', [stagePath], 'The stage file does not belong to this plan.');
            }
          } else {
            stage = await applyLessonLms(buildRuntime(parsed.flags), plan, clinics, { ...lessonOpts, approvalsDir: lessonApprovalsDir(preStoreDir) });
          }
          let outputs = null;
          if (!boolFlag(parsed.flags, 'no-render') && !stage.uncertain) {
            const routerFlags: Record<string, string | boolean> = {};
            for (const k of ['target', 'backend'] as const) if (strFlag(parsed.flags, k)) routerFlags[k] = strFlag(parsed.flags, k)!;
            if (boolFlag(parsed.flags, 'no-fallback-on-busy')) routerFlags['no-fallback-on-busy'] = true;
            outputs = await renderLessonOutputs(stage, {
              outDir: strFlag(parsed.flags, 'out-dir') ?? defaultLessonOutDir(planPath, plan),
              ...(overrides.env !== undefined ? { env: overrides.env } : {}),
              pdfDeps: overrides.pdfDeps,
              routerFlags,
              reprintRoot: 'reprintRoot' in lessonOpts ? lessonOpts.reprintRoot : undefined,
              dispose: strFlag(parsed.flags, 'dispose'),
              allowHostPrincipalDefault: overrides.env === undefined,
            });
          }
          return finishWrite('lesson apply', lessonApplyAnswer(plan, stage, outputs), stage.uncertain ? 'clinic_save_unverified' : null);
        }
        refuse('invalid_input', 'unknown_subcommand', ['lesson'], 'Use "edu-ops lesson plan <student>" or "edu-ops lesson apply --plan <f> --gate G1 --approve <sha>".');
      }

      // ---- clinic plan|save|reconcile ----
      if (cmd === 'clinic') {
        const sub = rest[0];
        const clinicOpts: ClinicCommandOptions = {
          ...(overrides.clinic && 'ledgerPath' in overrides.clinic ? { ledgerPath: overrides.clinic.ledgerPath } : {}),
          ...(overrides.clinic && 'reprintRoot' in overrides.clinic ? { reprintRoot: overrides.clinic.reprintRoot } : {}),
          ...(overrides.clinic && 'evidenceRoot' in overrides.clinic ? { evidenceRoot: overrides.clinic.evidenceRoot } : {}),
          ...(overrides.clinic?.approvalsDir !== undefined ? { approvalsDir: overrides.clinic.approvalsDir } : { approvalsDir: clinicApprovalsDir(preStoreDir) }),
          ...(overrides.clinic?.backend ? { backend: overrides.clinic.backend } : {}),
          ...(overrides.clinic?.expectedWireHashes ? { expectedWireHashes: overrides.clinic.expectedWireHashes } : {}),
          ...(overrides.now ? { now: overrides.now } : {}),
        };
        if (sub === 'plan') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(['advance', 'no-similar']),
            values: new Set([
              'student-key',
              'student-name',
              'kind',
              'testing-no',
              'course-key',
              'book-no',
              'testing-nos',
              'mode',
              'similar-count',
              'advance-count',
              'pat-list',
              'pat-list-json',
              'out',
            ]),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'clinic plan');
          const sel = parseStudentSelectorArg(parsed.positionals[0]);
          if (strFlag(parsed.flags, 'student-key')) sel.studentKey = strFlag(parsed.flags, 'student-key');
          if (strFlag(parsed.flags, 'student-name')) sel.studentName = strFlag(parsed.flags, 'student-name');
          const testingNo = strFlag(parsed.flags, 'testing-no');
          const courseKey = strFlag(parsed.flags, 'course-key');
          const bookNo = strFlag(parsed.flags, 'book-no');
          const kindRaw = strFlag(parsed.flags, 'kind');
          const kind =
            kindRaw === 'clinic' || kindRaw === 'book_incorrect'
              ? kindRaw
              : kindRaw !== undefined
                ? refuse('invalid_input', 'clinic_input_invalid', ['--kind'], 'Use --kind clinic|book_incorrect.')
                : courseKey !== undefined || bookNo !== undefined
                  ? 'book_incorrect'
                  : 'clinic';
          const testingNosRaw = strFlag(parsed.flags, 'testing-nos');
          const testingNos = testingNosRaw
            ? testingNosRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;
          const modeRaw = strFlag(parsed.flags, 'mode');
          const patListPath = strFlag(parsed.flags, 'pat-list');
          const patListJson = strFlag(parsed.flags, 'pat-list-json');
          if (patListPath && patListJson) {
            refuse('invalid_input', 'clinic_input_invalid', ['--pat-list', '--pat-list-json'], 'Pass --pat-list <file> or --pat-list-json <json>, not both.');
          }
          let patList;
          if (patListPath || patListJson) {
            let rawPat: unknown;
            try {
              rawPat = JSON.parse(patListPath ? readFileSync(patListPath, 'utf8') : patListJson!);
            } catch {
              refuse('invalid_input', 'clinic_input_invalid', [patListPath ?? '--pat-list-json'], 'Custom pattern list must be valid JSON.');
            }
            patList = parseCustomPatListJson(rawPat);
          }
          const isClinic = kind === 'clinic';
          const clinicMode = isClinic ? ((modeRaw ?? (patList ? 'custom' : 'multiply')) as ClinicMode) : undefined;
          const createAdvance = boolFlag(parsed.flags, 'advance') ? true : undefined;
          const createSimilar = isClinic ? (boolFlag(parsed.flags, 'no-similar') ? false : true) : undefined;
          const res = await runClinicPlan(
            buildRuntime(parsed.flags),
            {
              student: sel.studentKey || sel.studentName ? sel : undefined,
              kind,
              testingNo,
              courseKey,
              bookNo,
              testingNos,
              clinicMode,
              createSimilar,
              similarCount: intFlag(parsed.flags, 'similar-count'),
              createAdvance,
              advanceCount: intFlag(parsed.flags, 'advance-count'),
              patList,
              outPath: strFlag(parsed.flags, 'out'),
            },
            clinicOpts,
          );
          return finish('clinic plan', res);
        }
        if (sub === 'save') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['plan', 'approve']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'clinic save');
          const planPath = strFlag(parsed.flags, 'plan');
          if (!planPath) refuse('invalid_input', 'clinic_plan_invalid', ['--plan'], 'Pass --plan <clinic plan file>.');
          const approve = strFlag(parsed.flags, 'approve') ?? '';
          const plan = loadClinicPlan(planPath);
          const outcome = await runClinicSave(buildRuntime(parsed.flags), plan, approve, clinicOpts);
          return finishWrite(
            'clinic save',
            outcome as unknown as Record<string, unknown>,
            outcome.status === 'unverified' ? (outcome.reasonCode ?? 'clinic_save_unverified') : null,
          );
        }
        if (sub === 'reconcile') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['plan']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 0, 'clinic reconcile');
          const planPath = strFlag(parsed.flags, 'plan');
          if (!planPath) refuse('invalid_input', 'clinic_plan_invalid', ['--plan'], 'Pass --plan <clinic plan file>.');
          const plan = loadClinicPlan(planPath);
          const res = await runClinicReconcile(buildRuntime(parsed.flags), plan, clinicOpts);
          return finish('clinic reconcile', res);
        }
        refuse('invalid_input', 'unknown_subcommand', ['clinic'], 'Use "edu-ops clinic plan|save|reconcile".');
      }

      // ---- print plan|apply|status ----
      if (cmd === 'print') {
        const sub = rest[0];
        const parsed = parseFlagsStrict(rest.slice(1), {
          booleans: new Set(['printer', 'resend-uncertain']),
          values: new Set(['file', 'sides', 'color', 'copies', 'plan-out', 'plan', 'approve', 'batch', 'printer-host', 'printer-port', 'printer-path']),
          repeatable: new Set(['file']),
        });
        format = resolveOutputFormat(parsed.flags);
        if (sub !== 'plan') assertMaxPositionals(parsed.positionals, 0, `print ${sub ?? ''}`.trim());
        // The print queue is the host's (root's) store, never the academy_read SQLite file.
        const printStore = strFlag(parsed.flags, 'store-dir') ?? overrides.storeDir ?? env.EDU_OPS_STORE_DIR ?? DEFAULT_STORE_DIR;
        const cfg = () =>
          resolvePrintConfig(
            { printerHost: strFlag(parsed.flags, 'printer-host'), printerPort: strFlag(parsed.flags, 'printer-port'), printerPath: strFlag(parsed.flags, 'printer-path') },
            env,
            {
              ...(overrides.print && 'envFilePath' in overrides.print ? { envFilePath: overrides.print.envFilePath } : {}),
              ...(overrides.print?.usePdfEnvFile !== undefined ? { usePdfEnvFile: overrides.print.usePdfEnvFile } : {}),
            },
          );
        const deps = {
          ...(overrides.print?.transport ? { transport: overrides.print.transport } : {}),
          ...(overrides.print?.sleep ? { sleep: overrides.print.sleep } : {}),
          ...(overrides.print?.run ? { run: overrides.print.run } : {}),
          ...(overrides.print?.skipPrinterState ? { skipPrinterState: true } : {}),
          ...(overrides.now ? { now: overrides.now } : {}),
        };
        if (sub === 'plan') {
          const flagFiles = Array.isArray(parsed.flags.file) ? (parsed.flags.file as string[]) : [];
          const files = [...flagFiles, ...parsed.positionals];
          const config = cfg();
          let transport = deps.transport;
          if (!transport && config.pc && !deps.skipPrinterState) transport = createPcIppTransport(config);
          const data = await runPrintPlan(
            { files, sides: strFlag(parsed.flags, 'sides'), color: strFlag(parsed.flags, 'color'), copies: intFlag(parsed.flags, 'copies'), planOut: strFlag(parsed.flags, 'plan-out'), storeDir: printStore, config },
            { ...deps, ...(transport ? { transport } : {}) },
          );
          return finish('print plan', data);
        }
        if (sub === 'apply') {
          const planPath = strFlag(parsed.flags, 'plan');
          if (!planPath) refuse('invalid_input', 'print_plan_required', ['--plan'], 'Pass --plan <print plan file>.');
          const data = await runPrintApply(
            {
              planPath,
              approve: strFlag(parsed.flags, 'approve') ?? '',
              storeDir: printStore,
              config: cfg(),
              resendUncertain: boolFlag(parsed.flags, 'resend-uncertain'),
              ...(overrides.print?.busyBackoffMs ? { busyBackoffMs: overrides.print.busyBackoffMs } : {}),
              ...(overrides.print?.pollIntervalMs !== undefined ? { pollIntervalMs: overrides.print.pollIntervalMs } : {}),
              ...(overrides.print?.pollTimeoutMs !== undefined ? { pollTimeoutMs: overrides.print.pollTimeoutMs } : {}),
            },
            deps,
          );
          return finish('print apply', data);
        }
        if (sub === 'status') {
          const wantPrinter = boolFlag(parsed.flags, 'printer');
          const data = await runPrintStatus({ storeDir: printStore, batch: strFlag(parsed.flags, 'batch'), config: wantPrinter ? cfg() : null, printer: wantPrinter }, deps);
          return finish('print status', data);
        }
        refuse('invalid_input', 'unknown_subcommand', ['print'], 'Use "edu-ops print plan|apply|status".');
      }

      // ---- report book|official ----
      if (cmd === 'report') {
        const sub = rest[0];
        if (sub === 'book') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['course-key', 'book-no', 'student-name', 'out']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'report book');
          const studentKey = parsed.positionals[0] ?? '';
          const res = await readBookReport(buildRuntime(parsed.flags), {
            studentKey,
            studentName: strFlag(parsed.flags, 'student-name'),
            courseKey: strFlag(parsed.flags, 'course-key') ?? '',
            bookNo: strFlag(parsed.flags, 'book-no') ?? '',
            outPath: strFlag(parsed.flags, 'out'),
          });
          return finish('report book', res.data, res.cache);
        }
        if (sub === 'formative') {
          const parsed = parseFlagsStrict(rest.slice(1), {
            booleans: new Set(),
            values: new Set(['testing-no', 'class-no', 'student-name', 'out']),
          });
          format = resolveOutputFormat(parsed.flags);
          assertMaxPositionals(parsed.positionals, 1, 'report formative');
          const res = await readPrintedReport(buildRuntime(parsed.flags), {
            studentKey: parsed.positionals[0] ?? '',
            studentName: strFlag(parsed.flags, 'student-name'),
            testingNo: strFlag(parsed.flags, 'testing-no') ?? '',
            classNo: strFlag(parsed.flags, 'class-no'),
            outPath: strFlag(parsed.flags, 'out'),
          });
          return finish('report formative', res.data, res.cache);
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
        refuse('invalid_input', 'unknown_subcommand', ['report'], 'Use "edu-ops report book", "edu-ops report formative" or "edu-ops report official".');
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

        if (sub === 'text') {
          const parsed = parseFlagsStrict(subRest, {
            booleans: new Set(),
            values: new Set(['type']),
          });
          format = resolveOutputFormat(parsed.flags);
          // The rows hold answer keys: they stay in the host-local store, never a directory named on the command line.
          if (parsed.flags['store-dir'] !== undefined) {
            refuse('invalid_input', 'unknown_flag', ['store-dir'], 'item-bank text uses the host-local store only.');
          }
          // Input and flag conflicts refuse before the store is opened.
          validateItemTextInput({ keys: parsed.positionals, type: strFlag(parsed.flags, 'type') });
          if (boolFlag(parsed.flags, 'fresh') && boolFlag(parsed.flags, 'cache-only')) {
            refuse('invalid_input', 'fresh_cache_only_conflict', ['fresh', 'cache-only'], 'Pass --fresh or --cache-only, not both.');
          }
          const res = await readItemText(
            {
              cache: getCache(),
              cacheOnly: boolFlag(parsed.flags, 'cache-only'),
              fresh: boolFlag(parsed.flags, 'fresh'),
              fetchCard: overrides.itemCardFetch,
              extractor:
                overrides.visionExtractor ??
                (() => {
                  const grant = consumeVisionFromEnv(env);
                  if (!grant) {
                    return refuse('system_error', 'vision_unavailable', ['vision'], 'No model credential reached this process; run edu-ops as root (it hands one over) or pass --cache-only.');
                  }
                  return createVertexVisionExtractor(grant);
                }),
              now: overrides.now,
            },
            { keys: parsed.positionals, type: strFlag(parsed.flags, 'type') },
          );
          return finish('item-bank text', res.data, res.cache);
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
          'Use item-bank categories|types|totals|list|lectures|text|usage.',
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
  // Synchronous whole writes: process.exit right after process.stdout.write cut piped output at 64 KiB.
  if (result.stdout) writeAllSync(1, result.stdout);
  if (result.stderr) writeAllSync(2, result.stderr);
  process.exit(result.exitCode);
}
