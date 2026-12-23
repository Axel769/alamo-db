//! Execution of a batch: split, per-statement streaming, outcomes (§6.4, §7).

use std::sync::Arc;
use std::time::{Duration, Instant};

use alamo_core::classify::{txn_control, Rules};
use alamo_core::error::{DbError, ErrorCategory, Severity};
use alamo_core::result_set::ResultSetState;
use alamo_core::splitter::split_statements;
use alamo_core::stream::{FetchOptions, StreamEvent};
use tokio::sync::mpsc;

use crate::driver::{DbConn, SavepointStep};
use crate::events::{state_str, ColumnOut, ErrorOut, ExecEvent, OutcomeOut};
use crate::export::{ExportFile, ExportJob, ExportTarget};
use crate::plan::{read_plan, PlanFormat};
use crate::registry::{ExecState, LiveResult, Registry};
use crate::txn::TxnTracker;
use crate::{ErrorDecision, OnError};

/// Event emission callback: the `app` crate implements it on the tauri
/// channel; tests implement it on a `Vec`.
pub type Emit = Arc<dyn Fn(ExecEvent) + Send + Sync>;

/// Transaction context (§9.7): present only for user SQL on the sticky
/// connection — the auxiliary lanes stay in auto-commit.
pub struct TxnCtx {
    pub tracker: Arc<TxnTracker>,
    /// Manual commit (prod, or the toolbar switch): with no transaction
    /// open, implicit `BEGIN` before the first statement that writes or
    /// locks rows (§9.7 smart commit, `TxnTracker::needs_begin`). A separate
    /// statement of the app — user SQL is never rewritten (§5.2).
    pub manual: bool,
}

/// Settings of an execution: fetch options, pause watchdog and the optional
/// transaction context (§9.7, sticky only).
pub struct ExecConfig {
    pub opts: FetchOptions,
    pub pause_timeout: Duration,
    pub txn: Option<TxnCtx>,
    /// Read-only on PG: the batch runs inside the app's `BEGIN READ ONLY` …
    /// `COMMIT`. The session variable `default_transaction_read_only` can be
    /// switched off by any `set_config` inside a SELECT; the READ ONLY of an
    /// already started transaction cannot.
    pub read_only_txn: bool,
    /// Direct export (§5): the rows of every statement go to disk as they
    /// arrive instead of into the registry.
    pub export: Option<ExportJob>,
    /// A failed statement with more after it (§6.4).
    pub on_error: OnError,
    /// "Explain plan" (§9.5.5): the statement runs behind this EXPLAIN and
    /// its answer is read into a tree.
    pub explain: Option<PlanFormat>,
}

/// RAII guard on the state machine of §7.2: if the `run_execution` task dies
/// without a terminal outcome (panic in the emit callback, driver bug, task
/// dropped by `Registry::abort_all`), the entry would stay non-terminal and
/// the lane busy forever. On Drop, an execution still open ends `Cancelled`
/// if a cancel was asked, `Failed` otherwise, and the UI gets `Finished`
/// (not during a panic: the emit itself may be what panicked). With a
/// terminal outcome already written it is a no-op.
struct ExecGuard {
    registry: Arc<Registry>,
    exec_id: u64,
    emit: Emit,
}

impl Drop for ExecGuard {
    fn drop(&mut self) {
        let state = match self.registry.exec_state(self.exec_id) {
            Some(s) if s.is_terminal() => return,
            Some(ExecState::Cancelling) => ExecState::Cancelled,
            _ => ExecState::Failed,
        };
        self.registry.set_exec_state(self.exec_id, state);
        if !std::thread::panicking() {
            (self.emit)(ExecEvent::Finished {
                exec_id: self.exec_id,
                state: state.as_str(),
            });
        }
    }
}

/// Starts `run_execution` in its own task, which the registry can drop
/// (`Registry::abort_all`).
pub fn spawn_execution(
    conn: DbConn,
    registry: Arc<Registry>,
    exec_id: u64,
    sql: String,
    cfg: ExecConfig,
    emit: Emit,
) {
    let task = tokio::spawn(run_execution(
        conn,
        Arc::clone(&registry),
        exec_id,
        sql,
        cfg,
        emit,
    ));
    registry.set_task(exec_id, task.abort_handle());
}

