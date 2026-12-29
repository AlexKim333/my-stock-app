// src/lib/packVariant.js
// 품명·색상은 같고 박스당수량(입수)만 다른 품목 구분 (예: QDPM666 144개 / 288개).
// 주문서의 'A x B'에서 B가 적힌 입수다. 순수 함수만 둔다(scripts/test_pack_variant.mjs로 검사).

const cleanName = v => String(v || '').replace(/[\s_-]/g, '').toUpperCase()
const cleanColor = v => String(v || 'SURTIDO').trim().toUpperCase()

/**
 * catalog: [{ name, color, boxContent }]
 * writtenPack: 주문서에 적힌 입수(없으면 0)
 * 반환 item: 적힌 입수와 일치하는 품목(없으면 null)
 *      ambiguous: 입수가 여러 종류인데 적힌 입수로 하나를 정할 수 없음(사람이 확인해야 함)
 *      packs: 등록된 입수 목록
 */
export function resolvePackVariant(catalog, name, color, writtenPack = 0) {
  const n = cleanName(name)
  const c = cleanColor(color)
  const variants = n ? (catalog || []).filter(it => cleanName(it.name) === n && cleanColor(it.color) === c) : []
  const packs = [...new Set(variants.map(it => Number(it.boxContent) || 0))].sort((a, b) => a - b)
  const pack = Number(writtenPack) || 0
  if (pack > 0 && packs.includes(pack)) {
    // 이름 표기만 다른 같은 입수 품목이 있을 때 먼저 고른 품목을 바꾸지 않도록, 적힌 품명 그대로인 것을 우선한다.
    const same = variants.filter(it => Number(it.boxContent) === pack)
    const item = same.find(it => String(it.name).trim() === String(name).trim()) || same[0]
    return { item, ambiguous: false, packs }
  }
  return { item: null, ambiguous: packs.length > 1, packs }
}
