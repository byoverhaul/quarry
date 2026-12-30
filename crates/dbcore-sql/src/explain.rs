//! Dialect-specific `EXPLAIN` SQL construction and normalized execution plan
//! parsers for PostgreSQL, MySQL/MariaDB, and SQLite.

use std::collections::HashMap;
use std::fmt;

use serde_json::Value;
use sqlparser::ast::{Query, SetExpr, Statement};
use sqlparser::tokenizer::{Token, Tokenizer};

use crate::classify::{StatementKind, classify, is_destructive, parse_statement, parser_dialect};
use crate::{Dialect, split_statements};

/// Errors raised when building an `EXPLAIN` query or parsing engine output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    EmptyStatement,
    MultipleStatements,
    AlreadyExplain,
    AnalyzeUnsupported { dialect: &'static str },
    DialectUnsupported { dialect: &'static str },
    InvalidPlan(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyStatement => write!(f, "no SQL statement to explain"),
            Self::MultipleStatements => {
                write!(
                    f,
                    "select a single SQL statement to explain; multiple statements were provided"
                )
            }
            Self::AlreadyExplain => write!(
                f,
                "statement already begins with EXPLAIN; select the inner SQL query instead"
            ),
            Self::AnalyzeUnsupported { dialect } => write!(
                f,
                "{dialect} does not support EXPLAIN ANALYZE; use estimated EXPLAIN instead"
            ),
            Self::DialectUnsupported { dialect } => {
                write!(f, "EXPLAIN is not supported for {dialect}")
            }
            Self::InvalidPlan(detail) => write!(f, "could not parse execution plan: {detail}"),
        }
    }
}

impl std::error::Error for Error {}

/// Raw format returned by the database engine for an `EXPLAIN` query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawPlanFormat {
    Json,
    Tree,
    Text,
}

/// Prepared dialect-specific `EXPLAIN` query and its safety metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedQuery {
    /// The single user statement being explained (without trailing delimiter).
    pub statement: String,
    /// The dialect-specific `EXPLAIN ...` statement to execute.
    pub explain_sql: String,
    /// Whether `EXPLAIN ANALYZE` was requested and will execute the query.
    pub analyze: bool,
    /// Whether executing this explain may mutate data or trigger side effects.
    pub requires_confirmation: bool,
    /// Raw format expected from the server.
    pub raw_format: RawPlanFormat,
}

/// Severity of an automated plan insight or warning.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanWarningSeverity {
    Info,
    Warning,
    Critical,
}

/// Actionable observation attached to the plan or a specific plan node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanWarning {
    pub severity: PlanWarningSeverity,
    pub node_id: Option<String>,
    pub code: String,
    pub message: String,
}

/// Buffer and temporary I/O counters reported by `EXPLAIN (ANALYZE, BUFFERS)`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlanBuffers {
    pub shared_hit: Option<u64>,
    pub shared_read: Option<u64>,
    pub shared_dirtied: Option<u64>,
    pub shared_written: Option<u64>,
    pub temp_read: Option<u64>,
    pub temp_written: Option<u64>,
}

impl PlanBuffers {
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.shared_hit.is_none()
            && self.shared_read.is_none()
            && self.shared_dirtied.is_none()
            && self.shared_written.is_none()
            && self.temp_read.is_none()
            && self.temp_written.is_none()
    }
}

/// Extra key/value attribute displayed in the node detail inspector.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanDetail {
    pub key: String,
    pub value: String,
}

/// One operator node in a normalized execution plan tree.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PlanNode {
    pub id: String,
    pub operator: String,
    pub relation: Option<String>,
    pub index: Option<String>,
    pub join_type: Option<String>,
    pub startup_cost: Option<f64>,
    pub total_cost: Option<f64>,
    pub cost_share_pct: Option<f64>,
    pub estimated_rows: Option<f64>,
    pub actual_rows: Option<f64>,
    pub actual_loops: Option<f64>,
    pub actual_startup_ms: Option<f64>,
    pub actual_total_ms: Option<f64>,
    pub self_time_ms: Option<f64>,
    pub time_share_pct: Option<f64>,
    pub filter: Option<String>,
    pub condition: Option<String>,
    pub buffers: Option<PlanBuffers>,
    pub details: Vec<PlanDetail>,
    pub children: Vec<PlanNode>,
}

/// Normalized execution plan produced by parsing engine-specific output.
#[derive(Debug, Clone, PartialEq)]
pub struct ExecutionPlan {
    pub analyzed: bool,
    pub planning_time_ms: Option<f64>,
    pub execution_time_ms: Option<f64>,
    pub total_cost: Option<f64>,
    pub total_actual_time_ms: Option<f64>,
    pub root: PlanNode,
    pub warnings: Vec<PlanWarning>,
    pub raw_format: RawPlanFormat,
    pub raw_plan: String,
}

/// One row from SQLite's `EXPLAIN QUERY PLAN` output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteExplainRow {
    pub id: i64,
    pub parent: i64,
    pub detail: String,
}

/// Builds a dialect-specific `EXPLAIN` statement for a single SQL statement.
///
/// Splits the input with the dialect lexer first so multi-statement smuggling
/// is rejected before prefixing `EXPLAIN`.
pub fn build_explain_sql(
    sql: &str,
    dialect: Dialect,
    analyze: bool,
    server_version: &str,
) -> Result<PreparedQuery, Error> {
    let spans = split_statements(sql, dialect);
    if spans.is_empty() {
        return Err(Error::EmptyStatement);
    }
    if spans.len() > 1 {
        return Err(Error::MultipleStatements);
    }
    let statement = spans[0].text(sql).trim();
    if statement.is_empty() {
        return Err(Error::EmptyStatement);
    }
    if starts_with_explain_keyword(statement, dialect) {
        return Err(Error::AlreadyExplain);
    }

    let is_mariadb = server_version.to_ascii_lowercase().contains("mariadb");
    let (explain_sql, raw_format) = match dialect {
        Dialect::Postgres => {
            if analyze {
                (
                    format!("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, VERBOSE) {statement}"),
                    RawPlanFormat::Json,
                )
            } else {
                (
                    format!("EXPLAIN (FORMAT JSON, VERBOSE) {statement}"),
                    RawPlanFormat::Json,
                )
            }
        }
        Dialect::Mysql => {
            if analyze {
                if is_mariadb {
                    (
                        format!("ANALYZE FORMAT=JSON {statement}"),
                        RawPlanFormat::Json,
                    )
                } else {
                    (format!("EXPLAIN ANALYZE {statement}"), RawPlanFormat::Tree)
                }
            } else {
                (
                    format!("EXPLAIN FORMAT=JSON {statement}"),
                    RawPlanFormat::Json,
                )
            }
        }
        Dialect::Sqlite => {
            if analyze {
                return Err(Error::AnalyzeUnsupported { dialect: "SQLite" });
            }
            (
                format!("EXPLAIN QUERY PLAN {statement}"),
                RawPlanFormat::Text,
            )
        }
        Dialect::Mssql => return Err(Error::DialectUnsupported { dialect: "MSSQL" }),
    };

    // `EXPLAIN ANALYZE` actually executes the statement; require explicit
    // confirmation for any statement that is not a pure read-only SELECT.
    let requires_confirmation = analyze
        && (classify(statement, dialect) != StatementKind::Select
            || is_destructive(statement, dialect)
            || has_modifying_cte(statement, dialect));

    Ok(PreparedQuery {
        statement: statement.to_owned(),
        explain_sql,
        analyze,
        requires_confirmation,
        raw_format,
    })
}

