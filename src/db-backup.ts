import postgres from 'postgres'

import { buildDatabaseDdlSections, quoteIdent, quoteLiteral, type DatabaseDdlSections } from './db-ddl.js'
import { toPostgresJsUrl } from './postgres-executor.js'

/**
 * 完整备份:数据库结构 + 全部数据,输出为一个可直接用 psql 回放的 .sql 文件。
 *
 * - 主连接在 REPEATABLE READ 只读事务内生成结构并导出快照(pg_export_snapshot);
 *   每张表的数据 COPY 使用独立连接导入同一快照,保证结构与数据(以及各表之间)
 *   来自同一时间点;
 * - 数据按 pg_dump 的标准文本格式使用 COPY ... FROM stdin 流式输出
 *   (列清单排除生成列;COPY 允许对 identity 列写入原值);
 * - 数据插在表级约束之后、外键与触发器之前,恢复时无需处理外键顺序;
 * - 末尾用 setval 恢复各序列当前值,并刷新已填充的物化视图。
 *
 * 仓库内 postgres.js 在 COPY TO STDOUT 读完后同一连接无法继续执行下一条命令
 * (ROLLBACK 会挂起),所以每张表的 COPY 用一次性连接,读完即断开。
 */

interface BackupChunk {
  readonly bytes: Uint8Array
}

const textEncoder = new TextEncoder()

function encode(text: string): BackupChunk {
  return { bytes: textEncoder.encode(text) }
}

function qualifiedName(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`
}

async function* copyTable(
  databaseUrl: string,
  snapshotId: string,
  schema: string,
  table: string,
  columns: string[],
): AsyncGenerator<BackupChunk> {
  const qualified = qualifiedName(schema, table)
  const columnList = columns.map(quoteIdent).join(', ')

  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined })

  try {
    await sql.unsafe('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY').execute()
    await sql.unsafe(`SET TRANSACTION SNAPSHOT ${quoteLiteral(snapshotId)}`).execute()

    const stream = await sql.unsafe(`COPY (SELECT ${columnList} FROM ONLY ${qualified}) TO STDOUT`).readable()
    for await (const chunk of stream) {
      yield { bytes: chunk as Uint8Array }
    }
  } finally {
    // 读完 COPY 后该连接无法再执行 ROLLBACK(会挂起),直接断开由服务端回滚只读事务
    await sql.end({ timeout: 0 }).catch(() => undefined)
  }
}

export interface BackupStreamResult {
  /** 供 Content-Disposition 使用的文件名 */
  fileName: string
  body: ReadableStream<Uint8Array>
}

/** 生成完整备份的流式响应体;数据库不可读等错误在建立流之前抛出。 */
export async function createDatabaseBackupStream(connectionString: string): Promise<BackupStreamResult> {
  const databaseUrl = toPostgresJsUrl(connectionString)
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined })

  let sections: DatabaseDdlSections
  let snapshotId: string
  let sequenceValues: Array<{ name: string; value: string; isCalled: boolean }> = []

  try {
    await sql.unsafe('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY').execute()
    sections = await buildDatabaseDdlSections(sql, 'backup')

    const [snapshotRow] = await sql`SELECT pg_catalog.pg_export_snapshot() AS id`
    if (!snapshotRow) {
      throw new Error('导出快照失败。')
    }
    snapshotId = String(snapshotRow.id)

    for (const sequence of sections.sequences) {
      const qualified = qualifiedName(sequence.schema, sequence.name)
      const [row] = await sql.unsafe(`SELECT last_value::text AS value, is_called FROM ${qualified}`)
      sequenceValues.push({
        name: qualified,
        value: row ? String(row.value) : '1',
        isCalled: row ? Boolean(row.is_called) : false,
      })
    }
  } catch (error) {
    // 事务中或初始握手后,直接断开连接即可
    await sql.end({ timeout: 0 }).catch(() => undefined)
    throw error
  }

  // 导出快照必须保持主事务打开才能被 worker 连接导入:整个流式输出期间主连接不释放
  async function* generate(): AsyncGenerator<BackupChunk> {
    try {
      yield encode(`${sections.preamble}\n\n`)

      if (sections.tables !== '') {
        yield encode(`${sections.tables}\n\n`)
      }

      yield encode('-- —— 数据 ——\n')
      for (const table of sections.dataTables) {
        if (table.columns.length === 0) continue

        const qualified = qualifiedName(table.schema, table.table)
        const columnList = table.columns.map(quoteIdent).join(', ')

        yield encode(`\nCOPY ${qualified} (${columnList}) FROM stdin;\n`)
        yield* copyTable(databaseUrl, snapshotId, table.schema, table.table, table.columns)
        yield encode('\\.\n')
      }

      if (sequenceValues.length > 0) {
        yield encode('\n-- —— 序列当前值 ——\n')
        for (const sequence of sequenceValues) {
          yield encode(
            `SELECT pg_catalog.setval(${quoteLiteral(sequence.name)}, ${sequence.value}, ${sequence.isCalled ? 'true' : 'false'});\n`,
          )
        }
      }

      if (sections.postTables !== '') {
        yield encode(`\n${sections.postTables}\n`)
      }

      if (sections.trailing !== '') {
        yield encode(`\n${sections.trailing}\n`)
      }

      if (sections.refreshMatviews.length > 0) {
        yield encode('\n-- —— 刷新物化视图 ——\n')
        for (const view of sections.refreshMatviews) {
          yield encode(`REFRESH MATERIALIZED VIEW ${qualifiedName(view.schema, view.name)};\n`)
        }
      }
    } finally {
      await sql.unsafe('ROLLBACK').catch(() => undefined)
      await sql.end({ timeout: 2 }).catch(() => undefined)
    }
  }

  const iterator = generate()

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (next.done) {
          controller.close()
          return
        }
        controller.enqueue(next.value.bytes)
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() {
      await iterator.return?.(undefined)
    },
  })

  return { fileName: backupFileName(sections.name), body }
}

/** 轻量连接检查(备份按钮的 HEAD 预检用) */
export async function probeDatabaseConnection(connectionString: string): Promise<void> {
  const sql = postgres(toPostgresJsUrl(connectionString), { max: 1, onnotice: () => undefined, connect_timeout: 10 })
  try {
    await sql`SELECT 1`
  } finally {
    await sql.end({ timeout: 2 }).catch(() => undefined)
  }
}

function backupFileName(databaseName: string): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const safeName = databaseName.replace(/[\\/:*?"<>|\s]+/g, '_')
  return `${safeName}-backup-${stamp}.sql`
}
