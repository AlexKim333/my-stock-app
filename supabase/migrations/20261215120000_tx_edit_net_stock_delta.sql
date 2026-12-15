-- 전표 수정: 중간 단계가 아니라 최종 순증감으로 재고 부족을 판정한다
--
-- 문제: rpc_update_transaction_records_apply는 기존 전표를 전부 취소(입고면 재고 차감)한 뒤 새 내용을 다시 넣었다.
--   입고한 물건이 이미 출고되어 현재 재고가 입고 수량보다 적으면 취소 단계에서 음수가 되어, 그 줄을 바꾸지 않았어도
--   전표 수정 전체가 '입고 전표 취소 재고 부족'으로 거절됐다(예: 2026/12/09-002). 이동 도착창고와 재고조정도 같았다.
-- 수정: 입고·재고조정·이동 도착창고의 증감은 (품목, 창고)별로 합산해 마지막에 한 번만 반영한다.
--   * 최종 재고가 음수가 되는 수정은 계속 거절하며, 오류에 품목명을 넣는다.
--   * 출고·이동 출발창고의 가용재고 검사, 출고 보류·입고 예정 발주 가드, 반품 불변식은 그대로다.
-- 본문은 20261113120000의 정의에서 위 부분만 바꾼 것이다. CREATE OR REPLACE라 기존 실행 권한은 유지된다.

