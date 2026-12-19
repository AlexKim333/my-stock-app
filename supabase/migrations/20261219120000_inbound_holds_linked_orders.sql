-- ==============================================================================
-- 입고 보류(주문서)를 서버에 저장하고, 외부창고 발주를 주문서별로 묶는다
--
-- 문제: 입고 보류는 브라우저(localStorage)에만 있었고, DB 발주(pending_orders)는 "창고 + 품목" 단위로 한데 섞여 있었다.
--       입고확정·발주 취소가 어느 주문서 것인지 모른 채 가장 오래된 발주부터 소진했다. 그래서
--        - 보류를 거치지 않은 입고(입고처 = 지점)나 보류 삭제 뒤 도착한 물건이 다른 주문서의 발주를 몰래 소진했고,
--        - 보류 수정·삭제가 다른(오래된) 주문서의 발주를 취소했으며,
--        - 다른 PC에서는 입고 보류가 보이지 않았다.
--       (2026-12-18 ALESA: 12/17 주문서의 물건이 12/18 주문서의 발주를 소진)
--
-- 조치:
--  1) inbound_holds(입고 보류 = 주문서) 테이블. 모든 기기가 같은 목록을 본다. 직접 읽기/쓰기는 막고 RPC로만 다룬다.
--  2) pending_orders.inbound_hold_id: 발주가 어느 주문서 것인지. 매트릭스(주문중·가용재고)는 지금처럼 창고·품목 합계를 쓴다.
--  3) 주문서 작성 → rpc_submit_order_drafts_as_holds: 창고별 보류를 만들고 그 보류에 묶인 발주를 등록한다.
--  4) 보류 저장(rpc_save_inbound_hold): 그 보류의 발주만 장바구니 수량에 맞춘다(줄면 그 보류 발주 취소, 늘면 가용재고 검사 후 추가).
--     불러오기(rpc_load_inbound_hold)는 version을 올려, 예전에 불러간 장바구니의 제출·재보류를 거절한다.
--     삭제(rpc_delete_inbound_hold)는 그 보류의 발주만 취소한다.
--  5) 입고 제출(rpc_process_transaction, p_hold_refs): 불러온 보류의 발주만 완료하고, 남은 발주는 취소한 뒤 보류를 지운다.
--     보류 없이 지점에서 입고하면 어떤 발주도 건드리지 않는다(전량을 그 창고 가용재고로 검사 — 다른 주문서의 예약은 못 씀).
--  6) 전표 수정으로 서브창고발 입고 수량을 늘려도 발주를 완료하지 않는다(늘린 만큼은 가용재고 검사).
--  7) 예전 화면이 쓰던 공용 발주 RPC(발주 등록·조정·취소)는 "새로고침" 오류로 막는다(묶이지 않은 발주가 생기지 않게).
--
-- 기존 함수 수정은 운영 DB의 현재 정의(pg_get_functiondef)에서 정확히 한 번 나오는 문장만 바꾼다.
-- 이 마이그레이션 시점에 열린 외부창고 발주는 0건이다(묶이지 않은 옛 발주 정리 불필요).
-- ==============================================================================

