-- Pluggy sync architecture (MVP)
-- Separates bank update (PATCH), import (GET) and classification.
-- Adds per-connection control fields, settings, webhook dedupe and rate budget.

-- 1) Configurable settings (single row)
CREATE TABLE IF NOT EXISTS public.pluggy_sync_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  bank_update_interval_hours numeric NOT NULL DEFAULT 8
    CHECK (bank_update_interval_hours >= 1),
  min_manual_interval_hours numeric NOT NULL DEFAULT 1
    CHECK (min_manual_interval_hours >= 1),
  patch_batch_size integer NOT NULL DEFAULT 10
    CHECK (patch_batch_size BETWEEN 1 AND 15),
  patch_rate_limit_per_minute integer NOT NULL DEFAULT 15
    CHECK (patch_rate_limit_per_minute BETWEEN 1 AND 20),
  import_batch_size integer NOT NULL DEFAULT 20
    CHECK (import_batch_size BETWEEN 1 AND 50),
  import_contingency_minutes integer NOT NULL DEFAULT 30
    CHECK (import_contingency_minutes BETWEEN 5 AND 180),
  updating_stale_minutes integer NOT NULL DEFAULT 45
    CHECK (updating_stale_minutes BETWEEN 10 AND 240),
  max_attempts integer NOT NULL DEFAULT 5
    CHECK (max_attempts BETWEEN 1 AND 20),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.pluggy_sync_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.pluggy_sync_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "org members can read pluggy_sync_settings" ON public.pluggy_sync_settings;
CREATE POLICY "org members can read pluggy_sync_settings"
  ON public.pluggy_sync_settings
  FOR SELECT
  TO authenticated
  USING (true);

-- 2) Per-connection sync control on pluggy_items
ALTER TABLE public.pluggy_items
  ADD COLUMN IF NOT EXISTS last_patch_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_patch_accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_bank_update_success_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_import_at timestamptz,
  ADD COLUMN IF NOT EXISTS next_patch_eligible_at timestamptz,
  ADD COLUMN IF NOT EXISTS sync_status text NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS sync_error text,
  ADD COLUMN IF NOT EXISTS sync_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sync_suspended_until timestamptz,
  ADD COLUMN IF NOT EXISTS sync_suspend_reason text,
  ADD COLUMN IF NOT EXISTS last_pluggy_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_triggered_by text,
  ADD COLUMN IF NOT EXISTS sync_lock_until timestamptz,
  ADD COLUMN IF NOT EXISTS last_webhook_event_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pluggy_items_sync_status_check'
  ) THEN
    ALTER TABLE public.pluggy_items
      ADD CONSTRAINT pluggy_items_sync_status_check
      CHECK (sync_status IN (
        'idle',
        'patch_requested',
        'updating',
        'import_pending',
        'importing',
        'error',
        'suspended'
      ));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_pluggy_items_sync_worker
  ON public.pluggy_items (sync_status, next_patch_eligible_at, disconnected_at)
  WHERE disconnected_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_pluggy_items_import_pending
  ON public.pluggy_items (sync_status, last_bank_update_success_at)
  WHERE disconnected_at IS NULL;

-- Backfill from existing raw/last_sync without inventing bank-update success
UPDATE public.pluggy_items
SET
  last_import_at = COALESCE(last_import_at, last_sync_at),
  last_pluggy_updated_at = COALESCE(
    last_pluggy_updated_at,
    NULLIF(raw->>'lastUpdatedAt', '')::timestamptz
  ),
  last_bank_update_success_at = COALESCE(
    last_bank_update_success_at,
    NULLIF(raw->>'lastUpdatedAt', '')::timestamptz
  ),
  next_patch_eligible_at = COALESCE(
    next_patch_eligible_at,
    now()
  ),
  sync_status = CASE
    WHEN sync_status IS NULL OR sync_status = '' THEN 'idle'
    ELSE sync_status
  END
WHERE disconnected_at IS NULL;

-- 3) Webhook event dedupe
CREATE TABLE IF NOT EXISTS public.pluggy_webhook_events (
  event_id text PRIMARY KEY,
  event_name text NOT NULL,
  pluggy_item_id text,
  org_id uuid,
  triggered_by text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  status text NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processed', 'ignored', 'error'))
);

CREATE INDEX IF NOT EXISTS idx_pluggy_webhook_events_received
  ON public.pluggy_webhook_events (received_at DESC);

ALTER TABLE public.pluggy_webhook_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "org members can read pluggy_webhook_events" ON public.pluggy_webhook_events;
CREATE POLICY "org members can read pluggy_webhook_events"
  ON public.pluggy_webhook_events
  FOR SELECT
  TO authenticated
  USING (
    org_id IS NULL OR org_id = public.current_org_id()
  );

