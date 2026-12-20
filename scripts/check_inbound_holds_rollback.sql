-- 입고 보류(주문서)별 발주 검증 — 프로덕션 DB에서 트랜잭션 안에서만 실행하고 마지막에 항상 롤백한다(아무것도 저장되지 않음).
-- SMOKETEST 창고와 __SMOKETEST_ITEM__ 품목만 사용한다. 실행: npm run smoke:inbound-db
-- 성공하면 오류 메시지 'ALL_TESTS_PASSED_ROLLBACK: ...'로 끝난다(의도된 예외로 전체를 되돌림).
BEGIN;

-- ===== 시나리오 검증 (마지막에 항상 예외를 던져 전체 롤백) =====
DO $t$
DECLARE
  v_item UUID;
  v_pack INT;
  v_a UUID;
  v_b UUID;
  v_c UUID;
  v_log TEXT := '';
  v_open_a BIGINT;
  v_open_b BIGINT;
  v_main_before BIGINT;
  v_sub BIGINT;
  v_ok BOOLEAN;
  v_n INT;
  v_json JSONB;
  v_def TEXT;
  v_d UUID;
  v_new UUID;
BEGIN
  SELECT id INTO v_item FROM public.items WHERE item_name = '__SMOKETEST_ITEM__' LIMIT 1;
  IF v_item IS NULL THEN RAISE EXCEPTION 'TEST_FAIL: smoke item missing'; END IF;
  v_pack := public.fn_item_pack_qty(v_item);
  PERFORM public.fn_ensure_stock_row(v_item, 'SMOKETEST');
  PERFORM public.fn_ensure_stock_row(v_item, 'MAIN');
  SELECT public.fn_stock_units(box_qty, unit_qty, v_pack) INTO v_sub FROM public.inventory_stocks WHERE item_id = v_item AND warehouse_code = 'SMOKETEST';
  IF v_sub <> 0 THEN RAISE EXCEPTION 'TEST_FAIL: SMOKETEST not empty (%)', v_sub; END IF;
  SELECT public.fn_stock_units(box_qty, unit_qty, v_pack) INTO v_main_before FROM public.inventory_stocks WHERE item_id = v_item AND warehouse_code = 'MAIN';
  INSERT INTO public.warehouse_item_registrations (item_id, warehouse_code) VALUES (v_item, 'SMOKETEST') ON CONFLICT DO NOTHING;
  PERFORM public.fn_apply_stock_units(v_item, 'SMOKETEST', 10 * v_pack, FALSE, 'test');

  -- 독립 주문서 A(3) / B(4)
  INSERT INTO public.inbound_holds (source_warehouse, partner_name, records) VALUES ('SMOKETEST', 'SMOKETEST', '[{"x":1}]') RETURNING id INTO v_a;
  INSERT INTO public.inbound_holds (source_warehouse, partner_name, records) VALUES ('SMOKETEST', 'SMOKETEST', '[{"x":1}]') RETURNING id INTO v_b;
  PERFORM public.fn_reconcile_inbound_hold_orders(v_a, 'SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 3, 'unit_qty', 0)), 'T');
  PERFORM public.fn_reconcile_inbound_hold_orders(v_b, 'SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 4, 'unit_qty', 0)), 'T');

  -- A를 2로 줄이면 B는 그대로
  PERFORM public.fn_reconcile_inbound_hold_orders(v_a, 'SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 2, 'unit_qty', 0)), 'T');
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_a AND status = 'PENDING';
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_b FROM public.pending_orders WHERE inbound_hold_id = v_b AND status = 'PENDING';
  IF v_open_a <> 2 OR v_open_b <> 4 THEN RAISE EXCEPTION 'TEST_FAIL 1: A=% B=%', v_open_a, v_open_b; END IF;
  v_log := v_log || '1 reduce A keeps B ok; ';

  -- B를 9로 늘리면 가용(10-2-4=4) 초과 → 거절, B 그대로
  v_ok := FALSE;
  BEGIN
    PERFORM public.fn_reconcile_inbound_hold_orders(v_b, 'SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 9, 'unit_qty', 0)), 'T');
  EXCEPTION WHEN OTHERS THEN
    v_ok := SQLERRM LIKE '%가용재고 부족%';
  END;
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_b FROM public.pending_orders WHERE inbound_hold_id = v_b AND status = 'PENDING';
  IF NOT v_ok OR v_open_b <> 4 THEN RAISE EXCEPTION 'TEST_FAIL 2: rejected=% B=%', v_ok, v_open_b; END IF;
  v_log := v_log || '2 over-order rejected ok; ';

  -- B 입고(4): B만 완료, A 2 그대로
  PERFORM set_config('wms.inbound_hold_ids', v_b::TEXT, true);
  PERFORM public.rpc_process_transaction_apply('INBOUND', 'MAIN', 'SMOKETEST', 'T', 'ZZTEST-1', 'test', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 4, 'unit_qty', 0)), NULL, 'SMOKETEST');
  PERFORM set_config('wms.inbound_hold_ids', '', true);
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_a AND status = 'PENDING';
  SELECT count(*) INTO v_n FROM public.pending_orders WHERE inbound_hold_id = v_b AND status = 'COMPLETED';
  IF v_open_a <> 2 OR v_n <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 3: A=% Bcompleted=%', v_open_a, v_n; END IF;
  v_log := v_log || '3 receipt B only completes B ok; ';

  -- 보류 없이 2상자 입고(실재고 6, A 2 예약 → 가용 4): 허용, A 발주는 그대로
  PERFORM public.rpc_process_transaction_apply('INBOUND', 'MAIN', 'SMOKETEST', 'T', 'ZZTEST-2', 'test', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 2, 'unit_qty', 0)), NULL, 'SMOKETEST');
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_a AND status = 'PENDING';
  IF v_open_a <> 2 THEN RAISE EXCEPTION 'TEST_FAIL 4: A=%', v_open_a; END IF;
  v_log := v_log || '4 no-hold receipt leaves A ok; ';

  -- 보류 없이 3상자 입고(실재고 4, A 2 예약 → 가용 2): 거절
  v_ok := FALSE;
  BEGIN
    PERFORM public.rpc_process_transaction_apply('INBOUND', 'MAIN', 'SMOKETEST', 'T', 'ZZTEST-3', 'test', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 3, 'unit_qty', 0)), NULL, 'SMOKETEST');
  EXCEPTION WHEN OTHERS THEN
    v_ok := SQLERRM LIKE '%발주 초과분%';
  END;
  IF NOT v_ok THEN RAISE EXCEPTION 'TEST_FAIL 5: not rejected'; END IF;
  v_log := v_log || '5 no-hold receipt cannot take A reservation ok; ';

  -- A 1상자만 입고 후 남은 발주 취소
  PERFORM set_config('wms.inbound_hold_ids', v_a::TEXT, true);
  PERFORM public.rpc_process_transaction_apply('INBOUND', 'MAIN', 'SMOKETEST', 'T', 'ZZTEST-4', 'test', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 1, 'unit_qty', 0)), NULL, 'SMOKETEST');
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_a AND status = 'PENDING';
  IF v_open_a <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 6a: A=%', v_open_a; END IF;
  v_n := public.fn_cancel_inbound_hold_orders(ARRAY[v_a]);
  PERFORM set_config('wms.inbound_hold_ids', '', true);
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_a AND status = 'PENDING';
  IF v_open_a <> 0 OR v_n <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 6b: A=% cancelled=%', v_open_a, v_n; END IF;
  v_log := v_log || '6 partial receipt + leftover cancel ok; ';

  -- 주문서 작성 연결: 기존 등록 함수 + created_at = NOW() 묶기
  INSERT INTO public.inbound_holds (source_warehouse, partner_name, records) VALUES ('SMOKETEST', 'SMOKETEST', '[{"x":1}]') RETURNING id INTO v_c;
  PERFORM public.rpc_submit_warehouse_order_drafts_apply(jsonb_build_object('SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 1))), 'T');
  UPDATE public.pending_orders po SET inbound_hold_id = v_c
  WHERE po.inbound_hold_id IS NULL AND po.created_at = NOW() AND po.to_warehouse = 'MAIN' AND po.status = 'PENDING' AND po.from_warehouse = 'SMOKETEST';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 7: linked=%', v_n; END IF;
  v_json := public.fn_inbound_hold_json(v_c);
  IF (v_json->'orders'->0->>'units')::BIGINT <> v_pack THEN RAISE EXCEPTION 'TEST_FAIL 7b: %', v_json; END IF;
  v_log := v_log || '7 drafts linked + json ok; ';

  -- 버전 잠금
  v_ok := FALSE;
  BEGIN
    PERFORM public.fn_lock_inbound_holds(jsonb_build_array(jsonb_build_object('id', v_c, 'version', 99)));
  EXCEPTION WHEN OTHERS THEN
    v_ok := SQLERRM LIKE '%두 번 처리되지 않도록%';
  END;
  IF NOT v_ok THEN RAISE EXCEPTION 'TEST_FAIL 8'; END IF;
  v_log := v_log || '8 version lock ok; ';

  -- 패치 확인
  v_def := pg_get_functiondef('public.rpc_update_transaction_records_apply(text,text,jsonb,text)'::regprocedure);
  IF position('fn_fifo_complete_pending' IN v_def) > 0 THEN RAISE EXCEPTION 'TEST_FAIL 9: edit still FIFO'; END IF;
  v_def := pg_get_functiondef('public.rpc_process_transaction_apply(text,text,text,text,text,text,jsonb,text,text)'::regprocedure);
  IF position('fn_complete_hold_orders' IN v_def) = 0 OR position('fn_receipt_inbound_hold_ids' IN v_def) = 0 THEN RAISE EXCEPTION 'TEST_FAIL 9b'; END IF;
  v_log := v_log || '9 patches ok; ';

  -- 미입고분 이월: SMOKETEST 실재고 3, 열린 발주 C 1 → 가용 2. 주문서 D 2상자 중 1상자 입고 후 1상자 이월
  INSERT INTO public.inbound_holds (source_warehouse, partner_name, records) VALUES ('SMOKETEST', 'SMOKETEST', '[{"x":1}]') RETURNING id INTO v_d;
  PERFORM public.fn_reconcile_inbound_hold_orders(v_d, 'SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 2, 'unit_qty', 0)), 'T');
  PERFORM set_config('wms.inbound_hold_ids', v_d::TEXT, true);
  PERFORM public.rpc_process_transaction_apply('INBOUND', 'MAIN', 'SMOKETEST', 'T', 'ZZTEST-5', 'test', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 1, 'unit_qty', 0)), NULL, 'SMOKETEST');
  v_new := public.fn_carry_over_inbound_holds(ARRAY[v_d], 'SMOKETEST',
    jsonb_build_object('records', '[{"x":2}]'::JSONB, 'items', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 1, 'unit_qty', 0))), 'T');
  v_n := public.fn_cancel_inbound_hold_orders(ARRAY[v_d]);
  PERFORM set_config('wms.inbound_hold_ids', '', true);
  IF v_new IS NULL OR v_n <> 0 THEN RAISE EXCEPTION 'TEST_FAIL 10a: new=% cancelled=%', v_new, v_n; END IF;
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_new AND status = 'PENDING';
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_b FROM public.pending_orders WHERE inbound_hold_id = v_d AND status = 'PENDING';
  IF v_open_a <> 1 OR v_open_b <> 0 THEN RAISE EXCEPTION 'TEST_FAIL 10b: new=% old=%', v_open_a, v_open_b; END IF;
  SELECT count(*) INTO v_n FROM public.inbound_holds WHERE id = v_new AND source_warehouse = 'SMOKETEST' AND target_warehouse = 'MAIN' AND partner_name = 'SMOKETEST';
  IF v_n <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 10c: carry hold meta'; END IF;
  v_log := v_log || '10 carryover moves reservation ok; ';

  -- 예약 유지: 실재고 2 = C 1 + 이월 1 → 이월 주문서를 2로 늘리면 거절
  v_ok := FALSE;
  BEGIN
    PERFORM public.fn_reconcile_inbound_hold_orders(v_new, 'SMOKETEST', jsonb_build_array(jsonb_build_object('item_id', v_item, 'box_qty', 2, 'unit_qty', 0)), 'T');
  EXCEPTION WHEN OTHERS THEN
    v_ok := SQLERRM LIKE '%가용재고 부족%';
  END;
  IF NOT v_ok THEN RAISE EXCEPTION 'TEST_FAIL 11: over carry not rejected'; END IF;
  v_log := v_log || '11 carry keeps ATP ok; ';

  -- 이월 수량 0(품목 없음)이면 옮긴 발주 모두 취소 · 이월 없음(NULL)이면 보류도 안 만듦 · 발주 없는 이월은 발주 안 건드림
  v_d := public.fn_carry_over_inbound_holds(ARRAY[v_new], 'SMOKETEST', jsonb_build_object('records', '[{"x":3}]'::JSONB, 'items', '[]'::JSONB), 'T');
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id IN (v_d, v_new) AND status = 'PENDING';
  IF v_open_a <> 0 THEN RAISE EXCEPTION 'TEST_FAIL 12a: %', v_open_a; END IF;
  IF public.fn_carry_over_inbound_holds(ARRAY[v_new], 'SMOKETEST', NULL, 'T') IS NOT NULL THEN RAISE EXCEPTION 'TEST_FAIL 12b'; END IF;
  v_new := public.fn_carry_over_inbound_holds(ARRAY[v_c], NULL, jsonb_build_object('records', '[{"x":4}]'::JSONB), 'T');
  SELECT COALESCE(SUM(box_qty),0) INTO v_open_a FROM public.pending_orders WHERE inbound_hold_id = v_c AND status = 'PENDING';
  SELECT count(*) INTO v_n FROM public.inbound_holds WHERE id = v_new AND source_warehouse IS NULL;
  IF v_open_a <> 1 OR v_n <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 12c: C=% hold=%', v_open_a, v_n; END IF;
  v_log := v_log || '12 carry edge cases ok; ';

  v_def := pg_get_functiondef('public.rpc_process_transaction(text,text,text,text,text,text,jsonb,text,text,text,jsonb,jsonb)'::regprocedure);
  IF position('fn_carry_over_inbound_holds' IN v_def) = 0 THEN RAISE EXCEPTION 'TEST_FAIL 13'; END IF;
  SELECT count(*) INTO v_n FROM pg_proc WHERE proname = 'rpc_process_transaction' AND pronamespace = 'public'::regnamespace;
  IF v_n <> 1 THEN RAISE EXCEPTION 'TEST_FAIL 13b: overloads=%', v_n; END IF;
  v_log := v_log || '13 wrapper ok; ';

  RAISE EXCEPTION 'ALL_TESTS_PASSED_ROLLBACK: %', v_log;
END;
$t$;
ROLLBACK;
