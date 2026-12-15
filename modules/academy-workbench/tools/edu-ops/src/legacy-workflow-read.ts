import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalJson } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import type { DailyRecordField } from './dailyrecord-rules.ts';

/**
 * Strictly read-only reader for the retired legacy MCP DailyRecord workflow store
 * (`/opt/data/profiles/dc-gang-a-dev/artifacts/dailyrecord-workflow`).
 *
 * Preserves the exact key hashing of the legacy `DailyRecordWorkflowStore` so that any unsettled
 * dispatch left open by the retired MCP server continues blocking `edu-ops dailyrecord apply`
 * across all lesson dates and plans without ever creating or mutating files in that store.
 */

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export interface LegacyWorkflowScope {
  sourceNamespace: string;
  teacherId: string;
  studentId: string;
  lessonDate: string;
}

export type LegacyFieldExecutionState =
  | 'available'
  | 'dispatch_outcome_unknown'
  | 'reconciliation_required'
  | 'settled_persisted'
  | 'settled_noop'
  | 'settled_not_persisted'
  | 'reconciled_persisted'
  | 'reconciled_not_persisted'
  | 'reconciled_conflict';

export interface LegacyWorkflowView {
  ledger(group: string): string[];
  get(kind: string, id: string): unknown;
}

export const legacyWorkflowLockKey = (scope: LegacyWorkflowScope): string =>
  canonicalJson({ sourceNamespace: scope.sourceNamespace, teacherId: scope.teacherId, studentId: scope.studentId });

export const legacyLedgerGroup = (scope: LegacyWorkflowScope): string => legacyWorkflowLockKey(scope);

export const legacyExecutionKey = (
  requestRef: string,
  scope: LegacyWorkflowScope,
  field: DailyRecordField,
  effectRecordKey: string,
  before: string,
  after: string,
): string =>
  canonicalJson({
    requestRef,
    student: legacyWorkflowLockKey(scope),
    field,
    effectRecordKey,
    beforeSha256: sha256(before),
    afterSha256: sha256(after),
  });

export function legacyFieldExecutionState(store: LegacyWorkflowView, key: string): LegacyFieldExecutionState {
  const reconciled = store.get('reconciliation', key) as { classification: 'persisted' | 'not_persisted' | 'conflict' } | null;
  if (reconciled) return ('reconciled_' + reconciled.classification) as LegacyFieldExecutionState;
  const outcome = store.get('outcome', key) as { status: string } | null;
  if (outcome) {
    return outcome.status === 'persisted'
      ? 'settled_persisted'
      : outcome.status === 'noop'
        ? 'settled_noop'
        : outcome.status === 'not_persisted'
          ? 'settled_not_persisted'
          : 'reconciliation_required';
  }
  return store.get('execution', key) ? 'dispatch_outcome_unknown' : 'available';
}

const needsReconciliation = (state: LegacyFieldExecutionState): boolean =>
  state === 'dispatch_outcome_unknown' || state === 'reconciliation_required';

interface LegacyExecutionRecord {
  field: DailyRecordField;
  effectRecordKey: string;
}

export function openLegacyWorkflowView(storeRoot: string): LegacyWorkflowView | null {
  const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;
  try {
    const st = statSync(storeRoot);
    if (!st.isDirectory()) throw new Error('legacy_workflow_not_directory');
  } catch (error) {
    if (errno(error) === 'ENOENT') return null;
    throw error;
  }
  return {
    ledger(group: string): string[] {
      const dir = join(storeRoot, 'ledger', sha256(group));
      let names: string[];
      try {
        names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
      } catch (error) {
        if (errno(error) === 'ENOENT') return [];
        throw error;
      }
      return names
        .map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')) as { group: string; key: string })
        .filter((e) => e.group === group)
        .map((e) => e.key)
        .sort();
    },
    get(kind: string, id: string): unknown {
      let text: string;
      try {
        text = readFileSync(join(storeRoot, kind, sha256(kind + '\n' + id) + '.json'), 'utf8');
      } catch (error) {
        if (errno(error) === 'ENOENT') return null;
        throw error;
      }
      const parsed = JSON.parse(text) as { kind: unknown; id: unknown; record: unknown };
      if (parsed.kind !== kind || parsed.id !== id) throw new Error('workflow_store_record_identity_conflict');
      return parsed.record;
    },
  };
}

export function unresolvedLegacyExecutions(
  view: LegacyWorkflowView,
  scope: LegacyWorkflowScope,
  field: DailyRecordField,
  effectRecordKey: string,
): { key: string; record: LegacyExecutionRecord; state: LegacyFieldExecutionState }[] {
  return view
    .ledger(legacyLedgerGroup(scope))
    .flatMap((key) => {
      const record = view.get('execution', key) as LegacyExecutionRecord | null;
      return record ? [{ key, record, state: legacyFieldExecutionState(view, key) }] : [];
    })
    .filter((e) => e.record.field === field && e.record.effectRecordKey === effectRecordKey && needsReconciliation(e.state));
}
