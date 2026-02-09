import { NextRequest, NextResponse } from "next/server"
import { query, withTransaction } from "@/lib/db"

// =====================================================
// CONFIG
// =====================================================

export const maxDuration = 300 // 5 นาที (สำหรับ Vercel/serverless)

// จำนวน row ต่อ batch (500 × 13 params = 6,500 → ใน limit ของ PostgreSQL 65,535)
const BATCH_SIZE = 500
const COLUMNS_PER_ROW = 13

// =====================================================
// HELPER FUNCTIONS
// =====================================================

/**
 * Smart CSV parser ที่รองรับ comma ใน field custname/custaddr
 *
 * Headers: mtrrdroute,latitude,lontitude,meterno,custcode,mtrseq,custname,custaddr,recorddate,image_url
 * Index:   0          1        2         3       4        5      6        7        8          9
 *
 * Strategy: ถ้า split(",") ได้จำนวน cols > headers → มี comma ซ่อนอยู่ใน data
 *   - 6 คอลัมน์แรก (mtrrdroute → mtrseq) → ปลอดภัย ไม่มี comma
 *   - image_url จากท้าย → หาโดย pattern https://
 *   - recorddate อยู่ก่อน image_url → หาโดย pattern วันที่ YYYY-MM-DD
 *   - ตรงกลางที่เหลือ → custname (ตัวแรก) + custaddr (join ที่เหลือ)
 */
