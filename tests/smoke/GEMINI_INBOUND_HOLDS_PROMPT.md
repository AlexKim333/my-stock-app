# 제미나이 전달용 — 입고 보류(주문서)별 발주 변경 스모크 테스트

아래 `---` 사이 전체를 복사해 제미나이(Gemini CLI 등, 이 저장소 폴더에서 터미널을 쓸 수 있는 에이전트)에게 붙여 넣으세요.
PIN은 제미나이에게 알려 주지 말고, 3단계에서 본인 터미널에 직접 입력하세요.

---

너는 `C:\dev\my-stock-app` 저장소(재고관리 WMS, Supabase 프로덕션 DB 하나만 있음)의 스모크 테스트를 수행한다.
코드나 DB를 고치지 말고, 아래 순서대로 **실행·관찰·보고만** 한다.

## 이번 변경 요약 (커밋 6ea430a, DB 마이그레이션 20261219120000 적용됨)

- 입고 보류(= 주문서)가 서버 테이블 `inbound_holds`에 저장되고, 외부(서브)창고 발주 `pending_orders`는
  `inbound_hold_id`로 **자기 주문서에 묶인다**. 같은 창고·같은 날 주문서 A, B는 서로 독립이다.
- 주문서를 다시 보류하면 그 주문서 발주만 장바구니 수량에 맞춰진다(줄면 취소, 늘면 서브창고 가용재고 확인 후 추가).
- 주문서를 불러와 입고 제출하면 그 주문서 발주만 완료되고, 입고하지 않은 수량은 그 주문서 발주에서 취소된다.
- 주문서를 삭제하면 그 주문서 발주만 취소된다.
- 주문서 없이 지점(서브창고)에서 입고하면 어떤 발주도 바뀌지 않고, 다른 주문서가 예약한 재고는 쓸 수 없다.
- 예전 함수 `rpc_submit_warehouse_order_drafts`, `rpc_adjust_pending_inbound_orders`, `rpc_cancel_pending_inbound_orders`는
  옛 화면이 쓰지 못하도록 '[화면 새로고침 필요]' 오류를 낸다.

## 반드시 지킬 것

1. 테스트는 전용 창고 `SMOKETEST`와 전용 품목 `__SMOKETEST_ITEM__`만 쓴다. 실제 상품·창고·거래처에 쓰기 작업 금지.
2. PIN(`SMOKE_TEST_PASSWORD`)을 묻거나, 채팅·파일·명령줄에 적지 않는다. 사용자가 환경변수로 넣은 뒤 실행한다.
3. `npm run smoke`가 "잔여 재고가 0이 아니라" 스스로 중단하면 다시 실행하거나 데이터를 고치지 말고 그 출력 그대로 보고한다.
4. `supabase db push`, `git push`, `git commit`, 마이그레이션 생성·수정, SQL로 데이터 직접 수정은 하지 않는다.
5. 실패하면 재시도로 덮지 말고 첫 실패 출력을 그대로 보고한다(스모크가 실패하면 정리 단계는 원인 추적용으로 자동 생략된다).

## 1단계 — 준비 확인 (읽기 전용)

```powershell
git log --oneline -3
git status --short
npx supabase migration list
```

- `git log`에 `6ea430a feat(in): server inbound holds ...`가 있어야 한다. 없으면 여기서 멈추고 보고한다.
- `migration list`에서 local과 remote가 모두 일치하고 `20261219120000`의 remote가 채워져 있어야 한다.

## 2단계 — 오프라인 검사 + DB 롤백 검증 (PIN 불필요)

```powershell
npm run verify
npm run smoke:inbound-db
```

- `npm run verify`: 마지막 줄에 `100% 통과`가 나와야 한다.
- `npm run smoke:inbound-db`: 프로덕션 DB에서 트랜잭션으로 9개 시나리오를 돌리고 **전부 롤백**한다(저장 안 됨).
  통과 조건: `✅ 시나리오 통과:` 아래 1~9가 모두 `ok`, 그리고 `✅ 실행 전후 DB 상태 동일 (롤백 확인)`.
  `실행 전후 DB 상태가 다릅니다`가 나오면 즉시 멈추고 보고한다.

| 번호 | 확인 내용 |
|---|---|
| 1 | 주문서 A를 줄여도 B 발주는 그대로 |
| 2 | 가용재고를 넘는 발주 증가는 거절 |
| 3 | 주문서 B로 입고하면 B 발주만 완료 |
| 4 | 주문서 없는 입고는 A 발주를 바꾸지 않음 |
| 5 | 주문서 없는 입고는 A 예약분을 쓸 수 없음(거절) |
| 6 | 부분 입고 후 남은 발주 취소 |
| 7 | 주문서 작성 제출 시 발주가 그 주문서에 연결됨 |
| 8 | 옛 version으로 처리 시도 거절(이중 처리 방지) |
| 9 | 입고 처리·전표 수정 함수가 새 방식으로 바뀌어 있음 |

