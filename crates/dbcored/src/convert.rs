//! Maps between wire DTOs and engine/domain types.

use std::path::PathBuf;
use std::time::Duration;

use dbcore_domain::{
    Capabilities, ConnectConfig, DriverKind, NetworkConfig, NoticeSeverity, SqliteConfig,
    TlsConfig, TlsMode,
};
use dbcore_engine::{QueryEvent, QueryEventKind, StatementKind};
use dbcore_protocol as wire;

pub fn connect_config(config: wire::ConnectConfig) -> ConnectConfig {
    match config {
        wire::ConnectConfig::Sqlite(cfg) => ConnectConfig::Sqlite(SqliteConfig {
            path: cfg.path.into(),
            create_if_missing: cfg.create_if_missing.unwrap_or(false),
            read_only: cfg.read_only.unwrap_or(false),
        }),
        wire::ConnectConfig::Postgres(cfg) => ConnectConfig::Postgres(network_config(cfg)),
        wire::ConnectConfig::Mysql(cfg) => ConnectConfig::Mysql(network_config(cfg)),
    }
}

fn network_config(cfg: wire::NetworkConnectConfig) -> NetworkConfig {
    let tls = cfg.tls.map_or_else(TlsConfig::default, |tls| TlsConfig {
        mode: match tls.mode {
            wire::TlsMode::Disable => TlsMode::Disable,
            wire::TlsMode::Prefer => TlsMode::Prefer,
            wire::TlsMode::Require => TlsMode::Require,
            wire::TlsMode::VerifyCa => TlsMode::VerifyCa,
            wire::TlsMode::VerifyFull => TlsMode::VerifyFull,
        },
        ca_file: tls.ca_file.map(PathBuf::from),
        client_cert_file: tls.client_cert_file.map(PathBuf::from),
        client_key_file: tls.client_key_file.map(PathBuf::from),
    });
    NetworkConfig {
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        database: cfg.database.filter(|d| !d.is_empty()),
        forward_address: None,
        read_only: cfg.read_only.unwrap_or(false),
        tls,
    }
}

pub const fn driver_name(kind: DriverKind) -> wire::DriverName {
    match kind {
        DriverKind::Sqlite => wire::DriverName::Sqlite,
        DriverKind::Postgres => wire::DriverName::Postgres,
        DriverKind::Mysql => wire::DriverName::Mysql,
    }
}

pub const fn capabilities(caps: Capabilities) -> wire::Capabilities {
    wire::Capabilities {
        cancel: caps.cancel,
        transactions: caps.transactions,
        schemas: caps.schemas,
        introspection: caps.introspection,
        editable: caps.editable,
    }
}

pub fn query_event(event: QueryEvent) -> wire::QueryEventParams {
    let event_dto = match event.kind {
        QueryEventKind::Started => wire::QueryEvent::Started {},
        QueryEventKind::StatementStarted { statement, kind } => {
            wire::QueryEvent::StatementStarted {
                statement_index: index(statement),
                statement_kind: statement_kind(kind),
            }
        }
        QueryEventKind::Columns {
            statement,
            result_id,
            columns,
        } => wire::QueryEvent::Columns {
            result_id: result_id.to_string(),
            columns: columns
                .into_iter()
                .map(|c| wire::Column {
                    name: c.name,
                    type_name: c.type_name,
                    nullable: c.nullable,
                    is_primary_key: c.is_primary_key,
                })
                .collect(),
            statement_index: index(statement),
        },
        QueryEventKind::Progress {
            statement,
            result_id,
            rows,
            elapsed,
        } => wire::QueryEvent::Progress {
            result_id: result_id.to_string(),
            row_count: rows,
            elapsed_ms: millis(elapsed),
            statement_index: index(statement),
        },
        QueryEventKind::Notice { statement, notice } => wire::QueryEvent::Notice {
            statement_index: index(statement),
            notice: wire::Notice {
                severity: match notice.severity {
                    NoticeSeverity::Info => wire::NoticeSeverity::Info,
                    NoticeSeverity::Warning => wire::NoticeSeverity::Warning,
                },
                message: notice.message,
                sqlstate: notice.sqlstate,
            },
        },
        QueryEventKind::StatementDone {
            statement,
            result_id,
            rows,
            rows_affected,
            elapsed,
            truncated,
            error,
        } => wire::QueryEvent::StatementDone {
            statement_index: index(statement),
            result_id: result_id.map(|id| id.to_string()),
            row_count: rows,
            rows_affected,
            elapsed_ms: millis(elapsed),
            truncated,
            error: error.as_ref().map(wire::QueryError::from),
        },
        QueryEventKind::Finished {
            result_id,
            rows,
            rows_affected,
            elapsed,
            truncated,
        } => wire::QueryEvent::Finished {
            result_id: result_id.map(|id| id.to_string()),
            row_count: rows,
            rows_affected,
            elapsed_ms: millis(elapsed),
            truncated,
        },
        QueryEventKind::Failed {
            error,
            elapsed,
            statement,
        } => wire::QueryEvent::Failed {
            error: wire::QueryError::from(&error),
            elapsed_ms: millis(elapsed),
            statement_index: statement.map(index),
        },
    };
    wire::QueryEventParams {
        query_id: event.query_id.to_string(),
        event: event_dto,
    }
}

const fn statement_kind(kind: StatementKind) -> wire::StatementKind {
    match kind {
        StatementKind::Select => wire::StatementKind::Select,
        StatementKind::Dml => wire::StatementKind::Dml,
        StatementKind::Ddl => wire::StatementKind::Ddl,
        StatementKind::Tx => wire::StatementKind::Tx,
        StatementKind::Unknown => wire::StatementKind::Unknown,
    }
}

