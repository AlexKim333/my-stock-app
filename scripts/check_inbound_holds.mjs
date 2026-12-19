#!/usr/bin/env node
/**
 * 입고 보류(주문서)별 발주 DB 검증 — PIN 없이 Supabase CLI(로그인·링크 필요)로 실행한다.
 *
 * scripts/check_inbound_holds_rollback.sql 을 프로덕션 DB에 트랜잭션으로 보내고, 마지막에 의도된 예외로
 * 전체를 롤백한다(저장되는 것 없음). SMOKETEST 창고와 __SMOKETEST_ITEM__ 품목만 쓴다.
 * 성공 표시: 'ALL_TESTS_PASSED_ROLLBACK'. 'TEST_FAIL n'이면 해당 시나리오가 깨진 것이다.
 *
 * 실행 전후로 inbound_holds·열린 pending_orders 건수와 테스트 품목 재고를 비교해, 롤백이 실제로
 * 아무것도 남기지 않았는지도 확인한다.
 *
 * 사용: npm run smoke:inbound-db
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SQL_FILE = join(here, 'check_inbound_holds_rollback.sql')

function runQueryFile(file) {
  try {
    return execFileSync(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['supabase', 'db', 'query', '--linked', '-o', 'json', '-f', file],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32', timeout: 180000 }
    )
  } catch (err) {
    // 의도된 롤백 예외도 CLI 입장에서는 오류이므로 출력 전체를 돌려준다.
    return String(err.stdout || '') + String(err.stderr || '') + String(err.message || '')
  }
}

function runSql(sql) {
  const dir = mkdtempSync(join(tmpdir(), 'inbound-check-'))
  const file = join(dir, 'q.sql')
  writeFileSync(file, sql, 'utf8')
  try {
    const out = runQueryFile(file)
    const starts = [out.indexOf('['), out.indexOf('{')].filter(i => i >= 0)
    if (starts.length === 0) throw new Error('쿼리 결과를 해석할 수 없습니다: ' + out.slice(0, 300))
    const parsed = JSON.parse(out.slice(Math.min(...starts)))
    if (parsed && parsed._tag === 'Error') throw new Error(JSON.stringify(parsed.error).slice(0, 500))
    return Array.isArray(parsed) ? parsed : (parsed.rows || [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const SNAPSHOT_SQL = `
  SELECT
    (SELECT count(*) FROM public.inbound_holds)::int AS holds,
    (SELECT count(*) FROM public.pending_orders)::int AS orders,
    (SELECT count(*) FROM public.stock_transactions WHERE invoice_no LIKE 'ZZTEST-%')::int AS test_tx,
    (SELECT COALESCE(string_agg(s.warehouse_code || ':' || s.box_qty || '/' || s.unit_qty, ',' ORDER BY s.warehouse_code), '')
       FROM public.inventory_stocks s JOIN public.items i ON i.id = s.item_id
      WHERE i.item_name = '__SMOKETEST_ITEM__') AS smoke_stock
`

function main() {
  console.log('================================================================')
  console.log('🧪 [입고 보류(주문서) DB 검증] 트랜잭션 실행 후 전체 롤백')
  console.log('================================================================')

  const before = runSql(SNAPSHOT_SQL)[0]
  console.log('실행 전:', JSON.stringify(before))

  const out = runQueryFile(SQL_FILE)
  const passed = /ALL_TESTS_PASSED_ROLLBACK:\s*([^"\\]*)/.exec(out)
  const failed = /TEST_FAIL[^"\\]*/.exec(out)

  const after = runSql(SNAPSHOT_SQL)[0]
  console.log('실행 후:', JSON.stringify(after))
  const unchanged = JSON.stringify(before) === JSON.stringify(after)

  if (passed) {
    console.log('✅ 시나리오 통과:')
    passed[1].split(';').map(s => s.trim()).filter(Boolean).forEach(s => console.log('   - ' + s))
  } else if (failed) {
    console.error('❌ 시나리오 실패: ' + failed[0])
  } else {
    console.error('❌ 예상하지 못한 결과:\n' + out.slice(0, 1500))
  }
  if (!unchanged) console.error('❌ 실행 전후 DB 상태가 다릅니다 — 롤백이 되지 않았을 수 있습니다. 즉시 확인하세요.')
  else console.log('✅ 실행 전후 DB 상태 동일 (롤백 확인)')

  console.log('================================================================')
  if (!passed || !unchanged) process.exitCode = 1
}

try {
  main()
} catch (err) {
  console.error('❌ 실행 실패: ' + (err.message || err))
  console.error('   Supabase CLI 로그인/링크(npx supabase login, npx supabase link)를 확인하세요.')
  process.exitCode = 1
}