fn starts_with_explain_keyword(sql: &str, dialect: Dialect) -> bool {
    let Ok(tokens) = Tokenizer::new(parser_dialect(dialect), sql).tokenize() else {
        return false;
    };
    for token in tokens {
        match token {
            Token::Whitespace(_) => continue,
            Token::Word(word) if word.quote_style.is_none() => {
                let upper = word.value.to_ascii_uppercase();
                return upper == "EXPLAIN" || (dialect == Dialect::Mysql && upper == "ANALYZE");
            }
            _ => return false,
        }
    }
    false
}

fn has_modifying_cte(sql: &str, dialect: Dialect) -> bool {
    fn query_modifies(query: &Query) -> bool {
        fn body_modifies(body: &SetExpr) -> bool {
            match body {
                SetExpr::Insert(_) | SetExpr::Update(_) | SetExpr::Delete(_) => true,
                SetExpr::Query(inner) => query_modifies(inner),
                SetExpr::SetOperation { left, right, .. } => {
                    body_modifies(left) || body_modifies(right)
                }
                _ => false,
            }
        }
        query
            .with
            .as_ref()
            .is_some_and(|with| with.cte_tables.iter().any(|c| query_modifies(&c.query)))
            || body_modifies(&query.body)
    }

    matches!(parse_statement(sql, dialect), Some(Statement::Query(query)) if query_modifies(&query))
}

// ---------------------------------------------------------------------------
// PostgreSQL JSON parser
// ---------------------------------------------------------------------------

/// Parses PostgreSQL `EXPLAIN (FORMAT JSON, ...)` output into a normalized plan.
pub fn parse_postgres_explain_json(raw: &str, analyzed: bool) -> Result<ExecutionPlan, Error> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|err| Error::InvalidPlan(err.to_string()))?;
    let entry = parsed
        .as_array()
        .and_then(|arr| arr.first())
        .or(if parsed.is_object() {
            Some(&parsed)
        } else {
            None
        })
        .ok_or_else(|| Error::InvalidPlan("expected JSON array with a Plan object".into()))?;
    let plan_obj = entry
        .get("Plan")
        .ok_or_else(|| Error::InvalidPlan("missing top-level Plan object".into()))?;
    let planning_time_ms = json_f64(entry, "Planning Time");
    let execution_time_ms = json_f64(entry, "Execution Time");
    let root = parse_pg_node(plan_obj)?;
    let has_actual = analyzed || execution_time_ms.is_some() || root.actual_total_ms.is_some();
    Ok(finalize_plan(
        root,
        has_actual,
        planning_time_ms,
        execution_time_ms,
        RawPlanFormat::Json,
        raw.to_owned(),
    ))
}

fn parse_pg_node(value: &Value) -> Result<PlanNode, Error> {
    let obj = value
        .as_object()
        .ok_or_else(|| Error::InvalidPlan("plan node must be a JSON object".into()))?;
    let operator = json_str(value, "Node Type")
        .ok_or_else(|| Error::InvalidPlan("plan node missing Node Type".into()))?;
    let relation = json_str(value, "Relation Name")
        .or_else(|| json_str(value, "CTE Name"))
        .or_else(|| json_str(value, "Function Name"))
        .or_else(|| json_str(value, "Alias"));
    let index = json_str(value, "Index Name");
    let join_type = json_str(value, "Join Type");
    let startup_cost = json_f64(value, "Startup Cost");
    let total_cost = json_f64(value, "Total Cost");
    let estimated_rows = json_f64(value, "Plan Rows");
    let actual_rows = json_f64(value, "Actual Rows");
    let actual_loops = json_f64(value, "Actual Loops");
    let actual_startup_ms = json_f64(value, "Actual Startup Time");
    let actual_total_ms =
        json_f64(value, "Actual Total Time").map(|per_loop| per_loop * actual_loops.unwrap_or(1.0));
    let filter = json_str(value, "Filter").or_else(|| json_str(value, "Join Filter"));
    let condition = json_str(value, "Index Cond")
        .or_else(|| json_str(value, "Hash Cond"))
        .or_else(|| json_str(value, "Merge Cond"))
        .or_else(|| json_str(value, "Recheck Cond"))
        .or_else(|| json_str(value, "TID Cond"));

    let buffers = PlanBuffers {
        shared_hit: json_u64(value, "Shared Hit Blocks"),
        shared_read: json_u64(value, "Shared Read Blocks"),
        shared_dirtied: json_u64(value, "Shared Dirtied Blocks"),
        shared_written: json_u64(value, "Shared Written Blocks"),
        temp_read: json_u64(value, "Temp Read Blocks"),
        temp_written: json_u64(value, "Temp Written Blocks"),
    };
    let buffers = (!buffers.is_empty()).then_some(buffers);

    let mut details = Vec::new();
    for key in [
        "Schema",
        "Alias",
        "Parent Relationship",
        "Subplan Name",
        "Scan Direction",
        "Strategy",
        "Sort Key",
        "Sort Method",
        "Sort Space Used",
        "Sort Space Type",
        "Group Key",
        "Hash Buckets",
        "Hash Batches",
        "Peak Memory Usage",
        "Rows Removed by Filter",
        "Rows Removed by Join Filter",
        "Rows Removed by Index Recheck",
        "Workers Planned",
        "Workers Launched",
        "Parallel Aware",
        "Plan Width",
        "Output",
    ] {
        if let Some(raw_val) = obj.get(key)
            && let Some(formatted) = format_detail_value(raw_val)
        {
            details.push(PlanDetail {
                key: key.to_owned(),
                value: formatted,
            });
        }
    }

    let mut children = Vec::new();
    if let Some(plans) = obj.get("Plans").and_then(Value::as_array) {
        for child in plans {
            children.push(parse_pg_node(child)?);
        }
    }

    Ok(PlanNode {
        id: String::new(),
        operator,
        relation,
        index,
        join_type,
        startup_cost,
        total_cost,
        cost_share_pct: None,
        estimated_rows,
        actual_rows,
        actual_loops,
        actual_startup_ms,
        actual_total_ms,
        self_time_ms: None,
        time_share_pct: None,
        filter,
        condition,
        buffers,
        details,
        children,
    })
}

