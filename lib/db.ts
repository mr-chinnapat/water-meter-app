import { Pool, PoolClient } from "pg";

const pool = new Pool({
  connectionString: "postgresql://root:5ZoPWmFtFXDFroYh@94.74.115.204:5432/ocr_service",
});

//const pool = new Pool({
//  connectionString: "postgresql://misterchin:bmw1655@127.0.0.1:5432/so_db",
//});

export async function query(sql: string, params?: any[]) {
  const client = await pool.connect();
  try {
    await client.query('SET search_path TO pwamapview');
    const res = await client.query(sql, params);
    return res;
  } finally {
    client.release();
  }
}

/**
 * รันหลาย query ภายใน transaction เดียวกัน (ใช้ client เดียว)
 * - BEGIN → callback → COMMIT
 * - ถ้า error → ROLLBACK อัตโนมัติ
 */
export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SET search_path TO pwamapview');
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
