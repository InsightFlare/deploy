# Deployment analytics

The production Deploy frontend sends first-party custom events to InsightFlare.
The existing install/update/configure/uninstall funnel event names are retained.

| Event | Meaning / properties |
| --- | --- |
| `deploy_oauth_started`, `deploy_oauth_connected`, `deploy_oauth_failed` | Authorization reason (initial, reader_scope, reconnect); elapsed_ms on return when known. |
| `deploy_overview_loaded`, `deploy_overview_failed` | Preflight latency, deployment/AE state, blocker count and machine-readable blocker codes, or controlled error code/status. |
| `deploy_{mode}_plan_ready` | First ready plan snapshot in the existing deduplication window: domain selection, AE setup, migration counts, resource create/reuse, legacy adoption and migration flags where applicable. Uninstall records resource categories/counts. |
| `deploy_{mode}_started` | Actual submitted choices, including password mode (never the password); uninstall records cleanup or installation. |
| `deploy_step_settled` | A committed step transition: mode, step, status, machine-readable code, cumulative execution_ms and attempts. Skipped current-version steps have zero attempts/time. |
| `deploy_{mode}_succeeded`, `deploy_run_failed` | Run outcome, domain and AE reader results, Worker activation/upload indicators, migration count, warnings, health retries, rollback, elapsed_ms and execution_ms. Failure also includes the failed step and code. Install outcomes record password mode and Worker readiness (including reused Workers). |
| `deploy_run_retried` | Retry accepted, previous failed step/code. |
| `deploy_start_failed`, `deploy_advance_failed`, `deploy_uninstall_preview_failed` | API failures before/around execution, controlled error code and HTTP status. |
| `deploy_star_clicked`, `deploy_dashboard_opened` | Clicks on the GitHub repository or deployed instance from the success screen; mode only. A repository click does not prove a star was added. |
| `deploy_run_dismissed`, `deploy_run_finished`, `deploy_password_saved` | Successful wizard actions; no credentials are included. |

All durations are milliseconds, with JSON numeric values. Run elapsed_ms spans
creation to the settled result, including user/network/polling gaps; execution_ms
sums actual server step execution intervals and excludes gaps between advances.
Step timing is cumulative across retries and multi-advance tasks, so repeated
settlements of a failed/retried step must not be summed as independent durations.
The execution_complete flag distinguishes legacy partial timing. A succeeded run
can still contain warnings. Plan attributes are snapshots; started events reflect
submitted options, and outcome events reflect observed results.

Analytics is best-effort client delivery; it is not an authoritative audit log.
Payloads are built from explicit categories, flags, numeric counts/timings and
machine-readable codes. Do not send account/resource IDs, domain names, URLs,
passwords, tokens, free-form error messages or note parameters.
Failure and settled-step events can include fixed allow-listed error_reason, numeric cf_error_code, upstream_http_status, and fixed allow-listed cf_operation (when known); these are not raw error messages or account identifiers.