// ---------------------------------------------------------------------------
// MySQL & MariaDB JSON parser
// ---------------------------------------------------------------------------

/// Parses MySQL 8 `EXPLAIN FORMAT=JSON` and MariaDB `EXPLAIN`/`ANALYZE FORMAT=JSON`.
pub fn parse_mysql_explain_json(raw: &str, analyzed: bool) -> Result<ExecutionPlan, Error> {
    let parsed: Value =
        serde_json::from_str(raw).map_err(|err| Error::InvalidPlan(err.to_string()))?;
    let query_block = parsed
        .get("query_block")
        .ok_or_else(|| Error::InvalidPlan("missing query_block in MySQL JSON plan".into()))?;
    let root = parse_mysql_query_block(query_block);
    let execution_time_ms = json_f64(query_block, "r_total_time_ms").or(root.actual_total_ms);
    let has_actual = analyzed || execution_time_ms.is_some() || node_has_actuals(&root);
    Ok(finalize_plan(
        root,
        has_actual,
        None,
        execution_time_ms,
        RawPlanFormat::Json,
        raw.to_owned(),
    ))
}

fn parse_mysql_query_block(block: &Value) -> PlanNode {
    let select_id = json_u64(block, "select_id");
    let total_cost = block
        .get("cost_info")
        .and_then(|ci| json_f64(ci, "query_cost"))
        .or_else(|| json_f64(block, "cost"));
    let actual_total_ms = json_f64(block, "r_total_time_ms");
    let actual_loops = json_f64(block, "r_loops");

    let mut details = Vec::new();
    if let Some(id) = select_id {
        details.push(PlanDetail {
            key: "Select ID".into(),
            value: id.to_string(),
        });
    }
    if let Some(msg) = json_str(block, "message") {
        details.push(PlanDetail {
            key: "Message".into(),
            value: msg,
        });
    }

    let children = parse_mysql_container_children(block);
    let operator = select_id.map_or_else(
        || "Query Block".to_owned(),
        |id| format!("Query Block #{id}"),
    );

    PlanNode {
        operator,
        total_cost,
        actual_loops,
        actual_total_ms,
        details,
        children,
        ..PlanNode::default()
    }
}

fn parse_mysql_container_children(container: &Value) -> Vec<PlanNode> {
    let mut children = Vec::new();

    if let Some(table) = container.get("table") {
        children.push(parse_mysql_table(table));
    }

    if let Some(nested) = container.get("nested_loop").and_then(Value::as_array) {
        let mut join_children = Vec::new();
        for item in nested {
            if let Some(table) = item.get("table") {
                join_children.push(parse_mysql_table(table));
            } else if let Some(read_sorted) = item.get("read_sorted_file") {
                join_children.push(parse_mysql_wrapper("Read Sorted File", read_sorted));
            } else {
                join_children.extend(parse_mysql_container_children(item));
            }
        }
        if join_children.len() == 1 {
            children.extend(join_children);
        } else if !join_children.is_empty() {
            children.push(PlanNode {
                operator: "Nested Loop".into(),
                children: join_children,
                ..PlanNode::default()
            });
        }
    }

    for (key, label) in [
        ("ordering_operation", "Sort / Ordering"),
        ("grouping_operation", "Group / Aggregate"),
        ("filesort", "Filesort"),
        ("temporary_table", "Temporary Table"),
        ("duplicates_removal", "Duplicates Removal"),
        ("buffer_result", "Buffer Result"),
        ("windowing", "Windowing"),
        ("read_sorted_file", "Read Sorted File"),
    ] {
        if let Some(sub) = container.get(key) {
            children.push(parse_mysql_wrapper(label, sub));
        }
    }

    if let Some(union) = container.get("union_result") {
        let mut union_children = Vec::new();
        if let Some(specs) = union.get("query_specifications").and_then(Value::as_array) {
            for spec in specs {
                if let Some(qb) = spec.get("query_block") {
                    union_children.push(parse_mysql_query_block(qb));
                }
            }
        }
        children.push(PlanNode {
            operator: "Union Result".into(),
            relation: json_str(union, "table_name"),
            children: union_children,
            ..PlanNode::default()
        });
    }

    if let Some(subqueries) = container
        .get("attached_subqueries")
        .and_then(Value::as_array)
    {
        for sq in subqueries {
            if let Some(qb) = sq.get("query_block") {
                let mut node = parse_mysql_query_block(qb);
                node.details.push(PlanDetail {
                    key: "Relationship".into(),
                    value: "Attached Subquery".into(),
                });
                children.push(node);
            }
        }
    }

    children
}

fn parse_mysql_wrapper(label: &str, value: &Value) -> PlanNode {
    let mut details = Vec::new();
    let mut operator = label.to_owned();
    if value
        .get("using_filesort")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        details.push(PlanDetail {
            key: "Using Filesort".into(),
            value: "true".into(),
        });
        if !operator.to_ascii_lowercase().contains("filesort") {
            operator.push_str(" (filesort)");
        }
    }
    if value
        .get("using_temporary_table")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        details.push(PlanDetail {
            key: "Using Temporary Table".into(),
            value: "true".into(),
        });
    }
    let total_cost = value
        .get("cost_info")
        .and_then(|ci| json_f64(ci, "sort_cost").or_else(|| json_f64(ci, "query_cost")));
    let actual_rows = json_f64(value, "r_rows");
    let actual_loops = json_f64(value, "r_loops");
    let actual_total_ms = json_f64(value, "r_total_time_ms");

    PlanNode {
        operator,
        total_cost,
        actual_rows,
        actual_loops,
        actual_total_ms,
        details,
        children: parse_mysql_container_children(value),
        ..PlanNode::default()
    }
}

