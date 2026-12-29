import { installSupabaseBridge, preloadItemIdCache, askAiInventoryBot } from './lib/supabaseAdapter.js'
import { supabase, WMS_AUTH_STORAGE_KEY, readWmsSessionToken } from './lib/supabase.js'
import { initStockSync } from './lib/stockSync.js'
import { printReceipt } from './lib/receiptPrint.js'
import { allocateZoneUnits, unitsToBoxUnit } from './lib/zoneAllocation.js'
import { resolvePackVariant } from './lib/packVariant.js'
import FlexSearch from 'flexsearch'

// 0. ktk-wms-v2 동급 최강 FlexSearch 초고속 검색엔진 전역 등록
window.FlexSearch = FlexSearch
window.askAiInventoryBot = askAiInventoryBot
// 입출고증 인쇄 양식 (index.html · searchmodify.html 공용)
window.printReceipt = printReceipt
// 센트로 구역 출고창고 자동 배정 (index.html 출고입력)
window.allocateZoneUnits = allocateZoneUnits
window.unitsToBoxUnit = unitsToBoxUnit
// 품명이 같고 박스당수량만 다른 품목 구분 (index.html 주문서 스캔)
window.resolvePackVariant = resolvePackVariant


// 1. Supabase 브릿지 설치
installSupabaseBridge()

// 2. 품목 ID 캐시 백그라운드 사전 적재 (조회에 로그인이 필요하므로 로그인 직후 다시 적재)
if (readWmsSessionToken()) preloadItemIdCache()
window.addEventListener('wms-login', () => preloadItemIdCache())

// 2-1. 재고 변경 자동 동기화 (로컬 쓰기 · 다른 탭 · Supabase Realtime)
initStockSync()

// 3. 브릿지 준비 완료 이벤트 전파
window.dispatchEvent(new CustomEvent('supabase-bridge-ready'))

// 4. 전역 헬퍼
window.getSupabaseClient = () => supabase

// 5. 작업 중 세션 만료 시 로그인 화면으로 복귀 (한 번만 안내)
let sessionExpiredHandled = false
let waitingForParentLogin = false
window.addEventListener('wms-session-expired', () => {
  if (sessionExpiredHandled) return
  sessionExpiredHandled = true
  try { localStorage.removeItem(WMS_AUTH_STORAGE_KEY) } catch {}
  const modal = document.getElementById('wmsAuthModal')
  if (modal) {
    modal.style.display = 'flex'
    const errEl = document.getElementById('wmsAuthError')
    if (errEl) {
      errEl.textContent = '세션이 만료되었습니다. 다시 로그인하세요.'
      errEl.style.display = 'block'
    }
    // 재로그인 후 다시 만료되면 다시 안내할 수 있도록 해제
    setTimeout(() => { sessionExpiredHandled = false }, 3000)
  } else if (window.top !== window.self) {
    // 메인 화면 안의 iframe(searchmodify 등): 로그인은 메인 화면의 로그인 창이 받는다.
    // 여기서 '/'로 보내면 iframe 안에 메인 화면이 다시 열리고 그 안의 iframe이 또 알림을 띄우는 무한 반복이 된다.
    // 메인 화면에서 로그인하면 아래 storage 이벤트로 이 페이지를 새로 불러온다.
    waitingForParentLogin = true
  } else {
    alert('로그인이 필요합니다. 메인 화면에서 로그인하세요.')
    window.location.href = '/'
  }
})

window.addEventListener('storage', e => {
  if (e.key !== WMS_AUTH_STORAGE_KEY || !waitingForParentLogin || !readWmsSessionToken()) return
  window.location.reload()
})

console.log('⚡ [WMS Entry] Supabase WMS 코어 준비 완료')