/// Statement indexes fit in `u32`: a script cannot hold four billion
/// statements in a JSON message.
fn index(statement: usize) -> u32 {
    u32::try_from(statement).unwrap_or(u32::MAX)
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

pub fn schema_node(node: dbcore_domain::SchemaNode) -> wire::SchemaNode {
    use dbcore_domain::SchemaNodeKind as Kind;
    let kind = match node.kind {
        Kind::Database => wire::SchemaNodeKind::Database,
        Kind::Schema => wire::SchemaNodeKind::Schema,
        Kind::Table => wire::SchemaNodeKind::Table,
        Kind::View => wire::SchemaNodeKind::View,
        Kind::Column => wire::SchemaNodeKind::Column,
        Kind::Index => wire::SchemaNodeKind::Index,
        Kind::ForeignKey => wire::SchemaNodeKind::ForeignKey,
        Kind::Trigger => wire::SchemaNodeKind::Trigger,
    };
    wire::SchemaNode {
        kind,
        name: node.name,
        detail: node.detail,
        has_children: node.has_children,
    }
}

pub fn execution_plan(
    driver: dbcore_domain::DriverKind,
    statement: String,
    explain_sql: String,
    plan: dbcore_sql::ExecutionPlan,
) -> wire::ExplainResult {
    wire::ExplainResult {
        driver: driver_name(driver),
        analyzed: plan.analyzed,
        statement,
        explain_sql,
        planning_time_ms: plan.planning_time_ms,
        execution_time_ms: plan.execution_time_ms,
        total_cost: plan.total_cost,
        total_actual_time_ms: plan.total_actual_time_ms,
        root: plan_node(plan.root),
        warnings: plan.warnings.into_iter().map(plan_warning).collect(),
        raw_format: match plan.raw_format {
            dbcore_sql::RawPlanFormat::Json => wire::RawPlanFormat::Json,
            dbcore_sql::RawPlanFormat::Tree => wire::RawPlanFormat::Tree,
            dbcore_sql::RawPlanFormat::Text => wire::RawPlanFormat::Text,
        },
        raw_plan: plan.raw_plan,
    }
}

fn plan_node(node: dbcore_sql::PlanNode) -> wire::PlanNode {
    wire::PlanNode {
        id: node.id,
        operator: node.operator,
        relation: node.relation,
        index: node.index,
        join_type: node.join_type,
        startup_cost: node.startup_cost,
        total_cost: node.total_cost,
        cost_share_pct: node.cost_share_pct,
        estimated_rows: node.estimated_rows,
        actual_rows: node.actual_rows,
        actual_loops: node.actual_loops,
        actual_startup_ms: node.actual_startup_ms,
        actual_total_ms: node.actual_total_ms,
        self_time_ms: node.self_time_ms,
        time_share_pct: node.time_share_pct,
        filter: node.filter,
        condition: node.condition,
        buffers: node.buffers.map(|b| wire::PlanBuffers {
            shared_hit: b.shared_hit,
            shared_read: b.shared_read,
            shared_dirtied: b.shared_dirtied,
            shared_written: b.shared_written,
            temp_read: b.temp_read,
            temp_written: b.temp_written,
        }),
        details: node
            .details
            .into_iter()
            .map(|d| wire::PlanDetail {
                key: d.key,
                value: d.value,
            })
            .collect(),
        children: node.children.into_iter().map(plan_node).collect(),
    }
}

fn plan_warning(warning: dbcore_sql::PlanWarning) -> wire::PlanWarning {
    wire::PlanWarning {
        severity: match warning.severity {
            dbcore_sql::PlanWarningSeverity::Info => wire::PlanWarningSeverity::Info,
            dbcore_sql::PlanWarningSeverity::Warning => wire::PlanWarningSeverity::Warning,
            dbcore_sql::PlanWarningSeverity::Critical => wire::PlanWarningSeverity::Critical,
        },
        node_id: warning.node_id,
        code: warning.code,
        message: warning.message,
    }
}

pub fn schema_graph(
    driver: dbcore_domain::DriverKind,
    graph: dbcore_domain::SchemaGraph,
) -> wire::SchemaGraphResult {
    wire::SchemaGraphResult {
        driver: driver_name(driver),
        scope_label: graph.scope_label,
        tables: graph
            .tables
            .into_iter()
            .map(|table| wire::SchemaGraphTable {
                id: table.id,
                schema: table.schema,
                name: table.name,
                columns: table
                    .columns
                    .into_iter()
                    .map(|col| wire::SchemaGraphColumn {
                        name: col.name,
                        data_type: col.data_type,
                        nullable: col.nullable,
                        is_primary_key: col.is_primary_key,
                        is_foreign_key: col.is_foreign_key,
                        is_unique: col.is_unique,
                    })
                    .collect(),
                primary_key: table.primary_key,
            })
            .collect(),
        edges: graph
            .edges
            .into_iter()
            .map(|edge| wire::SchemaGraphEdge {
                id: edge.id,
                name: edge.name,
                from_table: edge.from_table,
                from_columns: edge.from_columns,
                to_table: edge.to_table,
                to_columns: edge.to_columns,
                cardinality: match edge.cardinality {
                    dbcore_domain::RelationCardinality::OneToOne => {
                        wire::RelationCardinality::OneToOne
                    }
                    dbcore_domain::RelationCardinality::ManyToOne => {
                        wire::RelationCardinality::ManyToOne
                    }
                },
                on_update: edge.on_update,
                on_delete: edge.on_delete,
            })
            .collect(),
        total_tables: u32::try_from(graph.total_tables).unwrap_or(u32::MAX),
        truncated: graph.truncated,
    }
}