function parseCSV(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== '')
  if (lines.length < 2) return []

  const headers = lines[0].split(",").map(h => h.trim().replace(/"/g, ''))
  const expectedCols = headers.length

  return lines.slice(1).map(line => {
    const cols = line.split(",").map(c => c.trim().replace(/"/g, ''))

    // ── Normal case: จำนวน cols ตรงกับ headers ──
    if (cols.length === expectedCols) {
      const obj: Record<string, string> = {}
      headers.forEach((h, i) => { obj[h] = cols[i] || "" })
      return obj
    }

    // ── Extra commas: parse from both ends ──
    if (cols.length > expectedCols) {
      const obj: Record<string, string> = {}

      // First 6 columns from left (mtrrdroute → mtrseq) — always clean
      for (let i = 0; i < 6 && i < headers.length; i++) {
        obj[headers[i]] = cols[i] || ""
      }

      // Find image_url from the end (starts with http)
      let imageUrlIdx = cols.length - 1
      while (imageUrlIdx > 6 && !cols[imageUrlIdx].match(/^https?:\/\//i)) {
        imageUrlIdx--
      }
      obj['image_url'] = cols[imageUrlIdx] || ""

      // Find recorddate just before image_url (matches YYYY-MM-DD pattern)
      let recorddateIdx = imageUrlIdx - 1
      // ถ้า recorddate ไม่ตรง pattern → ลองหาจากขวาไปซ้าย
      while (recorddateIdx > 6 && !cols[recorddateIdx].match(/^\d{4}-\d{2}-\d{2}/)) {
        recorddateIdx--
      }
      obj['recorddate'] = cols[recorddateIdx] || ""

      // Middle: custname (index 6) + custaddr (7 → recorddateIdx-1, join ด้วย comma)
      obj['custname'] = cols[6] || ""
      if (recorddateIdx > 7) {
        obj['custaddr'] = cols.slice(7, recorddateIdx).join(",")
      } else {
        obj['custaddr'] = cols[7] || ""
      }

      return obj
    }

    // ── Less columns than expected — map what we have ──
    const obj: Record<string, string> = {}
    headers.forEach((h, i) => { obj[h] = cols[i] || "" })
    return obj
  })
}

/**
 * Validate และ parse recorddate
 * ต้อง match pattern YYYY-MM-DD ไม่งั้น return null → ไม่ส่งขยะเข้า PostgreSQL
 */
function parseRecordDate(dateStr: string): string | null {
  if (!dateStr || dateStr.trim() === '') return null
  const trimmed = dateStr.trim()
  // ต้อง match pattern วันที่ เช่น 2568-08-01 07:35:52.000
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed
  }
  console.warn(`⚠️ Invalid date format, skipping: "${trimmed.substring(0, 50)}"`)
  return null
}

/**
 * เตรียม parameter array สำหรับ 1 row (13 ค่า)
 */
function prepareRowParams(row: Record<string, string>, branchId: string): any[] {
  const meterbranch = (row.mtrrdroute || "").toString().trim()

  const longitude = row.lontitude !== undefined && row.lontitude !== null && row.lontitude !== ""
    ? parseFloat(row.lontitude.toString())
    : (row.longitude !== undefined && row.longitude !== null && row.longitude !== ""
      ? parseFloat(row.longitude.toString())
      : null)

  const latitude = row.latitude !== undefined && row.latitude !== null && row.latitude !== ""
    ? parseFloat(row.latitude.toString())
    : null

  const mtrseq = row.mtrseq !== undefined && row.mtrseq !== null && row.mtrseq !== ""
    ? Number.parseInt(row.mtrseq.toString())
    : null

  const recorddate = parseRecordDate(row.recorddate || "")
  const status = (row.status || "").toString().trim() || null

  return [
    meterbranch,                                                    // $1  meterbranch
    meterbranch,                                                    // $2  mtrrdroute
    (row.meterno || "").toString().trim(),                          // $3  meterno
    (row.custcode || "").toString().trim(),                         // $4  custcode
    mtrseq,                                                         // $5  mtrseq
    recorddate,                                                     // $6  recorddate
    (row.custname || row.cusname || "").toString().trim(),          // $7  cusname
    (row.custaddr || row.cusaddr || "").toString().trim(),          // $8  cusaddr
    latitude,                                                       // $9  latitude
    longitude,                                                      // $10 longitude
    (row.image_url || "").toString().trim(),                        // $11 image_url
    status,                                                         // $12 status
    Number.parseInt(branchId)                                       // $13 branch_id
  ]
}

/**
 * สร้าง SQL สำหรับ batch upsert (INSERT ... ON CONFLICT DO UPDATE)
 *
 * ⚠️ status จะไม่ถูก UPDATE สำหรับ record ที่มีอยู่แล้ว
 *    เพื่อรักษาค่า "นำทางเสร็จแล้ว" (status='Y')
 */
function buildBatchUpsertSQL(rowCount: number): string {
  const valuePlaceholders: string[] = []
  for (let i = 0; i < rowCount; i++) {
    const offset = i * COLUMNS_PER_ROW
    const params = Array.from({ length: COLUMNS_PER_ROW }, (_, j) => `$${offset + j + 1}`)
    valuePlaceholders.push(`(${params.join(', ')})`)
  }

  return `
    INSERT INTO pwamapview.routes (
      meterbranch, mtrrdroute, meterno, custcode, mtrseq,
      recorddate, cusname, cusaddr, latitude, longitude,
      image_url, status, branch_id
    )
    VALUES ${valuePlaceholders.join(', ')}
    ON CONFLICT (branch_id, custcode) DO UPDATE SET
      meterbranch = EXCLUDED.meterbranch,
      mtrrdroute  = EXCLUDED.mtrrdroute,
      meterno     = EXCLUDED.meterno,
      mtrseq      = EXCLUDED.mtrseq,
      recorddate  = EXCLUDED.recorddate,
      cusname     = EXCLUDED.cusname,
      cusaddr     = EXCLUDED.cusaddr,
      latitude    = EXCLUDED.latitude,
      longitude   = EXCLUDED.longitude,
      image_url   = EXCLUDED.image_url
  `
}

// =====================================================
// MAIN API HANDLER
//
// วิธีการ: Unique Index + ON CONFLICT + SAVEPOINT
// ─────────────────────────────────────────────────
// 1) สร้าง Unique Index (branch_id, custcode) ถ้ายังไม่มี
//    → ทำนอก transaction เพื่อไม่ให้ abort data import
// 2) Dedup CSV → ตัด custcode ซ้ำ (เก็บ row สุดท้าย)
//    → จำเป็น! เพราะ ON CONFLICT ใน INSERT เดียวกัน
//      ถ้ามี key ซ้ำจะ error "cannot affect row a second time"
// 3) Batch upsert ภายใน transaction
//    → SAVEPOINT per batch: batch พัง → ลอง row เดี่ยว
//    → SAVEPOINT per row:   row พัง → ข้าม → ไปต่อ
// 4) Verify จำนวนหลัง import
// =====================================================

export async function POST(request: NextRequest) {
  try {
    // --------------------------------------------------
    // 1) Parse request data
    // --------------------------------------------------
    let data: Record<string, string>[]
    let branchId: string
    const contentType = request.headers.get("content-type") || ""

    if (contentType.includes("multipart/form-data")) {
      const formData = await request.formData()
      const file = formData.get('file') as File
      branchId = formData.get('branchId') as string

      if (!file) return NextResponse.json({ error: "No file uploaded" }, { status: 400 })
      if (!branchId) return NextResponse.json({ error: "Branch ID is required" }, { status: 400 })

      const arrayBuffer = await file.arrayBuffer()
      const decoder = new TextDecoder('windows-874')
      const fileContent = decoder.decode(arrayBuffer)
      console.log("📄 Windows-874 content preview:", fileContent.substring(0, 200))
      data = parseCSV(fileContent)

    } else if (contentType.includes("application/json")) {
      const jsonData = await request.json()
      data = jsonData.data || jsonData
      branchId = jsonData.branchId
    } else {
      const rawBody = await request.text()
      try {
        const jsonData = JSON.parse(rawBody)
        data = jsonData.data || jsonData
        branchId = jsonData.branchId
      } catch {
        data = parseCSV(rawBody)
        branchId = ''
      }
    }

    if (!Array.isArray(data) || data.length === 0) {
      return NextResponse.json({ error: "No valid data found" }, { status: 400 })
    }
    if (!branchId) {
      return NextResponse.json({ error: "Branch ID is required" }, { status: 400 })
    }

    // --------------------------------------------------
    // 1.5) ตรวจสอบ CSV ว่าตรงกับสาขาที่เลือกหรือไม่
    //      เช็ค custcode prefix กับ branch_code
    // --------------------------------------------------
    const branchResult = await query(
      'SELECT branch_code, branch_name FROM pwamapview.branches WHERE id = $1',
      [Number.parseInt(branchId)]
    )
    if (!branchResult.rows.length) {
      return NextResponse.json({ error: `ไม่พบสาขา ID: ${branchId}` }, { status: 404 })
    }
    const branchCode = (branchResult.rows[0].branch_code || "").toString().trim()
    const branchName = (branchResult.rows[0].branch_name || "").toString().trim()

    // ดึง custcode ทั้งหมดจาก CSV แล้วหา prefix ที่พบบ่อยที่สุด (4 ตัวแรก)
    const csvCustcodes = data
      .map(row => (row.custcode || "").toString().trim())
      .filter(c => c.length >= 4)

    if (csvCustcodes.length > 0 && branchCode) {
      // หา prefix 4 ตัวแรกที่พบบ่อยที่สุดใน CSV
      const prefixCounts = new Map<string, number>()
      csvCustcodes.forEach(c => {
        const prefix = c.substring(0, 4)
        prefixCounts.set(prefix, (prefixCounts.get(prefix) || 0) + 1)
      })
      const mostCommonPrefix = [...prefixCounts.entries()]
        .sort((a, b) => b[1] - a[1])[0]?.[0] || ""

      // ดึงเฉพาะตัวเลขจาก branch_code เพื่อเปรียบเทียบ
      const branchCodeDigits = branchCode.replace(/\D/g, '')

      // ตรวจสอบ: custcode prefix ต้องมี branch_code อยู่ข้างใน
      // เช่น branch_code="1144" → custcode prefix ต้องขึ้นต้นด้วย "1144"
      // หรือ branch_code="0114" → custcode prefix ต้องมี "0114"
      if (branchCodeDigits.length >= 2) {
        const prefixMatch = mostCommonPrefix.includes(branchCodeDigits)
          || branchCodeDigits.includes(mostCommonPrefix)
          || mostCommonPrefix.startsWith(branchCodeDigits)
          || branchCodeDigits.startsWith(mostCommonPrefix)

        if (!prefixMatch) {
          console.error(`❌ Branch mismatch: branch_code="${branchCode}" (digits="${branchCodeDigits}") vs CSV custcode prefix="${mostCommonPrefix}"`)
          return NextResponse.json({
            error: `ข้อมูลใน CSV ไม่ตรงกับสาขาที่เลือก`,
            detail: `สาขา: ${branchName} (${branchCode}) — custcode ใน CSV ขึ้นต้นด้วย "${mostCommonPrefix}" ซึ่งไม่ตรงกับรหัสสาขา "${branchCodeDigits}"`,
            hint: "กรุณาตรวจสอบว่าเลือกสาขาถูกต้อง หรือใช้ไฟล์ CSV ที่ตรงกับสาขา",
          }, { status: 400 })
        }
      }

      console.log(`✅ Branch validation: branch_code="${branchCode}" matches CSV custcode prefix="${mostCommonPrefix}"`)
    }

    // --------------------------------------------------
    // 2) Validate & prepare rows
    // --------------------------------------------------
    const validRows: any[][] = []
    let skipped = 0

    for (const row of data) {
      const mtrrdroute = (row.mtrrdroute || "").toString().trim()
      const custcode = (row.custcode || "").toString().trim()

      if (!mtrrdroute || !custcode) {
        skipped++
        continue
      }

      validRows.push(prepareRowParams(row, branchId))
    }

    if (validRows.length === 0) {
      return NextResponse.json({
        error: "No valid data to process (all rows missing mtrrdroute or custcode)",
      }, { status: 400 })
    }

    // --------------------------------------------------
    // 3) Dedup + Merge images: รวม image_url ของ custcode เดียวกัน
    //    CSV 1 custcode อาจมีหลาย row (คนละรูป)
    //    → รวม image_url เป็น comma-separated string
    //    → เก็บข้อมูลอื่น ๆ จาก row แรก (ข้อมูลเหมือนกัน)
    //    จำเป็น! เพราะ ON CONFLICT ใน INSERT เดียวกัน
    //    ถ้ามี key ซ้ำจะ error "cannot affect row a second time"
    // --------------------------------------------------
    const dedupMap = new Map<string, { row: any[], imageUrls: string[] }>()
    for (const row of validRows) {
      const key = `${row[12]}_${row[3]}` // branch_id + "_" + custcode
      const imageUrl = (row[10] || "").toString().trim() // index 10 = image_url

      if (dedupMap.has(key)) {
        // custcode ซ้ำ → เพิ่ม image_url เข้าไป (ถ้าไม่ซ้ำกัน)
        const existing = dedupMap.get(key)!
        if (imageUrl && !existing.imageUrls.includes(imageUrl)) {
          existing.imageUrls.push(imageUrl)
        }
      } else {
        // custcode ใหม่
        dedupMap.set(key, {
          row,
          imageUrls: imageUrl ? [imageUrl] : []
        })
      }
    }

    // สร้าง final rows โดยรวม image_url เป็น comma-separated
    const dedupedRows = Array.from(dedupMap.values()).map(({ row, imageUrls }) => {
      const mergedRow = [...row]
      mergedRow[10] = imageUrls.join(',') // index 10 = image_url
      return mergedRow
    })
    const duplicatesInCSV = validRows.length - dedupedRows.length

    // สรุปจำนวน custcode ที่มีหลายรูป
    const multiImageCount = Array.from(dedupMap.values()).filter(d => d.imageUrls.length > 1).length
    console.log(`📊 CSV rows: ${data.length} | Valid: ${validRows.length} | Unique custcode: ${dedupedRows.length} | Skipped: ${skipped} | Merged rows: ${duplicatesInCSV} | Multi-image custcodes: ${multiImageCount}`)

    // --------------------------------------------------
    // 4) Ensure unique index (นอก transaction)
    //    ถ้า fail = มี data ซ้ำในตาราง → แจ้ง user ชัดเจน
    // --------------------------------------------------
    try {
      await query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_routes_branch_custcode
        ON pwamapview.routes (branch_id, custcode)
      `)
      console.log('✅ Unique index ready: idx_routes_branch_custcode')
    } catch (indexError: any) {
      if (indexError.code === '23505') {
        console.error('❌ Cannot create unique index — duplicate data in table:', indexError.detail)
        return NextResponse.json({
          error: `ไม่สามารถสร้าง unique index ได้ เนื่องจากมี custcode ซ้ำในฐานข้อมูล`,
          detail: indexError.detail,
          hint: "กรุณาเคลียร์ข้อมูลซ้ำในตาราง routes ก่อน แล้วลองอัปโหลดใหม่",
        }, { status: 409 })
      }
      throw indexError
    }

    // --------------------------------------------------
    // 5) Batch Upsert ภายใน Transaction + SAVEPOINT
    //    - SAVEPOINT per batch: batch พัง → fallback ทีละ row
    //    - SAVEPOINT per row: row พัง → ข้าม → ไปต่อ row ถัดไป
    //    → ไม่มีทาง "ข้อมูลหาย" ยกเว้น row นั้นมีปัญหาจริง ๆ
    // --------------------------------------------------
    const result = await withTransaction(async (client) => {
      let totalProcessed = 0
      let totalErrors = 0
      const errors: { custcode: string; error: string }[] = []
      const totalBatches = Math.ceil(dedupedRows.length / BATCH_SIZE)

      for (let i = 0; i < totalBatches; i++) {
        const start = i * BATCH_SIZE
        const end = Math.min(start + BATCH_SIZE, dedupedRows.length)
        const batch = dedupedRows.slice(start, end)

        // ── SAVEPOINT per batch ──
        await client.query(`SAVEPOINT batch_${i}`)

        try {
          const sql = buildBatchUpsertSQL(batch.length)
          const flatParams = batch.flat()
          const res = await client.query(sql, flatParams)
          totalProcessed += res.rowCount || 0

          await client.query(`RELEASE SAVEPOINT batch_${i}`)
          console.log(`📦 Batch ${i + 1}/${totalBatches}: ${batch.length} rows → ${res.rowCount} processed ✅`)

        } catch (batchError) {
          console.error(`❌ Batch ${i + 1} failed — falling back to individual inserts`)
          await client.query(`ROLLBACK TO SAVEPOINT batch_${i}`)
          await client.query(`RELEASE SAVEPOINT batch_${i}`)

          // ── Fallback: upsert ทีละ row ด้วย SAVEPOINT ของตัวเอง ──
          for (let j = 0; j < batch.length; j++) {
            const spName = `row_${i}_${j}`
            await client.query(`SAVEPOINT ${spName}`)

            try {
              const sql = buildBatchUpsertSQL(1)
              const res = await client.query(sql, batch[j])
              totalProcessed += res.rowCount || 0
              await client.query(`RELEASE SAVEPOINT ${spName}`)
            } catch (rowError) {
              await client.query(`ROLLBACK TO SAVEPOINT ${spName}`)
              await client.query(`RELEASE SAVEPOINT ${spName}`)
              totalErrors++
              errors.push({
                custcode: batch[j][3],
                error: String(rowError),
              })
              console.warn(`⚠️ Row failed (custcode=${batch[j][3]}):`, rowError)
            }
          }
        }
      }

      // ── Verification: นับจำนวน rows หลัง import ──
      const verifyResult = await client.query(
        'SELECT COUNT(*) as count FROM pwamapview.routes WHERE branch_id = $1',
        [Number.parseInt(branchId)]
      )
      const dbCount = parseInt(verifyResult.rows[0].count)

      return { totalProcessed, totalErrors, errors, totalBatches, dbCount }
    })

    // --------------------------------------------------
    // 6) Response พร้อม verification
    // --------------------------------------------------
    const expectedProcessed = dedupedRows.length - result.totalErrors

    return NextResponse.json({
      status: "success",
      processed: result.totalProcessed,
      skipped,
      duplicatesInCSV,
      multiImageCount,
      total: data.length,
      validRows: validRows.length,
      dedupedRows: dedupedRows.length,
      batches: result.totalBatches,
      branchId,
      dbTotalForBranch: result.dbCount,
      verification: {
        expected: expectedProcessed,
        actual: result.totalProcessed,
        match: expectedProcessed === result.totalProcessed,
      },
      errors: result.totalErrors,
      errorDetails: result.errors.length > 0 ? result.errors.slice(0, 10) : undefined,
      message: `สำเร็จ: นำเข้า/อัปเดต ${result.totalProcessed} รายการ`
        + ` จาก CSV ${data.length} แถว (${dedupedRows.length} custcode)`
        + (multiImageCount > 0 ? ` | ${multiImageCount} รายมีหลายรูป` : '')
        + (skipped > 0 ? ` | ข้าม ${skipped}` : '')
        + (result.totalErrors > 0 ? ` | ⚠️ ผิดพลาด ${result.totalErrors}` : '')
        + ` | DB มี ${result.dbCount} รายการ`,
    })

  } catch (error) {
    console.error("❌ Upload error:", error)
    return NextResponse.json({
      error: String(error),
      detail: error && typeof error === 'object' ? (error as any).stack : undefined,
    }, { status: 500 })
  }
}