fn parse_mysql_table(table: &Value) -> PlanNode {
    let access_type = json_str(table, "access_type").unwrap_or_else(|| "table".into());
    let operator = match access_type.as_str() {
        "ALL" => "Full Table Scan (ALL)".to_owned(),
        "index" => "Full Index Scan".to_owned(),
        "range" => "Index Range Scan".to_owned(),
        "ref" | "eq_ref" | "const" | "system" => format!("Index Lookup ({access_type})"),
        "fulltext" => "Fulltext Index Scan".to_owned(),
        other => format!("Table Access ({other})"),
    };
    let relation = json_str(table, "table_name");
    let index = json_str(table, "key");
    let estimated_rows =
        json_f64(table, "rows_examined_per_scan").or_else(|| json_f64(table, "rows"));
    let actual_rows = json_f64(table, "r_rows");
    let actual_loops = json_f64(table, "r_loops");
    let actual_total_ms = json_f64(table, "r_total_time_ms");
    let total_cost = table.get("cost_info").and_then(|ci| {
        json_f64(ci, "prefix_cost").or_else(|| {
            let read = json_f64(ci, "read_cost").unwrap_or(0.0);
            let eval = json_f64(ci, "eval_cost").unwrap_or(0.0);
            (read > 0.0 || eval > 0.0).then_some(read + eval)
        })
    });
    let filter = json_str(table, "attached_condition");
    let condition = table
        .get("ref")
        .and_then(format_detail_value)
        .map(|refs| format!("ref: {refs}"));

    let mut details = vec![PlanDetail {
        key: "Access Type".into(),
        value: access_type,
    }];
    for (field, label) in [
        ("possible_keys", "Possible Keys"),
        ("key_length", "Key Length"),
        ("used_key_parts", "Used Key Parts"),
        ("filtered", "Filtered %"),
        ("r_filtered", "Actual Filtered %"),
        ("using_index", "Covering Index"),
        ("using_filesort", "Using Filesort"),
        ("using_temporary_table", "Using Temporary Table"),
        ("message", "Message"),
    ] {
        if let Some(raw_val) = table.get(field)
            && let Some(formatted) = format_detail_value(raw_val)
        {
            details.push(PlanDetail {
                key: label.into(),
                value: formatted,
            });
        }
    }

    let mut children = Vec::new();
    if let Some(mat) = table.get("materialized_from_subquery")
        && let Some(qb) = mat.get("query_block")
    {
        children.push(parse_mysql_query_block(qb));
    }
    if let Some(subqueries) = table.get("attached_subqueries").and_then(Value::as_array) {
        for sq in subqueries {
            if let Some(qb) = sq.get("query_block") {
                children.push(parse_mysql_query_block(qb));
            }
        }
    }

    PlanNode {
        operator,
        relation,
        index,
        total_cost,
        estimated_rows,
        actual_rows,
        actual_loops,
        actual_total_ms,
        filter,
        condition,
        details,
        children,
        ..PlanNode::default()
    }
}

// ---------------------------------------------------------------------------
// MySQL 8 `EXPLAIN ANALYZE` tree parser
// ---------------------------------------------------------------------------

/// Parses MySQL 8's `EXPLAIN ANALYZE` indented `-> ...` tree text.
pub fn parse_mysql_analyze_tree(raw: &str) -> Result<ExecutionPlan, Error> {
    let mut entries: Vec<(usize, String)> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(arrow_pos) = line.find("-> ") {
            let indent = line[..arrow_pos].chars().count();
            let body = line[arrow_pos + 3..].trim().to_owned();
            entries.push((indent, body));
        } else if let Some(last) = entries.last_mut() {
            // Continuation line belonging to the previous node.
            last.1.push(' ');
            last.1.push_str(trimmed);
        }
    }

    if entries.is_empty() {
        return Err(Error::InvalidPlan(
            "expected MySQL EXPLAIN ANALYZE tree lines starting with `->`".into(),
        ));
    }

    let mut roots: Vec<PlanNode> = Vec::new();
    let mut stack: Vec<(usize, PlanNode)> = Vec::new();

    for (indent, body) in entries {
        let node = parse_mysql_tree_line(&body);
        while let Some((top_indent, _)) = stack.last() {
            if *top_indent >= indent {
                if let Some((_, finished)) = stack.pop() {
                    if let Some((_, parent)) = stack.last_mut() {
                        parent.children.push(finished);
                    } else {
                        roots.push(finished);
                    }
                }
            } else {
                break;
            }
        }
        stack.push((indent, node));
    }
    while let Some((_, finished)) = stack.pop() {
        if let Some((_, parent)) = stack.last_mut() {
            parent.children.push(finished);
        } else {
            roots.push(finished);
        }
    }

    let root = if roots.len() == 1 {
        roots.pop().unwrap_or_default()
    } else {
        PlanNode {
            operator: "Query Plan".into(),
            children: roots,
            ..PlanNode::default()
        }
    };
    let execution_time_ms = root.actual_total_ms;
    Ok(finalize_plan(
        root,
        true,
        None,
        execution_time_ms,
        RawPlanFormat::Tree,
        raw.to_owned(),
    ))
}

fn parse_mysql_tree_line(body: &str) -> PlanNode {
    let mut remaining = body.trim();
    let mut startup_cost = None;
    let mut total_cost = None;
    let mut estimated_rows = None;
    let mut actual_startup_ms = None;
    let mut actual_total_ms = None;
    let mut actual_rows = None;
    let mut actual_loops = None;
    let mut details = Vec::new();

    // Peel trailing parenthesized metric groups: `(actual ...)` / `(never executed)` and `(cost=...)`.
    loop {
        let trimmed = remaining.trim_end();
        if !trimmed.ends_with(')') {
            break;
        }
        let Some(open_idx) = find_matching_open_paren(trimmed) else {
            break;
        };
        let group = &trimmed[open_idx + 1..trimmed.len() - 1];
        if let Some(rest) = group.strip_prefix("actual ") {
            parse_mysql_actual_group(
                rest,
                &mut actual_startup_ms,
                &mut actual_total_ms,
                &mut actual_rows,
                &mut actual_loops,
            );
            remaining = trimmed[..open_idx].trim_end();
        } else if group == "never executed" {
            actual_loops = Some(0.0);
            actual_rows = Some(0.0);
            actual_total_ms = Some(0.0);
            details.push(PlanDetail {
                key: "Executed".into(),
                value: "never executed".into(),
            });
            remaining = trimmed[..open_idx].trim_end();
        } else if group.starts_with("cost=") || group.starts_with("rows=") {
            parse_mysql_cost_group(
                group,
                &mut startup_cost,
                &mut total_cost,
                &mut estimated_rows,
            );
            remaining = trimmed[..open_idx].trim_end();
        } else {
            break;
        }
    }

    let description = remaining.trim();
    let (operator, relation, index, filter, condition) = parse_mysql_tree_description(description);
    if description != operator {
        details.push(PlanDetail {
            key: "Description".into(),
            value: description.to_owned(),
        });
    }

    PlanNode {
        operator,
        relation,
        index,
        startup_cost,
        total_cost,
        estimated_rows,
        actual_rows,
        actual_loops,
        actual_startup_ms,
        actual_total_ms,
        filter,
        condition,
        details,
        ..PlanNode::default()
    }
}