-- 4) Shared PATCH rate budget (per UTC minute)
CREATE TABLE IF NOT EXISTS public.pluggy_patch_rate_budget (
  minute_bucket timestamptz PRIMARY KEY,
  patch_count integer NOT NULL DEFAULT 0 CHECK (patch_count >= 0)
);

ALTER TABLE public.pluggy_patch_rate_budget ENABLE ROW LEVEL SECURITY;

-- 5) Claim helpers (security definer; used by workers with service role)
CREATE OR REPLACE FUNCTION public.pluggy_try_consume_patch_budget(p_limit integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_bucket timestamptz := date_trunc('minute', now());
  v_count integer;
BEGIN
  INSERT INTO public.pluggy_patch_rate_budget (minute_bucket, patch_count)
  VALUES (v_bucket, 0)
  ON CONFLICT (minute_bucket) DO NOTHING;

  UPDATE public.pluggy_patch_rate_budget
  SET patch_count = patch_count + 1
  WHERE minute_bucket = v_bucket
    AND patch_count < GREATEST(p_limit, 1)
  RETURNING patch_count INTO v_count;

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.pluggy_claim_patch_batch(p_limit integer DEFAULT 10)
RETURNS SETOF public.pluggy_items
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_interval_hours numeric;
  v_min_hours numeric;
  v_max_attempts integer;
BEGIN
  SELECT bank_update_interval_hours, min_manual_interval_hours, max_attempts
    INTO v_interval_hours, v_min_hours, v_max_attempts
  FROM public.pluggy_sync_settings
  WHERE id = 1;

  v_interval_hours := COALESCE(v_interval_hours, 8);
  v_min_hours := COALESCE(v_min_hours, 1);
  v_max_attempts := COALESCE(v_max_attempts, 5);

  RETURN QUERY
  WITH picked AS (
    SELECT i.id
    FROM public.pluggy_items i
    JOIN public.integrations g
      ON g.org_id = i.org_id
     AND g.provider = 'pluggy'
     AND COALESCE(g.enabled, false) = true
    WHERE i.disconnected_at IS NULL
      AND COALESCE(i.status, '') NOT IN (
        'disconnected', 'desconectado', 'deleted', 'removido', 'revoked', 'revogado', 'error_disconnected'
      )
      AND (i.sync_suspended_until IS NULL OR i.sync_suspended_until <= now())
      AND (i.sync_lock_until IS NULL OR i.sync_lock_until <= now())
      AND i.sync_status IN ('idle', 'error')
      AND i.sync_attempts < v_max_attempts
      AND (i.next_patch_eligible_at IS NULL OR i.next_patch_eligible_at <= now())
      AND COALESCE(
            i.last_bank_update_success_at,
            i.last_pluggy_updated_at,
            to_timestamp(0)
          ) <= (now() - (v_interval_hours::text || ' hours')::interval)
      AND (
            i.last_patch_accepted_at IS NULL
            OR i.last_patch_accepted_at <= (now() - (v_min_hours::text || ' hours')::interval)
          )
      AND COALESCE(i.status, '') NOT IN ('UPDATING', 'CREATING', 'LOGIN_IN_PROGRESS')
      AND COALESCE(i.execution_status, '') NOT IN ('UPDATING', 'CREATING', 'RUNNING', 'LOGIN_IN_PROGRESS')
    ORDER BY COALESCE(i.last_bank_update_success_at, i.last_pluggy_updated_at, i.created_at) ASC NULLS FIRST
    LIMIT GREATEST(p_limit, 1)
    FOR UPDATE OF i SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.pluggy_items i
    SET
      sync_status = 'patch_requested',
      last_patch_requested_at = now(),
      sync_lock_until = now() + interval '2 minutes',
      sync_error = null,
      updated_at = now()
    FROM picked
    WHERE i.id = picked.id
    RETURNING i.*
  )
  SELECT * FROM claimed;
END;
$$;

CREATE OR REPLACE FUNCTION public.pluggy_claim_import_batch(p_limit integer DEFAULT 20)
RETURNS SETOF public.pluggy_items
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT i.id
    FROM public.pluggy_items i
    WHERE i.disconnected_at IS NULL
      AND i.sync_status IN ('import_pending')
      AND (i.sync_lock_until IS NULL OR i.sync_lock_until <= now())
    ORDER BY COALESCE(i.last_bank_update_success_at, i.updated_at) ASC
    LIMIT GREATEST(p_limit, 1)
    FOR UPDATE OF i SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.pluggy_items i
    SET
      sync_status = 'importing',
      sync_lock_until = now() + interval '5 minutes',
      updated_at = now()
    FROM picked
    WHERE i.id = picked.id
    RETURNING i.*
  )
  SELECT * FROM claimed;
END;
$$;