/// The implicit `BEGIN` of the manual-commit regime (§9.7). `false` = it
/// failed, and the error has reached the UI as a notice of statement `index`.
async fn implicit_begin(
    conn: &DbConn,
    opts: &FetchOptions,
    tracker: &TxnTracker,
    emit: &Emit,
    exec_id: u64,
    index: u32,
) -> bool {
    let (_ctl, mut ctl_rx) = mpsc::channel(1);
    let error = match conn
        .execute_streaming("BEGIN", opts, &mut ctl_rx, &mut |_| {})
        .await
    {
        Ok(out) => match out.error {
            None => {
                tracker.apply_statement("BEGIN", true, out.in_transaction, None);
                return true;
            }
            Some(e) => e,
        },
        Err(e) => *e,
    };
    emit(ExecEvent::Notice {
        exec_id,
        index,
        notice: ErrorOut::from(&error),
    });
    false
}

/// Runs the whole batch. To be launched in a dedicated task; the exec_id has
/// already been handed to the caller (§8: `execute` returns immediately).
async fn run_execution(
    conn: DbConn,
    registry: Arc<Registry>,
    exec_id: u64,
    sql: String,
    cfg: ExecConfig,
    emit: Emit,
) {
    let _guard = ExecGuard {
        registry: Arc::clone(&registry),
        exec_id,
        emit: Arc::clone(&emit),
    };
    let ExecConfig {
        opts,
        pause_timeout,
        txn,
        read_only_txn,
        export,
        on_error,
        explain,
    } = cfg;
    let caps = conn.dialect().capabilities();
    let mut statements = split_statements(&sql, caps.backslash_escapes);
    // §9.5.5: the EXPLAIN goes in front of the statement, and the error
    // positions come back to the statement's own text.
    let prefix_chars = explain.map_or(0, |f| f.prefix().chars().count() as u32);
    if let Some(f) = explain {
        for s in &mut statements {
            s.sql.insert_str(0, f.prefix());
        }
    }
    emit(ExecEvent::Started {
        exec_id,
        char_offsets: statements.iter().map(|s| s.origin.char_offset).collect(),
    });
    registry.set_exec_state(exec_id, ExecState::Running);

    // §5.1: the row pause belongs to the last statement only. A paused
    // result set keeps the connection, so a pause in the middle of a script
    // would hold every statement after it until someone scrolls a grid.
    let unpaged = FetchOptions {
        pause_after_rows: None,
        ..opts.clone()
    };
    // §5: a direct export keeps nothing, so nothing pauses it, rows or bytes.
    let unbounded = FetchOptions {
        soft_budget_bytes: None,
        ..unpaged.clone()
    };
    let mut files_written = 0usize;

    // Stop here: the statements after it are Skipped.
    let mut batch_failed = false;
    // Statements that failed while the script went on (§6.4).
    let mut failures = 0usize;
    // "Skip all": the next failures of this script go on without asking.
    let mut skip_all = false;
    // §6.4: on PG a failed statement aborts the open transaction, so a
    // script that may go on puts a savepoint before each of its statements
    // inside a transaction; `savepoint` = one is set now.
    let use_savepoints = on_error != OnError::Stop && statements.len() > 1 && caps.error_aborts_txn;
    let rules = Rules::from(&caps);
    let mut savepoint = false;
    // Cancellation also observed locally: the registry may prune the
    // terminal entry as soon as another execution starts, and this task
    // must not resume executing because `exec_state` answers `None`.
    let mut batch_cancelled = false;
    let mut skip_from: Option<usize> = None;

    // If the read-only transaction does not start, nothing starts: never
    // execute outside a safety net the user believes is in place.
    let mut read_only_open = false;
    if read_only_txn && !batch_failed {
        match conn.begin_read_only_txn().await {
            Ok(()) => read_only_open = true,
            Err(e) => {
                emit(ExecEvent::Notice {
                    exec_id,
                    index: 0,
                    notice: ErrorOut::from(&*e),
                });
                batch_failed = true;
            }
        }
    }

    let mut i = 0;
    while i < statements.len() {
        let stmt = &statements[i];
        let index = i as u32;
        // Stop at the first error (§6.4) or cancellation: the rest is Skipped,
        // each statement with its own outcome, never an aggregate.
        let cancelling = matches!(
            registry.exec_state(exec_id),
            Some(ExecState::Cancelling) | Some(ExecState::Cancelled)
        );
        if batch_failed || batch_cancelled || cancelling {
            skip_from = Some(i);
            break;
        }
        // §9.7 smart commit: the implicit BEGIN goes right before the first
        // statement that needs it, so the SELECTs before it see current data.
        // If it fails (dead connection), this statement and the rest are
        // Skipped: never run outside a transaction what the user expects to
        // be protected.
        if let Some(ctx) = txn.as_ref().filter(|c| c.manual) {
            if ctx.tracker.needs_begin(&stmt.sql)
                && !implicit_begin(&conn, &opts, &ctx.tracker, &emit, exec_id, index).await
            {
                batch_failed = true;
                skip_from = Some(i);
                break;
            }
        }

        if use_savepoints {
            let in_txn = read_only_open || txn.as_ref().is_some_and(|c| c.tracker.is_open());
            // The user's own transaction control runs without ours around
            // it: a COMMIT or a ROLLBACK TO would take it away anyway.
            let step = if txn_control(&stmt.sql, rules).is_some() {
                savepoint.then_some(SavepointStep::Release)
            } else {
                in_txn.then_some(SavepointStep::Set { replace: savepoint })
            };
            if let Some(step) = step {
                savepoint = matches!(step, SavepointStep::Set { .. })
                    && savepoint_step(&conn, step, &emit, exec_id, index).await;
            }
        }

        emit(ExecEvent::StatementStarted { exec_id, index });
        let started = Instant::now();

        let (control_tx, mut control_rx) = mpsc::channel(4);
        registry.set_control(exec_id, control_tx);

        // State shared between the driver loop (sync callback) and this task.
        let mut live: Option<(u64, LiveResult)> = None;
        // Last wire total seen: the driver reports the TOTAL of the
        // statement, the result set gets the per-chunk delta.
        let mut wire_seen: u64 = 0;
        let registry_cb = Arc::clone(&registry);
        let emit_cb = Arc::clone(&emit);
        let conn_cb = conn.clone();

        // Direct export: the file of this statement, opened when its
        // columns arrive, and the error that stopped the writing, if any.
        let mut file: Option<ExportFile> = None;
        let mut write_error: Option<std::io::Error> = None;
        let file_path = export
            .as_ref()
            .map(|job| job.path_for(i, statements.len(), &stmt.sql));

        let dialect = conn.dialect();
        let stmt_opts = if export.is_some() {
            &unbounded
        } else if i + 1 < statements.len() {
            &unpaged
        } else {
            &opts
        };
        let outcome = conn
            .execute_streaming(&stmt.sql, stmt_opts, &mut control_rx, &mut |ev| match ev {
                StreamEvent::Schema { schema, .. } => {
                    if schema.is_empty() {
                    } else if let (Some(job), Some(path)) = (&export, &file_path) {
                        match ExportFile::create(path.clone(), schema, dialect.as_ref(), &job.opts)
                        {
                            Ok(f) => file = Some(f),
                            // The disk says no: the statement stops here.
                            Err(e) => {
                                write_error = Some(e);
                                registry_cb.budget_stop(exec_id);
                            }
                        }
                    } else {
                        let l = LiveResult::new(Arc::clone(&schema));
                        let result_id = registry_cb.new_result(l.clone());
                        registry_cb.set_live(exec_id, l.clone());
                        emit_cb(ExecEvent::Schema {
                            exec_id,
                            index,
                            result_id,
                            columns: schema
                                .iter()
                                .map(|m| ColumnOut::new(m, dialect.column_kind(&m.native_type)))
                                .collect(),
                        });
                        live = Some((result_id, l));
                    }
                }
                StreamEvent::Chunk {
                    chunk,
                    stats,
                    rows_total,
                    layout_bytes_total,
                    wire_bytes_total,
                } => {
                    if let Some(f) = file.as_mut().filter(|_| write_error.is_none()) {
                        match f.write_chunk(dialect.as_ref(), chunk, stats) {
                            Ok(()) => emit_cb(ExecEvent::Exported {
                                exec_id,
                                index,
                                rows: rows_total,
                            }),
                            Err(e) => {
                                write_error = Some(e);
                                registry_cb.budget_stop(exec_id);
                            }
                        }
                    } else if let Some((result_id, l)) = &live {
                        // Saturating: robust to a total restarting from
                        // zero, never an inflated delta.
                        let delta = wire_bytes_total.saturating_sub(wire_seen);
                        wire_seen = wire_bytes_total;
                        l.push_chunk(chunk, stats, delta);
                        emit_cb(ExecEvent::Rows {
                            exec_id,
                            result_id: *result_id,
                            rows: rows_total,
                            layout_bytes: layout_bytes_total,
                        });
                    }
                    drain_notices(&conn_cb, &emit_cb, exec_id, index);
                }
                StreamEvent::BudgetReached {
                    rows,
                    layout_bytes,
                    by_rows,
                } => {
                    if let Some((result_id, l)) = &live {
                        l.set_state(ResultSetState::Paused);
                        emit_cb(ExecEvent::BudgetPaused {
                            exec_id,
                            result_id: *result_id,
                            rows,
                            layout_bytes,
                            by_rows,
                        });
                        // §5.1: a paused fetch keeps the portal and its
                        // implicit transaction open, which blocks vacuum on
                        // the server. If the user does not answer the banner
                        // within the timeout, the fetch stops by itself
                        // (= "Stop": partial rows kept, truncated state).
                        let gen = registry_cb.mark_paused(exec_id);
                        let reg = Arc::clone(&registry_cb);
                        let em = Arc::clone(&emit_cb);
                        tokio::spawn(async move {
                            tokio::time::sleep(pause_timeout).await;
                            if reg.is_still_paused(exec_id, gen) {
                                em(ExecEvent::Notice {
                                    exec_id,
                                    index,
                                    notice: ErrorOut::from(&pause_timeout_notice(pause_timeout)),
                                });
                                reg.budget_stop(exec_id);
                            }
                        });
                    }
                }
            })
            .await
            .map_err(|e| *e);

        // Direct export: the file closes according to how the statement
        // ended. Complete, it takes its name; otherwise the `.part` stays and
        // the user is told where the rows written so far are.
        let mut exported: Option<(std::path::PathBuf, u64)> = None;
        // Rows in the `.part` of an export that stopped before its end.
        let mut partial: Option<u64> = None;
        let outcome = match (write_error, file) {
            (Some(e), partial) => {
                let written = partial.map(|f| {
                    files_written += 1;
                    f.abandon()
                });
                Err(match written {
                    Some((part, rows)) => DbError::internal(format!(
                        "writing the export failed after {rows} rows: {e}. \
                         The rows written are in {}",
                        part.display()
                    )),
                    None => DbError::internal(format!("cannot write the export: {e}")),
                })
            }
            (None, Some(f)) => {
                files_written += 1;
                let whole = matches!(
                    &outcome,
                    Ok(o) if o.error.is_none() && o.state == ResultSetState::Complete
                );
                if whole {
                    match f.complete() {
                        Ok(done) => {
                            exported = Some(done);
                            outcome
                        }
                        Err((part, e)) => Err(DbError::internal(format!(
                            "the export is complete, but its file could not take its name \
                             (open in another program?): {e}. It is in {}",
                            part.display()
                        ))),
                    }
                } else {
                    let (part, rows) = f.abandon();
                    partial = Some(rows);
                    emit(ExecEvent::Notice {
                        exec_id,
                        index,
                        notice: ErrorOut::from(&incomplete_export_notice(rows, &part)),
                    });
                    outcome
                }
            }
            (None, None) => outcome,
        };

        drain_notices(&conn, &emit, exec_id, index);
        // §11: in MySQL warnings are requested with SHOW WARNINGS, after a
        // successful statement (after an error the queue holds the error
        // itself; after a stop, the `KILL QUERY` that freed the connection).
        if outcome
            .as_ref()
            .map(|o| o.error.is_none() && o.state == ResultSetState::Complete)
            .unwrap_or(false)
        {
            let unseen = outcome.as_ref().map_or(0, |o| o.sets_not_shown);
            if unseen > 0 {
                emit(ExecEvent::Notice {
                    exec_id,
                    index,
                    notice: ErrorOut::from(&sets_notice(unseen + 1)),
                });
            }
            for w in conn.post_statement_warnings().await {
                emit(ExecEvent::Notice {
                    exec_id,
                    index,
                    notice: ErrorOut::from(&w),
                });
            }
        }
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;

        // §9.7: the transaction state is updated at every statement — truth
        // from the protocol when available (MySQL), txn control tracking
        // otherwise (PG). Cancelled or failed statement = not succeeded.
        if let Some(ctx) = &txn {
            let (ok, srv, rows) = match &outcome {
                Ok(o) => (o.error.is_none(), o.in_transaction, o.rows_affected),
                Err(_) => (false, None, None),
            };
            ctx.tracker.apply_statement(&stmt.sql, ok, srv, rows);
        }

        let mut failed = false;
        match outcome {
            Err(e) => {
                // If the `Schema` had already arrived, the `LiveResult` exists
                // and must be closed HERE: otherwise it would stay `Streaming`
                // forever in the registry. Partial rows are kept, marked (§7.3).
                let mut db = e;
                db.statement = Some(stmt.origin.clone());
                unprefix_position(&mut db, prefix_chars);
                let outcome = if cancelled_via_transport(&registry, exec_id, &db) {
                    let (result_id, rows) = match &live {
                        Some((id, l)) => {
                            l.finish(ResultSetState::PartialCancelled, Some(db));
                            (Some(*id), registry.result(*id).map_or(0, |r| r.rows()))
                        }
                        None => (None, partial.unwrap_or(0)),
                    };
                    registry.set_exec_state(exec_id, ExecState::Cancelled);
                    batch_cancelled = true;
                    OutcomeOut::Cancelled { result_id, rows }
                } else {
                    // `Truncated`: the same state the drivers give to a
                    // stream closed by a non-cancellation error (§7.3).
                    if let Some((_, l)) = &live {
                        l.finish(ResultSetState::Truncated, Some(db.clone()));
                    }
                    failed = true;
                    OutcomeOut::Failed {
                        error: ErrorOut::from(&db),
                    }
                };
                emit(ExecEvent::StatementFinished {
                    exec_id,
                    index,
                    outcome,
                    elapsed_ms,
                });
            }
            Ok(out) => {
                let outcome_out = match (out.error, &live) {
                    (Some(mut db), l) => {
                        db.statement = Some(stmt.origin.clone());
                        unprefix_position(&mut db, prefix_chars);
                        if db.is_cancellation() || cancelled_via_transport(&registry, exec_id, &db)
                        {
                            let (result_id, rows) = match l {
                                Some((id, l)) => {
                                    l.finish(ResultSetState::PartialCancelled, Some(db));
                                    (Some(*id), registry.result(*id).map_or(0, |r| r.rows()))
                                }
                                None => (None, partial.unwrap_or(0)),
                            };
                            registry.set_exec_state(exec_id, ExecState::Cancelled);
                            batch_cancelled = true;
                            OutcomeOut::Cancelled { result_id, rows }
                        } else {
                            // SQL error with the stream started: the chunks
                            // already built stay readable, marked (§7.3).
                            if let Some((_, l)) = l {
                                l.finish(out.state, Some(db.clone()));
                            }
                            failed = true;
                            OutcomeOut::Failed {
                                error: ErrorOut::from(&db),
                            }
                        }
                    }
                    (None, Some((result_id, l))) => {
                        l.finish(out.state, None);
                        if out.state == ResultSetState::PartialCancelled {
                            registry.set_exec_state(exec_id, ExecState::Cancelled);
                            batch_cancelled = true;
                            OutcomeOut::Cancelled {
                                result_id: Some(*result_id),
                                rows: out.stats.rows,
                            }
                        } else {
                            if let Some(format) = explain {
                                emit_plan(format, l, &emit, exec_id, index);
                            }
                            OutcomeOut::RowSet {
                                result_id: *result_id,
                                rows: out.stats.rows,
                                state: state_str(out.state),
                            }
                        }
                    }
                    (None, None) => match (exported, partial, out.rows_affected) {
                        (Some((path, rows)), _, _) => OutcomeOut::Exported {
                            rows,
                            path: path.display().to_string(),
                        },
                        // Stopped by the user while the rows were going to
                        // the file: the drivers report it as a state, not
                        // as an error.
                        (None, Some(rows), _) => {
                            registry.set_exec_state(exec_id, ExecState::Cancelled);
                            batch_cancelled = true;
                            OutcomeOut::Cancelled {
                                result_id: None,
                                rows,
                            }
                        }
                        (None, None, affected) => {
                            // One statement, one file, and no rows came: say
                            // so, or the missing file looks like a failure.
                            if matches!(
                                export.as_ref().map(|job| &job.target),
                                Some(ExportTarget::File(_))
                            ) {
                                emit(ExecEvent::Notice {
                                    exec_id,
                                    index,
                                    notice: ErrorOut::from(&nothing_to_export_notice()),
                                });
                            }
                            match affected {
                                Some(n) => OutcomeOut::Affected { rows: n },
                                None => OutcomeOut::Void,
                            }
                        }
                    },
                };
                emit(ExecEvent::StatementFinished {
                    exec_id,
                    index,
                    outcome: outcome_out,
                    elapsed_ms,
                });
            }
        }

        if failed {
            // Undone first, so whatever the answer the transaction is usable.
            if savepoint {
                savepoint = savepoint_step(&conn, SavepointStep::Undo, &emit, exec_id, index).await;
            }
            let decision = if i + 1 == statements.len() {
                ErrorDecision::Stop
            } else {
                let in_txn = read_only_open || txn.as_ref().is_some_and(|c| c.tracker.is_open());
                let wait = in_txn.then_some(pause_timeout);
                decide_on_error(&registry, &emit, exec_id, index, on_error, skip_all, wait).await
            };
            match decision {
                ErrorDecision::Stop => batch_failed = true,
                ErrorDecision::Skip => failures += 1,
                ErrorDecision::SkipAll => {
                    failures += 1;
                    skip_all = true;
                }
                ErrorDecision::Retry => continue,
            }
        }
        i += 1;
    }

    // The script ended with the transaction open: ours goes, the user's
    // stays. After a cancel the transaction may be aborted or gone.
    if savepoint && !batch_cancelled {
        savepoint_step(&conn, SavepointStep::Release, &emit, exec_id, 0).await;
    }

    // Statements that never started, each with its own outcome (§6.4).
    if let Some(from) = skip_from {
        for i in from..statements.len() {
            emit(ExecEvent::StatementFinished {
                exec_id,
                index: i as u32,
                outcome: OutcomeOut::Skipped,
                elapsed_ms: 0.0,
            });
        }
    }

    // Closing the read-only transaction: COMMIT even after an error (on an
    // aborted transaction it is equivalent to ROLLBACK). After a
    // cancellation the connection may be dead: no noise.
    if read_only_open {
        if let Err(e) = conn.end_read_only_txn().await {
            if !batch_cancelled {
                emit(ExecEvent::Notice {
                    exec_id,
                    index: 0,
                    notice: ErrorOut::from(&*e),
                });
            }
        }
    }

    if let Some(job) = &export {
        job.discard_unused(files_written);
    }

    // `batch_cancelled` also covers the entry already pruned by the registry:
    // the outcome towards the UI stays "cancelled" even if `exec_state` is `None`.
    let final_state = if batch_cancelled
        || matches!(
            registry.exec_state(exec_id),
            Some(ExecState::Cancelling) | Some(ExecState::Cancelled)
        ) {
        ExecState::Cancelled
    } else if batch_failed || failures > 0 {
        ExecState::Failed
    } else {
        ExecState::Completed
    };
    registry.set_exec_state(exec_id, final_state);
    emit(ExecEvent::Finished {
        exec_id,
        state: final_state.as_str(),
    });
}

