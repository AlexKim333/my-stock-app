# CLAUDE.md

이 저장소에서 작업하는 Claude Code(또는 다른 AI 에이전트)가 매번 따라야 하는 검증 절차입니다.
사람이 다시 요청하지 않아도 아래 규칙을 스스로 적용하세요.

## 기능 추가/수정 시 필수 검증

### 1. 코드를 변경했다면 — 항상, 커밋 전에

`index.html`, `searchmodify.html`, `product-ledger.html`, `src/**/*.js` 중 하나라도 수정했다면
커밋하기 전에 반드시 실행하고 통과를 확인하세요:

```bash
npm run verify
```

오프라인 정적 분석이라 빠르고, 아래 4가지를 검사합니다:
- 구문 오류 (Syntax Error)
- `callServer(...)` / `google.script.run.x()` 브릿지 호출과 `supabaseAdapter.js`의 서버 메서드 매핑 누락
- HTML `onclick` 등 인라인 이벤트가 참조하는데 실제로는 정의되지 않은 유령 함수
- 같은 스코프(같은 HTML 페이지, 또는 같은 모듈 파일) 안에서 최상위 함수가 이름이 겹치게 두 번 선언되는 경우 (나중 선언이 이전 것을 조용히 덮어쓰는 회귀 — 실제로 이런 버그가 있었음)

새 JS 파일을 추가했다면 `scripts/verify_integrity.mjs`의 `jsFiles` 목록에도 등록하세요. 등록하지 않으면
그 파일의 `window.x = x` 노출이 인식되지 않아 관련 `onclick` 참조가 전부 "유령 함수"로 오탐됩니다.

`api/ai-query.js`(AI 조회·주문서 초안)를 수정했다면 추가로 실행하세요. 네트워크·DB 없이 도는 오프라인 회귀
테스트로, 재고 판정(색상·낱개 환산·조회 실패 시 확인 불가)과 창고명 SQL 삽입 방어를 검사합니다:

```bash
npm run test:ai
```

`api/ocr.js`(손글씨 주문서·송장·재고조사표 OCR의 프롬프트·스키마·모델)를 수정했다면 수정 **전에**
기준선을 저장하고, 수정 후 다시 돌려 케이스별 점수를 비교하세요. 실제 Gemini를 호출하므로(장당 소액 과금,
`.env.local`의 `GEMINI_API_KEY` 필요) `npm run verify`처럼 매번 자동으로 돌리지는 않습니다:

```bash
npm run test:ocr -- --update-baseline
```

- 정답 세트는 `tests/ocr/cases/`(커밋되는 합성 샘플)와 `tests/ocr/private/`(실제 고객 사진, 커밋 안 됨)에 있습니다.
  케이스 추가 방법은 `tests/ocr/README.md`를 보세요.
- 결과가 매번 조금씩 다를 수 있으니, 점수가 떨어지면 `--runs=3`으로 재현되는지 먼저 확인하세요.
- 실제 사진 정답 세트는 앱에서 자동 수집되어(`ocr_samples` 테이블) `npm run ocr:pull`로 `tests/ocr/private`에
  내려받습니다. 이 테이블에는 고객 이름이 담긴 사진이 있으므로 anon 읽기 정책·RPC를 추가하지 마세요(CLI로만 읽음).
- 모델 대체(fallback)·시간 예산·오류 응답 로직은 네트워크 없이 도는 `npm run test:ocr:fallback`으로 검사합니다
  (`npm test`에 포함). `api/ocr.js`를 고쳤다면 이것도 통과시키세요.

### 2. 입고 / 출고 / 이동 / 재고조정 로직(RPC, 재고 계산)을 건드렸다면 — 추가로

이 프로젝트는 로컬/스테이징 Supabase가 없고 프로덕션 DB 하나만 존재합니다. 아래 스크립트로
실제 프로덕션을 상대로 핵심 흐름(입고 → 이동 → 이동복귀 → 출고 → 재고부족 가드 → 재고조정)을
실제 RPC 호출로 검증하세요:

```bash
npm run smoke
```

- 전용 테스트 창고(`SMOKETEST`, UI에는 비노출)와 전용 테스트 품목(`__SMOKETEST_ITEM__`)만 사용하며,
  실제 상품/창고에는 절대 쓰지 않습니다.
