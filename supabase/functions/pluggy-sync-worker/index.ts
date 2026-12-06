import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { runPendingClassification } from "../_shared/classify-pending.ts";
import {
  createPluggyApiKey,
  hoursFromNow,
  isItemStillUpdating,
  parsePluggyError,
  pluggyGet,
  pluggyRequest,
  secondsFromNow,
  stringOrNull,
} from "../_shared/pluggy-client.ts";
import { importAccountsAndTransactions, importDateFrom } from "../_shared/pluggy-import.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type Settings = {
  bank_update_interval_hours: number;
  min_manual_interval_hours: number;
  patch_batch_size: number;
  patch_rate_limit_per_minute: number;
  import_batch_size: number;
  import_contingency_minutes: number;
  updating_stale_minutes: number;
  max_attempts: number;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return json({ ok: true });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const cronSecret = Deno.env.get("SYNC_CRON_SECRET") || "";
    const pluggyClientId = Deno.env.get("PLUGGY_CLIENT_ID") || "";
    const pluggyClientSecret = Deno.env.get("PLUGGY_CLIENT_SECRET") || "";

    const body = await req.json().catch(() => ({}));
    const source = String(body.source || "manual");
    const providedCron = req.headers.get("x-cron-secret") || "";
    const bearer = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const isService = bearer === serviceRoleKey;
    const isCron = !!cronSecret && providedCron === cronSecret;

    if (source === "cron" && !isCron) {
      return json({ error: "Cron não autorizado." }, 401);
    }
    if (!isCron && !isService) {
      return json({ error: "Não autorizado." }, 401);
    }

    if (!pluggyClientId || !pluggyClientSecret) {
      return json({ error: "Credenciais Pluggy ausentes." }, 500);
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false },
    });

    await supabase.rpc("pluggy_recover_stuck_sync");

    const { data: settingsRow } = await supabase
      .from("pluggy_sync_settings")
      .select("*")
      .eq("id", 1)
      .maybeSingle();

    const settings: Settings = {
      bank_update_interval_hours: Number(settingsRow?.bank_update_interval_hours ?? 8),
      min_manual_interval_hours: Number(settingsRow?.min_manual_interval_hours ?? 1),
      patch_batch_size: Number(settingsRow?.patch_batch_size ?? 10),
      patch_rate_limit_per_minute: Number(settingsRow?.patch_rate_limit_per_minute ?? 15),
      import_batch_size: Number(settingsRow?.import_batch_size ?? 20),
      import_contingency_minutes: Number(settingsRow?.import_contingency_minutes ?? 30),
      updating_stale_minutes: Number(settingsRow?.updating_stale_minutes ?? 45),
      max_attempts: Number(settingsRow?.max_attempts ?? 5),
    };

    const apiKey = await createPluggyApiKey(pluggyClientId, pluggyClientSecret);

    // Contigência: itens em updating há tempo demais → marcar import_pending / ler status remoto
    await reconcileUpdatingItems(supabase, apiKey, settings);

    const patchResult = await runPatchBatch(supabase, apiKey, settings);
    const importResult = await runImportBatch(supabase, apiKey, settings, supabaseUrl, serviceRoleKey);

    return json({
      ok: true,
      source,
      settings: {
        bank_update_interval_hours: settings.bank_update_interval_hours,
        patch_batch_size: settings.patch_batch_size,
        patch_rate_limit_per_minute: settings.patch_rate_limit_per_minute,
        import_batch_size: settings.import_batch_size,
      },
      patch: patchResult,
      import: importResult,
      at: new Date().toISOString(),
    });
  } catch (err) {
    console.error("pluggy-sync-worker error:", err instanceof Error ? err.message : String(err));
    return json({ ok: false, error: "Falha no worker Pluggy." }, 500);
  }
});

