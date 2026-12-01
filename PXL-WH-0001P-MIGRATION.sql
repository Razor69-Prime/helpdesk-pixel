-- PXL-WH-0001P: ONLY Daily Usage FINAL posts consumption to Inventory.
-- No historical backfill, no change to existing MR transactions.
BEGIN;
ALTER TABLE public.warehouse_usage_documents ADD COLUMN IF NOT EXISTS stock_posted_at timestamptz;
ALTER TABLE public.inventory_transactions DROP CONSTRAINT IF EXISTS inventory_transactions_transaction_type_check;
ALTER TABLE public.inventory_transactions ADD CONSTRAINT inventory_transactions_transaction_type_check
 CHECK (transaction_type IN ('RESTOCK','REQUEST','RETURN','OPNAME','MERGE_IN','MERGED_OUT','USAGE'));
CREATE OR REPLACE FUNCTION public.pxl_wh_finalize_usage_post(p_id bigint,p_revision integer,p_actor text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public AS $fn$
DECLARE
 d public.warehouse_usage_documents%rowtype;
 line jsonb; item public.inventory_items%rowtype; v_sku text; v_qty numeric(14,2);v_id uuid;
 v_notes text;v_wo text;v_count int:=0;
BEGIN
 SELECT * INTO d FROM public.warehouse_usage_documents WHERE id=p_id FOR UPDATE;
 IF d.id IS NULL THEN RAISE EXCEPTION 'Dokumen Daily Usage tidak ditemukan'; END IF;
 IF d.status<>'DRAFT' OR d.revision<>p_revision OR d.stock_posted_at IS NOT NULL THEN
  RAISE EXCEPTION 'Dokumen sudah FINAL, revisi berbeda, atau stok sudah diposting';
 END IF;
 -- No backdated stock write: preserves date-aware ledger balance_after semantics.
 IF d.usage_date<>(now() AT TIME ZONE 'Asia/Makassar')::date THEN
  RAISE EXCEPTION 'Finalisasi yang memotong stok hanya untuk tanggal hari ini (WITA). Tanggal historis memerlukan rekonsiliasi Warehouse.';
 END IF;
 -- Serialize FINAL for the same SO/WO and WITA day to prevent concurrent duplicate consumption.
 PERFORM pg_advisory_xact_lock(hashtext(d.source_key),hashtext(d.usage_date::text));
 IF jsonb_typeof(d.lines)<>'array' OR jsonb_array_length(d.lines)=0 OR jsonb_array_length(d.lines)>100 THEN
  RAISE EXCEPTION 'Dokumen harus mempunyai 1 sampai 100 material'; END IF;
 -- Existing historical MR stock issues may already contain the same physical material.
 -- Block ambiguous WO until Warehouse reconciles those legacy deductions.
 IF d.source_key LIKE 'so:%' THEN
   SELECT linked_wo_number INTO v_wo FROM public.sales_orders WHERE id=split_part(d.source_key,':',2)::uuid;
 ELSIF d.source_key LIKE 'wo:%' THEN
   SELECT wo_number INTO v_wo FROM public.tickets WHERE id=split_part(d.source_key,':',2)::uuid;
   IF v_wo IS NULL THEN SELECT wo_number INTO v_wo FROM public.crm_work_orders WHERE id=split_part(d.source_key,':',2)::uuid; END IF;
 END IF;
 IF nullif(v_wo,'') IS NOT NULL AND EXISTS(
   SELECT 1 FROM public.inventory_transactions tx
   WHERE tx.reference=v_wo AND tx.qty<0 AND tx.transaction_type IN ('REQUEST','PROJECT_MR_TAKE')
 ) THEN
   RAISE EXCEPTION 'WO mempunyai pengeluaran MR historis; rekonsiliasi Warehouse diperlukan sebelum Daily Usage memotong stok';
 END IF;
 v_notes:='Daily Usage FINAL · Dokumen #'||p_id::text;
 IF EXISTS(SELECT 1 FROM public.inventory_transactions WHERE notes=v_notes) THEN RAISE EXCEPTION 'Pemakaian ini sudah pernah memotong stok'; END IF;
 IF (SELECT count(*) FROM jsonb_array_elements(d.lines)) <>
    (SELECT count(distinct x->>'sku') FROM jsonb_array_elements(d.lines) AS x) THEN
  RAISE EXCEPTION 'SKU duplikat dalam dokumen Daily Usage'; END IF;
 FOR line IN SELECT value FROM jsonb_array_elements(d.lines) ORDER BY value->>'sku' LOOP
  v_sku:=nullif(trim(line->>'sku'),'');
  v_id:=nullif(line->>'inventory_item_id','')::uuid;
  v_qty:=nullif(line->>'qty_used','')::numeric;
  IF v_sku IS NULL OR v_sku NOT LIKE 'PX-%' OR v_id IS NULL OR v_qty IS NULL OR v_qty<=0 OR v_qty>1000000 THEN
   RAISE EXCEPTION 'Material, SKU resmi, atau USED tidak valid'; END IF;
  -- Prevent duplicate FINAL for the same WO/date/SKU (including legacy FINAL).
  IF EXISTS(
   SELECT 1 FROM public.warehouse_usage_documents other
   WHERE other.id<>d.id AND other.status='FINAL' AND other.source_key=d.source_key AND other.usage_date=d.usage_date
   AND EXISTS(SELECT 1 FROM jsonb_array_elements(other.lines) x WHERE x->>'sku'=v_sku)
  ) THEN RAISE EXCEPTION 'SKU % sudah FINAL pada SO/WO dan tanggal ini; periksa dokumen lama agar tidak double posting',v_sku;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.master_pricelist_inventory_map m WHERE m.source_key='MANUAL:PROBUS:'||v_sku AND m.inventory_item_id=v_id) THEN
   RAISE EXCEPTION 'SKU PROBUS % belum terhubung ke Inventory resmi',v_sku; END IF;
  SELECT * INTO item FROM public.inventory_items WHERE id=v_id FOR UPDATE;
  IF item.id IS NULL OR item.is_active IS NOT TRUE THEN RAISE EXCEPTION 'Item Inventory tidak aktif atau tidak ditemukan'; END IF;
  IF coalesce(item.stock,0)<v_qty THEN RAISE EXCEPTION 'Stok % tidak cukup: tersedia %, USED %; butuh rekonsiliasi sebelum FINAL',item.name,item.stock,v_qty; END IF;
  UPDATE public.inventory_items SET stock=stock-v_qty,updated_at=now() WHERE id=v_id;
  INSERT INTO public.inventory_transactions(item_id,transaction_type,qty,balance_after,reference,notes,created_by)
   VALUES(v_id,'USAGE',-v_qty,item.stock-v_qty,'WH-DOC-'||p_id::text,v_notes,coalesce(nullif(p_actor,''),'Warehouse'));
  v_count:=v_count+1;
 END LOOP;
 UPDATE public.warehouse_usage_documents SET status='FINAL',revision=revision+1,updated_at=now(),finalized_at=now(),finalized_by=p_actor,stock_posted_at=now()
  WHERE id=p_id RETURNING * INTO d;
 RETURN jsonb_build_object('ok',true,'document',to_jsonb(d),'posted_items',v_count,'stock_changed',true);