- 매 실행이 재고를 정확히 0으로 되돌리는 왕복 구조라 반복 실행해도 상태가 누적되지 않습니다.
- 실행 전 잔여 재고가 0이 아니면(이전 실행이 비정상 종료된 경우) 스스로 즉시 중단합니다 —
  이 경우 말없이 넘어가지 말고 원인을 먼저 확인하세요.
- `.env.local`의 `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`가 필요합니다. 로그인에는 환경변수
  `SMOKE_TEST_PASSWORD`(ADMIN PIN)가 필요합니다(없으면 기본값 `admin`으로 시도해 실패함). PIN은
  채팅에 적거나 파일에 저장하지 말고, 사용자가 본인 터미널에서 직접 넘겨 실행하게 하세요.
- `npm run verify`와 달리 네트워크로 실제 프로덕션에 쓰기 작업을 하므로, 매번 자동으로 돌리는
  게 아니라 입출고/이동/조정 로직을 건드렸을 때만 수동으로 실행합니다.
- 서브창고발 출고(`SMOKETEST`에서 `OUTBOUND`, 재고부족 가드 포함)도 검증합니다(TEST 5-1~5-4).
- 반품 입고(`rpc_process_return`: 원 출고 전표 유지, 초과 반품 거절, 반품된 원 전표 축소 거절)도 검증합니다(TEST 4-R1~4-R5).
  반품은 `transaction_type='INBOUND'` + `stock_transactions.return_of_invoice`(원 출고 전표번호)로 저장되므로,
  입고 합계를 내는 화면을 새로 만들면 `return_of_invoice`가 있는 행을 반품으로 따로 세세요.
- 센트로 구역 줄별 출고창고(`warehouses.zone='CENTRO'`인 MAIN·서브창고가 한 출고 전표에 섞임: 혼합 출고, 다른 구역 거절,
  혼합 보류, 혼합 전표 수정, 줄별 반품 창고)도 검증합니다(TEST 5-Z1~5-Z7). `SMOKETEST`도 이 검증을 위해 CENTRO 구역에 속합니다.
- 신규 서브창고 품목별 이전 등록(`warehouses.needs_item_registration`, `rpc_register_warehouse_item`: 등록 전 그 창고에서 빼면
  거절, 등록 대상 아닌 창고 거절)도 검증합니다(TEST 0-R1~0-R3). 그 창고를 치환(replace)하는 재고조정(재고조정 화면·퀵재고·
  모바일 실사·창고별 재고 수정)도 `rpc_adjust_stock_apply`에서 이전 등록으로 기록됩니다(추가 모드·이동 입고는 제외).
  신규 서브창고로의 이동은 지점 거래처(이름 = 창고 코드)를 출고처로 골라 하며, 확인창에서 "원래 없었음"을 체크하면
  이동 후 `rpc_register_moved_items`로 등록합니다(TEST 2-R: 이미 등록 건너뜀, 대상 아닌 창고 거절). `SMOKETEST`도 이 대상이며, 정리 스크립트가 테스트 품목의
  등록 기록을 지워 다음 실행이 '등록 전 거절'부터 다시 검증합니다. 입수가 다른 별도 품목 생성은 스모크에서 하지 않습니다
  (테스트 품목이 두 개가 되면 스모크가 품목을 하나로 찾지 못함).
- 창고별 재고 화면의 수량 수정(`rpc_adjust_stock_checked`: 출고 보류·입고 예정 발주 아래로 조정 거절, 화면 이후
  바뀐 재고 거절)도 검증합니다(TEST 5-H2a~5-H2c). 재고조정 화면·퀵재고·모바일 실사의 치환(`rpc_adjust_stock` →
  `rpc_adjust_stock_apply`)도 출고 보류·입고 예정 발주 아래로 줄이기와, 행의 `counted_at`(센 시각) 이후 바뀐 재고 치환을
  거절합니다(TEST 5-H2d~5-H2f, 오류 메시지는 `[실사 이후 재고 변동]`으로 시작 — 화면이 이 표시로 다시 확인을 묻습니다).
