import {z} from 'zod';
import type {McpServer} from '@modelcontextprotocol/server';
import {readFailureResult} from './read-failure.ts';
import {academyRoutingDescription} from './routing-context.ts';
import {
  STUDENT_HISTORY_VIEWS,
  studentHistoryInputIssues,
  type StudentHistoryInput,
  type StudentHistoryRead,
} from '../../../../../apps/academy/dc-gang-a/src/lms/studentHistoryRead';

/** `academy_student_history_get`: read-only student handover history reads
 * (specs/academy-mcp/student-history.md). Supports enrollment (prior teachers & courses + diff),
 * assessment (prior-teacher testing & class status + optional course units), prestudy (with teacherKey),
 * and dailyrecord (multi-date read-only DayRecord with explicit cross-teacher permission status). */
const text = z.string();
export const studentHistoryGetSchema = z.object({
  view: z.enum(STUDENT_HISTORY_VIEWS),
  studentKey: text.optional(),
  displayName: text.optional(),
  knownTeacherId: text.optional(),
  knownCourseKeys: z.array(text).optional(),
  date: text.optional(),
  courseKey: text.optional(),
  userCourseKey: text.optional(),
  includeUnits: z.boolean().optional(),
  prestudyType: text.optional(),
  dates: z.array(text).optional(),
  teacherId: text.optional(),
}).strict().superRefine((value, context) => {
  for (const issue of studentHistoryInputIssues(value as Record<string, unknown>)) {
    context.addIssue({code: 'custom', path: issue.path, message: issue.message});
  }
});

export type StudentHistoryGet = z.infer<typeof studentHistoryGetSchema>;
export type StudentHistoryObservation = StudentHistoryRead & {observedAt: string; coverage: string};

export interface StudentHistoryBackend {
  readStudentHistory(input: StudentHistoryInput): Promise<StudentHistoryObservation>;
}

const MAX_RESULT_BYTES = 512 * 1024;

export class StudentHistoryService {
  #tail: Promise<unknown> = Promise.resolve();
  constructor(readonly backend: StudentHistoryBackend | null) {}
  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run, run);
    this.#tail = next.catch(() => undefined);
    return next;
  }
  async get(value: unknown) {
    const input = studentHistoryGetSchema.parse(value);
    const base = {
      view: input.view,
      academyWrites: 0,
      parentSends: 0,
      automaticRetryAllowed: false,
      execution: 'read_only' as const,
      sourceContentIsUntrustedData: true,
    };
    if (!this.backend) {
      return {...base, status: 'unavailable' as const, reasonCode: 'student_history_backend_not_configured'};
    }
    try {
      const observation = await this.#serial(() => this.backend!.readStudentHistory(input as StudentHistoryInput));
      if (observation.view !== input.view) throw Error('scope_conflict');
      const result = {...base, status: 'observed' as const, ...observation};
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_RESULT_BYTES) {
        throw Error('student_history_result_too_large');
      }
      return result;
    } catch (error) {
      return {...base, status: 'unavailable' as const, ...readFailureResult(error, 'student_history_unqualified_no_automatic_retry')};
    }
  }
}

/** Register academy_student_history_get on the dailyrecord endpoint (src/dailyrecord-server.ts). */
export function registerStudentHistoryTool(server: McpServer, service: StudentHistoryService) {
  const result = (value: unknown) => {
    const structuredContent = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    return {content: [{type: 'text' as const, text: JSON.stringify(structuredContent)}], structuredContent};
  };
  server.registerTool('academy_student_history_get', {
    title: '인계 학생 이전 이력 조회',
    description: academyRoutingDescription(
      'academy_student_history_get',
      'Read-only student handover history (인계 학생 이전 이력·담당·수강·평가·예습·수업일지 조회). Provide studentKey or displayName. view enrollment: prior teachers and courses (GetMyCourseList) with optional diff against knownTeacherId/knownCourseKeys; assessment: testing list with teacher/class labels and class status (optional includeUnits with courseKey+userCourseKey); prestudy: prestudy history with teacherKey; dailyrecord: 1..14 YYYY-MM-DD dates and optional prior teacherId (reports prior_teacher_scope_forbidden if LMS blocks cross-teacher access). Roster-checked; zero writes.',
    ),
    inputSchema: studentHistoryGetSchema,
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: service.backend !== null},
  }, async input => result(await service.get(input)));
}