fn find_matching_open_paren(s: &str) -> Option<usize> {
    let mut depth = 0usize;
    for (idx, ch) in s.char_indices().rev() {
        match ch {
            ')' => depth += 1,
            '(' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(idx);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_mysql_cost_group(
    group: &str,
    startup_cost: &mut Option<f64>,
    total_cost: &mut Option<f64>,
    estimated_rows: &mut Option<f64>,
) {
    for part in group.split_whitespace() {
        if let Some(cost) = part.strip_prefix("cost=") {
            if let Some((start, total)) = cost.split_once("..") {
                *startup_cost = start.parse::<f64>().ok();
                *total_cost = total.parse::<f64>().ok();
            } else {
                *total_cost = cost.parse::<f64>().ok();
            }
        } else if let Some(rows) = part.strip_prefix("rows=") {
            *estimated_rows = rows.parse::<f64>().ok();
        }
    }
}

fn parse_mysql_actual_group(
    group: &str,
    actual_startup_ms: &mut Option<f64>,
    actual_total_ms: &mut Option<f64>,
    actual_rows: &mut Option<f64>,
    actual_loops: &mut Option<f64>,
) {
    let mut per_loop_total = None;
    for part in group.split_whitespace() {
        if let Some(time_range) = part.strip_prefix("time=") {
            if let Some((start, total)) = time_range.split_once("..") {
                *actual_startup_ms = start.parse::<f64>().ok();
                per_loop_total = total.parse::<f64>().ok();
            } else {
                per_loop_total = time_range.parse::<f64>().ok();
            }
        } else if let Some(rows) = part.strip_prefix("rows=") {
            *actual_rows = rows.parse::<f64>().ok();
        } else if let Some(loops) = part.strip_prefix("loops=") {
            *actual_loops = loops.parse::<f64>().ok();
        }
    }
    if let Some(total) = per_loop_total {
        *actual_total_ms = Some(total * actual_loops.unwrap_or(1.0));
    }
}

fn parse_mysql_tree_description(
    desc: &str,
) -> (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
) {
    if let Some(filter_expr) = desc.strip_prefix("Filter:") {
        return (
            "Filter".into(),
            None,
            None,
            Some(filter_expr.trim().to_owned()),
            None,
        );
    }
    if let Some(sort_expr) = desc.strip_prefix("Sort:") {
        return (
            "Sort".into(),
            None,
            None,
            None,
            Some(sort_expr.trim().to_owned()),
        );
    }
    if let Some((head, rest)) = desc.split_once(" on ") {
        let mut tokens = rest.split_whitespace();
        let relation = tokens.next().map(str::to_owned);
        let mut index = None;
        let mut condition = None;
        if let Some((_, after_using)) = rest.split_once(" using ") {
            if let Some((idx_name, cond_rest)) = after_using.split_once(' ') {
                index = Some(idx_name.to_owned());
                condition = Some(cond_rest.trim().to_owned());
            } else {
                index = Some(after_using.trim().to_owned());
            }
        }
        return (head.trim().to_owned(), relation, index, None, condition);
    }
    if let Some((head, rest)) = desc.split_once(':') {
        return (
            head.trim().to_owned(),
            None,
            None,
            None,
            Some(rest.trim().to_owned()),
        );
    }
    (desc.to_owned(), None, None, None, None)
}

// ---------------------------------------------------------------------------
// SQLite `EXPLAIN QUERY PLAN` parser
// ---------------------------------------------------------------------------

/// Parses SQLite `EXPLAIN QUERY PLAN` rows `(id, parent, detail)` into a tree.
pub fn parse_sqlite_explain_rows(rows: &[SqliteExplainRow]) -> Result<ExecutionPlan, Error> {
    if rows.is_empty() {
        return Err(Error::InvalidPlan(
            "SQLite EXPLAIN QUERY PLAN returned no rows".into(),
        ));
    }

    let mut raw_lines = Vec::with_capacity(rows.len());
    let mut nodes: HashMap<i64, PlanNode> = HashMap::new();
    let mut children_by_parent: HashMap<i64, Vec<i64>> = HashMap::new();
    let mut order = Vec::with_capacity(rows.len());

    for row in rows {
        raw_lines.push(format!(
            "{} (parent={}): {}",
            row.id, row.parent, row.detail
        ));
        nodes.insert(row.id, parse_sqlite_detail(&row.detail));
        children_by_parent
            .entry(row.parent)
            .or_default()
            .push(row.id);
        order.push((row.id, row.parent));
    }

    let root_ids: Vec<i64> = order
        .iter()
        .filter(|(_, parent)| !nodes.contains_key(parent))
        .map(|(id, _)| *id)
        .collect();

    fn assemble(
        id: i64,
        nodes: &mut HashMap<i64, PlanNode>,
        children_by_parent: &HashMap<i64, Vec<i64>>,
    ) -> Option<PlanNode> {
        let mut node = nodes.remove(&id)?;
        if let Some(child_ids) = children_by_parent.get(&id) {
            for &child_id in child_ids {
                if let Some(child) = assemble(child_id, nodes, children_by_parent) {
                    node.children.push(child);
                }
            }
        }
        Some(node)
    }

    let mut roots = Vec::new();
    for root_id in root_ids {
        if let Some(node) = assemble(root_id, &mut nodes, &children_by_parent) {
            roots.push(node);
        }
    }

    let root = if roots.len() == 1 {
        roots.pop().unwrap_or_default()
    } else {
        PlanNode {
            operator: "QUERY PLAN".into(),
            children: roots,
            ..PlanNode::default()
        }
    };

    Ok(finalize_plan(
        root,
        false,
        None,
        None,
        RawPlanFormat::Text,
        raw_lines.join("\n"),
    ))
}

fn parse_sqlite_detail(detail: &str) -> PlanNode {
    let trimmed = detail.trim();
    let mut operator = trimmed.to_owned();
    let mut relation = None;
    let mut index = None;
    let mut condition = None;

    let mut details = vec![PlanDetail {
        key: "Detail".into(),
        value: trimmed.to_owned(),
    }];

    if let Some(rest) = trimmed.strip_prefix("SCAN ") {
        operator = "SCAN".into();
        parse_sqlite_scan_rest(
            rest,
            &mut relation,
            &mut index,
            &mut condition,
            &mut details,
        );
    } else if let Some(rest) = trimmed.strip_prefix("SEARCH ") {
        operator = "SEARCH".into();
        parse_sqlite_scan_rest(
            rest,
            &mut relation,
            &mut index,
            &mut condition,
            &mut details,
        );
    } else if let Some(rest) = trimmed.strip_prefix("USE TEMP B-TREE FOR ") {
        operator = "USE TEMP B-TREE".into();
        condition = Some(rest.to_owned());
    } else if let Some(rest) = trimmed.strip_prefix("MATERIALIZE ") {
        operator = "MATERIALIZE".into();
        relation = Some(rest.to_owned());
    } else if let Some(rest) = trimmed.strip_prefix("CO-ROUTINE ") {
        operator = "CO-ROUTINE".into();
        relation = Some(rest.to_owned());
    } else if trimmed.starts_with("COMPOUND ") {
        operator = trimmed.to_owned();
    }

    PlanNode {
        operator,
        relation,
        index,
        condition,
        details,
        ..PlanNode::default()
    }
}

fn parse_sqlite_scan_rest(
    rest: &str,
    relation: &mut Option<String>,
    index: &mut Option<String>,
    condition: &mut Option<String>,
    details: &mut Vec<PlanDetail>,
) {
    let mut head = rest;
    if let Some((before_using, after_using)) = rest.split_once(" USING ") {
        head = before_using;
        let idx_raw = if let Some((idx_part, paren_part)) = after_using.split_once('(') {
            *condition = Some(format!("({paren_part}"));
            idx_part.trim()
        } else {
            after_using.trim()
        };
        let normalized_idx = if let Some(name) = idx_raw.strip_prefix("COVERING INDEX ") {
            details.push(PlanDetail {
                key: "Covering Index".into(),
                value: "true".into(),
            });
            name.trim()
        } else if let Some(name) = idx_raw.strip_prefix("INDEX ") {
            name.trim()
        } else {
            idx_raw
        };
        if !normalized_idx.is_empty() {
            *index = Some(normalized_idx.to_owned());
        }
    } else if let Some((before_paren, paren_part)) = rest.split_once('(') {
        head = before_paren;
        *condition = Some(format!("({paren_part}"));
    }
    let rel = head
        .strip_prefix("TABLE ")
        .unwrap_or(head)
        .trim()
        .to_owned();
    if !rel.is_empty() {
        *relation = Some(rel);
    }
}

// ---------------------------------------------------------------------------
// Normalization, timing, cost shares, and warnings
// ---------------------------------------------------------------------------

fn finalize_plan(
    mut root: PlanNode,
    analyzed: bool,
    planning_time_ms: Option<f64>,
    execution_time_ms: Option<f64>,
    raw_format: RawPlanFormat,
    raw_plan: String,
) -> ExecutionPlan {
    let mut next_id = 0usize;
    assign_ids_and_self_time(&mut root, &mut next_id);

    let total_cost = root.total_cost.or_else(|| max_cost(&root));
    let total_actual_time_ms = execution_time_ms
        .or(root.actual_total_ms)
        .or_else(|| sum_self_time(&root));
    assign_shares(&mut root, total_cost, total_actual_time_ms);

    let mut warnings = Vec::new();
    collect_warnings(&root, &mut warnings);

    ExecutionPlan {
        analyzed,
        planning_time_ms,
        execution_time_ms,
        total_cost,
        total_actual_time_ms,
        root,
        warnings,
        raw_format,
        raw_plan,
    }
}

fn assign_ids_and_self_time(node: &mut PlanNode, next_id: &mut usize) {
    node.id = format!("n{}", *next_id);
    *next_id += 1;

    let mut children_inclusive = 0.0;
    let mut any_child_time = false;
    for child in &mut node.children {
        assign_ids_and_self_time(child, next_id);
        if let Some(child_time) = child.actual_total_ms {
            children_inclusive += child_time;
            any_child_time = true;
        }
    }

    if let Some(inclusive) = node.actual_total_ms {
        let self_time = if any_child_time {
            (inclusive - children_inclusive).max(0.0)
        } else {
            inclusive
        };
        node.self_time_ms = Some(round_3(self_time));
        node.actual_total_ms = Some(round_3(inclusive));
    }
}

fn assign_shares(node: &mut PlanNode, total_cost: Option<f64>, total_time_ms: Option<f64>) {
    if let (Some(cost), Some(root_cost)) = (node.total_cost, total_cost)
        && root_cost > 0.0
    {
        node.cost_share_pct = Some(round_1(((cost / root_cost) * 100.0).clamp(0.0, 100.0)));
    }
    if let (Some(self_time), Some(root_time)) = (node.self_time_ms, total_time_ms)
        && root_time > 0.0
    {
        node.time_share_pct = Some(round_1(((self_time / root_time) * 100.0).clamp(0.0, 100.0)));
    }
    for child in &mut node.children {
        assign_shares(child, total_cost, total_time_ms);
    }
}

fn collect_warnings(node: &PlanNode, warnings: &mut Vec<PlanWarning>) {
    let op_lower = node.operator.to_ascii_lowercase();
    let target = node.relation.as_deref().unwrap_or("relation");

    // 1. Full table scans without an index
    let is_seq_scan = op_lower == "seq scan"
        || op_lower.contains("full table scan")
        || op_lower.starts_with("table scan")
        || (node.operator == "SCAN" && node.index.is_none());
    if is_seq_scan {
        let rows = node.actual_rows.or(node.estimated_rows).unwrap_or_default();
        let significant = rows >= 1000.0
            || node.cost_share_pct.is_some_and(|pct| pct >= 25.0)
            || (node.operator == "SCAN" && node.index.is_none());
        if significant {
            warnings.push(PlanWarning {
                severity: if rows >= 10_000.0 {
                    PlanWarningSeverity::Critical
                } else {
                    PlanWarningSeverity::Warning
                },
                node_id: Some(node.id.clone()),
                code: "SEQ_SCAN".into(),
                message: format!(
                    "Full table scan on `{target}` — consider adding or using an index for selective filters."
                ),
            });
        }
    }

    // 2. Row estimate skew (>= 10x divergence on non-trivial counts)
    if let (Some(est), Some(act)) = (node.estimated_rows, node.actual_rows)
        && est.max(act) >= 100.0
    {
        let ratio = est.max(1.0) / act.max(1.0);
        let skew = ratio.max(1.0 / ratio);
        if skew >= 10.0 {
            warnings.push(PlanWarning {
                severity: if skew >= 100.0 {
                    PlanWarningSeverity::Critical
                } else {
                    PlanWarningSeverity::Warning
                },
                node_id: Some(node.id.clone()),
                code: "ROW_ESTIMATE_SKEW".into(),
                message: format!(
                    "{} estimated {:.0} rows vs {:.0} actual ({:.1}x skew) — table statistics may be stale.",
                    node.operator, est, act, skew
                ),
            });
        }
    }

    // 3. External disk sort (PostgreSQL)
    if node
        .details
        .iter()
        .any(|d| d.key == "Sort Space Type" && d.value.eq_ignore_ascii_case("Disk"))
    {
        warnings.push(PlanWarning {
            severity: PlanWarningSeverity::Critical,
            node_id: Some(node.id.clone()),
            code: "EXTERNAL_SORT".into(),
            message: format!(
                "{} spilled to disk; consider increasing work_mem or indexing the sort key.",
                node.operator
            ),
        });
    }

    // 4. Filesort / temporary tables / SQLite temp B-tree
    if node
        .details
        .iter()
        .any(|d| d.key == "Using Filesort" && d.value == "true")
        || op_lower == "filesort"
    {
        warnings.push(PlanWarning {
            severity: PlanWarningSeverity::Warning,
            node_id: Some(node.id.clone()),
            code: "FILESORT".into(),
            message: format!("{} requires a filesort.", node.operator),
        });
    }
    if node
        .details
        .iter()
        .any(|d| d.key == "Using Temporary Table" && d.value == "true")
        || op_lower == "temporary table"
    {
        warnings.push(PlanWarning {
            severity: PlanWarningSeverity::Warning,
            node_id: Some(node.id.clone()),
            code: "TEMP_TABLE".into(),
            message: format!("{} creates a temporary table.", node.operator),
        });
    }
    if node.operator == "USE TEMP B-TREE" {
        warnings.push(PlanWarning {
            severity: PlanWarningSeverity::Info,
            node_id: Some(node.id.clone()),
            code: "TEMP_BTREE".into(),
            message: format!(
                "Temporary B-tree used for {}.",
                node.condition.as_deref().unwrap_or("sorting/grouping")
            ),
        });
    }

    // 5. High loop amplification
    if let Some(loops) = node.actual_loops
        && loops >= 1000.0
    {
        warnings.push(PlanWarning {
            severity: PlanWarningSeverity::Warning,
            node_id: Some(node.id.clone()),
            code: "HIGH_LOOPS".into(),
            message: format!(
                "{} executed {:.0} loops; check join order or missing join index.",
                node.operator, loops
            ),
        });
    }

    for child in &node.children {
        collect_warnings(child, warnings);
    }
}

fn max_cost(node: &PlanNode) -> Option<f64> {
    let mut best = node.total_cost;
    for child in &node.children {
        if let Some(c) = max_cost(child) {
            best = Some(best.map_or(c, |b| b.max(c)));
        }
    }
    best
}

fn sum_self_time(node: &PlanNode) -> Option<f64> {
    let mut total = 0.0;
    let mut any = false;
    fn walk(n: &PlanNode, total: &mut f64, any: &mut bool) {
        if let Some(t) = n.self_time_ms {
            *total += t;
            *any = true;
        }
        for c in &n.children {
            walk(c, total, any);
        }
    }
    walk(node, &mut total, &mut any);
    any.then(|| round_3(total))
}

fn node_has_actuals(node: &PlanNode) -> bool {
    node.actual_rows.is_some()
        || node.actual_total_ms.is_some()
        || node.actual_loops.is_some()
        || node.children.iter().any(node_has_actuals)
}

fn json_str(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn json_f64(value: &Value, key: &str) -> Option<f64> {
    let v = value.get(key)?;
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
}

fn json_u64(value: &Value, key: &str) -> Option<u64> {
    let v = value.get(key)?;
    v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
}

fn format_detail_value(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::String(_) => None,
        Value::Array(items) if !items.is_empty() => {
            let parts: Vec<String> = items.iter().filter_map(format_detail_value).collect();
            (!parts.is_empty()).then(|| parts.join(", "))
        }
        Value::Array(_) => None,
        Value::Object(_) => Some(value.to_string()),
    }
}

fn round_1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

fn round_3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_dialect_explain_sql_and_blocks_smuggling() {
        let pg = build_explain_sql("SELECT * FROM users;", Dialect::Postgres, false, "16.4")
            .expect("postgres explain");
        assert_eq!(
            pg.explain_sql,
            "EXPLAIN (FORMAT JSON, VERBOSE) SELECT * FROM users"
        );
        assert!(!pg.requires_confirmation);

        let pg_analyze = build_explain_sql("SELECT 1", Dialect::Postgres, true, "16.4")
            .expect("postgres analyze");
        assert_eq!(
            pg_analyze.explain_sql,
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, VERBOSE) SELECT 1"
        );
        assert!(!pg_analyze.requires_confirmation);

        let pg_dml = build_explain_sql(
            "DELETE FROM users WHERE id = 1",
            Dialect::Postgres,
            true,
            "16.4",
        )
        .expect("postgres analyze dml");
        assert!(pg_dml.requires_confirmation);

        let pg_write_cte = build_explain_sql(
            "WITH d AS (DELETE FROM users WHERE id = 1 RETURNING *) SELECT * FROM d",
            Dialect::Postgres,
            true,
            "16.4",
        )
        .expect("postgres modifying cte");
        assert!(pg_write_cte.requires_confirmation);

        let mysql =
            build_explain_sql("SELECT 1", Dialect::Mysql, true, "8.4.3").expect("mysql analyze");
        assert_eq!(mysql.explain_sql, "EXPLAIN ANALYZE SELECT 1");
        assert_eq!(mysql.raw_format, RawPlanFormat::Tree);

        let mariadb = build_explain_sql("SELECT 1", Dialect::Mysql, true, "11.4.2-MariaDB")
            .expect("mariadb analyze");
        assert_eq!(mariadb.explain_sql, "ANALYZE FORMAT=JSON SELECT 1");
        assert_eq!(mariadb.raw_format, RawPlanFormat::Json);

        let sqlite =
            build_explain_sql("SELECT 1", Dialect::Sqlite, false, "3.46.0").expect("sqlite");
        assert_eq!(sqlite.explain_sql, "EXPLAIN QUERY PLAN SELECT 1");
        assert!(matches!(
            build_explain_sql("SELECT 1", Dialect::Sqlite, true, "3.46.0"),
            Err(Error::AnalyzeUnsupported { dialect: "SQLite" })
        ));

        assert_eq!(
            build_explain_sql("SELECT 1; DROP TABLE users", Dialect::Postgres, false, "16"),
            Err(Error::MultipleStatements)
        );
        assert_eq!(
            build_explain_sql(
                "-- comment\nEXPLAIN SELECT 1",
                Dialect::Postgres,
                false,
                "16"
            ),
            Err(Error::AlreadyExplain)
        );
        assert_eq!(
            build_explain_sql("   ", Dialect::Postgres, false, "16"),
            Err(Error::EmptyStatement)
        );
    }

    #[test]
    fn parses_postgres_analyze_json_with_self_time_buffers_and_warnings() {
        let raw = r#"[
          {
            "Plan": {
              "Node Type": "Sort",
              "Startup Cost": 512.0,
              "Total Cost": 600.0,
              "Plan Rows": 100,
              "Actual Startup Time": 14.0,
              "Actual Total Time": 18.0,
              "Actual Rows": 25000,
              "Actual Loops": 1,
              "Sort Key": ["created_at DESC"],
              "Sort Method": "external merge",
              "Sort Space Used": 2048,
              "Sort Space Type": "Disk",
              "Temp Read Blocks": 120,
              "Temp Written Blocks": 120,
              "Plans": [
                {
                  "Node Type": "Seq Scan",
                  "Relation Name": "events",
                  "Schema": "public",
                  "Alias": "e",
                  "Startup Cost": 0.0,
                  "Total Cost": 450.0,
                  "Plan Rows": 100,
                  "Actual Startup Time": 0.1,
                  "Actual Total Time": 10.0,
                  "Actual Rows": 25000,
                  "Actual Loops": 1,
                  "Filter": "(status = 'open')",
                  "Shared Hit Blocks": 50,
                  "Shared Read Blocks": 200
                }
              ]
            },
            "Planning Time": 0.42,
            "Execution Time": 18.5
          }
        ]"#;

        let plan = parse_postgres_explain_json(raw, true).expect("parse postgres json");
        assert!(plan.analyzed);
        assert_eq!(plan.planning_time_ms, Some(0.42));
        assert_eq!(plan.execution_time_ms, Some(18.5));
        assert_eq!(plan.root.id, "n0");
        assert_eq!(plan.root.operator, "Sort");
        assert_eq!(plan.root.self_time_ms, Some(8.0));
        assert_eq!(plan.root.children.len(), 1);

        let scan = &plan.root.children[0];
        assert_eq!(scan.id, "n1");
        assert_eq!(scan.relation.as_deref(), Some("events"));
        assert_eq!(scan.self_time_ms, Some(10.0));
        assert_eq!(scan.cost_share_pct, Some(75.0));
        assert_eq!(scan.buffers.as_ref().and_then(|b| b.shared_read), Some(200));

        let codes: Vec<&str> = plan.warnings.iter().map(|w| w.code.as_str()).collect();
        assert!(codes.contains(&"EXTERNAL_SORT"), "{codes:?}");
        assert!(codes.contains(&"SEQ_SCAN"), "{codes:?}");
        assert!(codes.contains(&"ROW_ESTIMATE_SKEW"), "{codes:?}");
    }

    #[test]
    fn parses_mysql_json_and_mariadb_analyze_json() {
        let mysql_json = r#"{
          "query_block": {
            "select_id": 1,
            "cost_info": { "query_cost": "120.50" },
            "ordering_operation": {
              "using_temporary_table": true,
              "using_filesort": true,
              "nested_loop": [
                {
                  "table": {
                    "table_name": "orders",
                    "access_type": "ALL",
                    "rows_examined_per_scan": 2000,
                    "cost_info": { "read_cost": "100.0", "eval_cost": "20.5", "prefix_cost": "120.5" },
                    "attached_condition": "(orders.total > 50)"
                  }
                }
              ]
            }
          }
        }"#;
        let plan = parse_mysql_explain_json(mysql_json, false).expect("parse mysql json");
        assert!(!plan.analyzed);
        assert_eq!(plan.total_cost, Some(120.5));
        let codes: Vec<&str> = plan.warnings.iter().map(|w| w.code.as_str()).collect();
        assert!(codes.contains(&"FILESORT"), "{codes:?}");
        assert!(codes.contains(&"TEMP_TABLE"), "{codes:?}");
        assert!(codes.contains(&"SEQ_SCAN"), "{codes:?}");

        let mariadb_analyze = r#"{
          "query_block": {
            "select_id": 1,
            "r_loops": 1,
            "r_total_time_ms": 4.25,
            "table": {
              "table_name": "users",
              "access_type": "ref",
              "key": "idx_email",
              "rows": 5,
              "r_loops": 1,
              "r_rows": 4,
              "r_total_time_ms": 3.5
            }
          }
        }"#;
        let mplan = parse_mysql_explain_json(mariadb_analyze, true).expect("parse mariadb analyze");
        assert!(mplan.analyzed);
        assert_eq!(mplan.execution_time_ms, Some(4.25));
        assert_eq!(mplan.root.children[0].index.as_deref(), Some("idx_email"));
        assert_eq!(mplan.root.children[0].actual_rows, Some(4.0));
    }

    #[test]
    fn parses_mysql_analyze_tree() {
        let tree = "\
-> Nested loop inner join  (cost=1.25 rows=2) (actual time=0.045..0.062 rows=2 loops=1)
    -> Filter: (orders.customer_id is not null)  (cost=0.55 rows=2) (actual time=0.020..0.025 rows=2 loops=1)
        -> Table scan on orders  (cost=0.55 rows=2000) (actual time=0.018..0.022 rows=2000 loops=1)
    -> Single-row index lookup on customers using PRIMARY (id=orders.customer_id)  (cost=0.30 rows=1) (actual time=0.011..0.011 rows=1 loops=2)
";
        let plan = parse_mysql_analyze_tree(tree).expect("parse mysql tree");
        assert!(plan.analyzed);
        assert_eq!(plan.root.operator, "Nested loop inner join");
        assert_eq!(plan.root.children.len(), 2);
        let lookup = &plan.root.children[1];
        assert_eq!(lookup.relation.as_deref(), Some("customers"));
        assert_eq!(lookup.index.as_deref(), Some("PRIMARY"));
        assert_eq!(lookup.actual_loops, Some(2.0));
        assert_eq!(lookup.actual_total_ms, Some(0.022));
        assert!(plan.warnings.iter().any(|w| w.code == "SEQ_SCAN"));
    }

    #[test]
    fn parses_sqlite_explain_query_plan_hierarchy() {
        let rows = vec![
            SqliteExplainRow {
                id: 3,
                parent: 0,
                detail: "SCAN orders".into(),
            },
            SqliteExplainRow {
                id: 5,
                parent: 0,
                detail: "SEARCH customers USING INTEGER PRIMARY KEY (rowid=?)".into(),
            },
            SqliteExplainRow {
                id: 12,
                parent: 0,
                detail: "USE TEMP B-TREE FOR ORDER BY".into(),
            },
        ];
        let plan = parse_sqlite_explain_rows(&rows).expect("parse sqlite plan");
        assert!(!plan.analyzed);
        assert_eq!(plan.root.operator, "QUERY PLAN");
        assert_eq!(plan.root.children.len(), 3);
        assert_eq!(plan.root.children[0].operator, "SCAN");
        assert_eq!(plan.root.children[0].relation.as_deref(), Some("orders"));
        assert_eq!(plan.root.children[1].operator, "SEARCH");
        assert_eq!(
            plan.root.children[1].index.as_deref(),
            Some("INTEGER PRIMARY KEY")
        );
        let codes: Vec<&str> = plan.warnings.iter().map(|w| w.code.as_str()).collect();
        assert!(codes.contains(&"SEQ_SCAN"), "{codes:?}");
        assert!(codes.contains(&"TEMP_BTREE"), "{codes:?}");
    }
}
