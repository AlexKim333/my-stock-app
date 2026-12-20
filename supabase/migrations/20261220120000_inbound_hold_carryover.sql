-- ==============================================================================
-- 입고 보류(주문서) 미입고분 이월
--
-- 문제: 차량 공간이 모자라 주문서의 일부만 싣고 오면, 제출할 때 입고하지 않은 수량의 발주가 취소되었다.
--       다시 받으려면 주문서를 새로 써야 했고, 그 사이 다른 주문서·출고가 그 외부창고 재고를 가져갈 수 있었다.
--
-- 조치: 입고 제출(rpc_process_transaction)에 p_carryover를 추가한다. 주면 같은 트랜잭션에서
--  1) 새 입고 보류(주문서)를 만들고(원 주문서의 입고창고·입고처를 이어받음),
--  2) 원 주문서에 남은 열린 발주를 취소하지 않고 새 주문서로 옮긴 뒤,
--  3) 새 주문서의 발주를 이월 수량(p_carryover.items)에 맞춘다(줄면 취소, 늘면 가용재고 검사 후 추가).
--  예약이 한순간도 풀리지 않으므로 다른 주문서·출고가 그 재고를 가져갈 틈이 없다.
--  이월하지 않은 나머지 발주는 지금처럼 취소되고 원 주문서는 지워진다.
--
-- p_carryover: { records: [장바구니 행...], items: [{item_id, box_qty, unit_qty}], holdDate, createdLabel, admin }
--   발주 없는 주문서(출발창고 없음)를 이월하면 발주 없이 보류만 새로 만든다.
-- 인자 추가로 오버로드가 생기면 PostgREST가 기존(11인자) 호출을 고르지 못하므로 옛 시그니처를 지운다.
-- ==============================================================================