/// The EXPLAIN went in front of the statement (§9.5.5): an error position
/// counts from the statement's own start again, or goes if it fell in the
/// EXPLAIN itself.
fn unprefix_position(db: &mut DbError, prefix_chars: u32) {
    if prefix_chars == 0 {
        return;
    }
    db.position = db.position.take().and_then(|mut p| {
        p.char_offset_in_statement = p.char_offset_in_statement.checked_sub(prefix_chars)?;
        (p.char_offset_in_statement > 0).then_some(p)
    });
}

/// The rows of the EXPLAIN, read into the tree the UI draws (§9.5.5). A
/// plan that cannot be read is said as a notice: the rows stay in the grid.
fn emit_plan(format: PlanFormat, l: &LiveResult, emit: &Emit, exec_id: u64, index: u32) {
    let columns: Vec<String> = l.schema().iter().map(|c| c.name.clone()).collect();
    let rows: Vec<Vec<Option<String>>> = (0..l.phys_rows()).map(|r| l.row_values(r)).collect();
    match read_plan(format, &columns, &rows) {
        Ok(plan) => emit(ExecEvent::Plan {
            exec_id,
            index,
            plan,
        }),
        Err(e) => {
            let mut db = DbError::internal(e);
            db.severity = Severity::Warning;
            emit(ExecEvent::Notice {
                exec_id,
                index,
                notice: ErrorOut::from(&db),
            });
        }
    }
}

