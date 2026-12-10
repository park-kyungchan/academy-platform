import {createHash} from 'node:crypto';
import {z} from 'zod';

export type ReadFailureCategory='authentication'|'policy_denial'|'identity_ambiguity'|'contract_drift'|'malformed_response'|'partial_coverage'|'endpoint_absence'|'upstream_unavailable'|'input_validation';
export type CauseClass='system_error'|'parser_drift'|'permission_block'|'no_data'|'invalid_input';
export interface CoverageNotice{
  complete:boolean;
  scope:string;
  omissions:string[];
  truncated:boolean;
}
export interface StructuredFailure{
  status:'unavailable'|'refused';
  causeClass:CauseClass;
  reasonCode:string;
  checked:string[];
  nextAction:string;
  evidenceLocator?:string;
  automaticRetryAllowed:false;
}
export function coverageNotice(scope:string,omissions:readonly string[]=[],truncated=false):CoverageNotice{
  return {complete:omissions.length===0&&!truncated,scope,omissions:[...omissions],truncated};
}
const catalog={
  upstream_tool_inventory_mismatch:['contract_drift','src/endpoint-inventory.ts:verifyEndpointInventory'],
  query_hierarchy_not_found:['policy_denial','src/native-pool-backend.ts:read'],
  query_outside_declared_scope:['policy_denial','src/native-pool-backend.ts:read'],
  exact_previously_returned_question_required:['policy_denial','src/native-pool-backend.ts:read'],
  exact_previously_returned_hierarchy_id_required:['policy_denial','src/native-pool-backend.ts:read'],
  exact_existing_level3_or4_scope_required:['policy_denial','src/native-pool-backend.ts:read'],
  exact_previously_returned_type_label_required:['policy_denial','src/native-pool-backend.ts:read'],
  operator_socket_parent_not_private:['policy_denial','src/native-pool-backend.ts:read'],
  operator_socket_not_private:['policy_denial','src/native-pool-backend.ts:read'],
  active_profile_required:['policy_denial','src/native-pool-backend.ts:read'],
  native_http_secret_required:['policy_denial','src/native-pool-backend.ts:read'],
  operator_required:['policy_denial','src/native-pool-backend.ts:read'],
  hierarchy_offset_out_of_range:['input_validation','src/native-pool-backend.ts:read'],
  label_offset_out_of_range:['input_validation','src/native-pool-backend.ts:read'],
  question_offset_out_of_range:['input_validation','src/native-pool-backend.ts:read'],
  duplicate_query_hierarchy:['input_validation','src/native-pool-backend.ts:read'],
  query_has_no_comparable_terms:['input_validation','src/native-pool-backend.ts:read'],
  live_comparison_requires_one_exact_studied_scope:['input_validation','src/native-pool-backend.ts:read'],
  operator_request_invalid:['input_validation','src/native-pool-backend.ts:read'],
  operator_request_size_limit:['input_validation','src/native-pool-backend.ts:read'],
  operator_socket_path_invalid:['input_validation','src/native-pool-backend.ts:read'],
  operator_socket_arguments_invalid:['input_validation','src/native-pool-backend.ts:read'],
  native_bridge_arguments_invalid:['input_validation','src/native-pool-backend.ts:read'],
  native_pool_authentication_requires_new_input:['authentication','src/native-pool-backend.ts:read'],
  test_pool_authentication_required:['authentication','src/native-pool-backend.ts:read'],
  live_label_selector_source_changed:['contract_drift','src/native-pool-backend.ts:read'],
  live_label_source_scope_conflict:['contract_drift','src/native-pool-backend.ts:read'],
  live_label_category_scope_conflict:['contract_drift','src/native-pool-backend.ts:read'],
  live_label_hierarchy_identity_conflict:['contract_drift','src/native-pool-backend.ts:read'],
  live_label_hierarchy_parent_conflict:['contract_drift','src/native-pool-backend.ts:read'],
  live_label_hierarchy_cycle:['contract_drift','src/native-pool-backend.ts:read'],
  live_question_source_scope_conflict:['contract_drift','src/native-pool-backend.ts:read'],
  source_type_id_not_qualified_for_question_read:['contract_drift','src/native-pool-backend.ts:read'],
  live_direct_only_label_membership_not_qualified:['contract_drift','src/native-pool-backend.ts:read'],
  operator_socket_identity_changed:['contract_drift','src/native-pool-backend.ts:read'],
  operator_reader_identity_mismatch:['contract_drift','src/native-pool-backend.ts:read'],
  operator_hello_invalid:['contract_drift','src/native-pool-backend.ts:read'],
  native_pool_read_timeout:['upstream_unavailable','src/native-pool-backend.ts:read'],
  native_pool_read_start_failed:['upstream_unavailable','src/native-pool-backend.ts:read'],
  native_pool_result_size_limit:['upstream_unavailable','src/native-pool-backend.ts:read'],
  native_pool_read_unqualified:['upstream_unavailable','src/native-pool-backend.ts:read'],
  native_pool_result_invalid:['upstream_unavailable','src/native-pool-backend.ts:read'],
  native_child_no_valid_result:['upstream_unavailable','src/native-pool-backend.ts:read'],
  operator_transport_failed:['upstream_unavailable','src/native-pool-backend.ts:read'],
  operator_socket_unavailable:['upstream_unavailable','src/native-pool-backend.ts:read'],
  operator_socket_closed:['upstream_unavailable','src/native-pool-backend.ts:read'],
  operator_reply_invalid:['upstream_unavailable','src/native-pool-backend.ts:read'],
  source_failure_latched_no_retry:['upstream_unavailable','src/native-pool-backend.ts:read'],
  tool_input_invalid:['input_validation','src/tool-audit.ts:inputIssues'],
  date_form_unsupported_use_yyyy_mm_dd_today_yesterday_or_month_day:['input_validation','src/read-input.ts:resolveAcademyDate'],
  ordered_metadata_period_required:['input_validation','src/dailyrecord.ts:resolvedQueries'],
  duplicate_proposal_field:['input_validation','src/tool-audit.ts:inputIssues'],
  exact_backend_observation_handle_required:['input_validation','src/tool-audit.ts:inputIssues'],
  tool_not_registered:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  dailyrecord_read_backend_not_configured:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  dailyrecord_save_backend_not_configured:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  dailyrecord_previous_record_absent:['policy_denial','src/native-dailyrecord-backend.ts:saveDailyRecord'],
  textbook_catalog_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  textbook_pdf_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  prestudy_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  prestudy_report_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  prestudy_report_principal_rejected:['policy_denial','source-owner:prestudy-detail'],
  prestudy_detail_student_mismatch:['policy_denial','source-owner:prestudy-detail'],
  prestudy_detail_record_mismatch:['contract_drift','source-owner:prestudy-detail'],
  prestudy_detail_unqualified:['contract_drift','source-owner:prestudy-detail'],
  prestudy_report_scope_conflict:['contract_drift','source-owner:prestudy-detail'],
  prestudy_report_result_unqualified:['contract_drift','source-owner:prestudy-detail'],
  prestudy_report_unqualified:['contract_drift','source-owner:prestudy-report'],
  prestudy_report_source_rejected:['malformed_response','source-owner:prestudy-report'],
  prestudy_report_not_ready:['partial_coverage','source-owner:prestudy-report'],
  prestudy_report_result_too_large:['partial_coverage','source-owner:prestudy-report'],
  prestudy_report_section_ambiguous:['identity_ambiguity','source-owner:prestudy-report'],
  textbook_binding_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  textbook_index_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  cism_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  textbook_catalog_principal_rejected:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  cism_scope_conflict:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  cism_review_required:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  cism_store_unqualified:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  tool_audit_store_unqualified:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  foreign_source_redirect_rejected:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  source_principal_drift:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  textbook_binding_missing_or_ambiguous:['identity_ambiguity','src/native-dailyrecord-backend.ts:textbookBinding'],
  prestudy_authentication_required:['authentication','source-owner:authentication'],
  textbook_catalog_authentication_required:['authentication','source-owner:authentication'],
  source_login_challenge:['authentication','source-owner:authentication'],
  fresh_authentication_attempt_required:['authentication','source-owner:authentication'],
  prestudy_scope_conflict:['contract_drift','source-owner:response-contract'],
  textbook_section_scope_conflict:['contract_drift','source-owner:response-contract'],
  textbook_binding_scope_conflict:['contract_drift','source-owner:response-contract'],
  textbook_binding_source_unqualified:['contract_drift','source-owner:response-contract'],
  textbook_section_result_unqualified:['contract_drift','source-owner:response-contract'],
  textbook_section_not_in_either_observed_source:['partial_coverage','source-owner:textbook-section-index'],
  textbook_section_title_conflict_for_attempt:['contract_drift','source-owner:textbook-section-index'],
  native_metadata_history_scope_conflict:['contract_drift','source-owner:response-contract'],
  native_metadata_paper_conflict:['contract_drift','source-owner:response-contract'],
  native_metadata_lookup_scope_conflict:['contract_drift','source-owner:response-contract'],
  native_metadata_operation_conflict:['contract_drift','source-owner:response-contract'],
  native_metadata_inventory_conflict:['contract_drift','source-owner:response-contract'],
  native_dailyrecord_previous_conflict:['contract_drift','source-owner:response-contract'],
  prestudy_search_form_missing:['contract_drift','source-owner:response-contract'],
  prestudy_search_form_drift:['contract_drift','source-owner:response-contract'],
  cism_wire_drift:['contract_drift','source-owner:response-contract'],
  cism_period_conflict:['contract_drift','source-owner:response-contract'],
  cism_fields_unqualified:['contract_drift','source-owner:response-contract'],
  cism_report_drift:['contract_drift','source-owner:response-contract'],
  cism_stale_before:['contract_drift','source-owner:response-contract'],
  cism_existing_value_preserved:['contract_drift','source-owner:response-contract'],
  cism_prior_review_mismatch:['contract_drift','source-owner:response-contract'],
  cism_duplicate_field:['contract_drift','source-owner:response-contract'],
  cism_request_rebound:['contract_drift','source-owner:response-contract'],
  source_redirect_contract_rejected:['contract_drift','source-owner:response-contract'],
  source_redirect_rejected:['contract_drift','source-owner:response-contract'],
  login_wire_contract_drift:['contract_drift','source-owner:response-contract'],
  teacher_user_principal_conflict:['contract_drift','source-owner:response-contract'],
  teacher_course_principal_conflict:['contract_drift','source-owner:response-contract'],
  teacher_college_conflict:['contract_drift','source-owner:response-contract'],
  teacher_member_type_missing:['contract_drift','source-owner:response-contract'],
  teacher_logout_marker_drift:['contract_drift','source-owner:response-contract'],
  native_dailyrecord_previous_unverified:['partial_coverage','source-owner:coverage'],
  prestudy_result_too_large:['partial_coverage','source-owner:coverage'],
  textbook_section_result_too_large:['partial_coverage','source-owner:coverage'],
  textbook_section_scan_limit:['partial_coverage','source-owner:coverage'],
  item_answer_result_too_large:['partial_coverage','source-owner:coverage'],
  item_section_trace_result_too_large:['partial_coverage','source-owner:coverage'],
  prestudy_source_rejected:['malformed_response','source-owner:response-contract'],
  prestudy_row_unqualified:['malformed_response','source-owner:response-contract'],
  prestudy_summary_row_unqualified:['malformed_response','source-owner:response-contract'],
  prestudy_summary_table_missing:['contract_drift','source-owner:response-contract'],
  cism_date_rejected:['malformed_response','source-owner:response-contract'],
  cism_month_rejected:['malformed_response','source-owner:response-contract'],
  cism_document_rejected:['malformed_response','source-owner:response-contract'],
  cism_body_rejected:['malformed_response','source-owner:response-contract'],
  cism_value_rejected:['malformed_response','source-owner:response-contract'],
  cism_ack_unqualified:['malformed_response','source-owner:response-contract'],
  cism_ack_rejected:['malformed_response','source-owner:response-contract'],
  cism_readback_mismatch:['malformed_response','source-owner:response-contract'],
  tool_handler_failed:['upstream_unavailable','academy-mcp:execution-boundary'],
  upstream_tool_error:['upstream_unavailable','academy-mcp:execution-boundary'],
  upstream_result_missing:['upstream_unavailable','academy-mcp:execution-boundary'],
  source_http_failed:['upstream_unavailable','academy-mcp:execution-boundary'],
  source_cause_unclassified:['upstream_unavailable','academy-mcp:execution-boundary'],
  cism_uncertain_dispatch:['upstream_unavailable','academy-mcp:execution-boundary'],
  cism_source_failed:['upstream_unavailable','academy-mcp:execution-boundary'],
  authentication_required:['authentication','source-owner:authentication-boundary'],
  source_rejected:['malformed_response','apps/academy/dc-gang-a/src/lms/lmsScheduleRead.ts:assertLmsPageSize'],
  source_drift:['contract_drift','apps/academy/dc-gang-a/src/lms/lmsScheduleRead.ts:parseLmsSchedule'],
  scope_conflict:['contract_drift','apps/academy/dc-gang-a/src/lms/lmsScheduleRead.ts:parseLmsSchedule'],
  direct_scope_refused:['policy_denial','apps/academy/dc-gang-a/src/lms/studentHistoryRead.ts:parseRosterKeys'],
  student_history_result_too_large:['malformed_response','src/student-history-tools.ts:get'],
  student_history_source_port_unavailable:['upstream_unavailable','src/native-dailyrecord-backend.ts:readStudentHistory'],
  student_history_principal_rejected:['policy_denial','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:readStudentHistory'],
  lms_schedule_principal_rejected:['policy_denial','src/native-dailyrecord-backend.ts:scope'],
  lms_schedule_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  lms_schedule_backend_not_configured:['endpoint_absence','src/lms-schedule-tools.ts:LmsScheduleService'],
  lms_schedule_result_too_large:['partial_coverage','src/lms-schedule-tools.ts:LmsScheduleService'],
  daily_history_selector_drift:['contract_drift','source-owner:daily-history-selectors'],
  student_paper_search_wire_drift:['contract_drift','source-owner:student-paper-search'],
  student_paper_owner_drift:['policy_denial','source-owner:student-paper-principal'],
  daily_search_principal_conflict:['policy_denial','source-owner:daily-search-principal'],
  result_list_missing_or_ambiguous:['malformed_response','source-owner:assessment-result-list'],
  daily_search_response_rejected:['malformed_response','source-owner:daily-search-response'],
  item_transport_failed:['upstream_unavailable','source-owner:item-answer-read'],
  item_answer_missing_or_schema_drift:['contract_drift','source-owner:item-answer-read'],
  item_answer_read_failed:['upstream_unavailable','source-owner:item-answer-read'],
  native_name_search_unqualified_no_automatic_retry:['malformed_response','src/native-dailyrecord-backend.ts:searchStudentsByName'],

  source_authentication_failed:['authentication','src/native-dailyrecord-backend.ts:#authenticate'],
  native_metadata_scope_refused:['policy_denial','src/native-dailyrecord-backend.ts:readStudentMetadata'],
  native_student_name_unresolved:['identity_ambiguity','src/native-dailyrecord-backend.ts:readStudentMetadata'],
  native_dailyrecord_scope_refused:['policy_denial','src/native-dailyrecord-backend.ts:readDailyRecord'],
  native_dated_name_ambiguous:['identity_ambiguity','src/native-dailyrecord-backend.ts:searchStudentsByName'],
  native_dated_name_scope_conflict:['contract_drift','src/native-dailyrecord-backend.ts:searchStudentsByName'],
  student_name_invalid:['input_validation','src/student-resolver.ts:resolveStudentByName'],
  student_resolve_backend_not_configured:['endpoint_absence','src/student-resolver.ts:resolveStudentByName'],
  student_name_scope_conflict:['contract_drift','src/student-resolver.ts:resolveStudentByName'],
  student_name_not_found:['partial_coverage','src/student-resolver.ts:resolveStudentByName'],
  student_name_ambiguous:['identity_ambiguity','src/student-resolver.ts:resolveStudentByName'],
  student_resolve_search_unqualified_no_automatic_retry:['upstream_unavailable','src/student-resolver.ts:resolveStudentByName'],
  student_resolve_unqualified_no_automatic_retry:['upstream_unavailable','src/dailyrecord.ts:resolveStudent'],
  script_digest_drift:['contract_drift','source-owner:script-digest'],
  native_dailyrecord_identity_conflict:['contract_drift','src/native-dailyrecord-backend.ts:readDailyRecord'],
  native_dailyrecord_state_conflict:['contract_drift','src/native-dailyrecord-backend.ts:readDailyRecord'],
  native_metadata_row_identity_conflict:['contract_drift','src/native-dailyrecord-backend.ts:projectStudentMetadata'],
  native_metadata_period_conflict:['contract_drift','src/native-dailyrecord-backend.ts:projectStudentMetadata'],
  native_metadata_selector_conflict:['contract_drift','src/native-dailyrecord-backend.ts:projectStudentMetadata'],
  native_dailyrecord_occurrence_unverified:['partial_coverage','src/native-dailyrecord-backend.ts:readDailyRecord'],
  native_metadata_method_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:readStudentMetadata'],
  student_metadata_backend_not_configured:['endpoint_absence','src/dailyrecord.ts:metadataByName'],
  student_metadata_unqualified_no_automatic_retry:['upstream_unavailable','src/dailyrecord.ts:metadataByName'],
  source_response_malformed:['malformed_response','academy-mcp:response-contract'],
  unknown_tool:['endpoint_absence','src/neutral-server.ts:call'],
  paper_scope_unresolved:['policy_denial','src/paper-scope-routing.ts:selectPaperRoute'],
  release_pointer_missing:['contract_drift','src/neutral-server.ts:activeRelease'],
  release_payload_unqualified:['contract_drift','src/runtime-release.ts:loadRuntimeRelease'],
  release_surface_unqualified:['contract_drift','src/runtime-release.ts:parseSurface'],
  release_endpoint_identity_mismatch:['contract_drift','src/runtime-release.ts:verifyEndpointIdentity'],
  release_bridge_identity_mismatch:['contract_drift','src/runtime-release.ts:loadRuntimeRelease'],
  release_artifact_mismatch:['contract_drift','src/runtime-release.ts:verifyReleaseArtifacts'],
  release_pointer_changed:['contract_drift','src/runtime-release.ts:readPointer'],
  release_base_unqualified:['policy_denial','src/runtime-release.ts:readPointer'],
  release_pointer_unqualified:['policy_denial','src/runtime-release.ts:readPointer'],
  label_snapshot_hash_mismatch:['contract_drift','src/item-label-store.ts:readPinnedLocalBytes'],
  observation_ticket_expired_or_foreign:['policy_denial','src/neutral-server.ts:call'],
  fresh_before_state_changed_reconcile:['contract_drift','src/neutral-server.ts:call'],
  dailyrecord_route_upstream_failed_no_retry:['upstream_unavailable','src/neutral-server.ts:call'],

  historical_key_unverified:['contract_drift','src/native-dailyrecord-backend.ts:historicalTextbook'],
  historical_binding_missing:['partial_coverage','src/native-dailyrecord-backend.ts:chooseBook'],
  historical_binding_ambiguous:['identity_ambiguity','src/native-dailyrecord-backend.ts:chooseBook'],
  historical_binding_reader_failed:['upstream_unavailable','src/historical-binding-reader.ts:activeBindings'],
  historical_binding_reader_refused:['policy_denial','src/historical-binding-reader.ts:memoryProcess'],
  historical_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  historical_read_scope_rejected:['policy_denial','source-owner:historical-read'],
  ambiguous_textbook_index:['identity_ambiguity','source-owner:textbook-section-index'],
  source_selection_missing_or_ambiguous:['identity_ambiguity','source-owner:textbook-section-index'],
  source_title_conflict:['contract_drift','source-owner:textbook-section-index'],
  report_view_name_invalid:['input_validation','source-owner:report-view'],
  owner_account_busy:['upstream_unavailable','src/upstream-process.ts:accountBusy'],
  official_report_scope_conflict:['contract_drift','src/official-report-pdf.ts:get'],
  report_view_params_invalid:['input_validation','apps/academy/dc-gang-a/src/lms/reportViewClient.ts:reportViewForm'],
  report_view_form_unavailable:['endpoint_absence','apps/academy/dc-gang-a/src/lms/reportViewClient.ts:reportViewForm'],
  report_view_unqualified:['malformed_response','apps/academy/dc-gang-a/src/lms/reportViewClient.ts:readReportViewEnvelope'],
  report_view_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  output_root_unqualified:['policy_denial','src/official-report-pdf.ts:qualifiedOutputRoot'],
  output_path_invalid:['input_validation','src/official-report-pdf.ts:officialReportPath'],
  output_exists:['policy_denial','src/official-report-pdf.ts:officialReportPath'],
  // The PC executor of academy_official_report_pdf_get (specs/academy-mcp/pc-executor.md "Codes").
  pc_unreachable:['upstream_unavailable','src/pc-executor.ts:render'],
  pc_host_key_mismatch:['policy_denial','src/pc-executor.ts:render'],
  pc_executor_failed:['upstream_unavailable','src/pc-executor.ts:render'],
  pc_executor_timeout:['upstream_unavailable','src/pc-executor.ts:render'],
  // The default locator (the report executor). A `PcExecutorError` carries the `evidenceLocator` of the module that ran the check
  // (`src/pc-paper-executor.ts:render` for a paper print) and `publicReadFailure` takes it as `locatorOverride`.
  pc_output_invalid:['contract_drift','src/pc-executor.ts:render'],
  pc_input_unencodable:['input_validation','src/pc-executor.ts:encodeCp949'],
  pc_executor_arguments_invalid:['input_validation','src/pc-executor.ts:pcExecutorConfiguration'],
  // The paper executor of academy_paper_print_pdf_get and the printPdf of academy_clinic_paper_save (specs/academy-mcp/pc-paper-executor.md "Codes").
  pc_busy:['upstream_unavailable','src/pc-paper-executor.ts:print'],
  paper_print_list_empty:['partial_coverage','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parsePaperPrintSource'],
  paper_print_item_incomplete:['contract_drift','src/pc-paper-executor.ts:printItemForPc'],
  paper_print_source_unverified:['contract_drift','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parsePaperPrintSource'],
  paper_print_case_invalid:['input_validation','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:paperPrintSourceForm'],
  paper_print_principal_invalid:['contract_drift','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:paperLogoUrl'],
  clinic_print_list_unavailable:['partial_coverage','src/clinic-write-tools.ts:save'],
  clinic_reprint_not_found:['partial_coverage','src/clinic-reprint-cache.ts:loadClinicReprint'],
  clinic_reprint_unqualified:['policy_denial','src/clinic-reprint-cache.ts:loadClinicReprint'],
  clinic_reprint_unavailable:['endpoint_absence','src/paper-print-pdf.ts:get'],
  clinic_paper_not_retained:['partial_coverage','src/clinic-reprint-cache.ts:findClinicReprintByScope'],
  formative_source_incomplete:['partial_coverage','src/pc-executor.ts:formativeInputGaps'],
  // The LMS report request of one attempt (report.create 1 alone, a read; apps/academy/dc-gang-a/src/lms/paperPrintRead.ts).
  report_item_unverified:['contract_drift','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parseReportItem'],
  report_item_type_unqualified:['contract_drift','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parseReportItem'],
  report_item_student_name_invalid:['input_validation','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:reportItemForm'],
  report_item_student_name_unresolved:['input_validation','src/native-dailyrecord-backend.ts:readReportItem'],
  paper_print_mode_conflict:['input_validation','src/entity-surface-tools.ts:paperPrint'],
  paper_no_invalid:['input_validation','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:paperExamListForm'],
  paper_exam_sel_type_unqualified:['contract_drift','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parsePaperExamList'],
  paper_exam_list_unverified:['contract_drift','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parsePaperExamList'],
  paper_exam_list_empty:['partial_coverage','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parsePaperExamList'],
  paper_exam_list_too_large:['partial_coverage','apps/academy/dc-gang-a/src/lms/paperPrintRead.ts:parsePaperExamList'],
  paper_print_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],

  dailytest_header_upstream_not_configured:['endpoint_absence','src/neutral-server.ts:call'],
  dailytest_header_scope_conflict:['contract_drift','src/dailytest-header-route.ts:readDailyTestHeaders'],
  dailytest_header_identity_conflict:['contract_drift','src/dailytest-header-route.ts:readDailyTestHeaders'],
  dailytest_header_duplicate_field:['contract_drift','src/dailytest-header-route.ts:readDailyTestHeaders'],
  dailytest_header_selection_changed:['contract_drift','src/dailytest-header-route.ts:readDailyTestHeaders'],
  dailytest_header_offset_out_of_range:['policy_denial','src/dailytest-header-route.ts:readDailyTestHeaders'],
  dailytest_header_result_too_large:['partial_coverage','src/dailytest-header-route.ts:readDailyTestHeaders'],
  // The gated clinic write (specs/academy-mcp/gated-writes.md "Codes"); the reasons are refusals before any write unless a step says otherwise.
  wire_hash_mismatch:['contract_drift','apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts:wireSha256OfPage'],
  user_approval_required:['policy_denial','src/clinic-write-tools.ts:save'],
  review_token_invalid:['policy_denial','apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts:verifyReviewToken'],
  review_token_expired:['policy_denial','apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts:verifyReviewToken'],
  public_scope_forbidden:['policy_denial','apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts:qualifyClinicRequest'],
  ledger_unavailable:['upstream_unavailable','apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts:assertAvailable'],
  attempt_already_open:['policy_denial','apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts:acquireLock'],
  reconcile_blocks_retry:['policy_denial','src/clinic-write-tools.ts:save'],
  clinic_input_invalid:['input_validation','apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts:qualifyClinicRequest'],
  clinic_scope_unresolved:['contract_drift','apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts:parseWrongNoteResult'],
  clinic_response_unverified:['malformed_response','apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts:parseWriteResponse'],
  clinic_nothing_created:['partial_coverage','apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts:parseWriteResponse'],
  clinic_no_wrong_items:['partial_coverage','src/clinic-write-tools.ts:review'],
  clinic_readback_unverified:['malformed_response','src/clinic-write-tools.ts:save'],
  clinic_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  clinic_source_failed:['upstream_unavailable','src/clinic-write-tools.ts:save'],
  // The gated FA and unit-exam write (specs/academy-mcp/gated-writes.md "Codes"): the refusals of the review's reads and of each save step.
  class_target_deferred:['policy_denial','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:qualifyExamRequest'],
  target_not_found:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseStudentList'],
  target_lookup_unreadable:['malformed_response','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseStudentList'],
  invalid_item_order:['input_validation','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:qualifyItems'],
  too_many_items:['input_validation','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:qualifyItems'],
  course_paper_missing:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCoursePaperNo'],
  da_item_count:['contract_drift','src/exam-write-tools.ts:review'],
  option_not_on_page:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCreationPage'],
  make_college_missing:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCreationPage'],
  stage_conflict:['contract_drift','src/exam-write-tools.ts:save'],
  check_munhang_0:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_1:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_2:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_3:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_4:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_5:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_6:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_7:['contract_drift','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  check_munhang_unreadable:['malformed_response','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseCheckMunhang'],
  save_failed:['upstream_unavailable','src/exam-write-tools.ts:save'],
  assign_duplicate:['policy_denial','src/exam-write-tools.ts:save'],
  assign_validate_unreadable:['malformed_response','apps/academy/dc-gang-a/src/lms/examPaperWrite.ts:parseValidate'],
  assign_failed:['upstream_unavailable','src/exam-write-tools.ts:save'],
  exam_response_unverified:['malformed_response','src/exam-write-tools.ts:save'],
  exam_readback_unverified:['malformed_response','src/exam-write-tools.ts:save'],
  exam_route_class_mismatch:['policy_denial','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:examRequest'],
  exam_source_port_unavailable:['endpoint_absence','src/native-dailyrecord-backend.ts:sourcePort'],
  exam_source_failed:['upstream_unavailable','src/exam-write-tools.ts:save'],
  archived_book_no_unrecorded:['partial_coverage','src/book-key-resolver.ts:resolveBookKey'],
  prior_teacher_scope_forbidden:['policy_denial','apps/academy/dc-gang-a/src/lms/studentHistoryRead.ts:readDailyRecord'],
  write_forbidden:['policy_denial','apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts:assertSafeRead'],
  write_forbidden_direct_read:['policy_denial','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:directRead'],
  roster_answer_malformed:['malformed_response','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:parseRoster'],
  roster_answer_drift:['contract_drift','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:parseRoster'],
  roster_answer_unqualified:['malformed_response','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:parseRoster'],
  json_envelope_malformed:['malformed_response','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:parseEnvelope'],
  source_envelope_malformed:['malformed_response','apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:parseEnvelope'],
  item_label_not_found:['partial_coverage','src/item-answer-lookup.ts:lookup'],
  unknown_item_label:['partial_coverage','src/item-answer-lookup.ts:lookup'],

} as const satisfies Record<string,readonly [ReadFailureCategory,string]>;
const CAUSE_CLASSES=new Set<CauseClass>(['system_error','parser_drift','permission_block','no_data','invalid_input']);
const TRUSTED_LOCATOR=/^(?:src|apps\/academy\/dc-gang-a\/src\/lms)\/[A-Za-z0-9_.-]+\.(?:ts|mjs):[A-Za-z0-9_#.-]+$/;
const SAFE_CHECK_ENTRY=/^[A-Za-z0-9_.:/-]{1,96}$/;
export function causeClassOf(category:ReadFailureCategory,code:string):CauseClass{
  if(code.startsWith('roster_answer_')||code.includes('envelope')||code.includes('drift')||code.includes('malformed')||code.includes('unreadable'))return 'parser_drift';
  if(code==='authentication_required'||code==='source_authentication_failed'||code.endsWith('_authentication_required')||code==='fresh_authentication_attempt_required'||code==='source_login_challenge')return 'system_error';
  if(code==='prior_teacher_scope_forbidden'||code==='write_forbidden'||code==='write_forbidden_direct_read')return 'permission_block';
  if(code==='archived_book_no_unrecorded'||code==='item_label_not_found'||code==='unknown_item_label'||code==='student_name_not_found'||code==='historical_binding_missing'||code==='paper_print_list_empty'||code==='paper_exam_list_empty'||code==='native_student_name_unresolved')return 'no_data';
  switch(category){
    case 'authentication':
    case 'upstream_unavailable':
    case 'endpoint_absence':
      return 'system_error';
    case 'contract_drift':
    case 'malformed_response':
      return 'parser_drift';
    case 'policy_denial':
      return 'permission_block';
    case 'partial_coverage':
      return 'no_data';
    case 'input_validation':
    case 'identity_ambiguity':
      return 'invalid_input';
  }
}
function checkedFor(causeClass:CauseClass,code:string,evidenceLocator:string,sourceOperation?:string):string[]{
  if(code==='archived_book_no_unrecorded')return ['GetMyCourseList','getTextBookProgress','book-keys-cache','edu-academy-memory'];
  if(code==='authentication_required'||code==='source_authentication_failed'||code.endsWith('_authentication_required')||code==='fresh_authentication_attempt_required')return ['lms_session_cache','academy_authentication'];
  if(code.startsWith('roster_answer_'))return ['direct_roster_response'];
  if(code==='prior_teacher_scope_forbidden')return ['DayRecordServlet'];
  if(code==='write_forbidden'||code==='write_forbidden_direct_read')return ['lms_route_registry'];
  if(sourceOperation)return [sourceOperation];
  if(evidenceLocator)return [evidenceLocator];
  return [causeClass];
}
function nextActionFor(causeClass:CauseClass,code:string):string{
  if(code==='formative_source_incomplete')return 'The LMS prints this attempt as a formative report (report_type 17), and FaView answers no data for parts StudyQReport draws for it (failure.checked names them), so the PC is not used: the exe crashes on such input. Read the report without renderPdf (decoded view).';
  if(code==='report_item_unverified')return 'The LMS report request of the attempt answered another shape, attempt or student; nothing was rendered. Check the attempt (testingNo) and the student.';
  if(code==='report_item_type_unqualified')return 'The LMS prints this attempt as a report type this server does not render (only 16, 17, 18 and 20); nothing was rendered.';
  if(code==='report_item_student_name_invalid'||code==='report_item_student_name_unresolved')return 'The LMS report request needs the student\'s roster name; pass studentName (or a studentKey on the roster).';
  if(code==='clinic_paper_not_retained')return 'The LMS keeps no copy of a saved clinic paper (its print list has no paper key) and no reprint copy is held here; printing it again needs a new clinic save (academy_clinic_paper_review, then _save with printPdf and the teacher\'s approval). Never re-save without that approval.';
  if(code==='archived_book_no_unrecorded')return 'Supply bookNo alongside courseKey or verify textbook number in LMS.';
  if(code==='authentication_required'||code==='source_authentication_failed'||code.endsWith('_authentication_required')||code==='fresh_authentication_attempt_required'||code==='source_login_challenge')return 'Refresh the owner LMS session and retry the request.';
  if(code==='prior_teacher_scope_forbidden')return 'Verify teacher scope or inspect prior teacher records from direct course/assessment endpoints.';
  if(code==='write_forbidden'||code==='write_forbidden_direct_read')return 'Use a read-only route or invoke the gated review/save workflow with explicit user approval.';
  switch(causeClass){
    case 'system_error':return 'Verify upstream LMS/PC availability and retry once the service is healthy.';
    case 'parser_drift':return 'Inspect the upstream response shape against the parser contract and update the adapter before retrying.';
    case 'permission_block':return 'Check teacher scope or approval requirements; do not bypass write or cross-teacher boundaries.';
    case 'no_data':return 'Verify the student, book, label, or date range and supply explicit keys if the record is archived.';
    case 'invalid_input':return 'Fix the invalid or ambiguous input parameters and re-submit the request.';
  }
}
export function structuredFailure(params:{status?:'unavailable'|'refused';causeClass:CauseClass;reasonCode:string;checked:readonly string[];nextAction:string;evidenceLocator?:string}):StructuredFailure{
  return {
    status:params.status??'refused',
    causeClass:params.causeClass,
    reasonCode:params.reasonCode,
    checked:[...params.checked],
    nextAction:params.nextAction,
    ...(params.evidenceLocator?{evidenceLocator:params.evidenceLocator}:{}),
    automaticRetryAllowed:false,
  };
}
export class AcademyReadFailure extends Error {
  constructor(readonly category:ReadFailureCategory,readonly code:string,readonly evidenceLocator:string,cause?:unknown){super(code,{cause});}
}
export type ReleaseBaseFailureReason='relative_path'|'noncanonical_path'|'not_directory'|'writable_by_others'|'owner_mismatch';
export class ReleaseBaseUnqualified extends Error {
  constructor(readonly reason:ReleaseBaseFailureReason){super('release_base_unqualified');}
}
/** Public error text is a finite domain catalog, never an upstream message pattern. */
export function publicReadFailure(error:unknown,fallback='source_read_unavailable',depth=0): {category:ReadFailureCategory;causeClass:CauseClass;code:string;evidenceLocator:string;checked:string[];nextAction:string;automaticRetryAllowed:false;reason?:ReleaseBaseFailureReason;sourceHttpStatus?:number;sourceOperation?:string;cause?:unknown;origin?:{module:string;line:number;column:number};errorKind?:string;errorSha256?:string}{
  const frames=error instanceof Error?error.stack?.split('\n').slice(1).join('\n')??'':'';
  const frame=/(?:\/|\()((?:academy-client|dailyrecord-server|server|neutral-server|native-dailyrecord-backend|dailyrecord|prestudyRead|textbookCatalogRead|cismWeeklyProtocol|academyHttpClient|examPaperWrite|native-pool-backend|native-pool-socket|tool-audit)\.(?:mjs|ts)):(\d{1,8}):(\d{1,6})/.exec(frames);
  const origin=frame?{module:frame[1],line:Number(frame[2]),column:Number(frame[3])}:undefined;
  const diagnostics={...(origin?{origin}:{}),...(error instanceof Error?{errorKind: error instanceof TypeError?'TypeError':error instanceof RangeError?'RangeError':error instanceof SyntaxError?'SyntaxError':'Error',errorSha256:createHash('sha256').update(error.name+'\0'+error.message).digest('hex')}:{})};
  const detail=error as {httpStatus?:unknown;sourceOperation?:unknown;evidenceLocator?:unknown;causeClass?:unknown}|null;
  const http=typeof detail?.httpStatus==='number'&&Number.isInteger(detail.httpStatus)&&detail.httpStatus>=400&&detail.httpStatus<=599?{sourceHttpStatus:detail.httpStatus}:{};
  const operations=new Set(['lms_schedule_read','login_document','login_submission','owned_source_request','cism_weekly_read','cism_field_save','textbook_answer_catalog','getTextBookProgress','day_record_group_selector']);
  const operation=typeof detail?.sourceOperation==='string'&&operations.has(detail.sourceOperation)?{sourceOperation:detail.sourceOperation}:{};
  const locatorOverride=typeof detail?.evidenceLocator==='string'&&TRUSTED_LOCATOR.test(detail.evidenceLocator)?detail.evidenceLocator:undefined;
  const causeOverride=typeof detail?.causeClass==='string'&&CAUSE_CLASSES.has(detail.causeClass as CauseClass)?detail.causeClass as CauseClass:undefined;
  const finish=(category:ReadFailureCategory,code:string,evidenceLocator:string,extra:Record<string,unknown>={})=>{
    const resolvedLocator=locatorOverride??evidenceLocator;
    const causeClass=causeOverride??causeClassOf(category,code);
    return {
      category,
      causeClass,
      code,
      evidenceLocator:resolvedLocator,
      checked:checkedFor(causeClass,code,resolvedLocator,operation.sourceOperation),
      nextAction:nextActionFor(causeClass,code),
      automaticRetryAllowed:false as const,
      ...diagnostics,
      ...extra,
    };
  };
  if(error instanceof ReleaseBaseUnqualified)
    return finish('policy_denial','release_base_unqualified',catalog.release_base_unqualified[1],{reason:error.reason});
  if(error instanceof AcademyReadFailure && error.code==='source_authentication_failed')
    return finish('authentication',error.code,catalog.source_authentication_failed[1],error.cause&&depth<2?{cause:publicReadFailure(error.cause,'source_cause_unclassified',depth+1)}:{});
  if(error instanceof Error && (error.name==='StaleSessionError' || error.message==='authentication_required'))
    return finish('authentication','authentication_required',catalog.authentication_required[1],{...http,...operation});
  if(error instanceof z.ZodError || error instanceof SyntaxError)
    return finish('malformed_response','source_response_malformed','academy-mcp:response-contract');
  const code=error instanceof Error&&Object.hasOwn(catalog,error.message)?error.message as keyof typeof catalog:null;
  return code?finish(catalog[code][0],code,catalog[code][1],{...http,...operation}):
    finish('upstream_unavailable',fallback,'academy-mcp:owner-read-boundary');
}
export function readFailureResult(error:unknown,fallback:string){
  const failure=publicReadFailure(error,fallback);return {reasonCode:failure.code,failure};
}
/** Re-project a failure across process boundaries without trusting exception text, locators or arbitrary fields. */
export function publicFailureFromData(value:unknown,depth=0):ReturnType<typeof publicReadFailure>{
 const v=value as Record<string,unknown>|null;
 const {origin:_origin,errorKind:_kind,errorSha256:_hash,...base}=publicReadFailure(Object.assign(Error(typeof v?.code==='string'?v.code:''),{httpStatus:v?.sourceHttpStatus,sourceOperation:v?.sourceOperation,evidenceLocator:v?.evidenceLocator,causeClass:v?.causeClass}),'upstream_tool_error');
 const origin=v?.origin as {module?:unknown;line?:unknown;column?:unknown}|undefined;
 const modules=new Set(['academy-client.mjs','dailyrecord-server.mjs','server.mjs','neutral-server.ts','native-dailyrecord-backend.ts','dailyrecord.ts','prestudyRead.ts','textbookCatalogRead.ts','cismWeeklyProtocol.ts','academyHttpClient.ts','examPaperWrite.ts','native-pool-backend.ts','native-pool-socket.ts','tool-audit.ts']);
 const checked=Array.isArray(v?.checked)&&v.checked.length>0&&v.checked.slice(0,12).every(x=>typeof x==='string'&&SAFE_CHECK_ENTRY.test(x))?v.checked.slice(0,12) as string[]:base.checked;
 return {...base,checked,...(origin&&typeof origin.module==='string'&&modules.has(origin.module)&&Number.isSafeInteger(origin.line)&&Number(origin.line)>0&&Number.isSafeInteger(origin.column)&&Number(origin.column)>0?{origin:origin as {module:string;line:number;column:number}}:{}),
  ...(typeof v?.errorSha256==='string'&&/^[a-f0-9]{64}$/.test(v.errorSha256)?{errorSha256:v.errorSha256}:{}),
  ...(typeof v?.errorKind==='string'&&['Error','TypeError','RangeError','SyntaxError'].includes(v.errorKind)?{errorKind:v.errorKind}:{}),
  ...(v?.cause&&depth<2?{cause:publicFailureFromData(v.cause,depth+1)}:{})};
}