-- 원 주문서들(p_hold_ids)의 미입고분을 새 주문서로 이월한다. 반환: 새 보류 id(이월할 것이 없으면 NULL)
-- p_source_warehouse: 원 주문서 발주의 출발창고(입고 처리 전에 구한 값). NULL이면 발주 없는 보류로 만든다.
CREATE OR REPLACE FUNCTION public.fn_carry_over_inbound_holds(
  p_hold_ids UUID[],
  p_source_warehouse TEXT,
  p_carryover JSONB,
  p_member_name TEXT
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_first public.inbound_holds%ROWTYPE;
  v_src TEXT := NULLIF(UPPER(TRIM(COALESCE(p_source_warehouse, ''))), '');
  v_admin TEXT;
  v_new UUID;
BEGIN
  IF p_carryover IS NULL OR jsonb_typeof(p_carryover) <> 'object'
     OR jsonb_typeof(p_carryover->'records') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_carryover->'records') = 0 THEN
    RETURN NULL;
  END IF;
  IF cardinality(COALESCE(p_hold_ids, ARRAY[]::UUID[])) = 0 THEN
    RAISE EXCEPTION '미입고분을 이월할 주문서가 없습니다. 보류 목록에서 주문서를 불러와 제출하세요.';
  END IF;

  SELECT * INTO v_first FROM public.inbound_holds WHERE id = ANY (p_hold_ids) ORDER BY created_at, id LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION '미입고분을 이월할 주문서가 이미 제출되었거나 삭제되었습니다. 보류 목록을 확인하세요.';
  END IF;
  IF v_src = 'MAIN' OR v_src = v_first.target_warehouse THEN
    v_src := NULL;
  END IF;
  v_admin := COALESCE(NULLIF(TRIM(COALESCE(p_carryover->>'admin', '')), ''), v_first.admin_name, p_member_name);

  INSERT INTO public.inbound_holds (
    source_warehouse, target_warehouse, partner_name, admin_name, hold_date, created_label, records, created_by
  ) VALUES (
    v_src, v_first.target_warehouse, v_first.partner_name, v_admin,
    COALESCE(NULLIF(p_carryover->>'holdDate', ''), v_first.hold_date),
    NULLIF(p_carryover->>'createdLabel', ''),
    p_carryover->'records', p_member_name
  ) RETURNING id INTO v_new;

  IF v_src IS NOT NULL THEN
    -- 남은 예약(열린 발주)을 그대로 새 주문서로 옮긴 뒤 이월 수량에 맞춘다(넘치는 것은 취소, 모자라면 가용재고 검사 후 추가).
    UPDATE public.pending_orders
    SET inbound_hold_id = v_new, updated_at = NOW()
    WHERE inbound_hold_id = ANY (p_hold_ids)
      AND from_warehouse = v_src
      AND status IN ('PENDING', 'IN_TRANSIT');
    PERFORM public.fn_reconcile_inbound_hold_orders(v_new, v_src, COALESCE(p_carryover->'items', '[]'::JSONB), v_admin);
  END IF;

  RETURN v_new;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_carry_over_inbound_holds(UUID[], TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.rpc_process_transaction(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.rpc_process_transaction(
  p_tx_type TEXT,
  p_warehouse TEXT,
  p_partner TEXT,
  p_handler TEXT,
  p_invoice TEXT,
  p_memo TEXT,
  p_items JSONB,
  p_target_warehouse TEXT DEFAULT NULL,
  p_pending_from_warehouse TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_hold_refs JSONB DEFAULT NULL,
  p_carryover JSONB DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_member public.app_members%ROWTYPE;
  v_cached JSONB;
  v_result JSONB;
  v_consumed JSONB;
  v_is_inbound BOOLEAN := UPPER(TRIM(COALESCE(p_tx_type, ''))) = 'INBOUND';
  v_in_ids UUID[] := ARRAY[]::UUID[];
  v_pend TEXT := UPPER(TRIM(COALESCE(p_pending_from_warehouse, '')));
  v_bad TEXT;
  v_hold_src TEXT;
  v_carry_id UUID;
  v_cancelled INTEGER := 0;
BEGIN
  v_member := public.fn_require_admin();
  v_cached := public.fn_idempotency_lock(p_idempotency_key);
  IF v_cached IS NOT NULL THEN
    RETURN v_cached || jsonb_build_object('idempotent_replay', true);
  END IF;

  IF v_is_inbound THEN
    v_in_ids := public.fn_lock_inbound_holds(p_hold_refs);
    IF v_pend = 'MAIN' OR v_pend = UPPER(TRIM(COALESCE(p_warehouse, 'MAIN'))) THEN
      v_pend := '';
    END IF;
    SELECT from_warehouse INTO v_bad
    FROM public.pending_orders
    WHERE inbound_hold_id = ANY (v_in_ids)
      AND status IN ('PENDING', 'IN_TRANSIT')
      AND from_warehouse IS DISTINCT FROM NULLIF(v_pend, '')
    LIMIT 1;
    IF v_bad IS NOT NULL THEN
      RAISE EXCEPTION '[주문서 창고 불일치] 불러온 주문서의 발주 출발창고는 %인데 입고처가 다릅니다. 입고처를 %(으)로 선택하세요.', v_bad, v_bad;
    END IF;
    -- 이월할 주문서의 발주 출발창고(입고 처리로 발주가 모두 완료되기 전에 구한다)
    SELECT from_warehouse INTO v_hold_src
    FROM public.pending_orders
    WHERE inbound_hold_id = ANY (v_in_ids)
      AND status IN ('PENDING', 'IN_TRANSIT')
    LIMIT 1;
    PERFORM set_config('wms.inbound_hold_ids', array_to_string(v_in_ids, ','), true);
  ELSE
    IF p_carryover IS NOT NULL AND p_carryover <> 'null'::JSONB THEN
      RAISE EXCEPTION '미입고분 이월은 입고에서만 할 수 있습니다.';
    END IF;
    -- 제출하는 장바구니의 출고 보류를 먼저 지워 자기 예약에 막히지 않게 한다. 처리 실패 시 함께 롤백된다.
    v_consumed := public.fn_consume_outbound_holds(p_hold_refs);
  END IF;

  v_result := public.rpc_process_transaction_apply(
    p_tx_type,
    p_warehouse,
    p_partner,
    COALESCE(NULLIF(TRIM(v_member.member_name), ''), p_handler),
    p_invoice,
    p_memo,
    p_items,
    p_target_warehouse,
    p_pending_from_warehouse
  );

  IF v_is_inbound THEN
    -- 미입고분 이월을 고르면 남은 발주를 새 주문서로 옮긴다(예약 유지). 나머지는 그 주문서의 발주에서 취소하고 보류를 지운다.
    v_carry_id := public.fn_carry_over_inbound_holds(v_in_ids, v_hold_src, p_carryover, v_member.member_name);
    v_cancelled := public.fn_cancel_inbound_hold_orders(v_in_ids);
    DELETE FROM public.inbound_holds WHERE id = ANY (v_in_ids);
    PERFORM set_config('wms.inbound_hold_ids', '', true);
    v_result := v_result || jsonb_build_object(
      'consumed_holds', cardinality(v_in_ids),
      'cancelled_orders', v_cancelled,
      'carryover_hold', CASE WHEN v_carry_id IS NULL THEN NULL ELSE public.fn_inbound_hold_json(v_carry_id) END
    );
  ELSE
    v_result := v_result || jsonb_build_object('consumed_holds', COALESCE((v_consumed->>'count')::INT, 0));
  END IF;

  PERFORM public.fn_idempotency_store(p_idempotency_key, v_result);
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_process_transaction(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_process_transaction(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB, JSONB) TO anon, authenticated, service_role;