/// One step of the per-statement savepoint (§6.4). `false` = it failed and
/// the error reached the UI as a notice: no savepoint is set any more.
async fn savepoint_step(
    conn: &DbConn,
    step: SavepointStep,
    emit: &Emit,
    exec_id: u64,
    index: u32,
) -> bool {
    match conn.statement_savepoint(step).await {
        Ok(()) => true,
        Err(e) => {
            emit(ExecEvent::Notice {
                exec_id,
                index,
                notice: ErrorOut::from(&*e),
            });
            false
        }
    }
}

/// What a script does after its statement `index` failed (§6.4). `Ask`
/// waits for the user; with a transaction open, at most `wait`, like a
/// paused fetch (§5.1), and then it stops.
async fn decide_on_error(
    registry: &Registry,
    emit: &Emit,
    exec_id: u64,
    index: u32,
    policy: OnError,
    skip_all: bool,
    wait: Option<Duration>,
) -> ErrorDecision {
    match policy {
        OnError::Stop => return ErrorDecision::Stop,
        OnError::Continue => return ErrorDecision::Skip,
        OnError::Ask if skip_all => return ErrorDecision::Skip,
        OnError::Ask => {}
    }
    // Registered before the state check: a cancel either finds it and
    // answers Stop, or has already marked the execution.
    let answer = registry.wait_decision(exec_id);
    if matches!(
        registry.exec_state(exec_id),
        Some(ExecState::Cancelling) | Some(ExecState::Cancelled)
    ) {
        return ErrorDecision::Stop;
    }
    emit(ExecEvent::ErrorPaused { exec_id, index });
    let Some(limit) = wait else {
        return answer.await.unwrap_or(ErrorDecision::Stop);
    };
    match tokio::time::timeout(limit, answer).await {
        Ok(answer) => answer.unwrap_or(ErrorDecision::Stop),
        Err(_) => {
            emit(ExecEvent::Notice {
                exec_id,
                index,
                notice: ErrorOut::from(&error_wait_notice(limit)),
            });
            ErrorDecision::Stop
        }
    }
}

