-- Ensure cash-flow classification writes bump updated_at so the dashboard
-- incremental IndexedDB sync can detect them via the primary watermark.
CREATE OR REPLACE FUNCTION public.apply_cashflow_classification(p_org_id uuid, p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_updated integer;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    return 0;
  end if;

  update pluggy_transactions t
  set
    cashflow_ignore            = (r.value->>'cashflow_ignore')::boolean,
    cashflow_ignore_reason     =  r.value->>'cashflow_ignore_reason',
    cashflow_type              =  r.value->>'cashflow_type',
    cashflow_effective_amount  = (r.value->>'cashflow_effective_amount')::numeric,
    cashflow_source            =  r.value->>'cashflow_source',
    counterparty_name          =  r.value->>'counterparty_name',
    counterparty_document      =  r.value->>'counterparty_document',
    counterparty_document_type =  r.value->>'counterparty_document_type',
    payment_method_label       =  r.value->>'payment_method_label',
    cashflow_computed_at       = now(),
    updated_at                 = now()
  from jsonb_array_elements(p_rows) as r(value)
  where t.id = (r.value->>'id')::uuid
    and t.org_id = p_org_id;

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$function$;