## 3단계 — 실제 RPC 스모크 테스트 (사용자가 PIN 입력)

사용자에게 아래 명령을 **사용자 본인 터미널에서** 실행해 달라고 요청하고, 출력 전체를 받아 분석한다
(PIN 입력창이 뜨면 사용자가 직접 입력한다). 네가 직접 실행할 수 있는 환경이라도 PIN은 사용자가 입력해야 한다.

```powershell
$env:SMOKE_TEST_PASSWORD = Read-Host -AsSecureString "PIN" | ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }; npm run smoke
```

통과 조건:
- 마지막에 `🎉 [WMS 스모크 테스트] N개 단계 전부 통과!`가 나오고, 이어지는 정리 단계가 오류 없이 끝난다.
- 특히 이번 변경 전용 단계가 모두 ✅ 여야 한다:
  - `TEST 5-I1`: 주문서 A 2상자 · B 3상자 각자 발주, 가용재고 초과 새 주문서 거절, 옛 version 재보류 거절, 재보류로 A만 1상자
  - `TEST 5-I2`: B를 불러와 2상자만 입고 → B만 완료·잔량 취소, A는 그대로
  - `TEST 5-I3`: 주문서 없이 지점 입고 → A 예약분 침범(4상자)은 거절, 3상자는 허용, A 발주 그대로
  - `TEST 5-I4`: A 삭제 → A 발주만 취소, 전표 정리 후 재고 0
- 기존 단계(TEST 0-R*, 2-R, 4-R*, 5-*, 5-H2a~h, 5-Z*, 5-E1, 6~8)도 그대로 통과해야 한다(회귀 없음).

정리 단계가 "Supabase CLI 연결 안 됨" 경고만 내면 스모크 결과는 유효하다. 그때는 `npm run smoke:clean`을 실행해 정리한다.

## 4단계 — 사후 확인 (읽기 전용)

```powershell
npx supabase db query --linked -o csv "select (select count(*) from inbound_holds h where not exists (select 1 from jsonb_array_elements(h.records) r where r->>'itemName' is distinct from '__SMOKETEST_ITEM__') and jsonb_array_length(h.records) > 0) as smoke_holds, (select count(*) from pending_orders po join items i on i.id = po.item_id where i.item_name = '__SMOKETEST_ITEM__') as smoke_orders, (select string_agg(s.warehouse_code || ':' || s.box_qty || '/' || s.unit_qty, ',') from inventory_stocks s join items i on i.id = s.item_id where i.item_name = '__SMOKETEST_ITEM__') as smoke_stock"
```

기대값: `smoke_holds = 0`, `smoke_orders = 0`, `smoke_stock`의 모든 값이 `0/0`.

## (선택) 5단계 — 화면 수동 점검 체크리스트

브라우저로 앱을 직접 조작할 수 있을 때만 한다. **실제 상품으로 제출·보류 저장은 하지 말고**, 확인창 문구까지만 보고
[취소]를 누른다. 조작할 수 없으면 이 체크리스트를 사용자에게 그대로 전달한다.

1. 입고입력 → [🔍 보류] 목록이 열리고, 서버에서 불러오는 중 안내 후 목록이 보인다(다른 기기에서 만든 보류도 보임).
2. 외부발주 주문서 행에 `<창고> 발주 N품목` 배지가 보인다.
3. 주문서를 불러와 수량을 바꾸고 [보류] → "[창고] 주문서의 발주가 다음과 같이 조정됩니다 … (다른 주문서의 발주는 바뀌지 않습니다)" 확인창.
4. 주문서를 불러와 일부만 남기고 [제출] → "입고하지 않는 수량은 이 주문서 발주에서 취소됩니다" 확인창.
5. 주문서를 불러온 뒤 입고처를 일반 거래처로 바꾸고 [제출] → "불러온 주문서는 [창고] 발주인데 입고처가…" 경고로 제출 차단.
6. 보류 없이 입고처를 서브창고 지점(예: PANTACO)으로 두고 [제출] → 그 창고에 주문서가 있으면 "주문서 보류가 N건 있습니다" 확인창.
7. 보류 목록에서 주문서 [삭제] → 그 주문서 발주 목록과 "다른 주문서의 발주는 바뀌지 않습니다" 확인창.

## 보고 형식

다음 표로 보고하고, 실패가 있으면 그 단계의 출력 원문(앞뒤 20줄)을 붙인다. 추측으로 원인을 단정하지 말고 관찰한 사실만 적는다.

| 단계 | 결과(통과/실패/건너뜀) | 비고 |
|---|---|---|
| 1 준비 확인 | | |
| 2 verify | | |
| 2 smoke:inbound-db (1~9, 롤백 확인) | | |
| 3 npm run smoke (5-I1~5-I4 포함) | | |
| 4 사후 확인 | | |
| 5 화면 점검 | | |

---