/// The script stopped by itself while waiting for an answer (§6.4).
fn error_wait_notice(timeout: Duration) -> DbError {
    let mut db = DbError::internal(format!(
        "Script stopped after {} s without an answer about the failed statement: \
         waiting keeps the transaction open on the server. The statements after it \
         did not run.",
        timeout.as_secs()
    ));
    db.severity = Severity::Warning;
    db
}

/// §7.2, escalation: if the user has already asked for cancellation and the
/// connection dies (`pg_terminate_backend`, closed socket), the outcome is
/// "cancelled", not a red error — the death of the connection is exactly
/// what they asked for (§6.2).
fn cancelled_via_transport(registry: &Registry, exec_id: u64, db: &DbError) -> bool {
    db.category == ErrorCategory::Transport
        && matches!(registry.exec_state(exec_id), Some(ExecState::Cancelling))
}

/// Warning that accompanies the automatic stop of a paused fetch (§5.1).
fn pause_timeout_notice(timeout: Duration) -> DbError {
    let mut db = DbError::internal(format!(
        "Fetch stopped automatically after {} s paused without an answer: a suspended \
         fetch keeps a transaction open on the server and blocks vacuum (§5.1). \
         The rows already loaded stay readable.",
        timeout.as_secs()
    ));
    db.severity = Severity::Warning;
    db
}