async function reconcileUpdatingItems(supabase: any, apiKey: string, settings: Settings) {
  const staleBefore = new Date(
    Date.now() - settings.updating_stale_minutes * 60_000,
  ).toISOString();

  const { data: updating } = await supabase
    .from("pluggy_items")
    .select("id, org_id, pluggy_item_id, last_patch_accepted_at, last_patch_requested_at, updated_at")
    .is("disconnected_at", null)
    .eq("sync_status", "updating")
    .limit(30);

  for (const item of updating || []) {
    try {
      const remote = await pluggyGet(apiKey, `/items/${item.pluggy_item_id}`);
      const lastUpdatedAt = stringOrNull(remote?.lastUpdatedAt);
      const still = isItemStillUpdating(remote);
      const acceptedAt = item.last_patch_accepted_at || item.last_patch_requested_at || item.updated_at;
      const isStale = !acceptedAt || acceptedAt < staleBefore;

      if (!still) {
        await supabase
          .from("pluggy_items")
          .update({
            status: remote?.status || null,
            execution_status: remote?.executionStatus || null,
            raw: remote || {},
            last_pluggy_updated_at: lastUpdatedAt,
            last_bank_update_success_at: lastUpdatedAt || new Date().toISOString(),
            last_triggered_by: stringOrNull(remote?.statusDetail?.triggeredBy) || "CLIENT",
            sync_status: "import_pending",
            sync_lock_until: null,
            sync_error: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
      } else if (isStale) {
        // Atualização pendurada além da janela: força reavaliação via import do que já existir.
        await supabase
          .from("pluggy_items")
          .update({
            status: remote?.status || null,
            execution_status: remote?.executionStatus || null,
            raw: remote || {},
            last_pluggy_updated_at: lastUpdatedAt,
            sync_status: "import_pending",
            sync_lock_until: null,
            sync_error: "Atualização remota excedeu o tempo esperado; importação de contingência.",
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
      } else {
        await supabase
          .from("pluggy_items")
          .update({
            status: remote?.status || null,
            execution_status: remote?.executionStatus || null,
            raw: remote || {},
            last_pluggy_updated_at: lastUpdatedAt,
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
      }
    } catch (err) {
      console.warn(
        "contingência status item falhou:",
        item.pluggy_item_id,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // Também detecta atualizações nativas da Pluggy em itens idle com lastUpdatedAt mais novo
  const { data: idleItems } = await supabase
    .from("pluggy_items")
    .select("id, pluggy_item_id, last_pluggy_updated_at, last_import_at, last_bank_update_success_at")
    .is("disconnected_at", null)
    .eq("sync_status", "idle")
    .order("updated_at", { ascending: true })
    .limit(15);

  for (const item of idleItems || []) {
    try {
      const remote = await pluggyGet(apiKey, `/items/${item.pluggy_item_id}`);
      const lastUpdatedAt = stringOrNull(remote?.lastUpdatedAt);
      if (!lastUpdatedAt) continue;

      const known = item.last_pluggy_updated_at || item.last_bank_update_success_at;
      if (!known || new Date(lastUpdatedAt) > new Date(known)) {
        const needsImport =
          !item.last_import_at ||
          new Date(lastUpdatedAt) > new Date(item.last_import_at);

        await supabase
          .from("pluggy_items")
          .update({
            status: remote?.status || null,
            execution_status: remote?.executionStatus || null,
            raw: remote || {},
            last_pluggy_updated_at: lastUpdatedAt,
            last_bank_update_success_at: lastUpdatedAt,
            last_triggered_by: "SYNC",
            sync_status: needsImport ? "import_pending" : "idle",
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
      }
    } catch {
      // ignore single-item poll errors
    }
  }
}

async function runPatchBatch(supabase: any, apiKey: string, settings: Settings) {
  const { data: claimed, error } = await supabase.rpc("pluggy_claim_patch_batch", {
    p_limit: settings.patch_batch_size,
  });
  if (error) {
    return { error: error.message, attempted: 0, accepted: 0, rejected: 0 };
  }

  let accepted = 0;
  let rejected = 0;
  let skippedBudget = 0;
  const details: Array<Record<string, unknown>> = [];

  for (const item of claimed || []) {
    const { data: budgetOk, error: budgetError } = await supabase.rpc(
      "pluggy_try_consume_patch_budget",
      { p_limit: settings.patch_rate_limit_per_minute },
    );

    if (budgetError || budgetOk !== true) {
      skippedBudget += 1;
      await supabase
        .from("pluggy_items")
        .update({
          sync_status: "idle",
          sync_lock_until: null,
          next_patch_eligible_at: secondsFromNow(30),
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.id);
      continue;
    }

    const result = await pluggyRequest(apiKey, "PATCH", `/items/${item.pluggy_item_id}`, {});

    if (result.ok) {
      accepted += 1;
      const remote = result.data || {};
      await supabase
        .from("pluggy_items")
        .update({
          sync_status: "updating",
          last_patch_accepted_at: new Date().toISOString(),
          next_patch_eligible_at: hoursFromNow(settings.min_manual_interval_hours),
          sync_attempts: 0,
          sync_error: null,
          sync_lock_until: new Date(
            Date.now() + settings.updating_stale_minutes * 60_000,
          ).toISOString(),
          status: remote?.status || "UPDATING",
          execution_status: remote?.executionStatus || "UPDATING",
          raw: Object.keys(remote).length ? remote : item.raw,
          last_triggered_by: "CLIENT",
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.id);
      details.push({ pluggy_item_id: item.pluggy_item_id, result: "accepted" });
      continue;
    }

    rejected += 1;
    const parsed = parsePluggyError(result.data, result.text);
    await handlePatchFailure(supabase, item, settings, result.status, parsed, result.retryAfterSec);
    details.push({
      pluggy_item_id: item.pluggy_item_id,
      result: "rejected",
      status: result.status,
      code: parsed.code,
    });
  }

  return {
    attempted: (claimed || []).length,
    accepted,
    rejected,
    skippedBudget,
    details,
  };
}

async function handlePatchFailure(
  supabase: any,
  item: any,
  settings: Settings,
  status: number,
  parsed: ReturnType<typeof parsePluggyError>,
  retryAfterSec: number | null,
) {
  const attempts = Number(item.sync_attempts || 0) + 1;
  const updates: Record<string, unknown> = {
    sync_attempts: attempts,
    sync_error: `${status}: ${parsed.code || "ERROR"}`.slice(0, 500),
    sync_lock_until: null,
    updated_at: new Date().toISOString(),
  };

  if (parsed.lastUpdatedAt) {
    updates.last_pluggy_updated_at = parsed.lastUpdatedAt;
  }

  if (status === 409 && parsed.code === "CLIENT_IS_UPDATING_BEFORE_ALLOWED_FREQUENCY") {
    const minHours = parsed.minHours || settings.min_manual_interval_hours;
    const base = parsed.lastUpdatedAt ? new Date(parsed.lastUpdatedAt).getTime() : Date.now();
    updates.next_patch_eligible_at = new Date(base + minHours * 3600_000).toISOString();
    updates.sync_status = "idle";
    if (parsed.lastUpdatedAt) {
      updates.last_bank_update_success_at = parsed.lastUpdatedAt;
      // Dados podem já estar frescos via auto-sync; agenda import se necessário
      updates.sync_status = "import_pending";
    }
  } else if (status === 429) {
    const waitSec = retryAfterSec && retryAfterSec > 0 ? retryAfterSec : 120;
    updates.sync_status = "idle";
    updates.next_patch_eligible_at = secondsFromNow(waitSec);
  } else if (
    parsed.code === "INVALID_CREDENTIALS" ||
    parsed.code === "USER_AUTHORIZATION_PENDING" ||
    parsed.code === "USER_AUTHORIZATION_NOT_GRANTED" ||
    String(parsed.message).toLowerCase().includes("consent")
  ) {
    updates.sync_status = "suspended";
    updates.sync_suspend_reason = parsed.code || "consent_or_credentials";
    updates.sync_suspended_until = hoursFromNow(24 * 7);
  } else if (
    String(parsed.message).toLowerCase().includes("monthly") ||
    String(parsed.code || "").includes("RATE_LIMIT") ||
    String(parsed.message).toLowerCase().includes("operational")
  ) {
    // Suspende até o próximo mês (aproximação MVP)
    const nextMonth = new Date();
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 1);
    nextMonth.setUTCHours(0, 0, 0, 0);
    updates.sync_status = "suspended";
    updates.sync_suspend_reason = "open_finance_monthly_limit";
    updates.sync_suspended_until = nextMonth.toISOString();
  } else if (attempts >= settings.max_attempts) {
    updates.sync_status = "suspended";
    updates.sync_suspend_reason = "max_attempts";
    updates.sync_suspended_until = hoursFromNow(6);
  } else {
    updates.sync_status = "error";
    updates.next_patch_eligible_at = hoursFromNow(1);
  }

  await supabase.from("pluggy_items").update(updates).eq("id", item.id);
}

async function runImportBatch(
  supabase: any,
  apiKey: string,
  settings: Settings,
  supabaseUrl: string,
  serviceRoleKey: string,
) {
  const { data: claimed, error } = await supabase.rpc("pluggy_claim_import_batch", {
    p_limit: settings.import_batch_size,
  });
  if (error) {
    return { error: error.message, imported: 0 };
  }

  let imported = 0;
  let failed = 0;
  const orgsToClassify = new Set<string>();

  for (const item of claimed || []) {
    try {
      let itemData: any = null;
      try {
        itemData = await pluggyGet(apiKey, `/items/${item.pluggy_item_id}`);
      } catch {
        itemData = item.raw || null;
      }

      if (itemData && isItemStillUpdating(itemData)) {
        await supabase
          .from("pluggy_items")
          .update({
            sync_status: "updating",
            status: itemData?.status || item.status,
            execution_status: itemData?.executionStatus || item.execution_status,
            raw: itemData,
            sync_lock_until: new Date(
              Date.now() + settings.updating_stale_minutes * 60_000,
            ).toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
        continue;
      }

      const dateFrom = importDateFrom(item.last_import_at);
      const result = await importAccountsAndTransactions({
        apiKey,
        supabaseAdmin: supabase,
        orgId: item.org_id,
        pluggyItemId: item.pluggy_item_id,
        itemData,
        dateFrom,
        maxPages: dateFrom ? 20 : 20,
      });

      const lastUpdatedAt =
        stringOrNull(itemData?.lastUpdatedAt) ||
        item.last_pluggy_updated_at ||
        new Date().toISOString();

      const hasErrors = result.transactionErrors.length > 0;
      await supabase
        .from("pluggy_items")
        .update({
          status: itemData?.status || item.status,
          execution_status: itemData?.executionStatus || item.execution_status,
          connector_name:
            itemData?.connector?.name || itemData?.connectorName || item.connector_name,
          raw: itemData || item.raw || {},
          last_sync_at: new Date().toISOString(),
          last_import_at: new Date().toISOString(),
          last_pluggy_updated_at: lastUpdatedAt,
          last_bank_update_success_at: lastUpdatedAt,
          sync_status: hasErrors ? "error" : "idle",
          sync_error: hasErrors
            ? JSON.stringify(result.transactionErrors.slice(0, 3)).slice(0, 500)
            : null,
          sync_attempts: 0,
          sync_lock_until: null,
          // Não empurra next_patch_eligible_at aqui: import GET não é PATCH.
          // A elegibilidade de PATCH continua baseada em last_bank_update_success_at
          // e last_patch_accepted_at (intervalo mínimo da Pluggy).
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.id);

      if (item.integration_id) {
        await supabase
          .from("integrations")
          .update({ status: "conectado", connected_at: new Date().toISOString() })
          .eq("id", item.integration_id);
      }

      imported += 1;
      orgsToClassify.add(item.org_id);
    } catch (err) {
      failed += 1;
      await supabase
        .from("pluggy_items")
        .update({
          sync_status: "error",
          sync_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          sync_attempts: Number(item.sync_attempts || 0) + 1,
          sync_lock_until: null,
          next_patch_eligible_at: hoursFromNow(1),
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.id);
    }
  }

  for (const orgId of orgsToClassify) {
    try {
      const classification = await runPendingClassification(
        supabase,
        supabaseUrl,
        serviceRoleKey,
        orgId,
      );
      if (classification.more && !classification.skipped) {
        const task = fetch(`${supabaseUrl}/functions/v1/scheduled-refresh`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${serviceRoleKey}`,
            apikey: serviceRoleKey,
          },
          body: JSON.stringify({ resume: true, chain: 1, org_id: orgId }),
        });
        const runtime = (globalThis as {
          EdgeRuntime?: { waitUntil: (p: Promise<unknown>) => void };
        }).EdgeRuntime;
        if (runtime?.waitUntil) runtime.waitUntil(task);
        else void task;
      }
    } catch (err) {
      console.warn(
        "classificação pós-import falhou:",
        orgId,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return {
    claimed: (claimed || []).length,
    imported,
    failed,
    classifiedOrgs: [...orgsToClassify],
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
