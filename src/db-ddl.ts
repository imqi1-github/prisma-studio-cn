import postgres from 'postgres'

/**
 * 数据库看板的 DDL 生成(单表 / 整库)。
 *
 * 生成前把会话的 search_path 置空:PostgreSQL 的 pg_get_constraintdef /
 * pg_get_indexdef / pg_get_viewdef 等在对象不在 search_path 中时会输出带
 * Schema 的全限定名,导出的脚本因此可以脱离原 search_path 独立回放。
 */

export class DbAdminError extends Error {}

export function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function qualifiedIdent(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`
}

/** 语句末尾统一补分号(pg_get_* 系列函数的返回值分号可有可无) */
function ensureStatement(statement: string): string {
  const trimmed = statement.trimEnd()
  return trimmed.endsWith(';') ? trimmed : `${trimmed};`
}

/** 置空 search_path,让系统目录函数输出全限定名;连接为独立短连接,用完即关 */
export async function useExportSearchPath(sql: postgres.Sql): Promise<void> {
  await sql`SELECT pg_catalog.set_config('search_path', '', false)`
}

interface DdlSequence {
  schema: string
  name: string
  oid: string
  dataType: string
  startValue: string
  incrementBy: string
  minValue: string
  maxValue: string
  cacheSize: string
  cycle: boolean
  owner: string
  /** 'a' = serial 列拥有,'i' = identity 列拥有,null = 独立序列 */
  depType: string | null
  ownerTableOid: string | null
  ownerAttnum: string | null
}

interface DdlTable {
  oid: string
  owner: string
  comment: string | null
  relkind: string
  isPartition: boolean
  partitionBound: string | null
  partitionKey: string | null
  parentSchema: string | null
  parentTable: string | null
}

interface DdlColumn {
  attnum: string
  name: string
  type: string
  notNull: boolean
  defaultExpr: string | null
  identity: string | null
  generated: string | null
  comment: string | null
}

function sequenceOptions(sequence: DdlSequence): string {
  return (
    `START WITH ${sequence.startValue} INCREMENT BY ${sequence.incrementBy} ` +
    `MINVALUE ${sequence.minValue} MAXVALUE ${sequence.maxValue} CACHE ${sequence.cacheSize}` +
    (sequence.cycle ? ' CYCLE' : '')
  )
}

function createSequenceStatement(sequence: DdlSequence): string {
  return `CREATE SEQUENCE ${qualifiedIdent(sequence.schema, sequence.name)} AS ${sequence.dataType} ${sequenceOptions(sequence)};`
}

/** 读取非系统 Schema 下的全部序列(含归属关系),序列按名称排序 */
async function loadSequences(sql: postgres.Sql): Promise<DdlSequence[]> {
  const rows = await sql`
    SELECT n.nspname                         AS schema,
           c.relname                         AS name,
           c.oid::text                       AS oid,
           pg_catalog.format_type(s.seqtypid, NULL) AS data_type,
           s.seqstart::text                  AS start_value,
           s.seqincrement::text              AS increment_by,
           s.seqmin::text                    AS min_value,
           s.seqmax::text                    AS max_value,
           s.seqcache::text                  AS cache_size,
           s.seqcycle                        AS cycle,
           pg_catalog.pg_get_userbyid(c.relowner) AS owner,
           dep.deptype::text                 AS dep_type,
           dep.ref_table_oid                 AS owner_table_oid,
           dep.ref_attnum::text              AS owner_attnum
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_sequence s ON s.seqrelid = c.oid
    LEFT JOIN LATERAL (
      SELECT d.deptype, d.refobjid::text AS ref_table_oid, d.refobjsubid AS ref_attnum
      FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_class'::regclass
        AND d.objid = c.oid
        AND d.refclassid = 'pg_catalog.pg_class'::regclass
        AND d.deptype IN ('a', 'i')
      LIMIT 1
    ) dep ON true
    WHERE c.relkind = 'S'
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend e
        WHERE e.classid = 'pg_catalog.pg_class'::regclass AND e.objid = c.oid AND e.deptype = 'e'
      )
    ORDER BY n.nspname, c.relname
  `

  return rows.map((row) => ({
    schema: String(row.schema),
    name: String(row.name),
    oid: String(row.oid),
    dataType: String(row.data_type),
    startValue: String(row.start_value),
    incrementBy: String(row.increment_by),
    minValue: String(row.min_value),
    maxValue: String(row.max_value),
    cacheSize: String(row.cache_size),
    cycle: Boolean(row.cycle),
    owner: String(row.owner),
    depType: typeof row.dep_type === 'string' ? row.dep_type : null,
    ownerTableOid: row.owner_table_oid === null ? null : String(row.owner_table_oid),
    ownerAttnum: row.owner_attnum === null ? null : String(row.owner_attnum),
  }))
}

interface TableDdlResult {
  lines: string[]
  /** 需等所有表创建完再追加的外键语句 */
  deferredConstraints: string[]
  /** 分区索引需等父/子索引都建好后执行 ATTACH PARTITION */
  deferredAttaches: string[]
  /** serial 序列的 OWNED BY 需等表建好后再执行 */
  deferredSequenceOwnership: string[]
  /** 是否为实际存储数据的表(分区父表 relkind='p' 不直接存数据) */
  isDataTable: boolean
  /** 可用于数据导入的列名(排除生成列) */
  dataColumns: string[]
  /** 是否含 GENERATED ALWAYS 标识列:插入时需 OVERRIDING SYSTEM VALUE */
  hasIdentityAlways: boolean
}

/**
 * 单张表的完整 DDL(列、约束、独立索引、注释)。
 * - 分区子表用 PARTITION OF 语法,只输出本地约束 / 本地索引;
 * - 分区父表末尾带 PARTITION BY,约束仍走 ALTER TABLE ADD CONSTRAINT;
 * - 约束顺序固定为主键 → 唯一 → 检查 → 外键,外键可延迟到全部表建完后输出。
 */
async function buildTableDdl(
  sql: postgres.Sql,
  schema: string,
  table: string,
  sequences: DdlSequence[],
  options: { includeSerialSequences: boolean; deferForeignKeys: boolean },
): Promise<TableDdlResult> {
  const [tableRow] = await sql`
    SELECT c.oid::text                                          AS oid,
           pg_catalog.pg_get_userbyid(c.relowner)               AS owner,
           pg_catalog.obj_description(c.oid, 'pg_class')        AS comment,
           c.relkind::text                                      AS relkind,
           c.relispartition                                     AS is_partition,
           pg_catalog.pg_get_expr(c.relpartbound, c.oid)        AS partition_bound,
           pg_catalog.pg_get_partkeydef(c.oid)                  AS partition_key,
           pn.nspname                                           AS parent_schema,
           pc.relname                                           AS parent_table
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_inherits h ON h.inhrelid = c.oid
    LEFT JOIN pg_catalog.pg_class pc ON pc.oid = h.inhparent
    LEFT JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
    WHERE n.nspname = ${schema} AND c.relname = ${table} AND c.relkind IN ('r', 'p')
  `

  if (!tableRow) {
    throw new DbAdminError(`数据表 "${schema}.${table}" 不存在。`)
  }

  const info: DdlTable = {
    oid: String(tableRow.oid),
    owner: String(tableRow.owner),
    comment: typeof tableRow.comment === 'string' ? tableRow.comment : null,
    relkind: String(tableRow.relkind),
    isPartition: Boolean(tableRow.is_partition),
    partitionBound: typeof tableRow.partition_bound === 'string' ? tableRow.partition_bound : null,
    partitionKey: typeof tableRow.partition_key === 'string' ? tableRow.partition_key : null,
    parentSchema: typeof tableRow.parent_schema === 'string' ? tableRow.parent_schema : null,
    parentTable: typeof tableRow.parent_table === 'string' ? tableRow.parent_table : null,
  }

  const qualified = qualifiedIdent(schema, table)
  const lines: string[] = []
  const deferredConstraints: string[] = []
  const deferredAttaches: string[] = []
  const deferredSequenceOwnership: string[] = []

  const columnRows = await sql`
    SELECT a.attnum::text                                      AS attnum,
           a.attname                                           AS name,
           pg_catalog.format_type(a.atttypid, a.atttypmod)     AS type,
           a.attnotnull                                        AS not_null,
           pg_catalog.pg_get_expr(ad.adbin, ad.adrelid)        AS default_expr,
           a.attidentity::text                                 AS identity,
           a.attgenerated::text                                AS generated,
           pg_catalog.col_description(a.attrelid, a.attnum)    AS comment
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE a.attrelid = ${info.oid}::oid
      AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY a.attnum
  `

  const columns: DdlColumn[] = columnRows.map((row) => ({
    attnum: String(row.attnum),
    name: String(row.name),
    type: String(row.type),
    notNull: Boolean(row.not_null),
    defaultExpr: typeof row.default_expr === 'string' ? row.default_expr : null,
    identity: typeof row.identity === 'string' && row.identity !== '' ? row.identity : null,
    generated: typeof row.generated === 'string' && row.generated !== '' ? row.generated : null,
    comment: typeof row.comment === 'string' ? row.comment : null,
  }))

  const columnNameByAttnum = new Map(columns.map((column) => [column.attnum, column.name]))

  if (options.includeSerialSequences) {
    // 单表导出:serial 列依赖的序列必须一并输出,否则 DEFAULT nextval(...) 找不到序列
    for (const sequence of sequences) {
      if (
        sequence.depType === 'a' &&
        sequence.ownerTableOid === info.oid &&
        sequence.ownerAttnum !== null &&
        columnNameByAttnum.has(sequence.ownerAttnum)
      ) {
        lines.push(createSequenceStatement(sequence))
        lines.push(`ALTER SEQUENCE ${qualifiedIdent(sequence.schema, sequence.name)} OWNER TO ${quoteIdent(sequence.owner)};`)
      }
    }
  }

  if (info.isPartition && info.parentSchema !== null && info.parentTable !== null) {
    const parentQualified = qualifiedIdent(info.parentSchema, info.parentTable)
    lines.push(
      `CREATE TABLE ${qualified} PARTITION OF ${parentQualified}${info.partitionBound ? ` ${info.partitionBound}` : ''};`,
    )
  } else {
    const columnLines = columns.map((column) => {
      let line = `${quoteIdent(column.name)} ${column.type}`
      const identitySequence = sequences.find(
        (sequence) =>
          sequence.depType === 'i' && sequence.ownerTableOid === info.oid && sequence.ownerAttnum === column.attnum,
      )

      if (column.generated === 's' && column.defaultExpr) {
        line += ` GENERATED ALWAYS AS (${column.defaultExpr}) STORED`
      } else if (column.identity === 'a' || column.identity === 'd') {
        const mode = column.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'
        line += identitySequence
          ? ` GENERATED ${mode} AS IDENTITY (SEQUENCE NAME ${qualifiedIdent(identitySequence.schema, identitySequence.name)} ${sequenceOptions(identitySequence)})`
          : ` GENERATED ${mode} AS IDENTITY`
      } else if (column.defaultExpr) {
        line += ` DEFAULT ${column.defaultExpr}`
      }

      if (column.notNull) {
        line += ' NOT NULL'
      }

      return line
    })

    const body = columnLines.length > 0 ? `(\n${columnLines.map((line) => `    ${line}`).join(',\n')}\n)` : '()'
    const partitionClause = info.partitionKey ? ` PARTITION BY ${info.partitionKey}` : ''
    lines.push(`CREATE TABLE ${qualified} ${body}${partitionClause};`)
  }

  lines.push(`ALTER TABLE ${qualified} OWNER TO ${quoteIdent(info.owner)};`)

  // serial 序列的 OWNED BY 需在表建好之后执行
  for (const column of columns) {
    const serialSequence = sequences.find(
      (sequence) =>
        sequence.depType === 'a' && sequence.ownerTableOid === info.oid && sequence.ownerAttnum === column.attnum,
    )

    if (serialSequence) {
      deferredSequenceOwnership.push(
        `ALTER SEQUENCE ${qualifiedIdent(serialSequence.schema, serialSequence.name)} OWNED BY ${qualified}.${quoteIdent(column.name)};`,
      )
    }
  }

  // 仅输出本表本地定义的约束(分区子表自动继承父表的约束与索引,跳过 conislocal=false)
  const constraintRows = await sql`
    SELECT conname                                          AS name,
           contype::text                                    AS contype,
           pg_catalog.pg_get_constraintdef(oid, true)       AS definition
    FROM pg_catalog.pg_constraint
    WHERE conrelid = ${info.oid}::oid
      AND contype IN ('p', 'u', 'f', 'c')
      AND conislocal
    ORDER BY CASE contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 ELSE 3 END, conname
  `

  for (const constraint of constraintRows) {
    const statement = `ALTER TABLE ${qualified} ADD CONSTRAINT ${quoteIdent(String(constraint.name))} ${String(constraint.definition)};`
    if (constraint.contype === 'f' && options.deferForeignKeys) {
      deferredConstraints.push(statement)
    } else {
      lines.push(statement)
    }
  }

  // 独立索引:排除约束背后的索引,以及分区继承来的子索引(父索引会自动创建它们)
  const indexRows = await sql`
    SELECT ix.relname                                           AS name,
           pg_catalog.pg_get_indexdef(i.indexrelid)             AS definition,
           parent_ns.nspname                                    AS parent_schema,
           parent_ix.relname                                    AS parent_index
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class ix ON ix.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = ix.relnamespace
    LEFT JOIN pg_catalog.pg_inherits h ON h.inhrelid = i.indexrelid
    LEFT JOIN pg_catalog.pg_class parent_ix ON parent_ix.oid = h.inhparent
    LEFT JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid = parent_ix.relnamespace
    WHERE i.indrelid = ${info.oid}::oid
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = i.indexrelid)
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_inherits h2
        WHERE h2.inhrelid = i.indexrelid
      )
    ORDER BY ix.relname
  `

  for (const row of indexRows) {
    lines.push(ensureStatement(String(row.definition)))
    if (typeof row.parent_index === 'string' && typeof row.parent_schema === 'string') {
      deferredAttaches.push(
        `ALTER INDEX ${qualifiedIdent(String(row.parent_schema), String(row.parent_index))} ATTACH PARTITION ${qualifiedIdent(schema, String(row.name))};`,
      )
    }
  }

  if (info.comment !== null && info.comment !== '') {
    lines.push(`COMMENT ON TABLE ${qualified} IS ${quoteLiteral(info.comment)};`)
  }

  for (const column of columns) {
    if (column.comment) {
      lines.push(`COMMENT ON COLUMN ${qualified}.${quoteIdent(column.name)} IS ${quoteLiteral(column.comment)};`)
    }
  }

  return {
    lines,
    deferredConstraints,
    deferredAttaches,
    deferredSequenceOwnership,
    isDataTable: info.relkind === 'r',
    dataColumns: columns.filter((column) => column.generated === null).map((column) => column.name),
    hasIdentityAlways: columns.some((column) => column.identity === 'a'),
  }
}

/** 单张表的建表 DDL(供「复制 DDL」与「下载 .sql」使用) */
export async function getTableDdlSql(sql: postgres.Sql, schema: string, table: string): Promise<string> {
  await useExportSearchPath(sql)
  const sequences = await loadSequences(sql)
  const result = await buildTableDdl(sql, schema, table, sequences, {
    includeSerialSequences: true,
    deferForeignKeys: false,
  })

  return [...result.lines, ...result.deferredSequenceOwnership, ...result.deferredAttaches].join('\n')
}

interface ViewRow {
  oid: string
  schema: string
  name: string
  kind: string
  definition: string
  populated: boolean
  owner: string
  comment: string | null
}

interface FunctionRow {
  oid: string
  kind: string
  signature: string
  owner: string
  definition: string
}

export interface DdlDataTable {
  schema: string
  table: string
  /** 可写入的列(已排除生成列),按 attnum 排序 */
  columns: string[]
  /** 含 GENERATED ALWAYS 标识列,插入时需 OVERRIDING SYSTEM VALUE */
  identityAlways: boolean
}

export interface DatabaseDdlSections {
  name: string
  /** 文件头、扩展、Schema、类型、序列 */
  preamble: string
  /** 数据表(含主键 / 唯一 / 检查约束与独立索引) */
  tables: string
  /** 外键、分区索引 ATTACH、序列 OWNED BY */
  postTables: string
  /** 函数、视图 / 物化视图、触发器 */
  trailing: string
  /** 需要导出数据的表 */
  dataTables: DdlDataTable[]
  /** 需要恢复当前值的序列(含 serial / identity 列拥有的序列) */
  sequences: Array<{ schema: string; name: string }>
  /** 已填充的物化视图,数据恢复后需要 REFRESH */
  refreshMatviews: Array<{ schema: string; name: string }>
}

/**
 * 整个数据库的 DDL,按节拆分:
 * 扩展 → 用户类型(枚举、域) → 序列 → 数据表(按分区层级) → 外键 →
 * 函数 → 视图 / 物化视图 → 触发器。
 *
 * 完整备份时把数据节插在 tables 与 postTables 之间:表级约束(主键 / 唯一 / 检查)
 * 已存在,外键与触发器尚未创建,因此无需按外键依赖顺序导入数据。
 *
 * 建库语句(CREATE DATABASE)不能与其它语句同处一个事务 / 批次,
 * 所以它以注释形式写在文件头,并标明需先建库、连接新库后再执行本脚本。
 */
export async function buildDatabaseDdlSections(
  sql: postgres.Sql,
  mode: 'schema' | 'backup',
): Promise<DatabaseDdlSections> {
  await useExportSearchPath(sql)

  const [database] = await sql`
    SELECT current_database()              AS name,
           pg_catalog.pg_get_userbyid(d.datdba) AS owner,
           pg_catalog.pg_encoding_to_char(d.encoding) AS encoding,
           d.datcollate                    AS collate,
           d.datctype                      AS ctype
    FROM pg_catalog.pg_database d
    WHERE d.datname = current_database()
  `

  if (!database) {
    throw new DbAdminError('无法读取数据库信息。')
  }

  const databaseName = String(database.name)
  const lines: string[] = []

  const localeParts = [
    typeof database.collate === 'string' && database.collate !== '' ? ` LC_COLLATE ${quoteLiteral(database.collate)}` : '',
    typeof database.ctype === 'string' && database.ctype !== '' ? ` LC_CTYPE ${quoteLiteral(database.ctype)}` : '',
  ]
  const createDatabaseStatement =
    `CREATE DATABASE ${quoteIdent(databaseName)} WITH OWNER ${quoteIdent(String(database.owner))} TEMPLATE template0` +
    ` ENCODING ${quoteLiteral(String(database.encoding))}${localeParts.join('')};`

  lines.push(
    mode === 'backup'
      ? '-- 由 Prisma Studio 中文版「数据库」看板生成(完整备份:结构 + 数据)'
      : '-- 由 Prisma Studio 中文版「数据库」看板生成',
  )
  lines.push(`-- 目标数据库:${databaseName}`)
  if (mode === 'backup') {
    lines.push('-- 恢复方式:先单独执行下面这行建库并连接到新库,再执行本脚本(例如 psql -v ON_ERROR_STOP=1 -d <新库> -f <本文件>):')
  } else {
    lines.push('-- 本脚本可在空库中一次性执行;但 CREATE DATABASE 不能与其它语句同处一个事务 / 批次,')
    lines.push('-- 所以建库语句未直接执行,重建时请先单独执行下面这行,连接到新库后再执行本脚本:')
  }
  lines.push(`-- ${createDatabaseStatement}`)
  lines.push('')

  // —— 扩展 ——
  const extensionRows = await sql`
    SELECT e.extname AS name, en.nspname AS schema
    FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_namespace en ON en.oid = e.extnamespace
    ORDER BY e.extname
  `

  for (const extension of extensionRows) {
    lines.push(
      `CREATE EXTENSION IF NOT EXISTS ${quoteIdent(String(extension.name))} WITH SCHEMA ${quoteIdent(String(extension.schema))};`,
    )
  }

  if (extensionRows.length > 0) {
    lines.push('')
  }

  // —— 非 public 的用户 Schema ——
  const schemaRows = await sql`
    SELECT n.nspname                          AS name,
           pg_catalog.pg_get_userbyid(n.nspowner) AS owner
    FROM pg_catalog.pg_namespace n
    WHERE n.nspname NOT IN ('public', 'pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
    ORDER BY n.nspname
  `

  for (const schema of schemaRows) {
    lines.push(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(String(schema.name))};`)
    lines.push(`ALTER SCHEMA ${quoteIdent(String(schema.name))} OWNER TO ${quoteIdent(String(schema.owner))};`)
  }

  if (schemaRows.length > 0) {
    lines.push('')
  }

  // —— 用户自定义类型:枚举、域(排除扩展成员) ——
  const typeRows = await sql`
    SELECT n.nspname                                              AS schema,
           t.typname                                              AS name,
           t.oid::text                                            AS oid,
           t.typtype::text                                        AS kind,
           pg_catalog.format_type(t.typbasetype, t.typtypmod)     AS base_type,
           pg_catalog.pg_get_expr(t.typdefaultbin, 0)             AS default_expr,
           t.typnotnull                                           AS not_null,
           pg_catalog.pg_get_userbyid(t.typowner)                 AS owner,
           (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)
            FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid)  AS labels
    FROM pg_catalog.pg_type t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
      AND t.typtype IN ('e', 'd')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e'
      )
    ORDER BY CASE t.typtype WHEN 'e' THEN 0 ELSE 1 END, n.nspname, t.typname
  `

  const domainConstraintRows = await sql`
    SELECT c.contypid::text                        AS type_oid,
           c.conname                               AS name,
           pg_catalog.pg_get_constraintdef(c.oid)  AS definition
    FROM pg_catalog.pg_constraint c
    WHERE c.contypid <> 0
    ORDER BY c.conname
  `

  for (const type of typeRows) {
    const qualified = qualifiedIdent(String(type.schema), String(type.name))

    if (type.kind === 'e') {
      const labels = (Array.isArray(type.labels) ? type.labels : []).map((label: unknown) => quoteLiteral(String(label)))
      lines.push(`CREATE TYPE ${qualified} AS ENUM (${labels.join(', ')});`)
    } else {
      let statement = `CREATE DOMAIN ${qualified} AS ${String(type.base_type)}`
      if (typeof type.default_expr === 'string') statement += ` DEFAULT ${type.default_expr}`
      if (type.not_null) statement += ' NOT NULL'
      for (const constraint of domainConstraintRows) {
        if (String(constraint.type_oid) === String(type.oid)) {
          statement += ` CONSTRAINT ${quoteIdent(String(constraint.name))} ${String(constraint.definition)}`
        }
      }
      lines.push(`${statement};`)
    }

    lines.push(`ALTER TYPE ${qualified} OWNER TO ${quoteIdent(String(type.owner))};`)
  }

  if (typeRows.length > 0) {
    lines.push('')
  }

  // —— 序列:独立序列与 serial 列拥有的序列在此创建;identity 序列随列内联创建 ——
  const allSequences = await loadSequences(sql)

  for (const sequence of allSequences) {
    if (sequence.depType === 'i') continue
    lines.push(createSequenceStatement(sequence))
    lines.push(`ALTER SEQUENCE ${qualifiedIdent(sequence.schema, sequence.name)} OWNER TO ${quoteIdent(sequence.owner)};`)
  }

  if (allSequences.some((sequence) => sequence.depType !== 'i')) {
    lines.push('')
  }

  const preamble = lines.join('\n').trimEnd()
  lines.length = 0

  // —— 数据表:按分区层级深度排序,父表先于分区子表 ——
  const tableRows = await sql`
    WITH RECURSIVE tree AS (
      SELECT c.oid, 0 AS depth
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits h WHERE h.inhrelid = c.oid)
      UNION ALL
      SELECT child.oid, tree.depth + 1
      FROM tree
      JOIN pg_catalog.pg_inherits h ON h.inhparent = tree.oid
      JOIN pg_catalog.pg_class child ON child.oid = h.inhrelid
      WHERE child.relkind IN ('r', 'p')
    )
    SELECT n.nspname AS schema, c.relname AS table
    FROM tree
    JOIN pg_catalog.pg_class c ON c.oid = tree.oid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
    ORDER BY tree.depth, n.nspname, c.relname
  `

  const deferredConstraints: string[] = []
  const deferredAttaches: string[] = []
  const deferredSequenceOwnership: string[] = []
  const dataTables: DdlDataTable[] = []

  for (const row of tableRows) {
    const schema = String(row.schema)
    const table = String(row.table)
    const result = await buildTableDdl(sql, schema, table, allSequences, {
      includeSerialSequences: false,
      deferForeignKeys: true,
    })
    lines.push('', ...result.lines)
    deferredConstraints.push(...result.deferredConstraints)
    deferredAttaches.push(...result.deferredAttaches)
    deferredSequenceOwnership.push(...result.deferredSequenceOwnership)

    if (result.isDataTable) {
      dataTables.push({
        schema,
        table,
        columns: result.dataColumns,
        identityAlways: result.hasIdentityAlways,
      })
    }
  }

  const tables = lines.join('\n').trim()
  lines.length = 0

  const pushSection = (statements: string[]): void => {
    if (statements.length === 0) return
    lines.push('', ...statements)
  }

  pushSection(deferredSequenceOwnership)
  pushSection(deferredConstraints)
  pushSection(deferredAttaches)

  const postTables = lines.join('\n').trim()
  lines.length = 0

  // —— 函数与存储过程(排除扩展成员,例如 pg_trgm 安装到 public 的函数) ——
  const functionRows = await sql`
    SELECT p.oid::text                                     AS oid,
           p.oid::regprocedure::text                       AS signature,
           p.prokind::text                                 AS kind,
           pg_catalog.pg_get_userbyid(p.proowner)          AS owner,
           pg_catalog.pg_get_functiondef(p.oid)            AS definition
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
      AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
    ORDER BY n.nspname, p.proname, p.oid
  `

  const functionStatements: string[] = []
  for (const row of functionRows) {
    const functionRow: FunctionRow = {
      oid: String(row.oid),
      kind: String(row.kind),
      signature: String(row.signature),
      owner: String(row.owner),
      definition: String(row.definition),
    }
    const keyword = functionRow.kind === 'p' ? 'PROCEDURE' : 'FUNCTION'
    functionStatements.push(ensureStatement(functionRow.definition))
    functionStatements.push(`ALTER ${keyword} ${functionRow.signature} OWNER TO ${quoteIdent(functionRow.owner)};`)
  }
  pushSection(functionStatements)

  // —— 视图 / 物化视图:按依赖拓扑排序,被依赖的视图先建 ——
  const viewRows = await sql`
    SELECT c.oid::text                                    AS oid,
           n.nspname                                      AS schema,
           c.relname                                      AS name,
           c.relkind::text                                AS kind,
           pg_catalog.pg_get_viewdef(c.oid, true)         AS definition,
           c.relispopulated                               AS populated,
           pg_catalog.pg_get_userbyid(c.relowner)         AS owner,
           pg_catalog.obj_description(c.oid, 'pg_class')  AS comment
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
      )
    ORDER BY n.nspname, c.relname
  `

  const views: ViewRow[] = viewRows.map((row) => ({
    oid: String(row.oid),
    schema: String(row.schema),
    name: String(row.name),
    kind: String(row.kind),
    definition: String(row.definition),
    populated: Boolean(row.populated),
    owner: String(row.owner),
    comment: typeof row.comment === 'string' ? row.comment : null,
  }))

  const viewDependencyRows = await sql`
    SELECT r.ev_class::text AS view_oid, d.refobjid::text AS ref_oid
    FROM pg_catalog.pg_rewrite r
    JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.oid
    WHERE d.refclassid = 'pg_catalog.pg_class'::regclass
      AND d.deptype = 'n'
  `

  const viewByOid = new Map(views.map((view) => [view.oid, view]))
  const dependencies = new Map<string, Set<string>>()

  for (const row of viewDependencyRows) {
    const viewOid = String(row.view_oid)
    const refOid = String(row.ref_oid)
    if (!viewByOid.has(viewOid) || !viewByOid.has(refOid)) continue
    const set = dependencies.get(viewOid) ?? new Set<string>()
    set.add(refOid)
    dependencies.set(viewOid, set)
  }

  const orderedViews: ViewRow[] = []
  const visited = new Set<string>()
  const visiting = new Set<string>()

  const visit = (oid: string): void => {
    if (visited.has(oid) || visiting.has(oid)) return
    visiting.add(oid)
    for (const dependency of dependencies.get(oid) ?? []) visit(dependency)
    visiting.delete(oid)
    visited.add(oid)
    const view = viewByOid.get(oid)
    if (view) orderedViews.push(view)
  }

  for (const view of views) visit(view.oid)

  const refreshMatviews: Array<{ schema: string; name: string }> = []
  const viewStatements: string[] = []
  for (const view of orderedViews) {
    const qualified = qualifiedIdent(view.schema, view.name)
    const definition = view.definition.trim()

    if (view.kind === 'm') {
      const body = definition.endsWith(';') ? definition.slice(0, -1) : definition
      viewStatements.push(`CREATE MATERIALIZED VIEW ${qualified} AS\n${body}\nWITH NO DATA;`)
      viewStatements.push(`ALTER MATERIALIZED VIEW ${qualified} OWNER TO ${quoteIdent(view.owner)};`)
      if (view.populated) refreshMatviews.push({ schema: view.schema, name: view.name })
    } else {
      viewStatements.push(`CREATE VIEW ${qualified} AS\n${ensureStatement(definition)}`)
      viewStatements.push(`ALTER VIEW ${qualified} OWNER TO ${quoteIdent(view.owner)};`)
    }

    if (view.comment !== null && view.comment !== '') {
      viewStatements.push(`COMMENT ON ${view.kind === 'm' ? 'MATERIALIZED VIEW' : 'VIEW'} ${qualified} IS ${quoteLiteral(view.comment)};`)
    }

    if (view.kind === 'm') {
      // 物化视图上的索引需在视图创建之后单独建立
      const indexRows = await sql`
        SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_catalog.pg_index i
        WHERE i.indrelid = ${view.oid}::oid
        ORDER BY i.indexrelid::regclass::text
      `
      for (const row of indexRows) {
        viewStatements.push(ensureStatement(String(row.definition)))
      }
    }
  }
  pushSection(viewStatements)

  // —— 触发器(排除内部触发器与分区自动克隆的触发器,它们由约束 / 父表自动生成) ——
  const triggerRows = await sql`
    SELECT pg_catalog.pg_get_triggerdef(t.oid) AS definition
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal
      AND t.tgparentid = 0
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg\\_toast%'
      AND n.nspname NOT LIKE 'pg\\_temp%'
    ORDER BY n.nspname, c.relname, t.tgname
  `

  pushSection(triggerRows.map((row) => ensureStatement(String(row.definition))))

  const trailing = lines.join('\n').trim()

  return {
    name: databaseName,
    preamble,
    tables,
    postTables,
    trailing,
    dataTables,
    sequences: allSequences.map((sequence) => ({ schema: sequence.schema, name: sequence.name })),
    refreshMatviews,
  }
}

/** 整个数据库的 DDL(不含数据),供「数据库 DDL」面板展示与复制。 */
export async function getDatabaseDdlSql(sql: postgres.Sql): Promise<{ name: string; ddl: string }> {
  const sections = await buildDatabaseDdlSections(sql, 'schema')
  const ddl = [sections.preamble, sections.tables, sections.postTables, sections.trailing]
    .filter((part) => part.trim() !== '')
    .join('\n\n')

  return { name: sections.name, ddl }
}