-- Recover stuck locks / orphan sync runs
CREATE OR REPLACE FUNCTION public.pluggy_recover_stuck_sync()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_items integer := 0;
  v_runs integer := 0;
  v_stale_minutes integer;
BEGIN
  SELECT updating_stale_minutes INTO v_stale_minutes
  FROM public.pluggy_sync_settings WHERE id = 1;
  v_stale_minutes := COALESCE(v_stale_minutes, 45);

  UPDATE public.pluggy_items
  SET
    sync_status = CASE
      WHEN sync_status IN ('patch_requested', 'updating') THEN 'import_pending'
      WHEN sync_status = 'importing' THEN 'import_pending'
      ELSE sync_status
    END,
    sync_lock_until = NULL,
    sync_error = COALESCE(sync_error, 'Recuperado após lock expirado'),
    updated_at = now()
  WHERE disconnected_at IS NULL
    AND sync_lock_until IS NOT NULL
    AND sync_lock_until < now() - interval '1 minute'
    AND sync_status IN ('patch_requested', 'updating', 'importing');
  GET DIAGNOSTICS v_items = ROW_COUNT;

  -- Items stuck updating without lock expiry but older than stale window
  UPDATE public.pluggy_items
  SET
    sync_status = 'import_pending',
    sync_lock_until = NULL,
    updated_at = now()
  WHERE disconnected_at IS NULL
    AND sync_status = 'updating'
    AND COALESCE(last_patch_accepted_at, last_patch_requested_at, updated_at)
        < now() - make_interval(mins => v_stale_minutes);

  UPDATE public.integration_sync_runs
  SET
    status = 'error',
    finished_at = now(),
    error_message = COALESCE(error_message, 'Marcado como erro: execução órfã (running sem finished_at)')
  WHERE status = 'running'
    AND finished_at IS NULL
    AND started_at < now() - interval '10 minutes';
  GET DIAGNOSTICS v_runs = ROW_COUNT;

  RETURN jsonb_build_object('recovered_items', v_items, 'recovered_runs', v_runs);
END;
$$;

REVOKE ALL ON FUNCTION public.pluggy_try_consume_patch_budget(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pluggy_claim_patch_batch(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pluggy_claim_import_batch(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.pluggy_recover_stuck_sync() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.pluggy_try_consume_patch_budget(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.pluggy_claim_patch_batch(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.pluggy_claim_import_batch(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.pluggy_recover_stuck_sync() TO service_role;

-- 6) Cron helper for the new minute worker
CREATE OR REPLACE FUNCTION public.trigger_pluggy_sync_worker()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'vault'
AS $$
DECLARE
  v_project_url text;
  v_publishable text;
  v_cron_secret text;
BEGIN
  SELECT decrypted_secret INTO v_project_url
    FROM vault.decrypted_secrets WHERE name = 'project_url' LIMIT 1;
  SELECT decrypted_secret INTO v_publishable
    FROM vault.decrypted_secrets WHERE name = 'publishable_key' LIMIT 1;
  SELECT decrypted_secret INTO v_cron_secret
    FROM vault.decrypted_secrets WHERE name = 'sync_cron_secret' LIMIT 1;

  IF v_project_url IS NULL OR v_publishable IS NULL OR v_cron_secret IS NULL THEN
    RAISE WARNING 'trigger_pluggy_sync_worker: missing vault secrets — skipping';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := v_project_url || '/functions/v1/pluggy-sync-worker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_publishable,
      'x-cron-secret', v_cron_secret
    ),
    body := jsonb_build_object('source', 'cron'),
    timeout_milliseconds := 120000
  );
END;
$$;

-- 7) Replace old weekday-only sync cron with daily minute worker;
--    keep classification refresh but run every day.
DO $$
BEGIN
  -- Disable / unschedule previous hourly PATCH orchestrator
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sync-integrations-hourly-weekdays') THEN
    PERFORM cron.unschedule('sync-integrations-hourly-weekdays');
  END IF;

  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'dashboard-refresh-hourly') THEN
    PERFORM cron.unschedule('dashboard-refresh-hourly');
  END IF;

  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'pluggy-sync-worker-every-minute') THEN
    PERFORM cron.unschedule('pluggy-sync-worker-every-minute');
  END IF;

  PERFORM cron.schedule(
    'pluggy-sync-worker-every-minute',
    '* * * * *',
    $cron$SELECT public.trigger_pluggy_sync_worker()$cron$
  );

  PERFORM cron.schedule(
    'dashboard-refresh-hourly',
    '10 * * * *',
    $cron$SELECT public.trigger_scheduled_refresh()$cron$
  );
END $$;

-- Snapshot note for rollback: previous jobs were
-- sync-integrations-hourly-weekdays: 0 * * * 1-5
-- dashboard-refresh-hourly: 10 * * * 1-5
