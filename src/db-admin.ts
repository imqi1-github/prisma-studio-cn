import postgres from 'postgres'

import { DbAdminError, getDatabaseDdlSql, getTableDdlSql } from './db-ddl.js'
import { toPostgresJsUrl } from './postgres-executor.js'

export { DbAdminError }

/**
 * 数据库看板:Studio 侧边栏「数据库」页签的数据来源(全部只读)。
 *
 * 查询只读系统目录(pg_database / pg_namespace / pg_extension 等)与
 * version() 等函数;标识符经转义后才允许拼进 SQL,
 * 其余输入一律走参数绑定。DDL 生成见 db-ddl.ts。每次调用使用独立短连接,用完即关。
 */

export interface DatabaseOverview {
  name: string
  owner: string
  encoding: string
  collate: string
  ctype: string
  size: string
  connections: number
  connectionLimit: number
  allowConnect: boolean
  version: string
  schemas: Array<{ name: string; tables: number }>
  extensions: Array<{ name: string; version: string }>
}

export interface TableAdminInfo {
  schema: string
  table: string
  owner: string
  size: string
  comment: string | null
  estimatedRows: number | null
  columns: number
  indexes: number
}

function readString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]

  if (typeof value !== 'string' || value.trim() === '') {
    throw new DbAdminError(`缺少参数 ${key}。`)
  }

  return value.trim()
}

async function withClient<T>(databaseUrl: string, run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined })

  try {
    return await run(sql)
  } finally {
    await sql.end({ timeout: 5 })
  }
}

/** 当前连接的数据库概览:基本信息 + 非系统 Schema + 已安装扩展。 */
export async function getDatabaseOverview(connectionString: string): Promise<DatabaseOverview> {
  return withClient(toPostgresJsUrl(connectionString), async (sql) => {
    const [row] = await sql`
      SELECT current_database()               AS name,
             pg_get_userbyid(d.datdba)        AS owner,
             pg_encoding_to_char(d.encoding)  AS encoding,
             d.datcollate                     AS collate,
             d.datctype                       AS ctype,
             d.datallowconn                   AS allow_connect,
             d.datconnlimit::int              AS connection_limit,
             pg_size_pretty(pg_database_size(d.datname)) AS size,
             (SELECT count(*) FROM pg_stat_activity WHERE datname = d.datname AND pid <> pg_backend_pid())::int AS connections,
             version()                        AS version
      FROM pg_database d
      WHERE d.datname = current_database()
    `

    if (!row) {
      throw new DbAdminError('无法读取数据库信息。')
    }

    const schemaRows = await sql`
      SELECT n.nspname AS name,
             count(c.oid)::int AS tables
      FROM pg_namespace n
      LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r', 'p')
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      GROUP BY n.nspname
      ORDER BY n.nspname
    `

    const extensionRows = await sql`
      SELECT extname    AS name,
             extversion AS version
      FROM pg_extension
      ORDER BY extname
    `

    return {
      name: String(row.name),
      owner: String(row.owner),
      encoding: String(row.encoding),
      collate: String(row.collate),
      ctype: String(row.ctype),
      size: String(row.size),
      connections: Number(row.connections),
      connectionLimit: Number(row.connection_limit),
      allowConnect: Boolean(row.allow_connect),
      version: String(row.version),
      schemas: schemaRows.map((schema) => ({ name: schema.name, tables: Number(schema.tables) })),
      extensions: extensionRows.map((extension) => ({
        name: extension.name,
        version: String(extension.version),
      })),
    }
  })
}

/** 非系统 Schema 下的全部数据表(基础信息 + 列数 / 索引数)。 */
export async function listTables(connectionString: string): Promise<TableAdminInfo[]> {
  return withClient(toPostgresJsUrl(connectionString), async (sql) => {
    const rows = await sql`
      SELECT n.nspname                                     AS schema,
             c.relname                                     AS table,
             pg_get_userbyid(c.relowner)                   AS owner,
             pg_size_pretty(pg_total_relation_size(c.oid)) AS size,
             obj_description(c.oid, 'pg_class')            AS comment,
             c.reltuples::bigint                           AS estimated_rows,
             (SELECT count(*) FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped)::int AS columns,
             (SELECT count(*) FROM pg_index i WHERE i.indrelid = c.oid)::int AS indexes
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      ORDER BY n.nspname, c.relname
    `

    return rows.map((row) => ({
      schema: row.schema,
      table: row.table,
      owner: row.owner,
      size: row.size,
      comment: typeof row.comment === 'string' ? row.comment : null,
      estimatedRows: row.estimated_rows === null ? null : Number(row.estimated_rows),
      columns: Number(row.columns),
      indexes: Number(row.indexes),
    }))
  })
}

/** 单张表的建表 DDL。 */
export async function getTableDdl(
  connectionString: string,
  payload: Record<string, unknown>,
): Promise<{ schema: string; table: string; ddl: string }> {
  const schema = readString(payload, 'schema')
  const table = readString(payload, 'table')

  return withClient(toPostgresJsUrl(connectionString), async (sql) => ({
    schema,
    table,
    ddl: await getTableDdlSql(sql, schema, table),
  }))
}

/**
 * 整个数据库的 DDL:扩展 + 用户类型 + 序列 + 全部数据表 + 函数 + 视图 + 触发器,
 * 单连接内顺序生成(表多时避免反复建连)。
 */
export async function getDatabaseDdl(connectionString: string): Promise<{ name: string; ddl: string }> {
  return withClient(toPostgresJsUrl(connectionString), (sql) => getDatabaseDdlSql(sql))
}

const API_ACTIONS: Record<
  string,
  (connectionString: string, payload: Record<string, unknown>) => Promise<unknown>
> = {
  overview: (connectionString) => getDatabaseOverview(connectionString),
  tables: (connectionString) => listTables(connectionString),
  'tables/ddl': getTableDdl,
  'database/ddl': (connectionString) => getDatabaseDdl(connectionString),
}

/** 处理 /db-api/<action> 请求;action 未注册时返回 null(由调用方回 404)。 */
export async function handleDbAdminApi(
  action: string,
  payload: unknown,
  connectionString: string,
): Promise<Response | null> {
  const handler = API_ACTIONS[action]

  if (handler === undefined) {
    return null
  }

  try {
    const record = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
    const result = await handler(connectionString, record)

    return Response.json({ ok: true, data: result })
  } catch (error) {
    if (error instanceof DbAdminError) {
      return Response.json({ ok: false, error: error.message }, { status: 400 })
    }

    // 数据库侧错误把 message 原样透传给界面
    const message = error instanceof Error ? error.message : '数据库查询失败。'
    console.error('[数据库看板]', error)
    return Response.json({ ok: false, error: message }, { status: 400 })
  }
}
