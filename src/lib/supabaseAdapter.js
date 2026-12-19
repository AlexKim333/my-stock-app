// src/lib/supabaseAdapter.js
// google.script.run 호환 초고속 Supabase 어댑터 (sub-50ms)
import { supabase, readWmsSessionToken } from './supabase.js'

// 품목 ID 캐시 (item_name_color_pkg -> item_id). 활성 품목만 담는다.
let itemIdCache = new Map()

// 전표 수정 동시성: 검색 시점의 전표 지문 (key: `${txType}|${정규화 전표번호}`)
const invoiceSignatures = new Map()

/**
 * PostgREST 기본 1000행 한도를 넘어 전건 조회.
 * range 페이징은 정렬이 고정되지 않으면 페이지 사이에 행이 중복·누락될 수 있으므로
 * 유일 키(orderBy)로 항상 정렬한다. 뷰처럼 id가 없는 대상은 orderBy를 지정한다.
 */
async function fetchAllRows(buildQuery, { orderBy = 'id', pageSize = 1000 } = {}) {
  const all = []
  let from = 0
  for (;;) {
    const { data, error } = await buildQuery()
      .order(orderBy, { ascending: true })
      .range(from, from + pageSize - 1)
    if (error) throw error
    const rows = data || []
    all.push(...rows)
    if (rows.length < pageSize) break
    from += pageSize
  }
  return all
}

function assertNoError(error, context) {
  if (error) {
    throw new Error(`${context}: ${error.message || error}`)
  }
}

/**
 * 🛡️ 오래 열려 있던 화면/장바구니가 "옛 포장수량"으로 제출하는 사고 방지.
 * 캐시된 품목 id의 현재 포장수량이 행의 박스당수량과 다르면 제출을 막는다.
 * (관리자가 포장수량을 바꾸면 같은 id가 새 포장수량으로 재해석되므로, 옛 값으로 낸 상자 수량은 의미가 달라진다.)
 * rows: [{ itemId, name, color, boxContent }]
 */
async function assertPackQtyUnchanged(rows) {
  const ids = [...new Set((rows || []).map(r => r.itemId).filter(Boolean))]
  if (ids.length === 0) return
  const { data, error } = await supabase
    .from('items')
    .select('id, box_packaging_qty')
    .in('id', ids)
  if (error) throw error
  const packById = new Map((data || []).map(i => [i.id, Number(i.box_packaging_qty || 1)]))
  const stale = rows.filter(r => r.itemId && packById.has(r.itemId) && packById.get(r.itemId) !== Number(r.boxContent || 1))
  if (stale.length === 0) return
  stale.forEach(r => {
    for (const [k, v] of itemIdCache) {
      if (v === r.itemId) itemIdCache.delete(k)
    }
  })
  const detail = stale
    .map(r => `${r.name} (${r.color || 'SURTIDO'}): 화면 ${Number(r.boxContent || 1)}개 → 현재 ${packById.get(r.itemId)}개`)
    .join(', ')
  throw new Error(`포장수량이 변경된 품목이 있어 제출을 중단했습니다. [${detail}] 화면을 새로고침한 뒤 장바구니의 박스당수량을 확인하세요.`)
}

export async function preloadItemIdCache() {
  try {
    const all = await fetchAllRows(() =>
      supabase.from('items').select('id, item_name, color, box_packaging_qty').eq('is_active', true)
    )
    itemIdCache.clear()
    all.forEach(item => {
      const key = `${String(item.item_name).trim()}_${String(item.color || 'SURTIDO').trim()}_${Number(item.box_packaging_qty || 1)}`
      itemIdCache.set(key, item.id)
    })
    console.log(`[SupabaseAdapter] 품목 ID ${itemIdCache.size}건 사전 캐싱 완료`)
  } catch (err) {
    console.warn('[SupabaseAdapter] 품목 ID 캐싱 오류:', err)
  }
}

/** OCR 서버리스 함수 호출 (로그인 세션 토큰으로 인증) */
async function postOcr(type, imageBase64, label) {
  const res = await fetch('/api/ocr', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-wms-session': readWmsSessionToken()
    },
    body: JSON.stringify({ type, imageBase64 })
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: '서버 오류' }))
    const e = new Error(err.error || `${label} 실패 (${res.status})`)
    if (res.status === 401) notifySessionExpired(e)
    throw e
  }
  return await res.json()
}