END;
$fn$;
-- Project MR take/return/use records only quantities; no stock writes.
create or replace function public.pxl_vnext_3b_apply_project_mr_movement(p_request_id uuid,p_movement_type text,p_items jsonb,p_actor text,p_actor_id text,p_idempotency_key text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare v_mr public.project_material_requests%rowtype; v_type text:=lower(trim(coalesce(p_movement_type,''))); v_op public.project_material_request_operations%rowtype; r jsonb; v_item public.project_material_request_items%rowtype; v_inv public.inventory_items%rowtype; v_item_id uuid; v_requested_inventory_id uuid; v_qty numeric(14,2); v_out numeric(14,2); v_net numeric(14,2); v_count integer:=0; v_result jsonb;
begin
  if nullif(trim(coalesce(p_idempotency_key,'')),'') is null then raise exception 'Idempotency key wajib diisi.'; end if;
  if v_type not in ('take','return','use') then raise exception 'Tipe movement MR Project tidak valid.'; end if;
  insert into public.project_material_request_operations(idempotency_key,project_material_request_id,movement_type,performed_by,performed_by_user_id)
  values(p_idempotency_key,p_request_id,v_type,p_actor,p_actor_id)
  on conflict(idempotency_key) do nothing
  returning * into v_op;
  if v_op.id is null then
    select * into v_op from public.project_material_request_operations where idempotency_key=p_idempotency_key for update;
    if v_op.project_material_request_id<>p_request_id or v_op.movement_type<>v_type then
      raise exception 'Idempotency key sudah digunakan untuk request atau movement berbeda.';
    end if;
    return coalesce(v_op.result_json,'{}'::jsonb) || jsonb_build_object('ok',true,'already_applied',true,'operation_id',v_op.id);
  end if;
  select * into v_mr from public.project_material_requests where id=p_request_id for update;
  if v_mr.id is null then raise exception 'MR Project tidak ditemukan.'; end if;
  if v_type='take' and v_mr.status not in ('approved','issued') then raise exception 'Material hanya dapat diambil setelah Approved.'; end if;
  if v_type in ('return','use') and v_mr.status<>'issued' then raise exception 'Return/Use hanya dapat dicatat setelah material Diambil.'; end if;
  if p_items is null or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items)<1 then raise exception 'Daftar movement material tidak valid.'; end if;
  for r in select value from jsonb_array_elements(p_items) loop
    v_item_id:=nullif(r->>'item_id','')::uuid; v_requested_inventory_id:=nullif(r->>'inventory_item_id','')::uuid; v_qty:=coalesce(nullif(r->>'qty','')::numeric,0);
    if v_item_id is null or v_qty<=0 then raise exception 'Item atau qty movement tidak valid.'; end if;
    select * into v_item from public.project_material_request_items where id=v_item_id and project_material_request_id=p_request_id for update;
    if v_item.id is null then raise exception 'Item MR Project tidak ditemukan.'; end if;
    v_out:=v_item.qty_taken-v_item.qty_returned-v_item.qty_used;
    if v_type='take' then
      if v_item.inventory_item_id is null then
        if v_requested_inventory_id is null then raise exception 'Pilih Inventory saat Take untuk identifikasi material, tanpa pemotongan stok.'; end if;
        select * into v_inv from public.inventory_items where id=v_requested_inventory_id and is_active=true for update;
        if v_inv.id is null then raise exception 'Item Inventory tidak ditemukan atau tidak aktif.'; end if;
        update public.project_material_request_items set inventory_item_id=v_requested_inventory_id,sku_snapshot=coalesce(sku_snapshot,v_inv.sku),updated_at=now() where id=v_item.id;
        v_item.inventory_item_id:=v_requested_inventory_id;
      else
        if v_requested_inventory_id is not null and v_item.inventory_item_id<>v_requested_inventory_id then raise exception 'Inventory untuk item MR Project yang sudah pernah Take tidak dapat diganti.'; end if;
        select * into v_inv from public.inventory_items where id=v_item.inventory_item_id and is_active=true for update;
        if v_inv.id is null then raise exception 'Item Inventory tidak ditemukan atau tidak aktif.'; end if;
      end if;
      if coalesce(v_inv.tracking_mode,'quantity')='serial' then raise exception 'Item serial belum didukung untuk movement MR Project tanpa serial number.'; end if;
      v_net:=v_item.qty_taken-v_item.qty_returned;
      if v_net+v_qty>v_item.qty_requested then raise exception 'Qty pengambilan melebihi sisa qty request.'; end if;
      update public.project_material_request_items set qty_taken=qty_taken+v_qty,updated_at=now() where id=v_item.id;
    elsif v_type='return' then
      if v_qty>v_out then raise exception 'Qty return melebihi outstanding material.'; end if;
      if v_item.inventory_item_id is null then raise exception 'Item MR Project belum terhubung ke Inventory.'; end if;
      select * into v_inv from public.inventory_items where id=v_item.inventory_item_id for update;
      if v_inv.id is null then raise exception 'Item Inventory tidak ditemukan.'; end if;
      if coalesce(v_inv.tracking_mode,'quantity')='serial' then raise exception 'Item serial belum didukung untuk movement MR Project tanpa serial number.'; end if;
      update public.project_material_request_items set qty_returned=qty_returned+v_qty,updated_at=now() where id=v_item.id;
    else
      if v_qty>v_out then raise exception 'Qty terpakai melebihi outstanding material.'; end if;
      update public.project_material_request_items set qty_used=qty_used+v_qty,updated_at=now() where id=v_item.id;
    end if;
    insert into public.project_material_request_movements(project_material_request_id,project_material_request_item_id,movement_type,qty,operation_id,performed_by,performed_by_user_id) values(p_request_id,v_item.id,v_type,v_qty,v_op.id,p_actor,p_actor_id);
    v_count:=v_count+1;
  end loop;
  if v_type='take' and v_mr.status='approved' then update public.project_material_requests set status='issued',updated_at=now() where id=p_request_id; end if;
  insert into public.project_material_request_history(project_material_request_id,event_type,from_status,to_status,actor,actor_user_id) values(p_request_id,'movement_'||v_type,v_mr.status,case when v_type='take' and v_mr.status='approved' then 'issued' else v_mr.status end,p_actor,p_actor_id);
  v_result:=jsonb_build_object('ok',true,'operation_id',v_op.id,'request_id',p_request_id,'movement_type',v_type,'item_count',v_count,'status',case when v_type='take' and v_mr.status='approved' then 'issued' else v_mr.status end);
  update public.project_material_request_operations set result_json=v_result where id=v_op.id;
  return v_result;
end; $$;


-- Retire legacy MR stock issue RPC to prevent direct PostgREST bypass.
REVOKE ALL ON FUNCTION public.inventory_issue_material_request(uuid,jsonb,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.inventory_issue_material_request(uuid,jsonb,text,text) FROM anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.pxl_wh_finalize_usage_post(bigint,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pxl_wh_finalize_usage_post(bigint,integer,text) TO service_role;
COMMIT;
NOTIFY pgrst,'reload schema';
