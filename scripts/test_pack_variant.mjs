// scripts/test_pack_variant.mjs
// 입수만 다른 같은 품명 구분(src/lib/packVariant.js) 오프라인 회귀 테스트. npm test에 포함.
import { resolvePackVariant } from '../src/lib/packVariant.js'

let fail = 0
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) console.log(`✅ ${label}`)
  else { fail += 1; console.log(`❌ ${label}\n   기대: ${e}\n   실제: ${a}`) }
}

const catalog = [
  { name: 'QDPM666', color: 'SURTIDO', boxContent: 288 },
  { name: 'QDPM666', color: 'SURTIDO', boxContent: 144 },
  { name: 'QDPM666', color: 'NEGRO', boxContent: 60 },
  { name: 'RAHEE008', color: 'SURTIDO', boxContent: 120 },
  { name: 'GKSC-001', color: 'SURTIDO', boxContent: 100 },
  { name: 'GKSC001', color: 'SURTIDO', boxContent: 100 }
]
const run = (name, color, pack) => {
  const r = resolvePackVariant(catalog, name, color, pack)
  return [r.item ? `${r.item.name}/${r.item.color}/${r.item.boxContent}` : null, r.ambiguous]
}

check('4 x 144 → 144개 품목', run('QDPM666', 'SURTIDO', 144), ['QDPM666/SURTIDO/144', false])
check('2 x 288 → 288개 품목', run('QDPM666', 'SURTIDO', 288), ['QDPM666/SURTIDO/288', false])
check('입수가 문자열이어도 매칭', run('qdpm 666', 'surtido', '144'), ['QDPM666/SURTIDO/144', false])
check('입수를 안 적으면 확인 필요', run('QDPM666', 'SURTIDO', 0), [null, true])
check('등록된 어느 입수와도 다르면 확인 필요', run('QDPM666', 'SURTIDO', 100), [null, true])
check('다른 색상의 입수는 섞지 않음', run('QDPM666', 'NEGRO', 144), [null, false])
check('입수가 하나뿐이면 재포장 수량이어도 확인 불필요', run('RAHEE008', 'SURTIDO', 60), [null, false])
check('입수가 같은 다른 표기 품명은 적힌 품명 유지', run('GKSC001', 'SURTIDO', 100), ['GKSC001/SURTIDO/100', false])
check('미등록 품목', run('NOEXISTE', 'SURTIDO', 144), [null, false])

if (fail) {
  console.log(`\n🚨 ${fail}건 실패`)
  process.exit(1)
}
console.log('\n🎉 입수별 품목 구분 테스트 통과')