- 서브창고 입고확정(`p_pending_from_warehouse`)의 열린 발주 초과분과, 전표 수정(`rpc_update_transaction_records_apply`)으로
  재고가 줄어드는 창고도 출고 보류·입고 예정 발주 아래로 내려가면 거절합니다(TEST 5-H2g~5-H2h).
- 입고 보류(주문서)는 서버(`inbound_holds`)에 저장되고, 외부(서브)창고 발주(`pending_orders.inbound_hold_id`)는 그 주문서에
  묶입니다. 같은 창고·같은 날 주문서도 서로 독립이라, 재보류·제출·삭제는 그 주문서의 발주만 바꿉니다(제출 시 입고 안 한 수량은
  그 주문서 발주에서 취소). 주문서 없이 지점에서 입고하면 어떤 발주도 건드리지 않고, 다른 주문서의 예약분은 쓸 수 없습니다.
  주문서 A·B 독립 발주, 재보류·옛 version 거절, 불러와 부분 입고(잔량 취소), 주문서 없는 입고, 삭제를 검증합니다(TEST 5-I1~5-I4).
  제출 때 미입고분을 "다시 주문"하면(`rpc_process_transaction`의 `p_carryover`) 남은 발주를 취소하지 않고 새 주문서로
  옮깁니다(예약 유지). 이월 후 예약 유지·두 번째 이월·출고에 이월 인자 거절을 검증합니다(TEST 5-I5). DB 단위로는
  `npm run smoke:inbound-db`(롤백 SQL, PIN 불필요)가 이월 시나리오(10~13)를 검사합니다.
- 전표 수정은 기존 전표 취소 단계가 아니라 (품목, 창고)별 최종 순증감으로 재고 부족을 판정합니다. 이미 출고된 입고
  전표도 최종 재고가 0 이상이면 수정되고, 음수가 되면 거절되는지 검증합니다(TEST 5-E1).
- 재고는 0으로 돌아오지만 전표(`stock_transactions`)는 테스트 품목 이름으로 남습니다. `npm run smoke`는
  **통과하면 이어서 자동으로 정리**(`scripts/cleanup_smoke.mjs --soft`)합니다. 스모크가 실패하면 정리를
  건너뜁니다(원인 추적 자료를 남기려고). 정리 자체는 Supabase CLI가 로그인/링크된 환경이 필요한데, 연결이
  안 되면 경고만 내고 스모크 결과(종료코드)는 바꾸지 않습니다 — 그때는 `npm run smoke:clean`으로 직접
  정리하세요(`-- --dry-run`으로 대상만 확인). 정리 없이 스모크만 돌리려면 `npm run smoke:run`입니다.
- 정리는 테스트 품목의 `스모크테스트…` 메모 전표만 지우고, 테스트 품목에 잔여 재고가 있으면 아무것도 지우지
  않고 중단합니다(이 경우 종료코드 1).

### 3. UI를 변경했다면

가능하면 dev 서버(`preview_start` / `npm run dev`)를 열어 실제로 클릭해서 확인하세요.
타입체크나 `npm run verify` 통과가 "기능이 실제로 동작한다"를 보증하지는 않습니다.

## 하지 말아야 할 것

- 위 검증을 건너뛰고 커밋하지 마세요.
- `npm run smoke`가 실행 전 잔여 재고를 이유로 스스로 중단했다면, 강제로 재실행하거나 데이터를
  임의로 덮어쓰지 말고 먼저 원인을 확인하세요.
- Supabase 마이그레이션은 `supabase db push` 전에 반드시 `npx supabase migration list`로
  로컬/원격 목록이 정확히 일치하는지 확인하세요. 과거 옛 마이그레이션이 재실행되어 함수/정책이
  퇴행한 사고가 있었습니다 (로컬/스테이징 DB가 없어 이 프로젝트의 Supabase는 항상 프로덕션입니다).
- 테스트 중 임시로 만든 거래처/창고/작업자/품목은 정리하세요. `partners`/`warehouses`/`app_members`/
  `items` 등은 anon 키로 하드 삭제가 막혀 있으므로(RLS가 SELECT만 허용), 비활성화(`is_active=false`)로
  충분하거나, 완전히 지워야 한다면 `npx supabase db query --linked`로 직접 처리하세요.