-- 1) 테이블 ----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inbound_holds (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  source_warehouse TEXT REFERENCES public.warehouses(code), -- 발주 출발(외부)창고. NULL = 발주 없는 보류
  target_warehouse TEXT NOT NULL DEFAULT 'MAIN' REFERENCES public.warehouses(code),
  partner_name TEXT,
  admin_name TEXT,
  hold_date TEXT,
  created_label TEXT,
  records JSONB NOT NULL DEFAULT '[]'::JSONB,
  version INTEGER NOT NULL DEFAULT 1,
  loaded_by TEXT,
  loaded_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_inbound_holds_created ON public.inbound_holds (created_at);

ALTER TABLE public.inbound_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.inbound_holds FROM anon, authenticated;

ALTER TABLE public.pending_orders
  ADD COLUMN IF NOT EXISTS inbound_hold_id UUID REFERENCES public.inbound_holds(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_pending_orders_inbound_hold
  ON public.pending_orders (inbound_hold_id) WHERE inbound_hold_id IS NOT NULL;

-- 2) 내부 함수 --------------------------------------------------------------------

-- 이번 입고 제출이 불러온 보류 id (rpc_process_transaction이 트랜잭션 안에서만 설정)
CREATE OR REPLACE FUNCTION public.fn_receipt_inbound_hold_ids()
RETURNS UUID[]
LANGUAGE sql
STABLE
SET search_path TO public
AS $$
  SELECT COALESCE(string_to_array(NULLIF(current_setting('wms.inbound_hold_ids', true), ''), ',')::UUID[], ARRAY[]::UUID[]);
$$;
REVOKE ALL ON FUNCTION public.fn_receipt_inbound_hold_ids() FROM PUBLIC, anon, authenticated;

-- 불러온 보류들의 발주만 오래된 것부터 완료한다(다른 주문서의 발주는 건드리지 않는다).
CREATE OR REPLACE FUNCTION public.fn_complete_hold_orders(
  p_from_warehouse TEXT,
  p_item_id UUID,
  p_qty_units BIGINT
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_ids UUID[] := public.fn_receipt_inbound_hold_ids();
  v_remain BIGINT := GREATEST(COALESCE(p_qty_units, 0), 0);
  v_po RECORD;
  v_pack INTEGER;
  v_po_units BIGINT;
  v_left BIGINT;
  v_completed BIGINT := 0;
BEGIN
  IF v_remain <= 0 OR p_item_id IS NULL OR cardinality(v_ids) = 0 THEN
    RETURN 0;
  END IF;
  v_pack := public.fn_item_pack_qty(p_item_id);

  FOR v_po IN
    SELECT id, box_qty, unit_qty
    FROM public.pending_orders
    WHERE from_warehouse = p_from_warehouse
      AND item_id = p_item_id
      AND inbound_hold_id = ANY (v_ids)
      AND status IN ('PENDING', 'IN_TRANSIT')
    ORDER BY created_at ASC, id ASC
    FOR UPDATE
  LOOP
    EXIT WHEN v_remain <= 0;
    v_po_units := public.fn_stock_units(v_po.box_qty, v_po.unit_qty, v_pack);
    IF v_po_units <= v_remain THEN
      UPDATE public.pending_orders SET status = 'COMPLETED', updated_at = NOW() WHERE id = v_po.id;
      v_remain := v_remain - v_po_units;
      v_completed := v_completed + v_po_units;
    ELSE
      v_left := v_po_units - v_remain;
      UPDATE public.pending_orders
      SET box_qty = (v_left / v_pack)::INTEGER, unit_qty = (v_left % v_pack)::INTEGER, updated_at = NOW()
      WHERE id = v_po.id;
      v_completed := v_completed + v_remain;
      v_remain := 0;
    END IF;
  END LOOP;
  RETURN v_completed;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_complete_hold_orders(TEXT, UUID, BIGINT) FROM PUBLIC, anon, authenticated;

-- 보류의 열린 발주를 모두 취소한다. 반환: 취소한 발주 행 수
CREATE OR REPLACE FUNCTION public.fn_cancel_inbound_hold_orders(p_hold_ids UUID[])
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE public.pending_orders
  SET status = 'CANCELLED', updated_at = NOW()
  WHERE inbound_hold_id = ANY (COALESCE(p_hold_ids, ARRAY[]::UUID[]))
    AND status IN ('PENDING', 'IN_TRANSIT');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_cancel_inbound_hold_orders(UUID[]) FROM PUBLIC, anon, authenticated;

-- 장바구니가 불러온 보류들을 잠그고 version을 확인한다. 하나라도 없거나 version이 다르면 전체를 중단한다.
CREATE OR REPLACE FUNCTION public.fn_lock_inbound_holds(p_refs JSONB)
RETURNS UUID[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_ref RECORD;
  v_hold public.inbound_holds%ROWTYPE;
  v_ids UUID[] := ARRAY[]::UUID[];
BEGIN
  IF p_refs IS NULL OR jsonb_typeof(p_refs) <> 'array' OR jsonb_array_length(p_refs) = 0 THEN
    RETURN v_ids;
  END IF;

  FOR v_ref IN
    SELECT DISTINCT ON (x.id) x.id, x.version
    FROM jsonb_to_recordset(p_refs) AS x(id UUID, version INTEGER)
    WHERE x.id IS NOT NULL
    ORDER BY x.id
  LOOP
    SELECT * INTO v_hold FROM public.inbound_holds WHERE id = v_ref.id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION '불러온 입고 보류가 이미 제출되었거나 삭제되었습니다. 같은 주문서가 두 번 처리되지 않도록 중단했습니다. 보류 목록을 확인하세요.';
    END IF;
    IF v_ref.version IS NULL OR v_hold.version <> v_ref.version THEN
      RAISE EXCEPTION '이 입고 보류를 다른 곳(%)에서 다시 불러갔거나 수정했습니다. 같은 주문서가 두 번 처리되지 않도록 중단했습니다. 보류 목록을 확인하세요.',
        COALESCE(NULLIF(v_hold.loaded_by, ''), '다른 기기');
    END IF;
    v_ids := v_ids || v_ref.id;
  END LOOP;
  RETURN v_ids;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_lock_inbound_holds(JSONB) FROM PUBLIC, anon, authenticated;

-- 보류의 발주를 목표 수량(p_items: [{item_id, box_qty, unit_qty}])에 맞춘다. 다른 보류의 발주는 건드리지 않는다.
CREATE OR REPLACE FUNCTION public.fn_reconcile_inbound_hold_orders(
  p_hold_id UUID,
  p_source_warehouse TEXT,
  p_items JSONB,
  p_admin TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_item RECORD;
  v_po RECORD;
  v_pack INTEGER;
  v_open BIGINT;
  v_delta BIGINT;
  v_remain BIGINT;
  v_po_units BIGINT;
  v_left BIGINT;
BEGIN
  -- 출발창고가 바뀐 발주(다른 창고)는 이 보류의 것이 아니게 되었으므로 취소한다.
  UPDATE public.pending_orders
  SET status = 'CANCELLED', updated_at = NOW()
  WHERE inbound_hold_id = p_hold_id
    AND status IN ('PENDING', 'IN_TRANSIT')
    AND from_warehouse IS DISTINCT FROM p_source_warehouse;

  -- item_id 순서로 처리해 동시 처리 간 교착을 방지한다.
  FOR v_item IN
    SELECT t.item_id, SUM(t.units)::BIGINT AS target
    FROM (
      SELECT x.item_id,
             public.fn_stock_units(ABS(COALESCE(x.box_qty, 0)), ABS(COALESCE(x.unit_qty, 0)),
                                   public.fn_item_pack_qty(x.item_id))::BIGINT AS units
      FROM jsonb_to_recordset(COALESCE(p_items, '[]'::JSONB)) AS x(item_id UUID, box_qty INT, unit_qty INT)
      WHERE x.item_id IS NOT NULL
      UNION ALL
      SELECT po.item_id, 0::BIGINT
      FROM public.pending_orders po
      WHERE po.inbound_hold_id = p_hold_id AND po.status IN ('PENDING', 'IN_TRANSIT')
    ) t
    GROUP BY t.item_id
    ORDER BY t.item_id
  LOOP
    IF NOT EXISTS (SELECT 1 FROM public.items WHERE id = v_item.item_id) THEN
      RAISE EXCEPTION '등록되지 않은 품목이 있어 발주할 수 없습니다.';
    END IF;
    v_pack := public.fn_item_pack_qty(v_item.item_id);

    SELECT COALESCE(SUM(public.fn_stock_units(box_qty, unit_qty, v_pack)), 0) INTO v_open
    FROM public.pending_orders
    WHERE inbound_hold_id = p_hold_id
      AND item_id = v_item.item_id
      AND status IN ('PENDING', 'IN_TRANSIT');

    v_delta := v_item.target - v_open;

    IF v_delta < 0 THEN
      v_remain := -v_delta;
      FOR v_po IN
        SELECT id, box_qty, unit_qty
        FROM public.pending_orders
        WHERE inbound_hold_id = p_hold_id
          AND item_id = v_item.item_id
          AND status IN ('PENDING', 'IN_TRANSIT')
        ORDER BY created_at DESC, id DESC
        FOR UPDATE
      LOOP
        EXIT WHEN v_remain <= 0;
        v_po_units := public.fn_stock_units(v_po.box_qty, v_po.unit_qty, v_pack);
        IF v_po_units <= v_remain THEN
          UPDATE public.pending_orders SET status = 'CANCELLED', updated_at = NOW() WHERE id = v_po.id;
          v_remain := v_remain - v_po_units;
        ELSE
          v_left := v_po_units - v_remain;
          UPDATE public.pending_orders
          SET box_qty = (v_left / v_pack)::INTEGER, unit_qty = (v_left % v_pack)::INTEGER, updated_at = NOW()
          WHERE id = v_po.id;
          v_remain := 0;
        END IF;
      END LOOP;
    ELSIF v_delta > 0 THEN
      -- 늘어난 만큼은 그 창고 가용재고(실재고 − 모든 열린 발주 − 출고 보류)에서만 가져올 수 있다.
      PERFORM public.fn_assert_warehouse_atp_core(v_item.item_id, p_source_warehouse, v_delta, '발주', TRUE);
      INSERT INTO public.pending_orders (
        item_id, from_warehouse, to_warehouse, box_qty, unit_qty, status, requested_by, memo, inbound_hold_id
      ) VALUES (
        v_item.item_id, p_source_warehouse, 'MAIN',
        (v_delta / v_pack)::INTEGER, (v_delta % v_pack)::INTEGER,
        'PENDING', COALESCE(NULLIF(TRIM(p_admin), ''), 'ADMIN'), '입고 보류 발주', p_hold_id
      );
    END IF;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_reconcile_inbound_hold_orders(UUID, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;

-- 보류 한 건을 화면용 JSON으로 (열린 발주 합계 포함)
CREATE OR REPLACE FUNCTION public.fn_inbound_hold_json(p_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public
AS $$
  SELECT jsonb_build_object(
    'id', h.id,
    'version', h.version,
    'sourceWarehouse', h.source_warehouse,
    'targetWarehouse', h.target_warehouse,
    'partner', h.partner_name,
    'admin', h.admin_name,
    'holdDate', h.hold_date,
    'createdLabel', h.created_label,
    'createdAt', h.created_at,
    'createdBy', h.created_by,
    'loadedBy', h.loaded_by,
    'loadedAt', h.loaded_at,
    'records', h.records,
    'orders', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'itemId', o.item_id, 'itemName', i.item_name, 'color', COALESCE(i.color, 'SURTIDO'),
        'boxContent', public.fn_item_pack_qty(o.item_id), 'units', o.units
      ) ORDER BY i.item_name, i.color)
      FROM (
        SELECT po.item_id,
               SUM(public.fn_stock_units(po.box_qty, po.unit_qty, public.fn_item_pack_qty(po.item_id)))::BIGINT AS units
        FROM public.pending_orders po
        WHERE po.inbound_hold_id = h.id AND po.status IN ('PENDING', 'IN_TRANSIT')
        GROUP BY po.item_id
      ) o
      JOIN public.items i ON i.id = o.item_id
    ), '[]'::JSONB)
  )
  FROM public.inbound_holds h
  WHERE h.id = p_id;
$$;
REVOKE ALL ON FUNCTION public.fn_inbound_hold_json(UUID) FROM PUBLIC, anon, authenticated;

-- 3) 보류 RPC --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rpc_list_inbound_holds()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public
AS $$
BEGIN
  PERFORM public.fn_assert_read_session();
  RETURN COALESCE((
    SELECT jsonb_agg(public.fn_inbound_hold_json(h.id) ORDER BY h.created_at, h.id)
    FROM public.inbound_holds h
  ), '[]'::JSONB);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_list_inbound_holds() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_list_inbound_holds() TO anon, authenticated, service_role;

-- 보류 저장(새 보류, 또는 불러온 보류들을 하나로 다시 저장).
-- p_source_warehouse: 발주 출발창고(NULL/빈값 = 발주 없는 보류 — 이 보류의 발주는 모두 취소).
-- p_items: [{item_id, box_qty, unit_qty}] 발주로 잡을 수량(보통 장바구니 전체).
CREATE OR REPLACE FUNCTION public.rpc_save_inbound_hold(
  p_replace JSONB,
  p_source_warehouse TEXT,
  p_target_warehouse TEXT,
  p_partner TEXT,
  p_admin TEXT,
  p_hold_date TEXT,
  p_created_label TEXT,
  p_records JSONB,
  p_items JSONB,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_member public.app_members%ROWTYPE;
  v_cached JSONB;
  v_src TEXT := NULLIF(UPPER(TRIM(COALESCE(p_source_warehouse, ''))), '');
  v_target TEXT := COALESCE(NULLIF(UPPER(TRIM(COALESCE(p_target_warehouse, ''))), ''), 'MAIN');
  v_admin TEXT;
  v_ids UUID[];
  v_keep UUID;
  v_result JSONB;
BEGIN
  v_member := public.fn_require_admin();
  v_cached := public.fn_idempotency_lock(p_idempotency_key);
  IF v_cached IS NOT NULL THEN
    RETURN v_cached || jsonb_build_object('idempotent_replay', true);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE code = v_target) THEN
    RAISE EXCEPTION '입고창고가 올바르지 않습니다: %', COALESCE(p_target_warehouse, '(없음)');
  END IF;
  IF v_src = 'MAIN' OR v_src = v_target THEN
    v_src := NULL;
  END IF;
  IF v_src IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.warehouses WHERE code = v_src) THEN
    RAISE EXCEPTION '발주 출발창고가 올바르지 않습니다: %', p_source_warehouse;
  END IF;
  IF p_records IS NULL OR jsonb_typeof(p_records) <> 'array' OR jsonb_array_length(p_records) = 0 THEN
    RAISE EXCEPTION '보류할 품목이 없습니다.';
  END IF;
  v_admin := COALESCE(NULLIF(TRIM(COALESCE(p_admin, '')), ''), v_member.member_name);

  v_ids := public.fn_lock_inbound_holds(p_replace);
  IF cardinality(v_ids) > 0 THEN
    -- 불러온 보류들은 가장 먼저 만든 보류 하나로 합친다(원래 주문서 일시 유지). 다른 보류의 열린 발주도 그 보류로 옮긴다.
    SELECT id INTO v_keep FROM public.inbound_holds WHERE id = ANY (v_ids) ORDER BY created_at, id LIMIT 1;
    UPDATE public.pending_orders
    SET inbound_hold_id = v_keep, updated_at = NOW()
    WHERE inbound_hold_id = ANY (v_ids) AND inbound_hold_id <> v_keep AND status IN ('PENDING', 'IN_TRANSIT');
    DELETE FROM public.inbound_holds WHERE id = ANY (v_ids) AND id <> v_keep;
    UPDATE public.inbound_holds
    SET source_warehouse = v_src,
        target_warehouse = v_target,
        partner_name = NULLIF(TRIM(COALESCE(p_partner, '')), ''),
        admin_name = v_admin,
        hold_date = p_hold_date,
        records = p_records,
        version = version + 1,
        loaded_by = NULL,
        loaded_at = NULL,
        updated_at = NOW()
    WHERE id = v_keep;
  ELSE
    INSERT INTO public.inbound_holds (
      source_warehouse, target_warehouse, partner_name, admin_name, hold_date, created_label, records, created_by
    ) VALUES (
      v_src, v_target, NULLIF(TRIM(COALESCE(p_partner, '')), ''), v_admin, p_hold_date, p_created_label,
      p_records, v_member.member_name
    ) RETURNING id INTO v_keep;
  END IF;

  IF v_src IS NULL THEN
    PERFORM public.fn_cancel_inbound_hold_orders(ARRAY[v_keep]);
  ELSE
    PERFORM public.fn_reconcile_inbound_hold_orders(v_keep, v_src, p_items, v_admin);
  END IF;

  v_result := public.fn_inbound_hold_json(v_keep)
    || jsonb_build_object('success', true, 'replaced', cardinality(v_ids));
  PERFORM public.fn_idempotency_store(p_idempotency_key, v_result);
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_save_inbound_hold(JSONB, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_save_inbound_hold(JSONB, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, TEXT) TO anon, authenticated, service_role;

-- 보류 불러오기: 발주는 그대로 두고 version을 올린다(이전에 불러간 장바구니의 제출·재보류는 거절됨).
CREATE OR REPLACE FUNCTION public.rpc_load_inbound_hold(p_id UUID, p_version INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_member public.app_members%ROWTYPE;
  v_hold public.inbound_holds%ROWTYPE;
BEGIN
  v_member := public.fn_require_admin();

  SELECT * INTO v_hold FROM public.inbound_holds WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '이미 제출되었거나 삭제된 보류입니다. 보류 목록을 다시 열어 확인하세요.';
  END IF;
  IF p_version IS NULL OR v_hold.version <> p_version THEN
    RAISE EXCEPTION '보류 목록이 바뀌었습니다(다른 곳에서 불러가거나 수정함). 보류 목록을 다시 열어 확인하세요.';
  END IF;

  UPDATE public.inbound_holds
  SET version = version + 1, loaded_by = v_member.member_name, loaded_at = NOW(), updated_at = NOW()
  WHERE id = p_id;

  RETURN public.fn_inbound_hold_json(p_id);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_load_inbound_hold(UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_load_inbound_hold(UUID, INTEGER) TO anon, authenticated, service_role;

-- 보류 삭제: 그 보류의 열린 발주만 취소한다. 이미 없으면 성공으로 본다(재시도 안전).
CREATE OR REPLACE FUNCTION public.rpc_delete_inbound_hold(p_id UUID, p_version INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_member public.app_members%ROWTYPE;
  v_hold public.inbound_holds%ROWTYPE;
  v_cancelled INTEGER;
BEGIN
  v_member := public.fn_require_admin();

  SELECT * INTO v_hold FROM public.inbound_holds WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', true, 'already_deleted', true, 'cancelled_orders', 0);
  END IF;
  IF p_version IS NULL OR v_hold.version <> p_version THEN
    RAISE EXCEPTION '보류 목록이 바뀌었습니다(다른 곳에서 불러가거나 수정함). 보류 목록을 다시 열어 확인하세요.';
  END IF;

  v_cancelled := public.fn_cancel_inbound_hold_orders(ARRAY[p_id]);
  DELETE FROM public.inbound_holds WHERE id = p_id;
  RETURN jsonb_build_object('success', true, 'already_deleted', false, 'cancelled_orders', v_cancelled);
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_delete_inbound_hold(UUID, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_delete_inbound_hold(UUID, INTEGER) TO anon, authenticated, service_role;

-- 주문서 작성 → 창고별 입고 보류 + 그 보류에 묶인 발주 등록.
-- p_holds: { "<창고>": { records, holdDate, createdLabel, admin } }
CREATE OR REPLACE FUNCTION public.rpc_submit_order_drafts_as_holds(
  p_by_warehouse JSONB,
  p_holds JSONB,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
DECLARE
  v_member public.app_members%ROWTYPE;
  v_cached JSONB;
  v_wh RECORD;
  v_meta JSONB;
  v_hold_id UUID;
  v_map JSONB := '{}'::JSONB;
  v_holds JSONB := '[]'::JSONB;
  v_apply JSONB;
  v_result JSONB;
BEGIN
  v_member := public.fn_require_admin();
  v_cached := public.fn_idempotency_lock(p_idempotency_key);
  IF v_cached IS NOT NULL THEN
    RETURN v_cached || jsonb_build_object('idempotent_replay', true);
  END IF;

  IF p_by_warehouse IS NULL OR jsonb_typeof(p_by_warehouse) <> 'object' OR p_by_warehouse = '{}'::JSONB THEN
    RAISE EXCEPTION '발주할 품목이 없습니다.';
  END IF;

  FOR v_wh IN SELECT UPPER(TRIM(key)) AS code, key AS raw_key FROM jsonb_object_keys(p_by_warehouse) AS key ORDER BY 1
  LOOP
    IF v_wh.code = 'MAIN' OR NOT EXISTS (SELECT 1 FROM public.warehouses WHERE code = v_wh.code) THEN
      RAISE EXCEPTION '발주 출발 창고가 올바르지 않습니다: %', v_wh.code;
    END IF;
    v_meta := COALESCE(p_holds -> v_wh.raw_key, p_holds -> v_wh.code, '{}'::JSONB);
    INSERT INTO public.inbound_holds (
      source_warehouse, target_warehouse, partner_name, admin_name, hold_date, created_label, records, created_by
    ) VALUES (
      v_wh.code, 'MAIN', v_wh.code,
      COALESCE(NULLIF(TRIM(COALESCE(v_meta->>'admin', '')), ''), v_member.member_name),
      v_meta->>'holdDate', v_meta->>'createdLabel',
      COALESCE(v_meta->'records', '[]'::JSONB), v_member.member_name
    ) RETURNING id INTO v_hold_id;
    v_map := v_map || jsonb_build_object(v_wh.code, v_hold_id);
  END LOOP;

  -- 기존 발주 등록(가용재고 검사 포함). 이 트랜잭션에서 넣은 발주(created_at = NOW())를 창고별 보류에 묶는다.
  v_apply := public.rpc_submit_warehouse_order_drafts_apply(p_by_warehouse, v_member.member_name);
  UPDATE public.pending_orders po
  SET inbound_hold_id = (v_map ->> po.from_warehouse)::UUID
  WHERE po.inbound_hold_id IS NULL
    AND po.created_at = NOW()
    AND po.to_warehouse = 'MAIN'
    AND po.status = 'PENDING'
    AND v_map ? po.from_warehouse;

  SELECT COALESCE(jsonb_agg(public.fn_inbound_hold_json(v.value::TEXT::UUID)), '[]'::JSONB) INTO v_holds
  FROM jsonb_each_text(v_map) AS v;

  v_result := jsonb_build_object('success', true, 'count', COALESCE((v_apply->>'count')::INT, 0), 'holds', v_holds);
  PERFORM public.fn_idempotency_store(p_idempotency_key, v_result);
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_submit_order_drafts_as_holds(JSONB, JSONB, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_submit_order_drafts_as_holds(JSONB, JSONB, TEXT) TO anon, authenticated, service_role;

-- 4) 입출고 래퍼: 입고는 불러온 입고 보류의 발주만 완료하고, 남은 발주를 취소한 뒤 보류를 지운다 ----------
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
  p_hold_refs JSONB DEFAULT NULL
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
    PERFORM set_config('wms.inbound_hold_ids', array_to_string(v_in_ids, ','), true);
  ELSE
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
    -- 입고하지 않은(줄인·지운) 수량은 그 주문서의 발주에서 취소하고 보류를 지운다.
    v_cancelled := public.fn_cancel_inbound_hold_orders(v_in_ids);
    DELETE FROM public.inbound_holds WHERE id = ANY (v_in_ids);
    PERFORM set_config('wms.inbound_hold_ids', '', true);
    v_result := v_result || jsonb_build_object('consumed_holds', cardinality(v_in_ids), 'cancelled_orders', v_cancelled);
  ELSE
    v_result := v_result || jsonb_build_object('consumed_holds', COALESCE((v_consumed->>'count')::INT, 0));
  END IF;

  PERFORM public.fn_idempotency_store(p_idempotency_key, v_result);
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.rpc_process_transaction(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_process_transaction(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB) TO anon, authenticated, service_role;

-- 5) 기존 함수 수정 (운영 정의에서 정확히 한 번 나오는 문장만 교체) -------------------------------
DO $$
DECLARE
  v_patch RECORD;
  v_def TEXT;
  v_hits INT;
BEGIN
  FOR v_patch IN
    SELECT * FROM (VALUES
      -- 입고확정: 열린 발주 = 불러온 주문서(보류)의 발주만. 보류 없이 입고하면 0 → 전량 가용재고 검사.
      ('public.rpc_process_transaction_apply(text,text,text,text,text,text,jsonb,text,text)'::regprocedure,
       E'          AND status IN (''PENDING'', ''IN_TRANSIT'');\n        IF v_req > v_open THEN',
       E'          AND status IN (''PENDING'', ''IN_TRANSIT'')\n          AND inbound_hold_id = ANY (public.fn_receipt_inbound_hold_ids());\n        IF v_req > v_open THEN'),
      ('public.rpc_process_transaction_apply(text,text,text,text,text,text,jsonb,text,text)'::regprocedure,
       E'        PERFORM public.fn_fifo_complete_pending(v_pending_wh, v_item_id, v_req);',
       E'        PERFORM public.fn_complete_hold_orders(v_pending_wh, v_item_id, v_req);'),
      -- 전표 수정으로 늘린 서브창고발 입고는 어느 주문서 것인지 모르므로 발주를 완료하지 않는다(아래 예약 검사가 막는다).
      ('public.rpc_update_transaction_records_apply(text,text,jsonb,text)'::regprocedure,
       E'      PERFORM public.fn_fifo_complete_pending(v_pending_src, v_key::UUID, v_more);',
       E'      NULL; -- 주문서별 발주는 그 보류를 불러와 제출할 때만 완료한다(20261219120000).')
    ) AS t(fn, old_text, new_text)
  LOOP
    v_def := pg_get_functiondef(v_patch.fn);
    v_hits := (length(v_def) - length(replace(v_def, v_patch.old_text, ''))) / length(v_patch.old_text);
    IF v_hits <> 1 THEN
      RAISE EXCEPTION '% 본문에서 바꿀 문장이 % 번 발견되었습니다(1번이어야 함): %', v_patch.fn, v_hits, v_patch.old_text;
    END IF;
    EXECUTE replace(v_def, v_patch.old_text, v_patch.new_text);
  END LOOP;
END;
$$;

-- 6) 예전 화면의 공용 발주 RPC는 막는다(주문서에 묶이지 않은 발주가 생기거나 다른 주문서 발주를 취소하지 않게) -------
CREATE OR REPLACE FUNCTION public.rpc_submit_warehouse_order_drafts(p_by_warehouse JSONB, p_admin TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
BEGIN
  RAISE EXCEPTION '[화면 새로고침 필요] 입고 보류(주문서)가 서버 저장 방식으로 바뀌었습니다. 화면을 새로고침(F5)한 뒤 다시 시도하세요.';
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_adjust_pending_inbound_orders(
  p_source_warehouse TEXT, p_items JSONB, p_admin TEXT DEFAULT NULL, p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
BEGIN
  RAISE EXCEPTION '[화면 새로고침 필요] 입고 보류(주문서)가 서버 저장 방식으로 바뀌었습니다. 화면을 새로고침(F5)한 뒤 다시 시도하세요.';
END;
$$;

CREATE OR REPLACE FUNCTION public.rpc_cancel_pending_inbound_orders(
  p_source_warehouse TEXT, p_items JSONB, p_idempotency_key TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public
AS $$
BEGIN
  RAISE EXCEPTION '[화면 새로고침 필요] 입고 보류(주문서)가 서버 저장 방식으로 바뀌었습니다. 화면을 새로고침(F5)한 뒤 다시 시도하세요.';
END;
$$;