function formatDate(d) {
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}/${month}/${day}`
}

const IDEM_TTL_MS = 15 * 60 * 1000

export function takeIdempotencyKey(scope, fingerprint) {
  const storageKey = `wms_idem_${scope}`
  try {
    const raw = sessionStorage.getItem(storageKey)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed.fingerprint === fingerprint && parsed.key && (Date.now() - parsed.ts) < IDEM_TTL_MS) {
        return parsed.key
      }
    }
  } catch {}
  const key = (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ key, fingerprint, ts: Date.now() }))
  } catch {}
  return key
}

export function clearIdempotencyKey(scope) {
  try {
    sessionStorage.removeItem(`wms_idem_${scope}`)
  } catch {}
}

export function shouldKeepIdempotencyKey(err) {
  const msg = String(err?.message || err || '')
  return /timeout|network|failed to fetch|abort|fetch/i.test(msg)
}

export const SUB_WAREHOUSES = ['PANTACO', 'IKEA', 'LERMA', 'PINO', 'YARE', 'ALMINTER', 'TLANE', 'STAR']

export function resolveActiveSubWarehouses(settings) {
  const list = settings?.activeSubWarehouses
  if (Array.isArray(list) && list.length) {
    const wanted = new Set(list.map(code => String(code || '').toUpperCase().trim()).filter(Boolean))
    return SUB_WAREHOUSES.filter(code => wanted.has(code))
  }
  return [...SUB_WAREHOUSES]
}

export const BRANCH_MAP = {
  MAIN: 'MAIN', '메인허브 (알라르꼰)': 'MAIN', 메인허브: 'MAIN', 알라르꼰: 'MAIN',
  PANTACO: 'PANTACO', 판타코: 'PANTACO',
  IKEA: 'IKEA', 이케아: 'IKEA',
  LERMA: 'LERMA', 레르마: 'LERMA',
  PINO: 'PINO', 피노: 'PINO',
  YARE: 'YARE', 야레: 'YARE',
  ALMINTER: 'ALMINTER', 알민테르: 'ALMINTER',
  TLANE: 'TLANE', 틀라네: 'TLANE',
  STAR: 'STAR', 스타: 'STAR'
}

// DB 지점 거래처(partners.is_branch → warehouse_code). 고정 목록(BRANCH_MAP)에 없는 신규 창고(MANUELDOBLADO 등)도
// 지점으로 인식하려고 getPartnersMaster/getOutLocations 결과와 처리 직전 조회로 채운다. 이름 완전 일치만 본다.
const branchPartnerCodes = new Map()
function rememberBranchPartners(rows) {
  ;(rows || []).forEach(p => {
    if (p && p.is_branch !== false && p.warehouse_code && p.name) {
      branchPartnerCodes.set(String(p.name).trim().toUpperCase(), String(p.warehouse_code).trim().toUpperCase())
    }
  })
}
async function resolveBranchCodeFresh(partner) {
  const direct = resolveBranchCode(partner)
  if (direct) return direct
  const clean = String(partner || '').replace(/^🏢\s*(\[지점\]\s*)?/, '').trim()
  if (!clean) return null
  const { data, error } = await supabase
    .from('partners')
    .select('name, is_branch, warehouse_code')
    .eq('is_branch', true)
    .eq('is_active', true)
  if (!error) rememberBranchPartners(data)
  return branchPartnerCodes.get(clean.toUpperCase()) || null
}

export function resolveBranchCode(partner) {
  const raw = String(partner || '').trim()
  if (!raw) return null
  const clean = raw.replace(/^🏢\s*(\[지점\]\s*)?/, '').trim()
  return branchPartnerCodes.get(clean.toUpperCase())
    || BRANCH_MAP[clean.toUpperCase()]
    || BRANCH_MAP[clean]
    || BRANCH_MAP[raw.toUpperCase()]
    || BRANCH_MAP[raw]
    // 부분 일치는 쓰지 않는다: 'TLANETPANTLA'(→TLANE), 'ALEXIS EZPINOZA'(→PINO) 같은 일반 거래처가
    // 지점으로 오인되어 출고가 이동으로, 입고가 서브창고 입고확정으로 바뀌었다.
    || null
}

export function normalizeInvoiceNo(raw) {
  const s = String(raw || '').trim()
  const m = s.match(/^(\d{4})[/-](\d{2})[/-](\d{2})-(.+)$/)
  if (m) return `${m[1]}/${m[2]}/${m[3]}-${m[4]}`
  return s
}

function getNormalizedItemCode(name) {
  return String(name || '').replace(/[-\s_]/g, '').toUpperCase().trim()
}

function pickCanonicalName(items) {
  if (!items || items.length === 0) return ''
  if (items.length === 1) return items[0].name

  const sorted = [...items].sort((a, b) => {
    if (b.totalIndiv !== a.totalIndiv) {
      return b.totalIndiv - a.totalIndiv
    }
    const aHasHyphen = /[a-zA-Z]-[0-9]/.test(a.name)
    const bHasHyphen = /[a-zA-Z]-[0-9]/.test(b.name)
    if (aHasHyphen && !bHasHyphen) return -1
    if (!aHasHyphen && bHasHyphen) return 1
    return (a.row || 0) - (b.row || 0)
  })

  return sorted[0].name
}

export const serverMethods = {
  /**
   * 1. 실시간 유효 재고 목록 로드
   */
  async getStockData() {
    const { data, error } = await supabase.rpc('rpc_list_effective_stocks')
    if (error) throw error
    const all = Array.isArray(data) ? data : []
    const freshIdCache = new Map()
    const list = all.map(row => {
      const name = String(row.item_name || '').trim()
      const color = String(row.color || 'SURTIDO').trim()
      const boxContent = Number(row.box_packaging_qty || 1)
      const key = `${name}_${color}_${boxContent}`
      freshIdCache.set(key, row.item_id)

      return {
        itemId: row.item_id,
        name: name,
        color: color,
        stockBox: Number(row.main_box_qty || 0),
        stockIndividual: Number(row.main_unit_qty || 0),
        safeStock: Number(row.safe_stock_boxes || 0),
        boxContent: boxContent,
        initialStock: 0,
        manufacturer: '',
        isDelta: false,
        key: key
      }
    }).filter(item => item.name)
    // rpc_list_effective_stocks는 활성 품목 전체를 돌려주므로 캐시를 교체해도 빠지는 활성 품목이 없다.
    itemIdCache = freshIdCache
    return list
  },

  /**
   * 2. 작업자 / 관리자 명단
   */
  async getAdminList() {
    const { data, error } = await supabase
      .from('app_members_public')
      .select('member_name')
      .eq('is_active', true)
      .order('member_name', { ascending: true })

    if (error) {
      console.warn('getAdminList error:', error)
      return ['ADMIN']
    }
    const list = (data || []).map(d => d.member_name).filter(Boolean)
    if (!list.includes('ADMIN')) list.unshift('ADMIN')
    return list
  },

  /**
   * 2a. 작업자 관리자용 전체 목록 (활성 + 비활성 모두 포함, 노드 관리 UI 전용)
   */
  async getMembersAdmin() {
    const { data, error } = await supabase
      .from('app_members_public')
      .select('id, member_name, branch_name, access_level, preferred_language, is_active, created_at')
      .order('member_name', { ascending: true })

    if (error) throw error
    return data || []
  },

  /**
   * 2b. 작업자(관리자/직원) 신규 등록 (rpc_create_member, 항상 활성 상태로 생성됨)
   */
  async createMember(payload) {
    const p = payload || {}
    const memberName = String(p.memberName || '').trim()
    const password = String(p.password || '')
    if (!memberName) throw new Error('아이디를 입력해주세요.')
    if (!password) throw new Error('비밀번호를 입력해주세요.')

    const { data, error } = await supabase.rpc('rpc_create_member', {
      p_member_name: memberName,
      p_password: password,
      p_access_level: p.accessLevel || 'staff',
      p_branch_name: p.branchName || null
    })
    if (error) throw error
    return data
  },

  /**
   * 2c. 작업자 정보 수정 및 활성·비활성 토글 (rpc_update_member)
   * 각 필드는 undefined면 '변경 없음'으로 처리된다 (branchName은 빈 문자열이면 명시적으로 비움).
   */
  async updateMember(payload) {
    const p = payload || {}
    if (!p.id) throw new Error('대상 작업자가 지정되지 않았습니다.')

    const { data, error } = await supabase.rpc('rpc_update_member', {
      p_id: p.id,
      p_branch_name: p.branchName === undefined ? null : p.branchName,
      p_access_level: p.accessLevel || null,
      p_password: p.password || null,
      p_is_active: p.isActive === undefined ? null : p.isActive
    })
    if (error) throw error
    return data
  },

  /**
   * 2d. 포장수량 변경 대상 품목 검색 (품명 부분일치, 창고별 재고 포함)
   */
  async searchItemsForPackChange(query) {
    const q = String(query || '').trim()
    if (q.length < 2) throw new Error('품명을 2글자 이상 입력하세요.')
    const pattern = `%${q.replace(/[\\%_]/g, ch => '\\' + ch)}%`

    const { data: items, error } = await supabase
      .from('items')
      .select('id, item_name, color, box_packaging_qty, is_active')
      .ilike('item_name', pattern)
      .order('item_name', { ascending: true })
      .limit(30)
    if (error) throw error
    const list = items || []
    if (list.length === 0) return []

    const { data: stocks, error: stockErr } = await supabase
      .from('inventory_stocks')
      .select('item_id, warehouse_code, box_qty, unit_qty')
      .in('item_id', list.map(i => i.id))
    if (stockErr) throw stockErr
    const byItem = new Map()
    ;(stocks || []).forEach(s => {
      if (!byItem.has(s.item_id)) byItem.set(s.item_id, [])
      byItem.get(s.item_id).push({ warehouse: s.warehouse_code, box: Number(s.box_qty || 0), unit: Number(s.unit_qty || 0) })
    })

    return list.map(i => ({
      id: i.id,
      name: i.item_name,
      color: i.color || 'SURTIDO',
      pack: Number(i.box_packaging_qty || 1),
      isActive: i.is_active !== false,
      stocks: (byItem.get(i.id) || []).filter(s => s.box !== 0 || s.unit !== 0)
    }))
  },

  /**
   * 2e. 포장수량 변경 (관리자 전용, rpc_change_item_pack_qty)
   *  - apply=false: 영향 검토만 수행 (아무것도 바꾸지 않음)
   *  - apply=true : 차단 사유가 없을 때만 실제 변경, 변경 후 정합성 재검증 실패 시 서버가 전체 롤백
   */
  async changeItemPackQty(payload) {
    const p = payload || {}
    const newPack = Number(p.newPack)
    if (!p.itemId) throw new Error('대상 품목이 지정되지 않았습니다.')
    if (!Number.isInteger(newPack) || newPack < 1 || newPack > 100000) {
      throw new Error('새 포장수량은 1 이상의 정수여야 합니다.')
    }

    const { data, error } = await supabase.rpc('rpc_change_item_pack_qty', {
      p_item_id: p.itemId,
      p_new_pack: newPack,
      p_apply: p.apply === true,
      p_confirm_boxes: p.confirmBoxes === true,
      p_reason: p.reason || null
    })
    if (error) throw new Error(error.message || '포장수량 변경에 실패했습니다.')

    if (data && data.applied) {
      // 이 브라우저의 품목 id 캐시에서 옛 포장수량 키를 제거한다.
      for (const [k, v] of itemIdCache) {
        if (v === p.itemId) itemIdCache.delete(k)
      }
    }
    return data
  },

  /**
   * 2f. 최근 포장수량 변경 이력 (관리자 전용)
   */
  async listItemPackChanges(limit) {
    const { data, error } = await supabase.rpc('rpc_list_item_pack_changes', { p_limit: Number(limit) || 20 })
    if (error) throw new Error(error.message || '변경 이력을 불러오지 못했습니다.')
    return data || []
  },

  /**
   * 2g. 상품관리: 전체 품목 목록 (관리자 전용, 활성+숨김 모두, 창고별 재고·거래 통계 포함)
   */
  async listItemCatalog() {
    const { data, error } = await supabase.rpc('rpc_list_item_catalog')
    if (error) throw new Error(error.message || '상품 목록을 불러오지 못했습니다.')
    return (data || []).map(r => ({
      id: r.id,
      name: r.name,
      color: r.color || 'SURTIDO',
      pack: Number(r.pack || 1),
      active: r.active !== false,
      createdAt: r.createdAt,
      mainBox: Number(r.mainBox || 0),
      mainUnit: Number(r.mainUnit || 0),
      stocks: (r.stocks || []).map(s => ({ warehouse: s.wh, box: Number(s.box || 0), unit: Number(s.unit || 0) })),
      txCount: Number(r.txCount || 0),
      lastTxAt: r.lastTxAt || null,
      pendingActive: Number(r.pendingActive || 0),
      holdCount: Number(r.holdCount || 0),
      brandId: r.brandId || null,
      brand: r.brand || ''
    }))
  },

  /**
   * 2h. 상품 숨김(검색 제외)/복구 일괄 처리 (관리자 전용, rpc_set_items_active)
   *  - 숨김은 재고 0·진행 중 발주 없음·출고 보류 없음일 때만. 막힌 품목은 건너뛰고 skipped로 돌려준다.
   */
  async setItemsActive(payload) {
    const p = payload || {}
    const ids = Array.isArray(p.itemIds) ? p.itemIds.filter(Boolean) : []
    if (ids.length === 0) throw new Error('대상 품목을 선택하세요.')
    if (typeof p.active !== 'boolean') throw new Error('숨김/복구 여부가 지정되지 않았습니다.')

    const { data, error } = await supabase.rpc('rpc_set_items_active', {
      p_item_ids: ids,
      p_active: p.active,
      p_reason: p.reason || null
    })
    if (error) throw new Error(error.message || '상품 상태를 바꾸지 못했습니다.')

    if (!p.active) {
      // 숨긴 품목의 id 캐시를 지워, 오래 열린 장바구니가 숨긴 품목 id로 제출되지 않게 한다.
      const hidden = new Set((data?.changed || []).map(c => c.id))
      for (const [k, v] of itemIdCache) {
        if (hidden.has(v)) itemIdCache.delete(k)
      }
    }
    return data
  },

  /**
   * 2h-2. 상품 제조사 일괄 지정 (관리자 전용, rpc_set_items_brand)
   *  - brandId가 null이면 "미지정"으로 되돌린다. 이미 같은 제조사인 품목은 unchanged로 센다.
   */
  async setItemsBrand(payload) {
    const p = payload || {}
    const ids = Array.isArray(p.itemIds) ? p.itemIds.filter(Boolean) : []
    if (ids.length === 0) throw new Error('대상 품목을 선택하세요.')

    const { data, error } = await supabase.rpc('rpc_set_items_brand', {
      p_item_ids: ids,
      p_brand_id: p.brandId || null
    })
    if (error) throw new Error(error.message || '제조사를 바꾸지 못했습니다.')
    return data
  },

  /**
   * 2h-3. 제조사 목록(id 포함) — 상품관리 제조사 지정 드롭다운용
   */
  async listBrands() {
    const { data, error } = await supabase
      .from('brands')
      .select('id, name')
      .eq('is_active', true)
      .order('name', { ascending: true })
    if (error) throw new Error(error.message || '제조사 목록을 불러오지 못했습니다.')
    return (data || []).filter(b => b.name)
  },

  /**
   * 2i. 최근 숨김/복구 이력 (관리자 전용)
   */
  async listItemVisibilityChanges(limit) {
    const { data, error } = await supabase.rpc('rpc_list_item_visibility_changes', { p_limit: Number(limit) || 30 })
    if (error) throw new Error(error.message || '변경 이력을 불러오지 못했습니다.')
    return data || []
  },

  async login(memberName, password) {
    const rawName = String(memberName || '').trim()
    let res = await supabase.rpc('rpc_login', {
      p_member_name: rawName,
      p_password: password
    })
    if (!res.data?.success && rawName.toLowerCase() !== rawName) {
      res = await supabase.rpc('rpc_login', {
        p_member_name: rawName.toLowerCase(),
        p_password: password
      })
    }
    if (res.error) throw res.error
    return res.data
  },

  async sessionInfo() {
    const { data, error } = await supabase.rpc('rpc_session_info')
    if (error) throw error
    return data
  },

  async logout() {
    const { data, error } = await supabase.rpc('rpc_logout')
    if (error) throw error
    return data
  },

  /**
   * 3. 내부 창고 목록 (DB warehouses 마스터, 활성 상태만)
   */
  async getWarehouses() {
    const { data, error } = await supabase
      .from('warehouses')
      .select('*')
      .eq('is_active', true)
      .order('sort_order', { ascending: true })

    if (error) throw error
    return data || []
  },

  /**
   * 3a. 서브창고 관리자용 전체 목록 (활성 + 비활성, 메인허브 제외, 노드 관리 UI 전용)
   */
  async getWarehousesAdmin() {
    const { data, error } = await supabase
      .from('warehouses')
      .select('code, name, is_hub, sort_order, truck_capacity_boxes, is_active')
      .eq('is_hub', false)
      .order('sort_order', { ascending: true })

    if (error) throw error
    return data || []
  },

  /**
   * 3b. 서브창고 등록/수정 및 활성·비활성 토글 (관리자 전용, rpc_upsert_warehouse)
   */
  async upsertWarehouse(payload) {
    const p = payload || {}
    const code = String(p.code || '').trim()
    const name = String(p.name || '').trim()
    if (!code) throw new Error('창고 코드가 비어 있습니다.')
    if (!name) throw new Error('창고 이름이 비어 있습니다.')

    const { data, error } = await supabase.rpc('rpc_upsert_warehouse', {
      p_code: code,
      p_name: name,
      p_truck_capacity_boxes: Number(p.truckCapacityBoxes) || 100,
      p_sort_order: p.sortOrder === '' || p.sortOrder === undefined || p.sortOrder === null ? null : Number(p.sortOrder),
      p_is_active: p.isActive !== false
    })
    if (error) throw error
    return data
  },

  /**
   * 3-1. 통합 파트너(거래처/지점) 마스터 목록 (역할 플래그 포함)
   */
  async getPartnersMaster() {
    const { data, error } = await supabase
      .from('partners')
      .select('id, name, is_supplier, is_customer, is_branch, warehouse_code, partner_type')
      .eq('is_active', true)
      .order('name', { ascending: true })

    if (error) throw error
    rememberBranchPartners((data || []).filter(p => p.is_branch))
    return data || []
  },

  /**
   * 3-1a. 거래처 관리자용 전체 목록 (활성 + 비활성 모두 포함, 노드 관리 UI 전용)
   */
  async getPartnersMasterAdmin() {
    const { data, error } = await supabase
      .from('partners')
      .select('id, name, partner_type, is_supplier, is_customer, is_branch, warehouse_code, is_active, created_at')
      .order('name', { ascending: true })

    if (error) throw error
    return data || []
  },

  /**
   * 3-1b. 거래처 등록/수정 및 활성·비활성 토글 (관리자 전용, rpc_upsert_partner)
   */
  async upsertPartner(payload) {
    const p = payload || {}
    const name = String(p.name || '').trim()
    if (!p.id && !name) throw new Error('거래처 이름이 비어 있습니다.')

    const { data, error } = await supabase.rpc('rpc_upsert_partner', {
      p_name: name,
      p_role: p.role || 'OUTBOUND',
      p_warehouse_code: p.warehouseCode || null,
      p_id: p.id || null,
      p_is_active: p.isActive !== false
    })
    if (error) throw error
    return data
  },

  /**
   * 3-1c. 거래처별 전체 거래내역 조회 (partner_id FK 기반, 최신순)
   */
  async getPartnerTransactionHistory(partnerId, opts) {
    if (!partnerId) throw new Error('거래처가 지정되지 않았습니다.')
    const o = opts || {}
    const limit = Math.min(Math.max(Number(o.limit) || 300, 1), 1000)

    const { data, error } = await supabase
      .from('stock_transactions')
      .select('id, transaction_type, warehouse_code, source_warehouse, target_warehouse, handler_name, box_qty, unit_qty, invoice_no, memo, created_at, return_of_invoice, items(item_name, color)')
      .eq('partner_id', partnerId)
      .order('created_at', { ascending: false })
      .limit(limit)

    if (error) throw error
    return data || []
  },

  /**
   * 3-2. 입고처 목록 (공급처 및 겸용 거래처)
   */
  async getInLocations() {
    const { data, error } = await supabase
      .from('partners')
      .select('name')
      .or('is_supplier.eq.true,partner_type.eq.INBOUND')
      .eq('is_active', true)
      .order('name', { ascending: true })

    if (error) throw error
    return (data || []).map(p => p.name).filter(Boolean)
  },

  /**
   * 4. 출고처 목록 (고객, 겸용 거래처 및 9대 지점)
   */
  async getOutLocations() {
    const { data, error } = await supabase
      .from('partners')
      .select('name, is_branch, warehouse_code')
      .or('is_customer.eq.true,is_branch.eq.true,partner_type.eq.OUTBOUND')
      .eq('is_active', true)
      .order('name', { ascending: true })

    if (error) throw error
    rememberBranchPartners((data || []).filter(p => p.is_branch))
    return (data || []).map(p => p.name).filter(Boolean)
  },

  /**
   * 5. 메이커 / 브랜드 목록
   */
  async getManufacturers() {
    const { data, error } = await supabase
      .from('brands')
      .select('name')
      .eq('is_active', true)
      .order('name', { ascending: true })

    if (error) throw error
    return (data || []).map(b => b.name).filter(Boolean)
  },

  /**
   * 5-1. 새 메이커 / 브랜드 추가 (rpc_create_brand, staff 차단)
   *  - 대소문자만 다른 같은 이름이 있으면 새로 만들지 않고 그 제조사를(비활성이면 다시 활성화해) 돌려준다.
   */
  async createManufacturer(name) {
    const n = String(name || '').trim()
    if (!n) throw new Error('제조사 이름을 입력하세요.')
    const { data, error } = await supabase.rpc('rpc_create_brand', { p_name: n })
    if (error) throw new Error(error.message || '제조사를 추가하지 못했습니다.')
    return data
  },

  /**
   * 트랜잭션 유형 정규화 헬퍼 (입고 / 출고 / 재고조정 독립 채번 지원)
   */
  _normalizeTxTypes(type) {
    const t = String(type || '').trim().toLowerCase()
    if (t === 'in' || t === 'inbound' || t === '입고') {
      return ['INBOUND']
    }
    if (t === 'out' || t === 'outbound' || t === '출고' || t === 'move') {
      return ['OUTBOUND', 'MOVE']
    }
    if (t === 'adj' || t === 'adjust' || t === '재고조정' || t === '재고조사' || t === '재고치환' || t === '재고추가') {
      return ['ADJUST']
    }
    return [String(type || 'OUTBOUND').toUpperCase()]
  },

  /**
   * 6. 오늘자 송장 번호 자동 채번 (입고 / 출고 / 재고조정 각각 당일 001부터 독립 채번)
   */
  async getInitialInvoiceNumber() {
    return this.generateInvoiceNumber('INBOUND')
  },

  async getInitialOutInvoiceNumber() {
    return this.generateInvoiceNumber('OUTBOUND')
  },

  async getInitialAdjInvoiceNumber() {
    return this.generateInvoiceNumber('ADJUST')
  },

  async generateInvoiceNumber(type) {
    const txTypes = this._normalizeTxTypes(type)
    const { data, error } = await supabase.rpc('rpc_peek_next_invoice_seq', {
      p_tx_type: txTypes[0]
    })
    if (error) throw error
    return String(data || 1).padStart(3, '0')
  },

  async getMaxSequentialNumber(date, type) {
    const txTypes = this._normalizeTxTypes(type)
    let bizDate = null
    if (date) {
      const canon = normalizeInvoiceNo(`${String(date).replace(/-/g, '/')}-0`).slice(0, 10)
      bizDate = canon.replace(/\//g, '-')
    }
    const { data, error } = await supabase.rpc('rpc_peek_next_invoice_seq', {
      p_tx_type: txTypes[0],
      p_biz_date: bizDate
    })
    if (error) throw error
    return Math.max(0, Number(data || 1) - 1)
  },

  /**
   * 7. 별명사전(Aliases) 조회
   */
  async getAliasMap() {
    const { data, error } = await supabase
      .from('aliases')
      .select('alias, target_item_name')

    if (error) {
      console.warn('getAliasMap error:', error)
      return {}
    }
    const map = {}
    ;(data || []).forEach(row => {
      const alias = String(row.alias || '').trim()
      const target = String(row.target_item_name || '').trim()
      if (alias && target) {
        const cleanKey = alias.replace(/[\s_\-\/.,#]+/g, '').toUpperCase()
        map[cleanKey] = target
        map[alias.toUpperCase()] = target
        // ★ OCR 혼동 방어: O <-> 0 상호 치환 키 자동 확장 등록 (SO15 <-> S015)
        map[cleanKey.replace(/O/g, '0')] = target
        map[cleanKey.replace(/0/g, 'O')] = target
        map[alias.toUpperCase().replace(/O/g, '0')] = target
        map[alias.toUpperCase().replace(/0/g, 'O')] = target
        // ★ 멕시코 손글씨 S <-> 5 혼동 (예: S015 <-> 5015)
        if (/^S[0O]\d+$/.test(cleanKey)) {
          map['5' + cleanKey.slice(1).replace(/O/g, '0')] = target
          map['5' + cleanKey.slice(1).replace(/0/g, 'O')] = target
        } else if (/^5[0O]\d+$/.test(cleanKey)) {
          map['S' + cleanKey.slice(1).replace(/O/g, '0')] = target
          map['S' + cleanKey.slice(1).replace(/0/g, 'O')] = target
        }
      }
    })
    return map
  },

  /**
   * 8. 별명사전 영구 등록
   */
  async saveProductAlias(rawAlias, targetModel, curAdmin) {
    const alias = String(rawAlias || '').trim().toUpperCase()
    const target = String(targetModel || '').trim()
    if (!alias || !target) return { success: false, error: '유효하지 않은 별명/모델명' }

    const p_aliases = [{ alias, target_item_name: target }]
    const alt0 = alias.replace(/O/g, '0')
    const altO = alias.replace(/0/g, 'O')
    if (alt0 !== alias) p_aliases.push({ alias: alt0, target_item_name: target })
    if (altO !== alias) p_aliases.push({ alias: altO, target_item_name: target })
    if (/^S[0O]\d+$/.test(alias)) {
      p_aliases.push({ alias: '5' + alias.slice(1).replace(/O/g, '0'), target_item_name: target })
    }

    const { error } = await supabase.rpc('rpc_upsert_aliases', {
      p_aliases
    })

    if (error) throw error
    return { success: true, message: `🏷️ '${alias}' ➡️ '${target}' 별명이 저장되었습니다.` }
  },

  /**
   * 8-1. 별명사전 일괄 영구 등록 (AI 마이그레이션용)
   */
  async saveBatchProductAliases(aliasList) {
    if (!Array.isArray(aliasList) || aliasList.length === 0) return { success: true, count: 0 }
    const rows = aliasList.map(a => ({
      alias: String(a.rawAlias || a.alias || '').trim().toUpperCase(),
      target_item_name: String(a.targetModel || a.target_item_name || a.matchedName || '').trim()
    })).filter(a => a.alias && a.target_item_name)

    if (rows.length === 0) return { success: true, count: 0 }

    const { data, error } = await supabase.rpc('rpc_upsert_aliases', {
      p_aliases: rows
    })

    if (error) throw error
    const count = data?.count ?? rows.length
    return { success: true, count, message: `총 ${count}건의 별명이 별명사전에 영구 등록되었습니다.` }
  },

  /**
   * 9. 신규 상품 마스터 등록
   */
  async registerProduct(payloadList) {
    if (!Array.isArray(payloadList) || payloadList.length === 0) return []

    // 화면에서 고른 제조사(brands.name)를 brand_id로 바꿔 함께 저장한다(예전에는 저장하지 않고 버렸다).
    const brandIdByName = new Map()
    if (payloadList.some(p => String(p.manufacturer || '').trim())) {
      const { data: brandRows, error: brandErr } = await supabase.from('brands').select('id, name')
      if (brandErr) throw brandErr
      ;(brandRows || []).forEach(b => brandIdByName.set(String(b.name || '').trim().toUpperCase(), b.id))
    }

    const results = []
    for (const item of payloadList) {
      const name = String(item.itemName || '').trim()
      const color = String(item.color || 'SURTIDO').trim()
      const boxContent = Number(item.boxContent || 1)
      const initialStock = Number(item.initialStock || 0)
      const safeStock = Number(item.safeStock || 0)

      const { data: rpcRes, error: itemErr } = await supabase.rpc('rpc_register_item', {
        p_item_name: name,
        p_color: color,
        p_box_packaging_qty: boxContent,
        p_initial_boxes: initialStock,
        p_initial_units: 0,
        p_safe_stock: safeStock,
        p_brand_id: brandIdByName.get(String(item.manufacturer || '').trim().toUpperCase()) || null
      })

      if (itemErr) {
        console.error('registerProduct error:', itemErr)
        throw itemErr
      }

      const itemId = rpcRes?.id
      const key = `${name}_${color}_${boxContent}`
      if (itemId) itemIdCache.set(key, itemId)

      results.push({ success: true, record: item })
    }
    return results
  },

  /**
   * 10. 올인원 원자적 입출고 처리 (rpc_process_transaction)
   */
  async processInForm(tableData, admin) {
    return this.processForm(tableData, 'in', admin)
  },

  // opts.holdRefs: 장바구니로 불러온 출고 보류 [{id, version}] — 같은 트랜잭션에서 소진된다.
  async processOutForm(tableData, admin, opts) {
    return this.processForm(tableData, 'out', admin, opts)
  },

  async processForm(tableData, mode, admin, opts) {
    if (!tableData || tableData.length === 0) {
      throw new Error('처리할 데이터가 없습니다.')
    }

    const firstRow = tableData[0] || {}
    let sourceWh = firstRow.sourceWarehouse || firstRow.warehouse || 'MAIN'
    let targetWh = firstRow.targetWarehouse || null
    const partner = String(firstRow.location || '').trim()
    const handler = String(admin || 'ADMIN').trim()
    const partnerBranchCode = await resolveBranchCodeFresh(partner)

    let txType = mode === 'in' ? 'INBOUND' : 'OUTBOUND'
    let effectiveTargetWarehouse = targetWh
    let pendingFromWarehouse = null

    if (mode === 'out' && partnerBranchCode && partnerBranchCode !== 'MAIN') {
      if (sourceWh === partnerBranchCode) {
        throw new Error(`출발창고(${sourceWh})와 도착지점(${partnerBranchCode})이 동일할 수 없습니다.`)
      }
      txType = 'MOVE'
      effectiveTargetWarehouse = partnerBranchCode
    } else if (mode === 'in') {
      sourceWh = firstRow.warehouse || firstRow.targetWarehouse || 'MAIN'
      if (partnerBranchCode && partnerBranchCode !== 'MAIN') {
        pendingFromWarehouse = partnerBranchCode
        if (sourceWh === partnerBranchCode) {
          sourceWh = 'MAIN'
        }
      }
    }

    const itemsPayload = []
    const updatedItems = []
    const unresolved = []
    const lineItem = (itemId, row) => (row.warehouse
      ? { item_id: itemId, box_qty: row.boxQty, unit_qty: row.unitQty, warehouse: row.warehouse }
      : { item_id: itemId, box_qty: row.boxQty, unit_qty: row.unitQty })

    for (const record of tableData) {
      const name = String(record.itemName || '').trim()
      const color = String(record.color || 'SURTIDO').trim()
      const boxContent = Number(record.boxContent || 1)
      const key = `${name}_${color}_${boxContent}`
      const row = {
        name,
        color,
        boxContent,
        key,
        boxQty: Math.abs(Number(record.boxQty || 0)),
        unitQty: Math.abs(Number(record.individualQty || 0)),
        // 출고는 줄마다 출고창고를 보낸다(센트로 구역 혼합 출고). 서버가 같은 구역인지 검사한다.
        warehouse: mode === 'out' ? String(record.sourceWarehouse || record.warehouse || sourceWh).toUpperCase().trim() : null,
        itemId: itemIdCache.get(key) || null
      }
      if (row.itemId) {
        itemsPayload.push(lineItem(row.itemId, row))
        updatedItems.push({ name, color, boxContent, key })
      } else {
        unresolved.push(row)
      }
    }

    if (unresolved.length > 0) {
      const names = [...new Set(unresolved.map(r => r.name))]
      const { data: foundRows, error: findErr } = await supabase
        .from('items')
        .select('id, item_name, color, box_packaging_qty')
        .in('item_name', names)
        .eq('is_active', true)
      if (findErr) throw findErr

      const foundMap = new Map()
      ;(foundRows || []).forEach(it => {
        foundMap.set(`${String(it.item_name).trim()}_${String(it.color || 'SURTIDO').trim()}_${Number(it.box_packaging_qty || 1)}`, it.id)
      })

      const stillMissing = []
      for (const row of unresolved) {
        const itemId = foundMap.get(row.key)
        if (itemId) {
          itemIdCache.set(row.key, itemId)
          itemsPayload.push(lineItem(itemId, row))
          updatedItems.push({ name: row.name, color: row.color, boxContent: row.boxContent, key: row.key })
        } else {
          stillMissing.push(row)
        }
      }

      if (stillMissing.length > 0) {
        if (mode !== 'in') {
          const first = stillMissing[0]
          throw new Error(`등록되지 않은 상품입니다: ${first.name} (${first.color})`)
        }
        const { data: ensured, error: ensureErr } = await supabase.rpc('rpc_ensure_items', {
          p_items: stillMissing.map(r => ({
            item_name: r.name,
            color: r.color,
            box_packaging_qty: r.boxContent
          }))
        })
        if (ensureErr) throw ensureErr
        const ensuredMap = new Map()
        ;(ensured || []).forEach(it => {
          const k = `${String(it.item_name).trim()}_${String(it.color || 'SURTIDO').trim()}_${Number(it.box_packaging_qty || 1)}`
          ensuredMap.set(k, it.item_id)
        })
        for (const row of stillMissing) {
          const itemId = ensuredMap.get(row.key)
          if (!itemId) {
            throw new Error(`등록되지 않은 상품입니다: ${row.name} (${row.color})`)
          }
          itemIdCache.set(row.key, itemId)
          itemsPayload.push(lineItem(itemId, row))
          updatedItems.push({ name: row.name, color: row.color, boxContent: row.boxContent, key: row.key })
        }
      }
    }

    await assertPackQtyUnchanged(updatedItems.map((up, idx) => ({
      itemId: itemsPayload[idx]?.item_id, name: up.name, color: up.color, boxContent: up.boxContent
    })))

    const holdRefs = mode === 'out' && opts && Array.isArray(opts.holdRefs)
      ? opts.holdRefs.filter(ref => ref && ref.id).map(ref => ({ id: ref.id, version: Number(ref.version) }))
      : []

    const fingerprint = JSON.stringify({
      txType, sourceWh, partner, itemsPayload, effectiveTargetWarehouse, pendingFromWarehouse, holdRefs
    })
    const idemKey = takeIdempotencyKey('process_transaction', fingerprint)

    let rpcResult
    try {
      const { data, error: rpcErr } = await supabase.rpc('rpc_process_transaction', {
        p_tx_type: txType,
        p_warehouse: sourceWh,
        p_partner: partner,
        p_handler: handler,
        p_invoice: '',
        p_memo: txType === 'MOVE'
          ? `[지점간이동] ${sourceWh} ➔ ${effectiveTargetWarehouse}`
          : `${mode === 'in' ? '입고' : '출고'} 웹앱 처리 (${sourceWh})`,
        p_items: itemsPayload,
        p_target_warehouse: effectiveTargetWarehouse,
        p_pending_from_warehouse: pendingFromWarehouse,
        p_idempotency_key: idemKey,
        p_hold_refs: holdRefs.length ? holdRefs : null
      })

      if (rpcErr) {
        console.error('rpc_process_transaction 실패:', rpcErr)
        throw new Error(rpcErr.message || '재고 트랜잭션 처리 실패')
      }
      rpcResult = data
      clearIdempotencyKey('process_transaction')
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('process_transaction')
      throw err
    }

    const invoiceNumber = rpcResult?.invoice_no || ''
    const seq = invoiceNumber.includes('-') ? invoiceNumber.split('-').pop() : ''

    // 이전 등록이 필요한 창고로 이동하면서 "도착 창고에 이 품목이 원래 없었음"을 체크했으면 이동 수량으로 등록한다.
    // 이동은 이미 끝났으므로 등록이 실패해도 이동은 성공으로 돌려주고 사유만 알린다(출고 화면의 이전 등록으로 다시 할 수 있음).
    let moveRegistration = null
    if (txType === 'MOVE' && opts && opts.registerDestination && effectiveTargetWarehouse) {
      try {
        const { data: regData, error: regErr } = await supabase.rpc('rpc_register_moved_items', {
          p_warehouse: effectiveTargetWarehouse,
          p_item_ids: [...new Set(itemsPayload.map(i => i.item_id))],
          p_idempotency_key: `move-reg-${invoiceNumber}`
        })
        if (regErr) throw regErr
        moveRegistration = { ok: true, ...regData }
      } catch (regErr) {
        moveRegistration = { ok: false, message: regErr.message || String(regErr) }
      }
    }

    // 화면 재고 캐시는 MAIN 기준이므로 출발창고와 무관하게 방금 커밋된 MAIN 재고를 다시 읽는다.
    // 재조회에 실패하면 추정값(0)을 내보내지 않고 빈 목록을 돌려 화면이 전체 재동기화하도록 한다.
    const itemIds = itemsPayload.map(i => i.item_id)
    const { data: freshStocks, error: freshErr } = await supabase
      .from('inventory_stocks')
      .select('item_id, box_qty, unit_qty')
      .in('item_id', itemIds)
      .eq('warehouse_code', 'MAIN')
    if (freshErr) console.warn('[SupabaseAdapter] 처리 후 재고 재조회 실패:', freshErr)

    const stockMap = new Map((freshStocks || []).map(s => [s.item_id, s]))
    const authoritativeItems = freshErr ? [] : updatedItems.map((up, idx) => {
      const fresh = stockMap.get(itemsPayload[idx]?.item_id)
      return {
        ...up,
        stockBox: fresh ? Number(fresh.box_qty || 0) : 0,
        stockIndividual: fresh ? Number(fresh.unit_qty || 0) : 0
      }
    })

    return {
      success: true,
      seq: seq,
      invoiceNumber: invoiceNumber,
      txType: rpcResult?.tx_type || txType,
      sourceWarehouse: sourceWh,
      targetWarehouse: effectiveTargetWarehouse,
      partner: partner,
      moveRegistration,
      updatedItems: authoritativeItems,
      stockVerified: !freshErr,
      integrity: {
        checkedCount: itemsPayload.length,
        discrepancyCount: 0,
        isClean: !freshErr
      }
    }
  },

  /**
   * 11. 퀵 재고 조정 (processQuickStockAdjustment)
   */
  async processQuickStockAdjustment(adjustments, admin) {
    if (!adjustments || adjustments.length === 0) return { success: true }
    const handler = String(admin || 'ADMIN').trim()
    const payload = []
    const packCheckRows = []

    // 한 번의 퀵 조정은 한 창고만 대상으로 한다 (지정이 없으면 MAIN)
    const warehouses = [...new Set(adjustments.map(a => String(a.warehouse || 'MAIN').trim().toUpperCase() || 'MAIN'))]
    if (warehouses.length > 1) {
      throw new Error(`한 번에 한 창고만 퀵 재고조정할 수 있습니다. (섞인 창고: ${warehouses.join(', ')})`)
    }
    const warehouse = warehouses[0]

    for (const adj of adjustments) {
      const name = String(adj.itemName || '').trim()
      const color = String(adj.color || 'SURTIDO').trim()
      const boxContent = Number(adj.boxContent || 1)
      const key = `${name}_${color}_${boxContent}`
      const itemId = itemIdCache.get(key)
      if (!itemId) {
        throw new Error(`등록되지 않은 상품입니다: ${name} (${color})`)
      }
      packCheckRows.push({ itemId, name, color, boxContent })
      const targetBox = Number(adj.targetBoxQty ?? adj.targetBox)
      const targetUnit = Number(adj.targetIndividualQty ?? adj.targetIndividual ?? 0)
      if (!Number.isFinite(targetBox) || targetBox < 0 || !Number.isFinite(targetUnit) || targetUnit < 0) {
        throw new Error(`[${name}(${color})] 조정 수량이 올바르지 않습니다.`)
      }
      payload.push({
        item_id: itemId,
        adj_mode: 'replace',
        box_qty: targetBox,
        unit_qty: targetUnit,
        reason: adj.reason || '실사',
        // 창을 연 시각: 그 뒤에 재고가 바뀌었으면 서버가 치환을 거절한다([실사 이후 재고 변동])
        counted_at: adj.countedAt || null
      })
    }

    await assertPackQtyUnchanged(packCheckRows)

    const fingerprint = JSON.stringify({ handler, payload, kind: 'quick' })
    const idemKey = takeIdempotencyKey('adjust_stock', fingerprint)
    let data
    try {
      const res = await supabase.rpc('rpc_adjust_stock', {
        p_admin: handler,
        p_items: payload,
        p_warehouse: warehouse,
        p_memo: '퀵재고조정',
        p_idempotency_key: idemKey
      })
      if (res.error) throw new Error(res.error.message || '재고 조정에 실패했습니다.')
      data = res.data
      clearIdempotencyKey('adjust_stock')
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('adjust_stock')
      throw err
    }
    const { data: freshStocks, error: freshErr } = await supabase
      .from('inventory_stocks')
      .select('item_id, box_qty, unit_qty')
      .in('item_id', payload.map(p => p.item_id))
      .eq('warehouse_code', warehouse)
    if (freshErr) console.warn('[SupabaseAdapter] 조정 후 재고 재조회 실패:', freshErr)
    const stockMap = new Map((freshStocks || []).map(st => [st.item_id, st]))

    return {
      success: true,
      warehouse,
      invoiceNumber: data?.invoice_no,
      message: '재고 조정이 완료되었습니다.',
      stockVerified: !freshErr,
      updatedItems: adjustments.map((adj, idx) => {
        const fresh = stockMap.get(payload[idx].item_id)
        return {
          name: String(adj.itemName || '').trim(),
          color: String(adj.color || 'SURTIDO').trim(),
          boxContent: Number(adj.boxContent || 1),
          stockBox: fresh ? Number(fresh.box_qty || 0) : payload[idx].box_qty,
          stockIndividual: fresh ? Number(fresh.unit_qty || 0) : payload[idx].unit_qty
        }
      })
    }
  },

  /**
   * 12. 전표 검색 및 수정 (SearchModify 연동)
   */
  async searchRecords(type, invoiceNumber) {
    const rawInv = String(invoiceNumber || '').trim()
    const canonical = normalizeInvoiceNo(rawInv)
    const dashInv = canonical.replace(/\//g, '-')
    const txTypes = this._normalizeTxTypes(type)

    const sigRes = await supabase.rpc('rpc_invoice_signature', { p_invoice_no: canonical, p_tx_type: txTypes[0] })
    if (sigRes.error) {
      console.warn('[SupabaseAdapter] 전표 지문 조회 실패 (동시 수정 검사 없이 진행):', sigRes.error)
      invoiceSignatures.delete(`${txTypes[0]}|${canonical}`)
    } else {
      invoiceSignatures.set(`${txTypes[0]}|${canonical}`, sigRes.data)
    }

    const { data, error } = await supabase
      .from('stock_transactions')
      .select(`
        id,
        invoice_no,
        transaction_type,
        item_id,
        warehouse_code,
        box_qty,
        unit_qty,
        partner_name,
        handler_name,
        memo,
        created_at,
        return_of_invoice,
        items (
          id,
          item_name,
          color,
          box_packaging_qty
        )
      `)
      .in('invoice_no', [...new Set([canonical, rawInv, dashInv])])
      .in('transaction_type', txTypes)

    if (error) {
      console.error('[SupabaseAdapter] searchRecords 실패:', error)
      throw error
    }

    return (data || []).map(row => ({
      item_id: row.item_id || row.items?.id,
      itemName: row.items?.item_name || '',
      color: row.items?.color || 'SURTIDO',
      boxQty: row.box_qty,
      individualQty: row.unit_qty,
      boxContent: row.items?.box_packaging_qty || 1,
      location: row.partner_name || row.memo || 'MAIN',
      admin: row.handler_name || 'ADMIN',
      // 전표 재발행 시 ORIGEN/DESTINO 표기용 (OUTBOUND·MOVE는 출발 창고, INBOUND는 도착 창고)
      warehouse: row.warehouse_code || 'MAIN',
      txType: row.transaction_type,
      // 반품 입고 전표면 원 출고 전표번호
      returnOf: row.return_of_invoice || '',
      manufacturer: '',
      verificationStatus: 'PASS',
      afterStock: ''
    }))
  },

  async updatePendingRecords(invoiceNumber, type, newRecords, admin) {
    const txTypes = this._normalizeTxTypes(type)
    const txType = txTypes[0] || 'OUTBOUND'
    const targetInv = normalizeInvoiceNo(invoiceNumber)

    // 재고조정 전표는 부호 있는 증감(Δ)을 그대로 보낸다. 입·출고는 절대값.
    const toQty = v => {
      const n = Number(v || 0)
      return txType === 'ADJUST' ? Math.trunc(n) : Math.abs(n)
    }

    // 1. 새 레코드의 item_id 보정
    const payloadRecords = []
    for (const rec of (newRecords || [])) {
      let itemId = rec.item_id
      if (!itemId) {
        const name = String(rec.itemName || '').trim()
        const color = String(rec.color || 'SURTIDO').trim()
        const boxContent = Number(rec.boxContent || 1)
        const key = `${name}_${color}_${boxContent}`
        itemId = itemIdCache.get(key)
        if (!itemId) {
          const { data: found } = await supabase
            .from('items')
            .select('id')
            .eq('item_name', name)
            .eq('color', color)
            .eq('box_packaging_qty', boxContent)
            .eq('is_active', true)
            .maybeSingle()
          if (found) {
            itemId = found.id
            itemIdCache.set(key, itemId)
          }
        }
      }
      payloadRecords.push({
        item_id: itemId,
        item_name: String(rec.itemName || rec.item_name || '').trim(),
        color: String(rec.color || 'SURTIDO').trim(),
        box_content: Number(rec.boxContent || rec.box_packaging_qty || 1),
        box_qty: toQty(rec.boxQty ?? rec.box_qty),
        unit_qty: toQty(rec.individualQty ?? rec.unit_qty),
        partner_name: String(rec.location || rec.partner_name || '').trim(),
        // 전표의 줄별 창고(불러온 행은 warehouse_code). 새로 추가한 행은 비워 두면 서버가 같은 품목의 기존 창고·전표 창고를 쓴다.
        warehouse: rec.warehouse ? String(rec.warehouse).trim().toUpperCase() : null
      })
    }

    // 2. 원자적 롤백 & 재반영 RPC 실행
    const sigKey = `${txType}|${targetInv}`
    const { data, error } = await supabase.rpc('rpc_update_transaction_records', {
      p_invoice_no: targetInv,
      p_tx_type: txType,
      p_new_records: payloadRecords,
      p_admin: admin || 'ADMIN',
      p_expected_signature: invoiceSignatures.get(sigKey) || null
    })

    if (error) {
      console.error('[SupabaseAdapter] updatePendingRecords 실패:', error)
      throw new Error(error.message || '전표 수정에 실패했습니다.')
    }

    // 같은 화면에서 이어서 다시 수정할 수 있도록 방금 저장한 상태의 지문으로 갱신
    const newSig = await supabase.rpc('rpc_invoice_signature', { p_invoice_no: targetInv, p_tx_type: txType })
    if (newSig.error) invoiceSignatures.delete(sigKey)
    else invoiceSignatures.set(sigKey, newSig.data)

    return data || { success: true, message: '전표가 성공적으로 수정되었습니다.' }
  },

  /**
   * 12-1. 반품 가능 수량 조회 (원 출고 전표 기준, 낱개 단위)
   * { invoice_no, partner, warehouse, lines: [{ item_id, item_name, color, pack, out_units, returned_units, remaining_units }], return_invoices }
   */
  async getInvoiceReturnable(invoiceNumber) {
    const { data, error } = await supabase.rpc('rpc_invoice_returnable', {
      p_invoice_no: normalizeInvoiceNo(invoiceNumber)
    })
    if (error) throw new Error(error.message || '반품 가능 수량을 불러오지 못했습니다.')
    return data
  },

  /**
   * 12-2. 반품 입고 — 원 출고 전표는 그대로 두고 반품일 기준의 새 입고 전표로 기록한다.
   * items: [{ item_id, box_qty, unit_qty, warehouse? }]
   * 줄에 warehouse가 없으면 서버가 그 품목을 출고한 창고(한 곳일 때)로, 아니면 warehouse 인자로 반품받는다.
   */
  async processReturn(origInvoice, warehouse, memo, items) {
    const payload = (items || [])
      .map(it => ({
        item_id: it.item_id,
        box_qty: Math.max(0, Math.trunc(Number(it.box_qty || 0))),
        unit_qty: Math.max(0, Math.trunc(Number(it.unit_qty || 0))),
        ...(it.warehouse ? { warehouse: String(it.warehouse).toUpperCase().trim() } : {})
      }))
      .filter(it => it.item_id && (it.box_qty > 0 || it.unit_qty > 0))
    if (!payload.length) throw new Error('반품 수량을 입력하세요.')

    const orig = normalizeInvoiceNo(origInvoice)
    const wh = String(warehouse || 'MAIN').toUpperCase().trim()
    const fingerprint = JSON.stringify({ orig, wh, memo: memo || '', payload })
    const idemKey = takeIdempotencyKey('process_return', fingerprint)
    try {
      const { data, error } = await supabase.rpc('rpc_process_return', {
        p_orig_invoice: orig,
        p_warehouse: wh,
        p_memo: String(memo || '').trim() || null,
        p_items: payload,
        p_idempotency_key: idemKey
      })
      if (error) throw new Error(error.message || '반품 처리에 실패했습니다.')
      clearIdempotencyKey('process_return')
      return data
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('process_return')
      throw err
    }
  },

  /**
   * 12-3. 신규 서브창고 품목 이전 등록 — 센 수량과 상자에 적힌 입수로 그 창고 재고를 치환한다.
   * 같은 품명·컬러·입수 품목이 없으면(입수가 다른 상자) 서버가 별도 품목을 만든다(created_item).
   * reg: { itemName, color, pack, warehouse, box, unit }
   */
  async registerWarehouseItem(reg) {
    const r = reg || {}
    const payload = {
      p_item_name: String(r.itemName || '').trim(),
      p_color: String(r.color || 'SURTIDO').trim(),
      p_pack: Math.trunc(Number(r.pack || 0)),
      p_warehouse: String(r.warehouse || '').trim().toUpperCase(),
      p_box: Math.max(0, Math.trunc(Number(r.box || 0))),
      p_unit: Math.max(0, Math.trunc(Number(r.unit || 0))),
      p_memo: null
    }
    const idemKey = takeIdempotencyKey('register_warehouse_item', JSON.stringify(payload))
    try {
      const { data, error } = await supabase.rpc('rpc_register_warehouse_item', { ...payload, p_idempotency_key: idemKey })
      if (error) throw new Error(error.message || '이전 등록에 실패했습니다.')
      clearIdempotencyKey('register_warehouse_item')
      if (data && data.item_id) {
        itemIdCache.set(`${data.item_name}_${data.color}_${Number(data.pack)}`, data.item_id)
      }
      return data
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('register_warehouse_item')
      throw err
    }
  },

  /** 12-4. 이전 등록 목록 [{ item_id, item_name, color, pack, warehouse, counted_box, counted_unit, registered_by, registered_at }] */
  async listWarehouseRegistrations() {
    const { data, error } = await supabase.rpc('rpc_list_warehouse_item_registrations')
    if (error) throw new Error(error.message || '이전 등록 목록을 불러오지 못했습니다.')
    return Array.isArray(data) ? data : []
  },

  /**
   * 13. 재고조사 일괄 처리 (processStockAdjustmentForm) - 실사 치환/추가 & 인라인 정합성 검증
   */
  async processStockAdjustmentForm(tableData, admin) {
    if (!tableData || tableData.length === 0) {
      throw new Error('처리할 재고조사 데이터가 없습니다.')
    }

    const handler = String(admin || 'ADMIN').trim()
    const payload = []
    const updatedKeys = []

    // 조정 창고: 한 전표는 한 창고만 조정한다 (행에 창고가 없으면 MAIN)
    const warehouses = [...new Set(tableData.map(r => String(r.warehouse || 'MAIN').trim().toUpperCase() || 'MAIN'))]
    if (warehouses.length > 1) {
      throw new Error(`한 번에 한 창고만 재고조정할 수 있습니다. (섞인 창고: ${warehouses.join(', ')})`)
    }
    const warehouse = warehouses[0]

    for (const record of tableData) {
      const name = String(record.itemName || '').trim()
      const color = String(record.color || 'SURTIDO').trim()
      const boxContent = Number(record.boxContent || 1)
      const key = `${name}_${color}_${boxContent}`

      let itemId = itemIdCache.get(key)
      if (!itemId) {
        const { data: found, error: findErr } = await supabase
          .from('items')
          .select('id')
          .eq('item_name', name)
          .eq('color', color)
          .eq('box_packaging_qty', boxContent)
          .eq('is_active', true)
          .maybeSingle()
        if (findErr) throw findErr
        if (found) {
          itemId = found.id
          itemIdCache.set(key, itemId)
        }
      }

      if (!itemId) {
        throw new Error(`품목을 찾을 수 없습니다: ${name} (${color})`)
      }

      const inputBox = Number(record.boxQty || 0)
      const inputIndiv = Number(record.individualQty || 0)
      const adjType = record.adjType === 'increment' ? 'increment' : 'replace'
      if (inputBox < 0 || inputIndiv < 0) {
        throw new Error(`[${name}(${color})] 실사 수량에는 음수를 입력할 수 없습니다. (입력: ${inputBox}상자, ${inputIndiv}개)`)
      }

      payload.push({
        item_id: itemId,
        adj_mode: adjType,
        box_qty: inputBox,
        unit_qty: inputIndiv,
        reason: '재고조사',
        // 행을 표에 담은(센) 시각: 그 뒤에 재고가 바뀌었으면 서버가 치환을 거절한다([실사 이후 재고 변동])
        counted_at: record.countedAt || null
      })
      updatedKeys.push({ key, name, color, boxContent, adjType, itemId })
    }

    await assertPackQtyUnchanged(updatedKeys)

    const fingerprint = JSON.stringify({ handler, payload, warehouse, kind: 'audit' })
    const idemKey = takeIdempotencyKey('adjust_stock', fingerprint)
    let data
    try {
      const res = await supabase.rpc('rpc_adjust_stock', {
        p_admin: handler,
        p_items: payload,
        p_warehouse: warehouse,
        p_idempotency_key: idemKey
      })
      if (res.error) throw new Error(res.error.message || '재고조사 처리에 실패했습니다.')
      data = res.data
      clearIdempotencyKey('adjust_stock')
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('adjust_stock')
      throw err
    }

    const itemIds = payload.map(p => p.item_id)
    const { data: freshStocks, error: freshErr } = await supabase
      .from('inventory_stocks')
      .select('item_id, box_qty, unit_qty')
      .in('item_id', itemIds)
      .eq('warehouse_code', warehouse)
    if (freshErr) console.warn('[SupabaseAdapter] 재고조사 후 재고 재조회 실패:', freshErr)
    const stockMap = new Map((freshStocks || []).map(s => [s.item_id, s]))

    return {
      success: true,
      invoiceNumber: data?.invoice_no || '',
      warehouse,
      adjustedCount: tableData.length,
      updatedItems: updatedKeys.map(up => {
        const fresh = stockMap.get(up.itemId)
        return {
          ...up,
          box: fresh ? Number(fresh.box_qty || 0) : 0,
          individual: fresh ? Number(fresh.unit_qty || 0) : 0
        }
      }),
      integrity: {
        checkedCount: updatedKeys.length,
        discrepancyCount: 0,
        isClean: true
      }
    }
  },

  /**
   * 13-1. 특정 창고의 품목별 실재고 (재고조정 화면의 현재고/예상 표시용)
   * 반환 key는 getStockData와 같은 `품명_컬러_박스당수량` 형식
   */
  async getWarehouseStockList(warehouse) {
    const wh = String(warehouse || 'MAIN').trim().toUpperCase() || 'MAIN'
    // 서브창고는 MAIN행 열린 발주(PENDING/IN_TRANSIT)가 재고를 선점한다. 출고 화면이 서버(fn_assert_warehouse_atp)와
    // 같은 기준(실재고 − 발주진행)으로 검사할 수 있게 품목별 발주 수량(낱개 환산)을 함께 돌려준다. 재고 수치는 실재고 그대로.
    const [rows, openOrders] = await Promise.all([
      fetchAllRows(() =>
        supabase
          .from('inventory_stocks')
          .select('item_id, box_qty, unit_qty, items(item_name, color, box_packaging_qty)')
          .eq('warehouse_code', wh)
      ),
      wh === 'MAIN'
        ? Promise.resolve([])
        : fetchAllRows(() =>
          supabase
            .from('pending_orders')
            .select('item_id, box_qty, unit_qty, items(box_packaging_qty)')
            .eq('from_warehouse', wh)
            .eq('to_warehouse', 'MAIN')
            .in('status', ['PENDING', 'IN_TRANSIT'])
        )
    ])
    const committedMap = new Map()
    openOrders.forEach(po => {
      const pack = Math.max(1, Math.round(Number(po.items?.box_packaging_qty || 1)))
      const units = Number(po.box_qty || 0) * pack + Number(po.unit_qty || 0)
      committedMap.set(po.item_id, (committedMap.get(po.item_id) || 0) + units)
    })
    return {
      warehouse: wh,
      items: rows
        .filter(r => r.items)
        .map(r => {
          const name = String(r.items.item_name || '').trim()
          const color = String(r.items.color || 'SURTIDO').trim()
          const boxContent = Number(r.items.box_packaging_qty || 1)
          return {
            key: `${name}_${color}_${boxContent}`,
            itemId: r.item_id,
            stockBox: Number(r.box_qty || 0),
            stockIndividual: Number(r.unit_qty || 0),
            committedUnits: committedMap.get(r.item_id) || 0
          }
        })
    }
  },

  /**
   * 14. 재고 정합성 자동 검사기 (전 창고 전수 대사)
   * 집계·대조는 서버(rpc_verify_stock_integrity)에서 수행한다.
   *  - 기준(기초)재고 + 기준시각 이후 거래 = 현재고 대조
   *  - 창고별 음수 재고, 유령 보류(재고보다 많은 진행 중 발주) 검사
   */
  async verifyStockIntegrity(warehouse) {
    const { data, error } = await supabase.rpc('rpc_verify_stock_integrity', {
      p_warehouse: warehouse ? String(warehouse).toUpperCase().trim() : null
    })
    if (error) throw error
    return data || { success: false, error: '검사 결과가 비어 있습니다.' }
  },

  /**
   * 14-1. 현재 재고를 정합성 검사 기준(기초재고)으로 확정 (관리자)
   * 시트 이관·수동 수정 등 거래 기록이 없는 과거분을 기준선으로 고정한다.
   */
  async setStockBaseline(warehouse, memo) {
    const { data, error } = await supabase.rpc('rpc_set_stock_baseline', {
      p_warehouse: warehouse ? String(warehouse).toUpperCase().trim() : null,
      p_memo: memo || null
    })
    if (error) throw error
    return data
  },

  /**
   * 15. 재고시트 데이터 정규화 사전 분석 (중복 코드 및 포장단위 분산 전수 분석)
   */
  async analyzeStockNormalization() {
    const allStocks = await fetchAllRows(
      () => supabase.from('view_effective_stocks').select('*'),
      { orderBy: 'item_id' }
    )
    const groups = new Map()

    allStocks.forEach((st, idx) => {
      const originalName = String(st.item_name || '').trim()
      if (!originalName) return
      const color = String(st.color || 'SURTIDO').trim()
      const boxContent = Number(st.box_packaging_qty || 1)
      const stockBox = Number(st.main_box_qty || 0)
      const stockIndividual = Number(st.main_unit_qty || 0)
      const safeStock = Number(st.safe_stock_boxes || 0)
      const totalIndiv = (stockBox * boxContent) + stockIndividual

      const normCode = getNormalizedItemCode(originalName)
      const normColor = color.toUpperCase()
      const groupKey = `${normCode}__${normColor}`

      const record = {
        row: idx + 2,
        itemId: st.item_id,
        name: originalName,
        color: color,
        stockBox: stockBox,
        stockIndividual: stockIndividual,
        safeStock: safeStock,
        boxContent: boxContent,
        initialStock: 0,
        totalIndiv: totalIndiv
      }

      if (!groups.has(groupKey)) groups.set(groupKey, [])
      groups.get(groupKey).push(record)
    })

    let duplicateGroupsCount = 0
    let hyphenDuplicatesCount = 0
    let boxContentDuplicatesCount = 0
    const duplicateGroups = []

    groups.forEach((items, groupKey) => {
      if (items.length <= 1) return

      duplicateGroupsCount++
      const distinctNames = Array.from(new Set(items.map(it => it.name)))
      const hasHyphenDiff = distinctNames.length > 1
      if (hasHyphenDiff) hyphenDuplicatesCount++

      const distinctBoxContents = Array.from(new Set(items.map(it => it.boxContent)))
      const hasBoxContentDiff = distinctBoxContents.length > 1
      if (hasBoxContentDiff) boxContentDuplicatesCount++

      // 대표 규격 통계 산출 (총 낱개 재고량 우선 -> 빈도수 -> 큰 규격)
      const boxContentStats = {}
      items.forEach(it => {
        const bc = it.boxContent
        if (!boxContentStats[bc]) boxContentStats[bc] = { boxContent: bc, count: 0, totalIndiv: 0 }
        boxContentStats[bc].count++
        boxContentStats[bc].totalIndiv += it.totalIndiv
      })

      const sortedBoxContents = Object.values(boxContentStats).sort((a, b) => {
        if (b.totalIndiv !== a.totalIndiv) return b.totalIndiv - a.totalIndiv
        if (b.count !== a.count) return b.count - a.count
        return b.boxContent - a.boxContent
      })

      const repBoxContent = sortedBoxContents[0].boxContent || 1
      const canonicalName = pickCanonicalName(items)
      const repColor = items[0].color

      let mergedTotalIndiv = 0
      let maxSafeStock = 0
      items.forEach(it => {
        mergedTotalIndiv += it.totalIndiv
        if (it.safeStock > maxSafeStock) maxSafeStock = it.safeStock
      })

      const mergedStockBox = repBoxContent > 0 ? Math.floor(mergedTotalIndiv / repBoxContent) : 0
      const mergedStockIndiv = repBoxContent > 0 ? (mergedTotalIndiv % repBoxContent) : mergedTotalIndiv

      duplicateGroups.push({
        groupKey: groupKey,
        canonicalName: canonicalName,
        color: repColor,
        repBoxContent: repBoxContent,
        distinctNames: distinctNames,
        distinctBoxContents: distinctBoxContents,
        hasHyphenDiff: hasHyphenDiff,
        hasBoxContentDiff: hasBoxContentDiff,
        originalRowCount: items.length,
        originalItems: items,
        mergedResult: {
          name: canonicalName,
          color: repColor,
          stockBox: mergedStockBox,
          stockIndividual: mergedStockIndiv,
          safeStock: maxSafeStock,
          boxContent: repBoxContent,
          initialStock: 0,
          manufacturer: '',
          isDelta: false,
          totalIndiv: mergedTotalIndiv
        }
      })
    })

    const totalOriginalRows = allStocks.length
    const reducedRowsCount = duplicateGroups.reduce((acc, g) => acc + (g.originalRowCount - 1), 0)
    const estimatedFinalRows = totalOriginalRows - reducedRowsCount

    return {
      success: true,
      totalOriginalRows: totalOriginalRows,
      estimatedFinalRows: estimatedFinalRows,
      reducedRowsCount: reducedRowsCount,
      duplicateGroupsCount: duplicateGroupsCount,
      hyphenDuplicatesCount: hyphenDuplicatesCount,
      boxContentDuplicatesCount: boxContentDuplicatesCount,
      duplicateGroups: duplicateGroups
    }
  },

  /**
   * 16. 재고 데이터 정규화 및 통합 실제 실행 (안전 백업 및 트랜잭션 승계)
   */
  async executeStockNormalization() {
    const analysis = await this.analyzeStockNormalization()
    if (!analysis || analysis.duplicateGroupsCount === 0) {
      return {
        success: true,
        message: '통합할 중복 코드나 다중 포장규격이 발견되지 않았습니다. 이미 정규화되어 있습니다.',
        backupSheetName: null,
        analysis
      }
    }

    const tz = formatDate(new Date()).replace(/\//g, '') + '_' + String(new Date().getHours()).padStart(2, '0') + String(new Date().getMinutes()).padStart(2, '0')
    const backupSheetName = `items_backup_${tz}`

    const groups = (analysis.duplicateGroups || [])
      .map(group => {
        const originalItems = group.originalItems || []
        const canonicalItemId = originalItems[0]?.itemId
        return {
          canonical_item_id: canonicalItemId,
          canonical_name: group.canonicalName,
          color: group.color,
          box_packaging_qty: group.repBoxContent,
          members: originalItems.map(it => ({
            item_id: it.itemId,
            box_content: it.boxContent
          }))
        }
      })
      .filter(g => g.canonical_item_id && (g.members || []).length > 1)

    const { data, error } = await supabase.rpc('rpc_execute_stock_normalization', {
      p_groups: groups
    })
    if (error) throw error

    await preloadItemIdCache()

    return {
      success: true,
      backupSheetName: backupSheetName,
      originalRowCount: analysis.totalOriginalRows,
      finalRowCount: analysis.estimatedFinalRows,
      reducedRowsCount: analysis.reducedRowsCount,
      mergedGroups: data?.merged_groups ?? groups.length,
      mergedItems: data?.merged_items ?? analysis.reducedRowsCount,
      analysis: analysis
    }
  },

  /**
   * 14. 서브창고 주문 매트릭스 조회 (활성 서브창고 전체, DB warehouses 마스터 기준)
   * ⚡ In-Transit(이동 중 수량) 실시간 동적 집계 반영
   */
  async getSubWarehouseStockMatrix(forceRefresh) {
    const { data: activeWhRows, error: whErr } = await supabase
      .from('warehouses')
      .select('code')
      .eq('is_hub', false)
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
    if (whErr) throw whErr
    const whList = (activeWhRows || []).map(w => w.code)

    // 1. 전체 유효 재고, 8대 서브창고 재고 및 이동 중(PENDING) 주문 병렬 조회 (sub-50ms)
    const [allMainItems, hiddenRows, subStocks, pendingOrders, holdRes] = await Promise.all([
      fetchAllRows(() => supabase.from('view_effective_stocks').select('*'), { orderBy: 'item_id' }),
      // view_effective_stocks는 숨김(비활성) 품목도 포함하므로 따로 받아 제외한다.
      fetchAllRows(() => supabase.from('items').select('id').eq('is_active', false)),
      fetchAllRows(() =>
        supabase.from('inventory_stocks').select('warehouse_code, box_qty, item_id').in('warehouse_code', whList)
      ),
      fetchAllRows(() =>
        supabase.from('pending_orders').select('item_id, from_warehouse, box_qty').eq('to_warehouse', 'MAIN').in('status', ['PENDING', 'IN_TRANSIT'])
      ),
      supabase.rpc('rpc_outbound_hold_reservations')
    ])
    if (holdRes.error) throw new Error(holdRes.error.message || '출고 보류 예약을 불러오지 못했습니다.')

    // 출고 보류가 예약한 수량(낱개) — 서버 발주 검사와 같이 상자 단위로는 올림해 가용재고에서 뺀다.
    const heldUnitsMap = new Map() // key: `${item_id}___${warehouse}`
    ;(holdRes.data || []).forEach(h => {
      const k = `${h.item_id}___${String(h.warehouse || '').toUpperCase().trim()}`
      heldUnitsMap.set(k, (heldUnitsMap.get(k) || 0) + Number(h.units || 0))
    })

    // 2. 품목 ID별 서브창고 재고 맵 구성
    const subMap = new Map()
    subStocks.forEach(row => {
      if (!subMap.has(row.item_id)) subMap.set(row.item_id, {})
      subMap.get(row.item_id)[row.warehouse_code] = Number(row.box_qty || 0)
    })

    // 3. 품목 ID별 이동 중(In-Transit) 수량 맵 및 서브창고별 발주진행(Committed) 수량 맵 구성
    const pendingMap = new Map()
    const subCommittedMap = new Map() // key: `${item_id}___${from_warehouse}`
    pendingOrders.forEach(po => {
      const bQty = Number(po.box_qty || 0)
      pendingMap.set(po.item_id, (pendingMap.get(po.item_id) || 0) + bQty)

      const fromWh = String(po.from_warehouse || '').toUpperCase().trim()
      if (fromWh) {
        const whKey = `${po.item_id}___${fromWh}`
        subCommittedMap.set(whKey, (subCommittedMap.get(whKey) || 0) + bQty)
      }
    })

    // 4. WMS 모달 매트릭스 규격으로 포맷팅 (서브창고 실시간 가용재고 ATP 산출)
    const hiddenIds = new Set(hiddenRows.map(r => r.id))
    const matrixItems = allMainItems.filter(row => !hiddenIds.has(row.item_id)).map(row => {
      const sMap = subMap.get(row.item_id) || {}
      const stocks = {} // 가용재고 (실재고 - 발주진행수량)
      const grossStocks = {} // 장부상 실재고
      const committedStocks = {} // 발주 진행 중(In-Transit / PENDING) 수량
      const heldStocks = {} // 출고 보류 예약 수량(상자, 올림)
      const pack = Math.max(1, Math.round(Number(row.box_packaging_qty || 1)))
      let totalSubStock = 0

      whList.forEach(wh => {
        const gross = sMap[wh] || 0
        const committed = subCommittedMap.get(`${row.item_id}___${wh}`) || 0
        const held = Math.ceil((heldUnitsMap.get(`${row.item_id}___${wh}`) || 0) / pack)
        const avail = Math.max(0, gross - committed - held)

        stocks[wh] = avail
        grossStocks[wh] = gross
        committedStocks[wh] = committed
        heldStocks[wh] = held
        totalSubStock += avail
      })

      const mainStock = Number(row.main_box_qty || 0)
      const safeStock = Number(row.safe_stock_boxes || 0)
      const inTransit = pendingMap.get(row.item_id) || Number(row.pending_in_boxes || 0)
      // 메인창고 출고 보류는 곧 나갈 물건이므로 유효재고(재고 포지션)에서 뺀다.
      const mainHeld = Math.ceil((heldUnitsMap.get(`${row.item_id}___MAIN`) || 0) / pack)
      const effectiveStock = mainStock + inTransit - mainHeld

      return {
        itemId: row.item_id,
        codigo: row.item_name,
        color: row.color || 'SURTIDO',
        mainStock: mainStock,
        safeStock: safeStock,
        inTransit: inTransit,
        mainHeld: mainHeld,
        effectiveStock: effectiveStock,
        boxContent: Number(row.box_packaging_qty || 1),
        stocks: stocks,
        grossStocks: grossStocks,
        committedStocks: committedStocks,
        heldStocks: heldStocks,
        totalSubStock: totalSubStock
      }
    })

    return {
      success: true,
      warehouses: whList,
      items: matrixItems,
      totalLoadedCount: matrixItems.length,
      updatedAt: new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
    }
  },

  /**
   * 14-1. 열린 외부창고 발주(서브창고 → MAIN, PENDING/IN_TRANSIT) 합계 조회 (getOpenInboundOrders)
   * 입고 보류 목록(이 기기 localStorage)이 DB 발주와 어긋났는지(다른 입고로 이미 소진·취소됨) 대조하는 데 쓴다.
   * 같은 창고·품목의 열린 발주는 합계만 의미가 있으므로(입고확정은 오래된 발주부터 FIFO 소진) 낱개 합계로 돌려준다.
   */
  async getOpenInboundOrders() {
    const rows = await fetchAllRows(() =>
      supabase.from('pending_orders')
        .select('item_id, from_warehouse, box_qty, unit_qty')
        .eq('to_warehouse', 'MAIN')
        .in('status', ['PENDING', 'IN_TRANSIT'])
    )
    const ids = [...new Set(rows.map(r => r.item_id).filter(Boolean))]
    const itemMap = new Map()
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await supabase
        .from('items')
        .select('id, item_name, color, box_packaging_qty')
        .in('id', ids.slice(i, i + 200))
      if (error) throw error
      ;(data || []).forEach(it => itemMap.set(it.id, it))
    }
    const agg = new Map()
    rows.forEach(r => {
      const it = itemMap.get(r.item_id)
      const wh = String(r.from_warehouse || '').trim().toUpperCase()
      if (!it || !wh) return
      const pack = Math.max(1, Math.round(Number(it.box_packaging_qty || 1)))
      const units = Number(r.box_qty || 0) * pack + Number(r.unit_qty || 0)
      const key = `${wh}__${it.id}`
      if (!agg.has(key)) {
        agg.set(key, {
          fromWarehouse: wh,
          itemName: it.item_name,
          color: it.color || 'SURTIDO',
          boxContent: pack,
          units: 0
        })
      }
      agg.get(key).units += units
    })
    return { success: true, orders: [...agg.values()] }
  },

  /**
   * 15. 8대 서브창고 발주 드래프트 일괄 전송 (submitSubWarehouseOrderDrafts)
   */
  async submitSubWarehouseOrderDrafts(byWarehouse, admin) {
    if (!byWarehouse || Object.keys(byWarehouse).length === 0) {
      throw new Error('제출할 발주 목록이 없습니다.')
    }

    // 페이로드 표준 스네이크 케이스 정규화
    const normalizedByWh = {}
    for (const [wh, items] of Object.entries(byWarehouse)) {
      normalizedByWh[wh] = (items || []).map(it => ({
        item_id: it.itemId || it.item_id || null,
        item_name: String(it.itemName || it.item_name || it.name || '').trim(),
        color: String(it.color || 'SURTIDO').trim(),
        box_content: Number(it.boxContent || it.box_packaging_qty || 0),
        box_qty: Math.abs(Number(it.boxQty || it.box_qty || 0))
      }))
    }

    const { data, error } = await supabase.rpc('rpc_submit_warehouse_order_drafts', {
      p_by_warehouse: normalizedByWh,
      p_admin: admin || 'ADMIN'
    })

    if (error) {
      console.error('[SupabaseAdapter] submitSubWarehouseOrderDrafts 실패:', error)
      throw new Error(error.message || '발주 드래프트 저장 실패')
    }

    return data || { success: true, count: 0 }
  },

  /**
   * 15-1. 입고 보류 삭제 시 DB 발주(pending_orders) 취소 (cancelPendingInboundOrders)
   * 보류 목록(localStorage)만 지우면 pending_orders(PENDING)가 남아 유효재고 pending_in 이 부풀려진다.
   */
  async cancelPendingInboundOrders(sourceWarehouse, records) {
    const wh = String(sourceWarehouse || '').trim().toUpperCase()
    if (!wh || wh === 'MAIN') throw new Error('취소할 발주의 출발(외부)창고를 알 수 없습니다.')

    const items = []
    for (const rec of (records || [])) {
      // 보류에서 불러왔던 행은 발주 원본(품목/수량)이 기록돼 있다. 수정·재보류로 현재 수량이 달라졌어도
      // DB 발주는 원본 기준이므로 원본을 우선 사용한다.
      const src = rec.orderedItem || rec
      const name = String(src.itemName || '').trim()
      const color = String(src.color || 'SURTIDO').trim()
      const boxContent = Number(src.boxContent || 1)
      const hasOrdered = rec.orderedBoxQty !== undefined || rec.orderedUnitQty !== undefined
      const boxQty = Math.abs(Number(hasOrdered ? rec.orderedBoxQty : rec.boxQty) || 0)
      const unitQty = Math.abs(Number(hasOrdered ? rec.orderedUnitQty : rec.individualQty) || 0)
      if (!name || (boxQty <= 0 && unitQty <= 0)) continue

      const key = `${name}_${color}_${boxContent}`
      let itemId = itemIdCache.get(key) || null
      if (!itemId) {
        const { data: found, error: findErr } = await supabase
          .from('items')
          .select('id')
          .eq('item_name', name)
          .eq('color', color)
          .eq('box_packaging_qty', boxContent)
          .limit(1)
        if (findErr) throw findErr
        itemId = found && found[0] ? found[0].id : null
        if (itemId) itemIdCache.set(key, itemId)
      }
      // 마스터에 없는 품목이면 DB 발주도 없다. 건너뛴다.
      if (itemId) items.push({ item_id: itemId, box_qty: boxQty, unit_qty: unitQty })
    }

    if (items.length === 0) return { success: true, cancelled_units: 0, unmatched: [] }

    // 응답만 유실돼 재시도해도 같은 취소가 두 번 반영되지 않도록 요청별 멱등 키를 보낸다(네트워크·타임아웃 오류일 때만 키 유지).
    const fingerprint = JSON.stringify({ kind: 'cancel', wh, items })
    const idemKey = takeIdempotencyKey('cancel_pending_inbound', fingerprint)
    let data
    try {
      const res = await supabase.rpc('rpc_cancel_pending_inbound_orders', {
        p_source_warehouse: wh,
        p_items: items,
        p_idempotency_key: idemKey
      })
      if (res.error) {
        console.error('[SupabaseAdapter] cancelPendingInboundOrders 실패:', res.error)
        throw new Error(res.error.message || '발주 취소에 실패했습니다.')
      }
      data = res.data
      clearIdempotencyKey('cancel_pending_inbound')
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('cancel_pending_inbound')
      throw err
    }
    return data || { success: true, cancelled_units: 0, unmatched: [] }
  },

  /**
   * 15-2. 보류/장바구니 수정 내용을 DB 발주(pending_orders)에 반영 (adjustPendingInboundOrders)
   * deltas: [{ itemName, color, boxContent, deltaUnits }]  deltaUnits < 0 이면 발주 감소·취소, > 0 이면 발주 추가(가용재고 검증)
   * 재보류·제출·행 삭제 때 호출해 보류 목록과 매트릭스/유효재고를 항상 일치시킨다.
   */
  async adjustPendingInboundOrders(sourceWarehouse, deltas) {
    const wh = String(sourceWarehouse || '').trim().toUpperCase()
    if (!wh || wh === 'MAIN') throw new Error('조정할 발주의 출발(외부)창고를 알 수 없습니다.')

    const items = []
    for (const d of (deltas || [])) {
      const name = String(d.itemName || '').trim()
      const color = String(d.color || 'SURTIDO').trim()
      const boxContent = Number(d.boxContent || 1)
      const deltaUnits = Math.trunc(Number(d.deltaUnits) || 0)
      if (!name || deltaUnits === 0) continue

      const key = `${name}_${color}_${boxContent}`
      let itemId = itemIdCache.get(key) || null
      if (!itemId) {
        const { data: found, error: findErr } = await supabase
          .from('items')
          .select('id')
          .eq('item_name', name)
          .eq('color', color)
          .eq('box_packaging_qty', boxContent)
          .eq('is_active', true)
          .limit(1)
        if (findErr) throw findErr
        itemId = found && found[0] ? found[0].id : null
        if (itemId) itemIdCache.set(key, itemId)
      }
      if (!itemId) {
        // 마스터에 없는 품목: 줄이는 쪽은 DB 발주가 없으니 건너뛰고, 늘리는 쪽은 발주할 수 없다.
        if (deltaUnits > 0) throw new Error(`등록되지 않은 상품은 발주에 추가할 수 없습니다: ${name} (${color})`)
        continue
      }
      // 총 개수 변경량을 상자/낱개 부호 있는 쌍으로 나눈다 (서버가 현재 포장수량으로 환산)
      const deltaBox = Math.trunc(deltaUnits / boxContent)
      items.push({ item_id: itemId, delta_box: deltaBox, delta_unit: deltaUnits - deltaBox * boxContent })
    }

    if (items.length === 0) return { success: true, cancelled_units: 0, added_units: 0, unmatched: [] }

    // 응답만 유실돼 재시도해도 같은 조정이 두 번 반영되지 않도록 요청별 멱등 키를 보낸다(네트워크·타임아웃 오류일 때만 키 유지).
    const fingerprint = JSON.stringify({ kind: 'adjust', wh, items })
    const idemKey = takeIdempotencyKey('adjust_pending_inbound', fingerprint)
    let data
    try {
      const res = await supabase.rpc('rpc_adjust_pending_inbound_orders', {
        p_source_warehouse: wh,
        p_items: items,
        p_admin: null,
        p_idempotency_key: idemKey
      })
      if (res.error) {
        console.error('[SupabaseAdapter] adjustPendingInboundOrders 실패:', res.error)
        throw new Error(res.error.message || '발주 조정에 실패했습니다.')
      }
      data = res.data
      clearIdempotencyKey('adjust_pending_inbound')
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('adjust_pending_inbound')
      throw err
    }
    return data || { success: true, cancelled_units: 0, added_units: 0, unmatched: [] }
  },

  /**
   * 15-3. 출고 보류 (서버 저장 · 모든 기기 공유 · 가용재고 예약)
   * 보류 수량은 서버에서 그 창고 가용재고(실재고 − 발주 − 다른 보류)를 예약한다. 가용재고를 넘으면 저장되지 않는다.
   * 불러오면 version이 올라가, 예전에 불러간 장바구니의 제출·재보류는 서버가 거절한다(같은 주문 이중 출고 방지).
   */
  async listOutboundHolds() {
    const { data, error } = await supabase.rpc('rpc_list_outbound_holds')
    if (error) throw new Error(error.message || '출고 보류 목록을 불러오지 못했습니다.')
    return Array.isArray(data) ? data : []
  },

  // hold: { replace:[{id,version}], warehouse, partner, admin, holdDate, createdLabel, records }
  async saveOutboundHold(hold) {
    const h = hold || {}
    const wh = String(h.warehouse || 'MAIN').trim().toUpperCase() || 'MAIN'
    const records = Array.isArray(h.records) ? h.records : []

    const items = []
    for (const r of records) {
      const name = String(r.itemName || '').trim()
      const color = String(r.color || 'SURTIDO').trim()
      const boxContent = Number(r.boxContent || 1)
      const boxQty = Math.abs(Number(r.boxQty || 0))
      const unitQty = Math.abs(Number(r.individualQty || 0))
      if (!name || (boxQty === 0 && unitQty === 0)) continue

      const key = `${name}_${color}_${boxContent}`
      let itemId = itemIdCache.get(key) || null
      if (!itemId) {
        const { data: found, error: findErr } = await supabase
          .from('items')
          .select('id')
          .eq('item_name', name)
          .eq('color', color)
          .eq('box_packaging_qty', boxContent)
          .eq('is_active', true)
          .limit(1)
        if (findErr) throw findErr
        itemId = found && found[0] ? found[0].id : null
        if (itemId) itemIdCache.set(key, itemId)
      }
      if (!itemId) throw new Error(`등록되지 않은 상품은 보류할 수 없습니다: ${name} (${color})`)
      // 줄별 출고창고로 예약한다(센트로 구역 혼합 보류). 줄에 창고가 없으면 보류의 출발창고.
      const lineWh = String(r.sourceWarehouse || r.warehouse || wh).trim().toUpperCase() || wh
      items.push({ item_id: itemId, box_qty: boxQty, unit_qty: unitQty, warehouse: lineWh })
    }
    if (items.length === 0) throw new Error('보류할 수량이 없습니다.')

    await assertPackQtyUnchanged(records
      .filter(r => String(r.itemName || '').trim())
      .map(r => {
        const key = `${String(r.itemName).trim()}_${String(r.color || 'SURTIDO').trim()}_${Number(r.boxContent || 1)}`
        return { itemId: itemIdCache.get(key), name: String(r.itemName).trim(), color: String(r.color || 'SURTIDO').trim(), boxContent: Number(r.boxContent || 1) }
      })
      .filter(r => r.itemId))

    const replace = (Array.isArray(h.replace) ? h.replace : [])
      .filter(ref => ref && ref.id)
      .map(ref => ({ id: ref.id, version: Number(ref.version) }))

    const fingerprint = JSON.stringify({ kind: 'save_out_hold', wh, replace, items, partner: h.partner || '' })
    const idemKey = takeIdempotencyKey('save_outbound_hold', fingerprint)
    try {
      const { data, error } = await supabase.rpc('rpc_save_outbound_hold', {
        p_replace: replace,
        p_warehouse: wh,
        p_partner: String(h.partner || ''),
        p_admin: String(h.admin || ''),
        p_hold_date: String(h.holdDate || ''),
        p_created_label: String(h.createdLabel || ''),
        p_records: records,
        p_items: items,
        p_idempotency_key: idemKey
      })
      if (error) throw new Error(error.message || '출고 보류 저장에 실패했습니다.')
      clearIdempotencyKey('save_outbound_hold')
      return data
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('save_outbound_hold')
      throw err
    }
  },

  async loadOutboundHold(id, version) {
    const { data, error } = await supabase.rpc('rpc_load_outbound_hold', { p_id: id, p_version: Number(version) })
    if (error) throw new Error(error.message || '출고 보류를 불러오지 못했습니다.')
    return data
  },

  async deleteOutboundHold(id, version) {
    const { data, error } = await supabase.rpc('rpc_delete_outbound_hold', { p_id: id, p_version: Number(version) })
    if (error) throw new Error(error.message || '출고 보류 삭제에 실패했습니다.')
    return data
  },

  /**
   * 16. 과거 피크 출고량 분석 및 과학적 안전재고(Safe Stock) 산출 엔진
   */
  async analyzeWinterPeakDemandAndSafeStock() {
    // 1. 전체 품목 마스터 및 품목·일자별 출고 합계(서버 집계, 멕시코시티 날짜 기준) 병렬 조회
    const [allStocks, dailyRes] = await Promise.all([
      fetchAllRows(() => supabase.from('view_effective_stocks').select('*'), { orderBy: 'item_id' }),
      supabase.rpc('rpc_outbound_daily_boxes')
    ])
    if (dailyRes.error) throw dailyRes.error
    const dailyRows = dailyRes.data || []

    // 2. 일자별 / 품목별 출고 수량 집계
    const itemDailyMap = new Map()
    const itemNovBoxes = new Map()
    const itemDecBoxes = new Map()
    const itemWinterTotal = new Map()
    let validTxCount = 0

    dailyRows.forEach(row => {
      const b = Number(row.boxes || 0)
      if (b <= 0) return

      const dateStr = String(row.day)
      const m = Number(dateStr.slice(5, 7))

      validTxCount += Number(row.tx_count || 0)
      const itemId = row.item_id
      if (!itemDailyMap.has(itemId)) itemDailyMap.set(itemId, new Map())
      const dMap = itemDailyMap.get(itemId)
      dMap.set(dateStr, (dMap.get(dateStr) || 0) + b)

      if (m === 11) {
        itemNovBoxes.set(itemId, (itemNovBoxes.get(itemId) || 0) + b)
      } else if (m === 12) {
        itemDecBoxes.set(itemId, (itemDecBoxes.get(itemId) || 0) + b)
      }
      itemWinterTotal.set(itemId, (itemWinterTotal.get(itemId) || 0) + b)
    })

    // 3. 품목별 피크 일출고량 및 권장 안전재고 산출
    let hotCount = 0
    const items = allStocks.map(st => {
      const dMap = itemDailyMap.get(st.item_id) || new Map()
      let peakBoxes = 0
      let peakDate = '-'
      for (const [dStr, qty] of dMap.entries()) {
        if (qty > peakBoxes) {
          peakBoxes = qty
          peakDate = dStr
        }
      }

      const nov = itemNovBoxes.get(st.item_id) || 0
      const dec = itemDecBoxes.get(st.item_id) || 0
      const totalWinter = itemWinterTotal.get(st.item_id) || (nov + dec)
      let currentSafe = Number(st.safe_stock_boxes || 0)
      const boxContent = Number(st.box_packaging_qty || 1)
      // 낱개(개) 입력 데이터에 대한 상자(Box) 자동 정규화 가드레일 (LIGA1204 제외)
      if (st.item_name !== 'LIGA1204' && boxContent > 1 && (currentSafe >= boxContent || currentSafe >= 50)) {
        currentSafe = Math.max(1, Math.ceil(currentSafe / boxContent))
      }
      const currentBox = Number(st.main_box_qty || 0)

      // 서브창고 리드타임 1일 + 버퍼 1.3배
      const recommendedSafe = peakBoxes > 0 ? Math.ceil(peakBoxes * 1.3) : currentSafe
      const isHot = peakBoxes >= 20 || totalWinter >= 50
      if (isHot) hotCount++

      return {
        item_id: st.item_id,
        name: st.item_name,
        color: st.color || 'SURTIDO',
        boxContent: boxContent,
        currentSafeStock: currentSafe,
        peakDailyBoxes: peakBoxes,
        peakDate: peakDate,
        novBoxes: nov,
        decBoxes: dec,
        totalWinterBoxes: totalWinter,
        recommendedSafeStock: recommendedSafe,
        safeStockDiff: Math.max(0, recommendedSafe - currentSafe),
        currentBox: currentBox,
        isHot: isHot,
        isHotInSubWh: false
      }
    })

    // 피크 출고량 내림차순 정렬
    items.sort((a, b) => b.peakDailyBoxes - a.peakDailyBoxes)

    return {
      success: true,
      totalAnalyzedItems: items.length,
      hotItemsCount: hotCount,
      winterTxCount: validTxCount,
      items: items
    }
  },

  /**
   * 17. 추천 안전재고 원장 일괄 반영
   */
  async applyRecommendedSafeStockToMaster(customRecommendations) {
    let recList = customRecommendations
    if (!recList || recList.length === 0) {
      const analysis = await this.analyzeWinterPeakDemandAndSafeStock()
      recList = analysis.items || []
    }

    const { data, error } = await supabase.rpc('rpc_apply_recommended_safe_stock', {
      p_recommendations: recList.map(r => ({
        item_id: r.item_id,
        recommended_safe_stock: r.recommendedSafeStock || r.safe_stock || 0
      }))
    })

    if (error) {
      console.error('[SupabaseAdapter] applyRecommendedSafeStockToMaster 실패:', error)
      throw new Error(error.message || '안전재고 갱신 실패')
    }

    return {
      success: true,
      updatedCount: data?.count || recList.length,
      backupSheetName: 'Supabase PostgreSQL (ACID)',
      message: data?.message || '안전재고가 원장에 일괄 반영되었습니다.'
    }
  },

  /**
   * 17-1. 안전재고 낱개(개) ➔ 상자(Box) 일괄 정규화 RPC 호출
   */
  async normalizeSafeStockUnits() {
    const { data, error } = await supabase.rpc('rpc_normalize_safe_stock_units')
    if (error) {
      console.error('[SupabaseAdapter] normalizeSafeStockUnits 실패:', error)
      throw new Error(error.message || '안전재고 단위 정규화 실패')
    }
    return data || { success: true, updated_count: 0 }
  },

  /**
   * 18. 색상 데이터 정규화 사전 분석 (analyzeColorNormalization)
   */
  async analyzeColorNormalization() {
    const PURE_COLORS = new Set([
      'SURTIDO', 'NEGRO', 'BLANCO', 'AZUL', 'MARINO', 'MEZCLILLA', 'ROJO', 'GRIS',
      'ROSA', 'AMARILLO', 'VERDE', 'BEIGE', 'CAFE', 'VINO', 'PALOROSA', 'PALO ROSA',
      'TURQUEZA', 'TURQUESA', 'MOSTAZA', 'UVA', 'CORAL', 'FIUSHA', 'LILA', 'NARANJA',
      'KAKI', 'CHEDRON', 'JASPE', 'OXFORD', 'REY', 'CIELO', 'PETROLEO', 'VERDE MILITAR',
      'COCO', 'VERDE BOTELLA', 'PISTACHE', 'SHEDRON', 'MILITAR', 'BALCK', 'NAVY',
      'BURGUNDY', 'CHARCOAL', 'OLIVE', 'PINK(ROSA PASTEL)', 'IPLUM', 'JADE',
      'AZUL(TURQUEZA)', 'PURPLISH RED', 'COCOA', 'MARINO(AZUL OSCURO)', 'PIEL(NUDE)',
      'PURPURA', 'ROJO GRAND', 'VERDE CLARO', 'ARMY GREEN', 'BLUE', 'ROJO CIRUELA',
      'AZULCELE', 'PETROLEO / JADE'
    ])

    const allItems = await fetchAllRows(() =>
      supabase.from('items').select('id, item_name, color, box_packaging_qty').eq('is_active', true)
    )

    const modifiedItems = []
    let modifiedCount = 0

    ;(allItems || []).forEach(item => {
      const rawColor = String(item.color || '').trim()
      const colorUpper = rawColor.toUpperCase()
      const name = item.item_name

      if (PURE_COLORS.has(colorUpper)) return

      let newName = name
      let newColor = 'SURTIDO'
      let reason = ''
      let isModified = false

      if (/^\d{2,3}\s*CM$/i.test(rawColor)) {
        const cm = colorUpper.replace(/\s+/g, '')
        if (!newName.toUpperCase().includes(cm)) newName = `${name}/${cm}`
        reason = 'CM_LENGTH'
        isModified = true
      } else if (name.includes('3678') || /^(?:BIKE|ARCO|MANCH|MALLA)/i.test(rawColor)) {
        newName = `${name} ${rawColor}`
        reason = 'PATTERN_CODE'
        isModified = true
      } else if (/^[A-Za-z]$/.test(rawColor)) {
        if (name === 'NSTP' && (colorUpper === 'M' || colorUpper === 'L')) {
          newName = `${name}-${colorUpper}`
        } else {
          newName = `${name}${colorUpper}`
        }
        reason = 'LETTER_VARIANT'
        isModified = true
      }

      if (isModified) {
        modifiedCount++
        modifiedItems.push({
          itemId: item.id,
          originalName: name,
          originalColor: rawColor,
          normalizedName: newName,
          normalizedColor: newColor,
          reason: reason,
          boxContent: Number(item.box_packaging_qty || 1)
        })
      }
    })

    return {
      success: true,
      originalRowCount: (allItems || []).length,
      modifiedRowCount: modifiedCount,
      finalRowCount: (allItems || []).length,
      reducedRowsCount: 0,
      modifiedItems: modifiedItems
    }
  },

  /**
   * 19. 색상 데이터 정규화 실행 (executeColorNormalization)
   */
  async executeColorNormalization() {
    const analysis = await this.analyzeColorNormalization()
    const payload = (analysis.modifiedItems || []).map(mod => ({
      item_id: mod.itemId,
      normalized_name: mod.normalizedName,
      normalized_color: mod.normalizedColor,
      box_content: mod.boxContent
    }))

    const { data, error } = await supabase.rpc('rpc_execute_color_normalization', {
      p_items: payload
    })
    if (error) throw error

    await preloadItemIdCache()

    return {
      success: true,
      totalExecuted: data?.updated ?? payload.length,
      skippedCount: data?.skipped ?? 0,
      analysis: analysis
    }
  },

  /**
   * 15. Gemini 비전 OCR 손글씨 주문서 분석
   */
  async analyzeHandwrittenOrder(imageBase64) {
    return postOcr('handwritten', imageBase64, '손글씨 분석')
  },

  /**
   * 16. Gemini 비전 OCR 화물운송장(Carta de Porte) 분석
   */
  async analyzeCartaDePorte(imageBase64) {
    return postOcr('cartadeporte', imageBase64, '송장 분석')
  },

  /**
   * 17. Gemini 비전 OCR 재고실사표 분석
   */
  async analyzeStockAuditSheet(imageBase64) {
    return postOcr('audit', imageBase64, '실사표 분석')
  },

  /**
   * 17-0. OCR 정답 세트: 스캔 사진과 AI 판독 결과를 저장하고 표본 id를 돌려준다 (ocr_samples)
   * 스캔 결과를 받은 뒤 화면이 백그라운드로 호출한다(사진 저장을 기다리느라 스캔이 늦어지지 않게).
   */
  async saveOcrSample(scanType, imageBase64, ocrResult, usedModel) {
    const b64 = String(imageBase64 || '').replace(/^data:[^,]*,/, '')
    const { data, error } = await supabase.rpc('rpc_ocr_sample_create', {
      p_scan_type: scanType,
      p_image_b64: b64,
      p_ocr_result: ocrResult || {},
      p_used_model: usedModel || null
    })
    if (error) throw error
    return data
  },

  /**
   * 17-1. OCR 정답 세트: 제출된 행을 스캔 표본별 확정 결과로 저장 (ocr_samples)
   */
  async confirmOcrSamples(samples) {
    if (!Array.isArray(samples) || samples.length === 0) return { success: true, count: 0 }
    const { data, error } = await supabase.rpc('rpc_ocr_sample_confirm', { p_samples: samples })
    if (error) throw error
    return data
  },

  /**
   * 18. 통합 관제 대시보드 지표 실시간 집계 (getDashboardMetrics)
   */
  async getDashboardMetrics() {
    // 기간은 모두 이 기기의 로컬 날짜 기준 created_at으로 자른다(오늘 KPI와 7일 추이가 같은 기준).
    const now = new Date()
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const weekStart = new Date(todayStart)
    weekStart.setDate(weekStart.getDate() - 6)

    const [activeWhRows, allStocks, hiddenRows, weekTxs, pendingOrders, holdRes] = await Promise.all([
      fetchAllRows(() => supabase.from('warehouses').select('code, sort_order').eq('is_hub', false).eq('is_active', true), { orderBy: 'sort_order' }),
      fetchAllRows(
        () => supabase.from('view_effective_stocks').select('item_id, item_name, color, main_box_qty, main_unit_qty, box_packaging_qty, safe_stock_boxes, pending_in_boxes'),
        { orderBy: 'item_id' }
      ),
      // view_effective_stocks는 숨김(비활성) 품목도 포함하므로 재고·결품 집계에서 뺀다(전표 집계에는 남긴다).
      fetchAllRows(() => supabase.from('items').select('id').eq('is_active', false)),
      // 최근 7일 전표 전부(예전에는 최근 1000건만 받아 바쁜 주에는 앞쪽 날짜가 잘렸다).
      fetchAllRows(() =>
        supabase.from('stock_transactions')
          .select('id, item_id, transaction_type, warehouse_code, source_warehouse, target_warehouse, box_qty, unit_qty, created_at, return_of_invoice')
          .in('transaction_type', ['INBOUND', 'OUTBOUND', 'MOVE'])
          .gte('created_at', weekStart.toISOString())
      ),
      fetchAllRows(() =>
        supabase.from('pending_orders')
          .select('id, item_id, from_warehouse, to_warehouse, box_qty, status')
          .eq('to_warehouse', 'MAIN')
          .in('status', ['PENDING', 'IN_TRANSIT'])
      ),
      supabase.rpc('rpc_outbound_hold_reservations')
    ])
    if (holdRes.error) throw new Error(holdRes.error.message || '출고 보류 예약을 불러오지 못했습니다.')

    const subWarehouses = activeWhRows.map(w => w.code)
    const hiddenIds = new Set(hiddenRows.map(r => r.id))
    const itemMap = new Map(allStocks.map(r => [r.item_id, r]))
    const packOf = itemId => Math.max(1, Number(itemMap.get(itemId)?.box_packaging_qty || 1))
    // 낱개도 상자로 환산해 센다(낱개 출고가 0상자로 사라지지 않게).
    const boxEq = tx => Math.abs(Number(tx.box_qty || 0)) + Math.abs(Number(tx.unit_qty || 0)) / packOf(tx.item_id)
    const round1 = n => Math.round(n * 10) / 10
    const isTestTx = tx => [tx.warehouse_code, tx.source_warehouse, tx.target_warehouse].some(w => String(w || '').toUpperCase() === 'SMOKETEST')

    const mainHeldUnits = new Map()
    ;(holdRes.data || []).forEach(h => {
      if (String(h.warehouse || '').toUpperCase().trim() !== 'MAIN') return
      mainHeldUnits.set(h.item_id, (mainHeldUnits.get(h.item_id) || 0) + Number(h.units || 0))
    })

    // 1. 본사(MAIN) 실재고 합계와 안전재고 미달 품목 (유효재고 = 실재고 + 이동중 − 메인 출고 보류, 매트릭스와 같은 기준)
    let totalMainBoxes = 0
    let totalMainUnits = 0
    const lowStockItems = []

    allStocks.forEach(item => {
      if (hiddenIds.has(item.item_id)) return
      const mb = Number(item.main_box_qty || 0)
      const mu = Number(item.main_unit_qty || 0)
      const safe = Number(item.safe_stock_boxes || 0)
      const pIn = Number(item.pending_in_boxes || 0)
      const pack = Math.max(1, Math.round(Number(item.box_packaging_qty || 1)))
      const held = Math.ceil((mainHeldUnits.get(item.item_id) || 0) / pack)
      const effective = mb + pIn - held

      totalMainBoxes += mb
      totalMainUnits += mb * pack + mu

      if (safe > 0 && effective <= safe) {
        lowStockItems.push({
          item_id: item.item_id,
          itemName: item.item_name,
          color: item.color || 'SURTIDO',
          mainStock: mb,
          inTransit: pIn,
          held,
          effectiveStock: effective,
          safeStock: safe,
          shortage: Math.max(0, safe - effective)
        })
      }
    })

    lowStockItems.sort((a, b) => b.shortage - a.shortage)

    // 2. 오늘/최근 7일 입고·출고·이동 (이동은 창고 간 재배치라 출고 실적에 넣지 않는다)
    const dailyMap = {}
    for (let i = 6; i >= 0; i--) {
      const d = new Date(todayStart)
      d.setDate(d.getDate() - i)
      const dStr = formatDate(d).replaceAll('/', '-')
      dailyMap[dStr] = { date: dStr, label: `${d.getMonth() + 1}/${d.getDate()}`, inBoxes: 0, outBoxes: 0, returnBoxes: 0, moveBoxes: 0 }
    }

    let todayInBoxes = 0
    let todayInFromSubBoxes = 0
    let todayOutBoxes = 0
    let todayReturnBoxes = 0
    let todayMoveBoxes = 0
    const itemOutMap = new Map()

    weekTxs.forEach(tx => {
      if (!tx.created_at || isTestTx(tx)) return
      const created = new Date(tx.created_at)
      const day = dailyMap[formatDate(created).replaceAll('/', '-')]
      if (!day) return
      const qty = boxEq(tx)
      const isToday = created >= todayStart

      if (tx.transaction_type === 'INBOUND' && tx.return_of_invoice) {
        // 반품 입고: 입고 실적이 아니라 출고에서 빼는 양(순출고 = 출고 − 반품)
        day.returnBoxes += qty
        if (isToday) todayReturnBoxes += qty
        const cur = itemOutMap.get(tx.item_id) || { boxes: 0, units: 0 }
        cur.boxes -= Math.abs(Number(tx.box_qty || 0))
        cur.units -= Math.abs(Number(tx.unit_qty || 0))
        itemOutMap.set(tx.item_id, cur)
      } else if (tx.transaction_type === 'INBOUND') {
        day.inBoxes += qty
        if (isToday) {
          todayInBoxes += qty
          if (tx.source_warehouse) todayInFromSubBoxes += qty
        }
      } else if (tx.transaction_type === 'OUTBOUND') {
        day.outBoxes += qty
        if (isToday) todayOutBoxes += qty
        const cur = itemOutMap.get(tx.item_id) || { boxes: 0, units: 0 }
        cur.boxes += Math.abs(Number(tx.box_qty || 0))
        cur.units += Math.abs(Number(tx.unit_qty || 0))
        itemOutMap.set(tx.item_id, cur)
      } else if (tx.transaction_type === 'MOVE') {
        day.moveBoxes += qty
        if (isToday) todayMoveBoxes += qty
      }
    })

    Object.values(dailyMap).forEach(d => {
      d.inBoxes = round1(d.inBoxes)
      d.outBoxes = round1(d.outBoxes)
      d.returnBoxes = round1(d.returnBoxes)
      d.moveBoxes = round1(d.moveBoxes)
    })

    // 3. 최근 7일 출고 Top 5 (상자 환산량 기준, 반품을 뺀 순출고)
    const topSellers = Array.from(itemOutMap.entries())
      .map(([itemId, v]) => {
        const it = itemMap.get(itemId)
        return {
          name: it?.item_name || 'UNKNOWN',
          color: it?.color || 'SURTIDO',
          boxes: v.boxes,
          units: v.units,
          boxEq: v.boxes + v.units / packOf(itemId)
        }
      })
      .filter(x => x.boxEq > 0)
      .sort((a, b) => b.boxEq - a.boxEq)
      .slice(0, 5)

    // 4. 서브창고 → MAIN 이동중(발주 진행) 수량
    const whInTransitMap = {}
    let totalInTransitBoxes = 0
    pendingOrders.forEach(po => {
      const wh = String(po.from_warehouse || 'UNKNOWN').toUpperCase().trim()
      const b = Number(po.box_qty || 0)
      whInTransitMap[wh] = (whInTransitMap[wh] || 0) + b
      totalInTransitBoxes += b
    })

    return {
      success: true,
      updatedAt: new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }),
      kpi: {
        totalMainBoxes,
        totalMainUnits,
        todayInBoxes: round1(todayInBoxes),
        todayInFromSubBoxes: round1(todayInFromSubBoxes),
        todayOutBoxes: round1(todayOutBoxes),
        todayReturnBoxes: round1(todayReturnBoxes),
        todayNetOutBoxes: round1(todayOutBoxes - todayReturnBoxes),
        todayMoveBoxes: round1(todayMoveBoxes),
        totalInTransitBoxes,
        pendingOrderCount: pendingOrders.length,
        lowStockCount: lowStockItems.length
      },
      lowStockItems: lowStockItems.slice(0, 10),
      subWarehouses,
      whInTransitMap,
      dailyTrend: Object.values(dailyMap),
      topSellers
    }
  },

  /**
   * 18-1. 기간 보고서 원장 (getPeriodReport)
   * from/to: 'YYYY-MM-DD' (이 기기의 로컬 날짜, 양끝 포함). 입고·출고·이동 전표를 행 단위로 돌려주고
   * 집계(일자·거래처·품목·창고·담당자별)는 화면에서 한다. 스모크테스트 창고 전표는 뺀다.
   */
  async getPeriodReport(from, to) {
    const parse = v => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''))
      return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
    }
    const start = parse(from)
    const endDay = parse(to)
    if (!start || !endDay) throw new Error('조회 기간(시작일·종료일)을 확인하세요.')
    if (endDay < start) throw new Error('종료일이 시작일보다 빠릅니다.')
    const end = new Date(endDay)
    end.setDate(end.getDate() + 1)
    if ((end - start) / 86400000 > 186) throw new Error('조회 기간은 최대 6개월(186일)까지입니다.')

    const [txs, items] = await Promise.all([
      fetchAllRows(() =>
        supabase.from('stock_transactions')
          .select('id, item_id, transaction_type, warehouse_code, source_warehouse, target_warehouse, partner_name, handler_name, invoice_no, box_qty, unit_qty, created_at, return_of_invoice')
          .in('transaction_type', ['INBOUND', 'OUTBOUND', 'MOVE'])
          .gte('created_at', start.toISOString())
          .lt('created_at', end.toISOString())
      ),
      fetchAllRows(() => supabase.from('items').select('id, item_name, color, box_packaging_qty'))
    ])

    const itemMap = new Map(items.map(i => [i.id, i]))
    const up = v => String(v || '').toUpperCase().trim()
    const rows = []
    txs.forEach(tx => {
      if ([tx.warehouse_code, tx.source_warehouse, tx.target_warehouse].some(w => up(w) === 'SMOKETEST')) return
      const it = itemMap.get(tx.item_id) || {}
      const pack = Math.max(1, Number(it.box_packaging_qty || 1))
      const box = Math.abs(Number(tx.box_qty || 0))
      const unit = Math.abs(Number(tx.unit_qty || 0))
      rows.push({
        date: formatDate(new Date(tx.created_at)).replaceAll('/', '-'),
        // 반품 입고는 DB에서는 INBOUND지만 보고서에서는 출고와 짝을 이루는 'RETURN'으로 따로 센다.
        type: tx.transaction_type === 'INBOUND' && tx.return_of_invoice ? 'RETURN' : tx.transaction_type,
        returnOf: tx.return_of_invoice || '',
        wh: up(tx.warehouse_code) || 'MAIN',
        src: up(tx.source_warehouse),
        dst: up(tx.target_warehouse),
        partner: String(tx.partner_name || '').trim(),
        handler: String(tx.handler_name || '').trim(),
        invoice: String(tx.invoice_no || ''),
        itemId: tx.item_id,
        name: it.item_name || '(삭제된 품목)',
        color: it.color || 'SURTIDO',
        pack,
        box,
        unit,
        boxEq: box + unit / pack
      })
    })
    return { success: true, from, to, rows }
  },

  /**
   * 18-2. 재고 분석용 현재 재고 스냅샷 (getStockSnapshot)
   * 활성 품목별: 메인 실재고·서브창고 합계(낱개 단위), 메인 안전재고(상자), 이동중(상자), 메인 출고 보류(낱개).
   * 스모크테스트 창고는 뺀다. 판매 속도는 기간 보고서의 출고 전표로 화면에서 계산한다.
   */
  async getStockSnapshot() {
    const [items, stocks, pendingOrders, holdRes] = await Promise.all([
      fetchAllRows(() => supabase.from('items').select('id, item_name, color, box_packaging_qty, created_at').eq('is_active', true)),
      fetchAllRows(() => supabase.from('inventory_stocks').select('id, item_id, warehouse_code, box_qty, unit_qty, safe_stock_boxes')),
      fetchAllRows(() =>
        supabase.from('pending_orders').select('id, item_id, box_qty').eq('to_warehouse', 'MAIN').in('status', ['PENDING', 'IN_TRANSIT'])
      ),
      supabase.rpc('rpc_outbound_hold_reservations')
    ])
    if (holdRes.error) throw new Error(holdRes.error.message || '출고 보류 예약을 불러오지 못했습니다.')

    const byItem = new Map(items.map(i => [i.id, {
      itemId: i.id,
      name: i.item_name,
      color: i.color || 'SURTIDO',
      pack: Math.max(1, Number(i.box_packaging_qty || 1)),
      createdAt: i.created_at || null,
      mainUnits: 0,
      subUnits: 0,
      safeBoxes: 0,
      inTransitBoxes: 0,
      heldUnits: 0,
      // 창고별 장부상 실재고(상자·낱개 그대로) — 기간 보고서 품목별 탭의 품명 옆 (상자+낱개) 표시용
      whStocks: {}
    }]))

    stocks.forEach(st => {
      const it = byItem.get(st.item_id)
      if (!it) return
      const wh = String(st.warehouse_code || '').toUpperCase().trim()
      if (wh === 'SMOKETEST') return
      const ws = it.whStocks[wh] || (it.whStocks[wh] = { box: 0, unit: 0 })
      ws.box += Number(st.box_qty || 0)
      ws.unit += Number(st.unit_qty || 0)
      const units = Number(st.box_qty || 0) * it.pack + Number(st.unit_qty || 0)
      if (wh === 'MAIN') {
        it.mainUnits += units
        it.safeBoxes = Number(st.safe_stock_boxes || 0)
      } else {
        it.subUnits += units
      }
    })
    pendingOrders.forEach(po => {
      const it = byItem.get(po.item_id)
      if (it) it.inTransitBoxes += Number(po.box_qty || 0)
    })
    ;(holdRes.data || []).forEach(h => {
      const it = byItem.get(h.item_id)
      if (it && String(h.warehouse || '').toUpperCase().trim() === 'MAIN') it.heldUnits += Number(h.units || 0)
    })

    return { success: true, items: Array.from(byItem.values()) }
  },

  /**
   * 18-3. 창고별 현재 재고 목록 (getWarehouseStockReport — 출고·재고조정 화면용 getWarehouseStockList와 다른 메서드)
   * includeInactive: 숨김(비활성) 품목도 포함할지. 0 재고 포함 여부는 화면에서 거른다(모든 품목 × 활성 창고를 돌려준다).
   * 스모크테스트 창고·품목은 뺀다. 수량은 장부상 실재고(상자·낱개 그대로)다. 제조사는 items.brand_id → brands.name.
   */
  async getWarehouseStockReport(includeInactive) {
    const [whRows, items, stocks, brands, pendingOrders, holdRes] = await Promise.all([
      fetchAllRows(() => supabase.from('warehouses').select('code, name, is_hub, sort_order').eq('is_active', true), { orderBy: 'sort_order' }),
      fetchAllRows(() => {
        let q = supabase.from('items').select('id, item_name, color, box_packaging_qty, is_active, brand_id')
        if (!includeInactive) q = q.eq('is_active', true)
        return q
      }),
      fetchAllRows(() => supabase.from('inventory_stocks').select('id, item_id, warehouse_code, box_qty, unit_qty')),
      fetchAllRows(() => supabase.from('brands').select('id, name, is_active')),
      // 수량 수정 시 예약분(보류·발주)을 미리 보여 주려고 함께 읽는다(서버가 최종 검사).
      fetchAllRows(() =>
        supabase.from('pending_orders')
          .select('id, item_id, from_warehouse, box_qty, unit_qty')
          .eq('to_warehouse', 'MAIN')
          .in('status', ['PENDING', 'IN_TRANSIT'])
      ),
      supabase.rpc('rpc_outbound_hold_reservations')
    ])
    if (holdRes.error) throw new Error(holdRes.error.message || '출고 보류 예약을 불러오지 못했습니다.')
    const brandName = new Map(brands.map(b => [b.id, b.name]))

    const warehouses = whRows
      .filter(w => String(w.code || '').toUpperCase() !== 'SMOKETEST')
      .sort((a, b) => (b.is_hub ? 1 : 0) - (a.is_hub ? 1 : 0) || (a.sort_order || 0) - (b.sort_order || 0))
      .map(w => ({ code: w.code, name: w.name || w.code, isHub: !!w.is_hub }))
    const whSet = new Set(warehouses.map(w => w.code))

    const byItem = new Map()
    items.forEach(i => {
      if (i.item_name === '__SMOKETEST_ITEM__') return
      byItem.set(i.id, {
        itemId: i.id,
        name: i.item_name,
        color: i.color || 'SURTIDO',
        pack: Math.max(1, Number(i.box_packaging_qty || 1)),
        isActive: i.is_active !== false,
        brandId: i.brand_id || '',
        manufacturer: (i.brand_id && brandName.get(i.brand_id)) || '',
        stocks: {},
        // 창고별 예약 낱개: { held: 출고 보류, committed: 서브창고 → MAIN 입고 예정 발주 }
        reserved: {}
      })
    })
    stocks.forEach(st => {
      const it = byItem.get(st.item_id)
      if (!it || !whSet.has(st.warehouse_code)) return
      it.stocks[st.warehouse_code] = { box: Number(st.box_qty || 0), unit: Number(st.unit_qty || 0) }
    })
    const reserve = (itemId, wh) => {
      const it = byItem.get(itemId)
      const code = String(wh || '').toUpperCase().trim()
      if (!it || !whSet.has(code)) return null
      if (!it.reserved[code]) it.reserved[code] = { held: 0, committed: 0 }
      return { it, r: it.reserved[code] }
    }
    ;(holdRes.data || []).forEach(h => {
      const x = reserve(h.item_id, h.warehouse)
      if (x) x.r.held += Number(h.units || 0)
    })
    pendingOrders.forEach(po => {
      const x = reserve(po.item_id, po.from_warehouse)
      if (x) x.r.committed += Number(po.box_qty || 0) * x.it.pack + Number(po.unit_qty || 0)
    })

    const list = Array.from(byItem.values())
      .sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.color).localeCompare(String(b.color)))
    const brandList = brands
      .filter(b => b.name && b.is_active !== false)
      .map(b => ({ id: b.id, name: b.name }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    return { success: true, warehouses, items: list, brands: brandList }
  },

  /**
   * 18-4. 창고별 재고 화면의 수량 직접 수정 — 재고조정(치환) 전표로 남긴다.
   * expected: 화면에 보였던 수량(그 사이 바뀌었으면 서버가 거절), target: 새 실재고.
   * 출고 보류·입고 예정 발주보다 적게는 서버가 거절한다.
   */
  async adjustWarehouseStock(payload) {
    const p = payload || {}
    const int = v => Math.max(0, Math.trunc(Number(v || 0)))
    const req = {
      p_item_id: p.itemId,
      p_warehouse: String(p.warehouse || 'MAIN').toUpperCase().trim(),
      p_expected_box: Math.trunc(Number(p.expected?.box || 0)),
      p_expected_unit: Math.trunc(Number(p.expected?.unit || 0)),
      p_target_box: int(p.target?.box),
      p_target_unit: int(p.target?.unit),
      p_reason: String(p.reason || '').trim() || null
    }
    if (!req.p_item_id) throw new Error('품목이 지정되지 않았습니다.')
    const fingerprint = JSON.stringify(req)
    const idemKey = takeIdempotencyKey('adjust_warehouse_stock', fingerprint)
    try {
      const { data, error } = await supabase.rpc('rpc_adjust_stock_checked', { ...req, p_idempotency_key: idemKey })
      if (error) throw new Error(error.message || '재고를 수정하지 못했습니다.')
      clearIdempotencyKey('adjust_warehouse_stock')
      return data
    } catch (err) {
      if (!shouldKeepIdempotencyKey(err)) clearIdempotencyKey('adjust_warehouse_stock')
      throw err
    }
  },

  /**
   * 19. 시스템 종합 설정 불러오기 및 저장
   */
  async getSystemSettings() {
    const defaultSettings = {
      truckTargetBoxes: 100,
      winterPeakMultiplier: 1.3,
      alertOnIndividualOut: true,
      receiptCompany: 'LADY POLO S.A. DE C.V.',
      receiptAddress: 'ALARCÓN #42, COL. CENTRO, CDMX',
      receiptNotice: '30일 이내 영수증 지참 시 교환 가능 (환불 불가)',
      receiptRowsPerPage: 15,
      activeSubWarehouses: ['PANTACO', 'IKEA', 'LERMA', 'PINO', 'YARE', 'ALMINTER', 'TLANE', 'STAR']
    }

    try {
      const { data, error } = await supabase.rpc('rpc_get_system_settings')
      if (error) throw error
      return { ...defaultSettings, ...(data?.settings || {}) }
    } catch (e) {
      try {
        const localSaved = localStorage.getItem('wms_system_settings')
        if (localSaved) return { ...defaultSettings, ...JSON.parse(localSaved) }
      } catch {}
      return defaultSettings
    }
  },

  async saveSystemSettings(settings) {
    if (!settings || typeof settings !== 'object') throw new Error('유효하지 않은 설정값입니다.')
    const { data, error } = await supabase.rpc('rpc_save_system_settings', {
      p_settings: settings
    })
    if (error) throw error
    try {
      localStorage.setItem('wms_system_settings', JSON.stringify(data?.settings || settings))
    } catch {}
    return data || { success: true, message: '설정이 저장되었습니다.' }
  },

  async listInvoices(type, date) {
    const txTypes = this._normalizeTxTypes(type)
    const rawDate = String(date || '').trim()
    const slash = rawDate.replace(/-/g, '/')
    const dash = rawDate.replace(/\//g, '-')
    let query = supabase
      .from('stock_transactions')
      .select('invoice_no, transaction_type, partner_name, handler_name, created_at, box_qty, unit_qty')
      .in('transaction_type', txTypes)
      .order('created_at', { ascending: false })
      .limit(800)

    if (slash) {
      query = query.or(`invoice_no.like.${slash}%,invoice_no.like.${dash}%`)
    }

    const { data, error } = await query
    if (error) throw error

    const grouped = new Map()
    ;(data || []).forEach(row => {
      const key = row.invoice_no || ''
      if (!key) return
      if (!grouped.has(key)) {
        grouped.set(key, {
          invoice_no: key,
          transaction_type: row.transaction_type,
          partner_name: row.partner_name || '',
          handler_name: row.handler_name || '',
          created_at: row.created_at,
          lines: 0,
          boxes: 0
        })
      }
      const g = grouped.get(key)
      g.lines += 1
      g.boxes += Math.abs(Number(row.box_qty || 0))
    })
    return Array.from(grouped.values())
  },

  /**
   * 20. AI 품명 매핑 & 마이그레이션 제안 (matchAliasesWithAI)
   */
  async matchAliasesWithAI(rawItems) {
    if (!Array.isArray(rawItems) || rawItems.length === 0) return []

    const catalog = await fetchAllRows(() =>
      supabase.from('items').select('id, item_name, color, box_packaging_qty').eq('is_active', true)
    )
    const results = []

    for (const raw of rawItems) {
      const rawName = String(raw.name || raw.itemName || raw || '').trim()
      const rawColor = String(raw.color || '').trim().toUpperCase()

      const cleanRaw = rawName.toUpperCase().replace(/[\s\-_]/g, '')
      const directMatch = catalog.find(it => it.item_name.toUpperCase().replace(/[\s\-_]/g, '') === cleanRaw)

      if (directMatch) {
        results.push({
          rawInput: rawName,
          rawColor: rawColor || 'SURTIDO',
          matchedId: directMatch.id,
          matchedName: directMatch.item_name,
          matchedColor: directMatch.color,
          confidence: 100,
          reason: '기존 마스터와 100% 일치'
        })
        continue
      }

      let bestItem = null
      let bestScore = 0

      catalog.forEach(cat => {
        const catClean = cat.item_name.toUpperCase().replace(/[\s\-_]/g, '')
        let score = 0
        if (catClean.includes(cleanRaw) || cleanRaw.includes(catClean)) {
          score = 80
        }
        let matchLen = 0
        for (let i = 0; i < Math.min(catClean.length, cleanRaw.length); i++) {
          if (catClean[i] === cleanRaw[i]) matchLen++
          else break
        }
        const prefixRatio = matchLen / Math.max(catClean.length, cleanRaw.length)
        if (prefixRatio > 0.6) {
          score = Math.max(score, Math.round(prefixRatio * 95))
        }

        if (score > bestScore) {
          bestScore = score
          bestItem = cat
        }
      })

      if (bestItem && bestScore >= 60) {
        results.push({
          rawInput: rawName,
          rawColor: rawColor || 'SURTIDO',
          matchedId: bestItem.id,
          matchedName: bestItem.item_name,
          matchedColor: bestItem.color,
          confidence: bestScore,
          reason: `유사 패턴 감지 (${bestScore}% 일치)`
        })
      } else {
        results.push({
          rawInput: rawName,
          rawColor: rawColor || 'SURTIDO',
          matchedId: null,
          matchedName: '(신규 모델 필요)',
          matchedColor: rawColor || 'SURTIDO',
          confidence: 20,
          reason: '기존 카탈로그에 유사 모델 없음'
        })
      }
    }

    return results
  },

  /**
   * 21. 상품 종합 수불원장 및 거래처/물동량 분석 (getProductLedger)
   */
  async getProductLedger(identifier, options = {}) {
    if (!identifier) throw new Error('조회할 상품명 또는 ID가 지정되지 않았습니다.')

    const rawId = String(identifier).trim()
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId)

    // 1. 상품 마스터 및 유효재고 조회
    let itemQuery = supabase.from('items').select('*')
    if (isUuid) {
      itemQuery = itemQuery.eq('id', rawId)
    } else {
      itemQuery = itemQuery.ilike('item_name', `%${rawId}%`)
    }
    // 이름으로 찾을 때는 같은 품명의 다른 색상·비슷한 품명(P-160 → P-1600)이 함께 걸린다. 순서 없이 첫 행을
    // 고르면 고른 색상과 다른 품목(예: 항상 NEGRO)이 열리므로, 화면은 가능하면 품목 id로 조회하고, 이름일 때는
    // 품명이 정확히 같은 품목을 먼저 고른다(같은 품명이 여러 색상이면 활성 품목·색상 이름 순으로 고정).
    const { data: matchedItems, error: itemErr } = await itemQuery
      .order('is_active', { ascending: false })
      .order('item_name', { ascending: true })
      .order('color', { ascending: true })
      .limit(isUuid ? 1 : 200)
    if (itemErr) throw itemErr
    if (!matchedItems || matchedItems.length === 0) {
      return { success: false, message: `상품을 찾을 수 없습니다: ${rawId}` }
    }

    const wanted = rawId.toUpperCase()
    const item = matchedItems.find(it => String(it.item_name || '').trim().toUpperCase() === wanted) || matchedItems[0]

    // 2. 본사 재고 및 외부창고 재고 병렬 조회 + 전표 총 건수
    const [effStockRes, whStockRes, countRes] = await Promise.all([
      supabase.from('view_effective_stocks').select('*').eq('item_id', item.id).maybeSingle(),
      supabase.from('inventory_stocks').select('warehouse_code, box_qty, unit_qty').eq('item_id', item.id),
      supabase.from('stock_transactions').select('id', { count: 'exact', head: true }).eq('item_id', item.id)
    ])

    if (effStockRes.error) throw effStockRes.error
    if (whStockRes.error) throw whStockRes.error
    if (countRes.error) throw countRes.error

    const eff = effStockRes.data || {}
    const whStocks = whStockRes.data || []

    // 전표는 최신부터 페이지로 읽는다. 잔고를 현재 재고에서 거꾸로 계산하므로 고른 기간까지의 최신 전표는
    // 모두 필요하다: 시작일이 있으면 그 날 이전 전표가 나올 때까지, 없으면 기본 2,000건까지 읽는다.
    // options.loadAll이면 첫 전표까지 끝까지 읽는다. 덜 읽었으면 coverage.truncated로 화면에 알린다.
    const LEDGER_DEFAULT_ROWS = 2000
    const LEDGER_PAGE = 1000
    const ledgerStart = options.startDate ? new Date(options.startDate + 'T00:00:00') : null
    const allTxs = []
    const seenTx = new Set()
    let reachedEnd = false
    for (let from = 0; ; from += LEDGER_PAGE) {
      const { data, error } = await supabase.from('stock_transactions')
        .select('*')
        .eq('item_id', item.id)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, from + LEDGER_PAGE - 1)
      if (error) throw error
      const page = data || []
      page.forEach(tx => {
        if (seenTx.has(tx.id)) return // 읽는 사이 새 전표가 들어와 페이지가 밀린 경우
        seenTx.add(tx.id)
        allTxs.push(tx)
      })
      if (page.length < LEDGER_PAGE) {
        reachedEnd = true
        break
      }
      if (options.loadAll) continue
      const oldest = new Date(page[page.length - 1].created_at)
      if (ledgerStart ? oldest < ledgerStart : allTxs.length >= LEDGER_DEFAULT_ROWS) break
    }
    const totalTxCount = countRes.count == null ? allTxs.length : Math.max(countRes.count, allTxs.length)
    const coverage = {
      loaded: allTxs.length,
      total: totalTxCount,
      truncated: !reachedEnd && totalTxCount > allTxs.length,
      remaining: reachedEnd ? 0 : Math.max(0, totalTxCount - allTxs.length),
      oldestLoaded: allTxs.length ? allTxs[allTxs.length - 1].created_at : null,
      // 시작일을 골랐고 그보다 오래된 전표까지 읽었으면 고른 기간은 빠짐없이 들어 있다.
      periodComplete: reachedEnd || (!!ledgerStart && allTxs.length > 0 && new Date(allTxs[allTxs.length - 1].created_at) < ledgerStart),
      loadAll: !!options.loadAll
    }

    const currentMainBoxes = Number(eff.main_box_qty || 0)
    const currentMainUnits = Number(eff.main_unit_qty || 0)
    const safeStockBoxes = Number(eff.safe_stock_boxes || 0)
    const pendingInBoxes = Number(eff.pending_in_boxes || 0)
    const pendingOutBoxes = Number(eff.pending_out_boxes || 0)
    const effectiveBoxes = Number(eff.effective_box_qty || currentMainBoxes)

    // 외부창고 총재고 집계
    let totalSubWhBoxes = 0
    const subWhMap = {}
    whStocks.forEach(ws => {
      if (ws.warehouse_code !== 'MAIN') {
        const b = Number(ws.box_qty || 0)
        totalSubWhBoxes += b
        subWhMap[ws.warehouse_code] = b
      }
    })

    // 3. 트랜잭션 수불 잔고(Running Balance) 역산 계산 — MAIN 창고 기준, 개수 단위로 계산
    //    서브창고에서 일어난 출고·조정·이동은 MAIN 잔고를 바꾸지 않으며, 서브창고→MAIN 이동은 입고로 본다.
    const pack = Math.max(1, Math.round(Number(item.box_packaging_qty || 1)))
    const whOf = v => String(v || '').trim().toUpperCase()
    const mainDeltaUnits = tx => {
      const type = (tx.transaction_type || '').toUpperCase()
      const units = Number(tx.box_qty || 0) * pack + Number(tx.unit_qty || 0)
      const wh = whOf(tx.warehouse_code) || 'MAIN'
      const src = whOf(tx.source_warehouse) || wh
      const dst = whOf(tx.target_warehouse)
      if (type === 'INBOUND' || type === '재고추가') return (dst || wh) === 'MAIN' ? units : 0
      if (type === 'OUTBOUND') return src === 'MAIN' ? -units : 0
      if (type === 'MOVE') {
        if (src === 'MAIN' && dst !== 'MAIN') return -units
        if (dst === 'MAIN' && src !== 'MAIN') return units
        return 0
      }
      if (type === 'ADJUST') return wh === 'MAIN' ? units : 0
      return 0
    }

    let runningTotal = currentMainBoxes * pack + currentMainUnits

    const enrichedTxs = allTxs.map(tx => {
      const balanceAfterBoxes = Math.floor(runningTotal / pack)
      const balanceAfterUnits = runningTotal - balanceAfterBoxes * pack

      // 다음(더 과거) 트랜잭션 이전 잔고로 롤백
      const delta = mainDeltaUnits(tx)
      runningTotal -= delta

      return {
        ...tx,
        main_delta_units: delta,
        balance_after_boxes: balanceAfterBoxes,
        balance_after_units: balanceAfterUnits
      }
    })

    // 4. 사용자 필터 적용 (startDate, endDate, transactionType, partnerName)
    // 날짜 필터는 사용자가 보는 현지 날짜 기준 (UTC 'Z'로 자르면 멕시코 시간과 6시간 어긋난다)
    const startDate = options.startDate ? new Date(options.startDate + 'T00:00:00') : null
    const endDate = options.endDate ? new Date(options.endDate + 'T23:59:59.999') : null
    const filterType = options.transactionType && options.transactionType !== 'ALL' ? options.transactionType.toUpperCase() : null
    const filterPartner = options.partnerName ? options.partnerName.trim().toUpperCase() : null

    const filteredLedger = enrichedTxs.filter(tx => {
      const txDate = new Date(tx.created_at)
      if (startDate && txDate < startDate) return false
      if (endDate && txDate > endDate) return false
      if (filterType) {
        // 반품 입고는 INBOUND + return_of_invoice. '입고만'에서는 빼고 '반품만'(RETURN)에서 보여 준다.
        const t = (tx.transaction_type || '').toUpperCase() === 'INBOUND' && tx.return_of_invoice
          ? 'RETURN' : (tx.transaction_type || '').toUpperCase()
        if (t !== filterType) return false
      }
      if (filterPartner) {
        const pName = String(tx.partner_name || tx.warehouse_code || '').toUpperCase()
        if (!pName.includes(filterPartner)) return false
      }
      return true
    })

    // 5. 요약 집계 (기간 내)
    let totalInBoxes = 0
    let totalInUnits = 0
    let totalOutBoxes = 0
    let totalOutUnits = 0
    let totalMoveBoxes = 0
    let totalMoveUnits = 0
    let totalAdjBoxes = 0
    let totalAdjUnits = 0
    let totalReturnBoxes = 0
    let totalReturnUnits = 0

    filteredLedger.forEach(tx => {
      const b = Number(tx.box_qty || 0)
      const u = Number(tx.unit_qty || 0)
      const type = (tx.transaction_type || '').toUpperCase()
      if (type === 'INBOUND' && tx.return_of_invoice) {
        totalReturnBoxes += b
        totalReturnUnits += u
      } else if (type === 'INBOUND') {
        totalInBoxes += b
        totalInUnits += u
      } else if (type === 'OUTBOUND') {
        totalOutBoxes += b
        totalOutUnits += u
      } else if (type === 'MOVE') {
        totalMoveBoxes += b
        totalMoveUnits += u
      } else if (type === 'ADJUST') {
        totalAdjBoxes += b
        totalAdjUnits += u
      }
    })

    // 6. 거래처 / 8대 서브창고별 물동량 분석 (Flow by Partner)
    const partnerMap = new Map()
    filteredLedger.forEach(tx => {
      const type = (tx.transaction_type || '').toUpperCase()
      if (type === 'OUTBOUND' || type === 'MOVE') {
        const partner = String(tx.partner_name || tx.warehouse_code || '기타/미지정').trim()
        const b = Number(tx.box_qty || 0)
        const u = Number(tx.unit_qty || 0)
        if (!partnerMap.has(partner)) {
          partnerMap.set(partner, { partner, totalBoxes: 0, totalUnits: 0, txCount: 0, lastDate: tx.created_at, type })
        }
        const pData = partnerMap.get(partner)
        pData.totalBoxes += b
        pData.totalUnits += u
        pData.txCount++
        if (new Date(tx.created_at) > new Date(pData.lastDate)) {
          pData.lastDate = tx.created_at
        }
      }
    })

    const totalOutboundBoxes = totalOutBoxes + totalMoveBoxes
    const partnerFlow = Array.from(partnerMap.values())
      .sort((a, b) => b.totalBoxes - a.totalBoxes)
      .map(p => ({
        ...p,
        percent: totalOutboundBoxes > 0 ? Math.round((p.totalBoxes / totalOutboundBoxes) * 100) : 0
      }))

    // 7. 일자별 물동량 추이 (Daily Trend)
    const dailyMap = {}
    filteredLedger.forEach(tx => {
      const dStr = String(tx.created_at).slice(0, 10)
      if (!dailyMap[dStr]) {
        dailyMap[dStr] = { date: dStr, inBoxes: 0, outBoxes: 0, returnBoxes: 0, moveBoxes: 0, adjBoxes: 0 }
      }
      const b = Number(tx.box_qty || 0)
      const type = (tx.transaction_type || '').toUpperCase()
      if (type === 'INBOUND' && tx.return_of_invoice) dailyMap[dStr].returnBoxes += b
      else if (type === 'INBOUND') dailyMap[dStr].inBoxes += b
      else if (type === 'OUTBOUND') dailyMap[dStr].outBoxes += b
      else if (type === 'MOVE') dailyMap[dStr].moveBoxes += b
      else if (type === 'ADJUST') dailyMap[dStr].adjBoxes += b
    })

    const dailyTrend = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date))

    // 8. 일평균 소진 속도(Velocity) & 런웨이(Runway)
    const now = new Date()
    const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000)
    let recent14OutBoxes = 0
    allTxs.forEach(tx => {
      const type = (tx.transaction_type || '').toUpperCase()
      if (new Date(tx.created_at) < fourteenDaysAgo) return
      if (type === 'OUTBOUND' || type === 'MOVE') recent14OutBoxes += Number(tx.box_qty || 0)
      else if (type === 'INBOUND' && tx.return_of_invoice) recent14OutBoxes -= Number(tx.box_qty || 0)
    })
    const avgDailyOut = Math.round((Math.max(0, recent14OutBoxes) / 14) * 10) / 10
    const runwayDays = avgDailyOut > 0 ? Math.round(effectiveBoxes / avgDailyOut) : null

    return {
      success: true,
      item: {
        id: item.id,
        itemName: item.item_name,
        color: item.color || 'SURTIDO',
        boxPackagingQty: Number(item.box_packaging_qty || 1),
        itemCode: item.item_code || '',
        barcode: item.barcode || ''
      },
      coverage,
      stockSnapshot: {
        mainBoxQty: currentMainBoxes,
        mainUnitQty: currentMainUnits,
        totalSubWhBoxes: totalSubWhBoxes,
        subWhMap: subWhMap,
        safeStockBoxes: safeStockBoxes,
        pendingInBoxes: pendingInBoxes,
        pendingOutBoxes: pendingOutBoxes,
        effectiveBoxes: effectiveBoxes
      },
      summary: {
        totalInBoxes,
        totalInUnits,
        totalOutBoxes,
        totalOutUnits,
        totalMoveBoxes,
        totalMoveUnits,
        totalAdjBoxes,
        totalAdjUnits,
        totalReturnBoxes,
        totalReturnUnits,
        totalTxs: filteredLedger.length,
        avgDailyOut,
        runwayDays
      },
      partnerFlow,
      dailyTrend,
      ledger: filteredLedger
    }
  },

    /**
     * 35. AI 자연어 재고조회 & 피벗 분석 봇 호출 (Chat BI)
     */
    async askAiInventoryBot(question) {
      const token = readWmsSessionToken()
      if (!token) {
        throw new Error('로그인이 필요합니다. 로그인 후 이용해 주세요.')
      }
      const res = await fetch('/api/ai-query', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-wms-session': token
        },
        body: JSON.stringify({ question })
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: '서버 오류' }))
        const e = new Error(err.error || `AI 질의 실패 (${res.status})`)
        if (res.status === 401) notifySessionExpired(e)
        throw e
      }
      return await res.json()
    }
  }

export async function askAiInventoryBot(question) {
  return await serverMethods.askAiInventoryBot(question)
}


const SESSION_ERROR_RE = /세션이 만료|로그인이 필요/

function isSessionError(err) {
  return SESSION_ERROR_RE.test(String(err?.message || err || ''))
}

/** 서버가 세션 만료를 알리면 화면이 로그인 창으로 돌아갈 수 있도록 이벤트를 보낸다. */
function notifySessionExpired(err) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('wms-session-expired', { detail: { message: String(err?.message || err || '') } }))
}

// 로그인 창 자체에 필요해 세션 없이 호출하는 메서드. 나머지는 DB가 세션 없는 조회를 거부한다.
const PUBLIC_METHODS = new Set(['getAdminList', 'login', 'sessionInfo', 'logout'])

let storedSessionCheck = null
let loginWaiters = []

if (typeof window !== 'undefined') {
  // index.html의 로그인 성공 시점. 대기 중이던 호출을 새 세션으로 이어서 실행한다.
  window.addEventListener('wms-login', () => {
    storedSessionCheck = Promise.resolve(true)
    const waiters = loginWaiters
    loginWaiters = []
    waiters.forEach(resolve => resolve())
  })
}

/** 저장된 세션 토큰이 아직 유효한지 페이지당 한 번 확인한다(네트워크 오류는 통과시켜 본 호출이 판단하게 한다). */
async function checkStoredSession() {
  try {
    const { error } = await supabase.rpc('rpc_session_info')
    return !(error && isSessionError(error))
  } catch {
    return true
  }
}

/**
 * 로그인 전·세션 만료 후의 조회 호출은 오류로 끝내지 않고 로그인할 때까지 기다린다.
 * (페이지 로드 시 여러 조회가 한꺼번에 실패해 오류 안내가 쏟아지는 것을 막는다.)
 * 로그인 창이 없는 페이지(searchmodify 등)는 메인 화면으로 보낸다.
 */
async function awaitSession(fnName) {
  if (PUBLIC_METHODS.has(fnName) || typeof window === 'undefined') return
  for (;;) {
    if (readWmsSessionToken()) {
      if (!storedSessionCheck) storedSessionCheck = checkStoredSession()
      if (await storedSessionCheck) return
      notifySessionExpired(new Error('세션이 만료되었습니다. 다시 로그인하세요.'))
    } else if (!document.getElementById('wmsAuthModal')) {
      notifySessionExpired(new Error('로그인이 필요합니다.'))
    }
    await new Promise(resolve => loginWaiters.push(resolve))
  }
}

/**
 * google.script.run 클라이언트 브릿지 생성자
 */
export function createGoogleScriptRunBridge() {
  function createRunner(successCb, failureCb) {
    const runner = {
      withSuccessHandler(cb) {
        return createRunner(cb, failureCb)
      },
      withFailureHandler(cb) {
        return createRunner(successCb, cb)
      }
    }

    for (const [fnName, fn] of Object.entries(serverMethods)) {
      runner[fnName] = async function (...args) {
        const usesCallbacks = typeof successCb === 'function' || typeof failureCb === 'function'
        let result
        try {
          await awaitSession(fnName)
          result = await fn.apply(serverMethods, args)
        } catch (err) {
          // 일시적인 연결 끊김은 경고로만 남기고, 그 외 오류는 빨간 줄로 남긴다.
          const log = shouldKeepIdempotencyKey(err) ? console.warn : console.error
          log(`[SupabaseAdapter] ${fnName} 오류:`, err)
          if (typeof failureCb === 'function') {
            try { failureCb(err) } catch (cbErr) { console.error(`[SupabaseAdapter] ${fnName} 실패 핸들러 오류:`, cbErr) }
          }
          if (isSessionError(err)) notifySessionExpired(err)
          // google.script.run 방식(콜백) 호출자는 반환 Promise를 기다리지 않으므로 다시 던지지 않는다.
          if (usesCallbacks) return undefined
          throw err
        }
        // 성공 핸들러의 UI 오류가 실패 핸들러로 번지지 않도록 분리한다.
        if (typeof successCb === 'function') {
          try { successCb(result) } catch (cbErr) { console.error(`[SupabaseAdapter] ${fnName} 성공 핸들러 오류:`, cbErr) }
        }
        // 재고 동기화(stockSync.js)가 쓰기 성공을 감지해 다른 화면·탭을 갱신한다.
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('wms-bridge-success', { detail: { fnName, args, result } }))
        }
        return result
      }
    }

    return runner
  }

  return createRunner(null, null)
}

/**
 * window.google 전역 객체 주입
 */
export function installSupabaseBridge() {
  if (typeof window === 'undefined') return

  window.google = window.google || {}
  window.google.script = window.google.script || {}
  window.google.script.run = createGoogleScriptRunBridge()

  console.log('🚀 [SupabaseAdapter] window.google.script.run 브릿지 설치 완료!')
}