/// A direct export stopped before its end (cancel, error of the server):
/// what arrived is on disk, under a name that says it is not complete.
fn incomplete_export_notice(rows: u64, part: &std::path::Path) -> DbError {
    let mut db = DbError::internal(format!(
        "The export is incomplete: the {rows} rows received are in {}",
        part.display()
    ));
    db.severity = Severity::Warning;
    db
}

/// A procedure answered with more result sets than the one shown (§11).
fn sets_notice(sets: u32) -> DbError {
    let mut db = DbError::internal(format!(
        "The procedure returned {sets} result sets: only the first is shown"
    ));
    db.severity = Severity::Warning;
    db
}

/// The statement of a single-file export returned no result set.
fn nothing_to_export_notice() -> DbError {
    let mut db = DbError::internal(
        "Nothing to export: the statement ran but returned no result set. No file was written.",
    );
    db.severity = Severity::Warning;
    db
}

fn drain_notices(conn: &DbConn, emit: &Emit, exec_id: u64, index: u32) {
    for n in conn.drain_async_notices() {
        emit(ExecEvent::Notice {
            exec_id,
            index,
            notice: ErrorOut::from(&n),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::test_canceller;

    #[test]
    fn guard_marks_failed_a_task_dead_without_outcome() {
        let registry = Arc::new(Registry::new());
        let exec_id = registry.try_new_execution(test_canceller()).unwrap();
        registry.set_exec_state(exec_id, ExecState::Running);
        // Simulates the task panic: the guard drops in a non-terminal state.
        drop(ExecGuard {
            registry: Arc::clone(&registry),
            exec_id,
            emit: Arc::new(|_| {}),
        });
        assert_eq!(
            registry.exec_state(exec_id),
            Some(ExecState::Failed),
            "the lane must not stay busy forever"
        );
        assert!(!registry.has_active_execution());
    }

    #[test]
    fn guard_does_not_touch_a_terminal_outcome() {
        let registry = Arc::new(Registry::new());
        let exec_id = registry.try_new_execution(test_canceller()).unwrap();
        registry.set_exec_state(exec_id, ExecState::Completed);
        drop(ExecGuard {
            registry: Arc::clone(&registry),
            exec_id,
            emit: Arc::new(|_| {}),
        });
        assert_eq!(registry.exec_state(exec_id), Some(ExecState::Completed));
    }

    #[tokio::test]
    async fn abort_all_ends_a_stuck_task_cancelled_and_tells_the_ui() {
        let registry = Arc::new(Registry::new());
        let exec_id = registry.try_new_execution(test_canceller()).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let guard = ExecGuard {
            registry: Arc::clone(&registry),
            exec_id,
            emit: Arc::new(move |ev| {
                let _ = tx.send(ev);
            }),
        };
        // A stream on a server that never answers: only the abort ends it.
        let task = tokio::spawn(async move {
            let _guard = guard;
            std::future::pending::<()>().await;
        });
        registry.set_task(exec_id, task.abort_handle());
        registry.set_exec_state(exec_id, ExecState::Running);
        let live = LiveResult::new(Arc::from([]));
        registry.set_live(exec_id, live.clone());

        registry.abort_all();
        assert_eq!(
            live.state(),
            ResultSetState::PartialCancelled,
            "rows kept, marked partial"
        );
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(registry.exec_state(exec_id), Some(ExecState::Cancelled));
        assert!(!registry.has_active_execution(), "the sticky is free again");
        assert!(matches!(
            rx.recv().await,
            Some(ExecEvent::Finished {
                state: "cancelled",
                ..
            })
        ));
    }
}