CREATE OR REPLACE FUNCTION public.rpc_update_transaction_records_apply(p_invoice_no text, p_tx_type text, p_new_records jsonb, p_admin text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_canonical TEXT := public.fn_normalize_invoice_no(p_invoice_no);
  v_req_type TEXT := UPPER(TRIM(COALESCE(p_tx_type, 'OUTBOUND')));
  v_admin TEXT := COALESCE(NULLIF(TRIM(p_admin), ''), 'ADMIN');
  v_match_types TEXT[];
  v_type_count INT;
  v_route_count INT;
  v_created_at TIMESTAMPTZ;
  v_first RECORD;
  v_old RECORD;
  v_new RECORD;
  v_type TEXT;
  v_wh TEXT;
  v_src TEXT;
  v_dst TEXT;
  v_pending_src TEXT;
  v_partner TEXT;
  v_row_partner TEXT;
  v_memo TEXT;
  v_item_id UUID;
  v_box INT;
  v_unit INT;
  v_pack INT;
  v_req BIGINT;
  v_inserted INT := 0;
  v_return_of TEXT;
  v_line_routes BOOLEAN;
  v_old_wh JSONB;
  v_row_wh TEXT;
  -- (품목|창고)별 순증감, 품목별 옛/새 수량(입고확정 발주 완료·비활성 도착창고 판단용)
  v_delta JSONB := '{}'::JSONB;
  v_old_units JSONB := '{}'::JSONB;
  v_new_units JSONB := '{}'::JSONB;
  v_key TEXT;
  v_val TEXT;
  v_more BIGINT;
  -- 아직 재고에 반영하지 않은 (품목|창고)별 순증감. 전표 전체를 합산한 뒤 2-1에서 한 번에 반영한다.
  v_net JSONB := '{}'::JSONB;
  v_label TEXT;
BEGIN
  IF v_canonical IS NULL OR v_canonical = '' THEN
    RAISE EXCEPTION '수정할 전표 번호가 지정되지 않았습니다.';
  END IF;

  IF v_req_type IN ('OUTBOUND', 'MOVE') THEN
    v_match_types := ARRAY['OUTBOUND', 'MOVE'];
  ELSIF v_req_type = 'INBOUND' THEN
    v_match_types := ARRAY['INBOUND'];
  ELSIF v_req_type = 'ADJUST' THEN
    v_match_types := ARRAY['ADJUST'];
  ELSE
    RAISE EXCEPTION '지원하지 않는 전표 유형입니다: %', v_req_type;
  END IF;

  -- 전표 행 전체를 item_id 순서로 잠근다.
  PERFORM 1
  FROM public.stock_transactions
  WHERE public.fn_normalize_invoice_no(invoice_no) = v_canonical
    AND transaction_type = ANY (v_match_types)
  ORDER BY item_id, id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION '수정할 전표를 찾을 수 없습니다: %', v_canonical;
  END IF;

  SELECT
    COUNT(DISTINCT transaction_type),
    COUNT(DISTINCT
      COALESCE(warehouse_code, '') || '|' ||
      COALESCE(source_warehouse, '') || '|' ||
      COALESCE(target_warehouse, '')
    ),
    MIN(created_at)
  INTO v_type_count, v_route_count, v_created_at
  FROM public.stock_transactions
  WHERE public.fn_normalize_invoice_no(invoice_no) = v_canonical
    AND transaction_type = ANY (v_match_types);

  IF v_type_count > 1 THEN
    RAISE EXCEPTION '출고와 이동이 섞인 전표(%)는 수정할 수 없습니다.', v_canonical;
  END IF;

  SELECT transaction_type, warehouse_code, source_warehouse, target_warehouse, partner_name, return_of_invoice
  INTO v_first
  FROM public.stock_transactions
  WHERE public.fn_normalize_invoice_no(invoice_no) = v_canonical
    AND transaction_type = ANY (v_match_types)
  ORDER BY item_id, id
  LIMIT 1;

  v_type := v_first.transaction_type;
  v_wh := UPPER(COALESCE(NULLIF(TRIM(v_first.warehouse_code), ''), 'MAIN'));
  v_partner := COALESCE(v_first.partner_name, '');
  v_return_of := v_first.return_of_invoice;

  -- 출고 전표와 반품 입고 전표는 줄마다 창고가 다를 수 있다(센트로 구역 혼합 출고·줄별 반품 창고).
  v_line_routes := v_type = 'OUTBOUND' OR (v_type = 'INBOUND' AND v_return_of IS NOT NULL);
  IF v_route_count > 1 AND NOT v_line_routes THEN
    RAISE EXCEPTION '창고 경로가 서로 다른 행이 섞인 전표(%)는 수정할 수 없습니다.', v_canonical;
  END IF;

  IF v_type = 'INBOUND' THEN
    v_dst := UPPER(COALESCE(NULLIF(TRIM(v_first.target_warehouse), ''), v_wh));
    v_pending_src := UPPER(NULLIF(TRIM(COALESCE(v_first.source_warehouse, '')), ''));
    IF v_pending_src = v_dst THEN
      v_pending_src := NULL;
    END IF;
  ELSIF v_type = 'OUTBOUND' THEN
    v_src := UPPER(COALESCE(NULLIF(TRIM(v_first.source_warehouse), ''), v_wh));
  ELSIF v_type = 'MOVE' THEN
    v_src := UPPER(COALESCE(NULLIF(TRIM(v_first.source_warehouse), ''), v_wh));
    v_dst := UPPER(NULLIF(TRIM(COALESCE(v_first.target_warehouse, '')), ''));
    IF v_dst IS NULL THEN
      RAISE EXCEPTION '도착창고 정보가 없는 이동 전표(%)는 수정할 수 없습니다.', v_canonical;
    END IF;
  END IF;

  -- 줄별 창고 전표: 새 행에 창고가 없으면 같은 품목의 기존 창고(한 곳일 때)를 쓴다.
  IF v_line_routes THEN
    SELECT jsonb_object_agg(t.item_id::TEXT, t.wh)
    INTO v_old_wh
    FROM (
      SELECT item_id, MIN(wh) AS wh
      FROM (
        SELECT item_id,
               UPPER(COALESCE(
                 NULLIF(TRIM(CASE WHEN v_type = 'OUTBOUND' THEN source_warehouse ELSE target_warehouse END), ''),
                 NULLIF(TRIM(warehouse_code), ''),
                 'MAIN')) AS wh
        FROM public.stock_transactions
        WHERE public.fn_normalize_invoice_no(invoice_no) = v_canonical
          AND transaction_type = ANY (v_match_types)
      ) r
      GROUP BY item_id
      HAVING COUNT(DISTINCT wh) = 1
    ) t;
  END IF;
  v_old_wh := COALESCE(v_old_wh, '{}'::JSONB);

  -- 1. 기존 전표 재고 효과 되돌리기
  --    재고가 줄어드는 쪽(입고·재고조정 취소, 이동 도착창고)은 바로 빼지 않고 v_net에 모은다. 이미 출고된 물건이
  --    있으면 중간 단계에서만 음수가 되어, 바꾸지 않은 줄 때문에 전표 수정이 통째로 막히기 때문이다.
  --    출고·이동의 출발창고는 곧이어 가용재고(ATP) 검사를 하므로 지금처럼 바로 되돌린다.
  FOR v_old IN
    SELECT *
    FROM public.stock_transactions
    WHERE public.fn_normalize_invoice_no(invoice_no) = v_canonical
      AND transaction_type = ANY (v_match_types)
    ORDER BY item_id, id
  LOOP
    v_pack := public.fn_item_pack_qty(v_old.item_id);
    v_req := public.fn_stock_units(v_old.box_qty, v_old.unit_qty, v_pack);
    v_old_units := public.fn_jsonb_add_units(v_old_units, v_old.item_id::TEXT, v_req);

    IF v_type = 'INBOUND' THEN
      v_row_wh := CASE WHEN v_return_of IS NOT NULL
        THEN UPPER(COALESCE(NULLIF(TRIM(v_old.target_warehouse), ''), NULLIF(TRIM(v_old.warehouse_code), ''), v_dst))
        ELSE v_dst END;
      v_net := public.fn_jsonb_add_units(v_net, v_old.item_id::TEXT || '|' || v_row_wh, -v_req);
      v_delta := public.fn_jsonb_add_units(v_delta, v_old.item_id::TEXT || '|' || v_row_wh, -v_req);
      IF v_pending_src IS NOT NULL THEN
        v_net := public.fn_jsonb_add_units(v_net, v_old.item_id::TEXT || '|' || v_pending_src, v_req);
        v_delta := public.fn_jsonb_add_units(v_delta, v_old.item_id::TEXT || '|' || v_pending_src, v_req);
      END IF;
    ELSIF v_type = 'OUTBOUND' THEN
      v_row_wh := UPPER(COALESCE(NULLIF(TRIM(v_old.source_warehouse), ''), NULLIF(TRIM(v_old.warehouse_code), ''), v_src));
      PERFORM public.fn_apply_stock_units(v_old.item_id, v_row_wh, v_req, FALSE, '출고 전표 취소');
      v_delta := public.fn_jsonb_add_units(v_delta, v_old.item_id::TEXT || '|' || v_row_wh, v_req);
    ELSIF v_type = 'MOVE' THEN
      PERFORM public.fn_apply_stock_units(v_old.item_id, v_src, v_req, FALSE, '이동 전표 취소');
      v_net := public.fn_jsonb_add_units(v_net, v_old.item_id::TEXT || '|' || v_dst, -v_req);
      v_delta := public.fn_jsonb_add_units(v_delta, v_old.item_id::TEXT || '|' || v_src, v_req);
      v_delta := public.fn_jsonb_add_units(v_delta, v_old.item_id::TEXT || '|' || v_dst, -v_req);
    ELSIF v_type = 'ADJUST' THEN
      -- ADJUST 행은 부호 있는 증감(Δ)으로 저장된다.
      v_net := public.fn_jsonb_add_units(v_net, v_old.item_id::TEXT || '|' || v_wh, -v_req);
      v_delta := public.fn_jsonb_add_units(v_delta, v_old.item_id::TEXT || '|' || v_wh, -v_req);
    END IF;
  END LOOP;

  DELETE FROM public.stock_transactions
  WHERE public.fn_normalize_invoice_no(invoice_no) = v_canonical
    AND transaction_type = ANY (v_match_types);

  -- 2. 새 행 재반영 (원 전표 유형·경로·거래일 유지)
  v_memo := format('[전표수정] %s (%s)', v_canonical, v_admin);

  IF p_new_records IS NOT NULL AND jsonb_array_length(p_new_records) > 0 THEN
    FOR v_new IN
      SELECT *
      FROM jsonb_to_recordset(p_new_records) AS x(
        item_id UUID, item_name TEXT, color TEXT, box_content INT, box_qty INT, unit_qty INT, partner_name TEXT,
        warehouse TEXT
      )
      ORDER BY x.item_id NULLS LAST, UPPER(TRIM(COALESCE(x.warehouse, '')))
    LOOP
      v_item_id := v_new.item_id;
      IF v_item_id IS NULL THEN
        SELECT id INTO v_item_id
        FROM public.items
        WHERE item_name = TRIM(COALESCE(v_new.item_name, ''))
          AND color = TRIM(COALESCE(v_new.color, 'SURTIDO'))
          AND box_packaging_qty = COALESCE(v_new.box_content, 1)
        ORDER BY COALESCE(is_active, TRUE) DESC
        LIMIT 1;
      END IF;
      IF v_item_id IS NULL THEN
        RAISE EXCEPTION '품목을 찾을 수 없습니다: % (%)',
          COALESCE(v_new.item_name, ''), COALESCE(v_new.color, 'SURTIDO');
      END IF;

      IF v_type = 'ADJUST' THEN
        v_box := COALESCE(v_new.box_qty, 0);
        v_unit := COALESCE(v_new.unit_qty, 0);
      ELSE
        v_box := ABS(COALESCE(v_new.box_qty, 0));
        v_unit := ABS(COALESCE(v_new.unit_qty, 0));
      END IF;
      IF v_box = 0 AND v_unit = 0 THEN
        CONTINUE;
      END IF;

      IF NOT v_line_routes
         AND NULLIF(TRIM(COALESCE(v_new.warehouse, '')), '') IS NOT NULL
         AND UPPER(TRIM(v_new.warehouse)) <> COALESCE(v_src, v_dst, v_wh) THEN
        RAISE EXCEPTION '이 전표(%)는 줄마다 창고를 다르게 지정할 수 없습니다.', v_canonical;
      END IF;

      v_row_partner := COALESCE(NULLIF(TRIM(COALESCE(v_new.partner_name, '')), ''), v_partner);
      v_pack := public.fn_item_pack_qty(v_item_id);
      v_req := public.fn_stock_units(v_box, v_unit, v_pack);
      v_new_units := public.fn_jsonb_add_units(v_new_units, v_item_id::TEXT, v_req);

      IF v_type = 'INBOUND' THEN
        IF v_return_of IS NOT NULL THEN
          v_row_wh := UPPER(TRIM(COALESCE(NULLIF(TRIM(v_new.warehouse), ''), v_old_wh->>v_item_id::TEXT, v_dst)));
          IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE code = v_row_wh) THEN
            RAISE EXCEPTION '반품받을 창고를 찾을 수 없습니다: %', v_row_wh;
          END IF;
        ELSE
          v_row_wh := v_dst;
        END IF;
        v_net := public.fn_jsonb_add_units(v_net, v_item_id::TEXT || '|' || v_row_wh, v_req);
        v_delta := public.fn_jsonb_add_units(v_delta, v_item_id::TEXT || '|' || v_row_wh, v_req);
        IF v_pending_src IS NOT NULL THEN
          v_net := public.fn_jsonb_add_units(v_net, v_item_id::TEXT || '|' || v_pending_src, -v_req);
          v_delta := public.fn_jsonb_add_units(v_delta, v_item_id::TEXT || '|' || v_pending_src, -v_req);
        END IF;
        INSERT INTO public.stock_transactions (
          transaction_type, item_id, warehouse_code, source_warehouse, target_warehouse,
          partner_name, box_qty, unit_qty, handler_name, invoice_no, memo, created_at, return_of_invoice
        ) VALUES (
          'INBOUND', v_item_id, v_row_wh, v_pending_src, v_row_wh,
          v_row_partner, v_box, v_unit, v_admin, v_canonical, v_memo, v_created_at, v_return_of
        );
      ELSIF v_type = 'OUTBOUND' THEN
        v_row_wh := public.fn_line_warehouse(v_src, COALESCE(NULLIF(TRIM(v_new.warehouse), ''), v_old_wh->>v_item_id::TEXT));
        PERFORM public.fn_assert_warehouse_atp(v_item_id, v_row_wh, v_req, '수정 출고');
        PERFORM public.fn_apply_stock_units(v_item_id, v_row_wh, -v_req, TRUE, '수정 출고');
        v_delta := public.fn_jsonb_add_units(v_delta, v_item_id::TEXT || '|' || v_row_wh, -v_req);
        INSERT INTO public.stock_transactions (
          transaction_type, item_id, warehouse_code, source_warehouse, target_warehouse,
          partner_name, box_qty, unit_qty, handler_name, invoice_no, memo, created_at
        ) VALUES (
          'OUTBOUND', v_item_id, v_row_wh, v_row_wh, NULL,
          v_row_partner, v_box, v_unit, v_admin, v_canonical, v_memo, v_created_at
        );
      ELSIF v_type = 'MOVE' THEN
        PERFORM public.fn_assert_warehouse_atp(v_item_id, v_src, v_req, '수정 이동');
        PERFORM public.fn_apply_stock_units(v_item_id, v_src, -v_req, TRUE, '수정 이동');
        v_net := public.fn_jsonb_add_units(v_net, v_item_id::TEXT || '|' || v_dst, v_req);
        v_delta := public.fn_jsonb_add_units(v_delta, v_item_id::TEXT || '|' || v_src, -v_req);
        v_delta := public.fn_jsonb_add_units(v_delta, v_item_id::TEXT || '|' || v_dst, v_req);
        INSERT INTO public.stock_transactions (
          transaction_type, item_id, warehouse_code, source_warehouse, target_warehouse,
          partner_name, box_qty, unit_qty, handler_name, invoice_no, memo, created_at
        ) VALUES (
          'MOVE', v_item_id, v_src, v_src, v_dst,
          v_row_partner, v_box, v_unit, v_admin, v_canonical, v_memo, v_created_at
        );
      ELSE
        v_net := public.fn_jsonb_add_units(v_net, v_item_id::TEXT || '|' || v_wh, v_req);
        v_delta := public.fn_jsonb_add_units(v_delta, v_item_id::TEXT || '|' || v_wh, v_req);
        INSERT INTO public.stock_transactions (
          transaction_type, item_id, warehouse_code, source_warehouse, target_warehouse,
          partner_name, box_qty, unit_qty, handler_name, invoice_no, memo, created_at
        ) VALUES (
          'ADJUST', v_item_id, v_wh, NULL, NULL,
          NULLIF(v_row_partner, ''), v_box, v_unit, v_admin, v_canonical, v_memo, v_created_at
        );
      END IF;

      v_inserted := v_inserted + 1;
    END LOOP;
  END IF;

  -- 2-1. 모아 둔 순증감을 (품목, 창고) 순서로 반영한다. 최종 재고가 음수가 되는 수정만 거절된다.
  FOR v_key, v_val IN SELECT key, value FROM jsonb_each_text(v_net) ORDER BY key
  LOOP
    CONTINUE WHEN v_val::BIGINT = 0;
    SELECT item_name || ' (' || COALESCE(color, 'SURTIDO') || ')' INTO v_label
    FROM public.items WHERE id = split_part(v_key, '|', 1)::UUID;
    PERFORM public.fn_apply_stock_units(
      split_part(v_key, '|', 1)::UUID, split_part(v_key, '|', 2), v_val::BIGINT, TRUE,
      '전표 수정 ' || COALESCE(v_label, split_part(v_key, '|', 1)));
  END LOOP;

  -- 3. 수량이 늘어난 품목: 입고확정이면 늘어난 만큼 열린 발주를 완료하고, 비활성 창고로의 이동이면 거절한다.
  FOR v_key, v_val IN SELECT key, value FROM jsonb_each_text(v_new_units) ORDER BY key
  LOOP
    v_more := v_val::BIGINT - COALESCE((v_old_units->>v_key)::BIGINT, 0);
    CONTINUE WHEN v_more <= 0;
    IF v_type = 'INBOUND' AND v_pending_src IS NOT NULL THEN
      PERFORM public.fn_fifo_complete_pending(v_pending_src, v_key::UUID, v_more);
    ELSIF v_type = 'MOVE' AND v_dst <> 'SMOKETEST'
          AND NOT EXISTS (SELECT 1 FROM public.warehouses WHERE code = v_dst AND is_active) THEN
      RAISE EXCEPTION '[비활성 창고] 도착창고 %은(는) 비활성 상태이거나 없는 창고라 이동 수량을 늘릴 수 없습니다.', v_dst;
    END IF;
  END LOOP;

  -- 4. 재고가 줄어든 (품목, 창고)는 출고 보류·입고 예정 발주 아래로 내려가면 안 된다.
  FOR v_key, v_val IN SELECT key, value FROM jsonb_each_text(v_delta) ORDER BY key
  LOOP
    CONTINUE WHEN v_val::BIGINT >= 0;
    PERFORM public.fn_assert_stock_covers_reservations(
      split_part(v_key, '|', 1)::UUID, split_part(v_key, '|', 2), '전표 수정');
  END LOOP;

  -- 반품 불변식: 원 출고 전표를 고쳤으면 그 전표, 반품 전표를 고쳤으면 그 원 전표를 다시 검사한다.
  IF v_type = 'OUTBOUND' THEN
    PERFORM public.fn_assert_returns_within_outbound(v_canonical);
  ELSIF v_type = 'INBOUND' AND v_return_of IS NOT NULL THEN
    PERFORM public.fn_assert_returns_within_outbound(v_return_of);
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'invoice_no', v_canonical,
    'tx_type', v_type,
    'line_count', v_inserted,
    'message', format('전표(%s)가 원자적으로 수정되었습니다.', v_canonical)
  );
END;
$function$;
