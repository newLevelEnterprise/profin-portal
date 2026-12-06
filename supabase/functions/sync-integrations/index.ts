import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { runPendingClassification } from "../_shared/classify-pending.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("SYNC_CRON_SECRET") || "";

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: {
    persistSession: false,
  },
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function normalizeResources(resources: unknown): string[] {
  if (!Array.isArray(resources)) {
    return ["open_finance", "erp"];
  }

  const allowed = new Set(["open_finance", "erp"]);

  return resources
    .map((item) => String(item || "").toLowerCase())
    .filter((item) => allowed.has(item));
}

async function invokeEdgeFunction(functionName: string, body: Record<string, unknown>) {
  const response = await fetch(`${SUPABASE_URL}/functions/v1/${functionName}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const text = await response.text();

  let data: unknown = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = {
      raw: text,
    };
  }

  if (!response.ok) {
    throw new Error(
      `Erro ao chamar ${functionName}: HTTP ${response.status} - ${text || response.statusText}`
    );
  }

  return data;
}

async function syncOpenFinanceForOrg(orgId: string) {
  // Atualizações bancárias (PATCH) e importação GET passaram a ser
  // responsabilidade exclusiva de pluggy-sync-worker. Este orquestrador
  // legado não dispara mais PATCH em massa.
  const { data: items, error } = await supabaseAdmin
    .from("pluggy_items")
    .select("id, pluggy_item_id, connector_name, status, sync_status, last_bank_update_success_at, last_import_at")
    .eq("org_id", orgId)
    .is("disconnected_at", null)
    .order("created_at", { ascending: false });

  if (error) {
    throw new Error(`Erro ao buscar pluggy_items: ${error.message}`);
  }

  return {
    total: (items || []).length,
    successCount: 0,
    errorCount: 0,
    skipped: true,
    reason: "open_finance_delegated_to_pluggy_sync_worker",
    results: (items || []).map((item) => ({
      pluggy_item_id: item.pluggy_item_id,
      connector_name: item.connector_name,
      sync_status: item.sync_status,
      last_bank_update_success_at: item.last_bank_update_success_at,
      last_import_at: item.last_import_at,
      success: true,
      delegated: true,
    })),
  };
}

async function syncErpForOrg(orgId: string) {
  const { data: integration } = await supabaseAdmin
    .from("integrations")
    .select("id")
    .eq("org_id", orgId)
    .or("provider.ilike.%erp%,name.ilike.%erp%,category.ilike.%erp%")
    .limit(1)
    .maybeSingle();

  const data = await invokeEdgeFunction("erp-sync", {
    orgId,
    org_id: orgId,
    integrationId: integration?.id || null,
    integration_id: integration?.id || null,
    resources: ["fornecedores", "tipos_despesa"],
    source: "sync-integrations",
  });

  return data;
}

async function getTargetOrgIds(orgIdFromBody: string | null) {
  if (orgIdFromBody) {
    return [orgIdFromBody];
  }

  const { data, error } = await supabaseAdmin
    .from("integrations")
    .select("org_id")
    .or("provider.ilike.%pluggy%,name.ilike.%pluggy%,provider.ilike.%erp%,name.ilike.%erp%,category.ilike.%erp%")
    .not("org_id", "is", null);

  if (error) {
    throw new Error(`Erro ao buscar organizações para sincronizar: ${error.message}`);
  }

  return [...new Set((data || []).map((item) => item.org_id).filter(Boolean))];
}

async function createRunLog(orgId: string | null, source: string, resources: string[]) {
  const { data, error } = await supabaseAdmin
    .from("integration_sync_runs")
    .insert({
      org_id: orgId,
      source,
      resources,
      status: "running",
    })
    .select("id")
    .single();

  if (error) {
    console.warn("Não foi possível criar log de sincronização:", error);
    return null;
  }

  return data?.id || null;
}

async function finishRunLog(
  id: string | null,
  status: "success" | "partial_success" | "error",
  result: unknown,
  errorMessage: string | null = null
) {
  if (!id) return;

  const { error } = await supabaseAdmin
    .from("integration_sync_runs")
    .update({
      status,
      finished_at: new Date().toISOString(),
      result,
      error_message: errorMessage,
    })
    .eq("id", id);

  if (error) {
    console.warn("Não foi possível finalizar log de sincronização:", error);
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  try {
    const body = await req.json().catch(() => ({}));

    const source = String(body.source || "manual");
    const resources = normalizeResources(body.resources);
    const orgIdFromBody = body.orgId || body.org_id || null;

    if (source === "cron") {
      const receivedSecret = req.headers.get("x-cron-secret") || "";

      if (!CRON_SECRET || receivedSecret !== CRON_SECRET) {
        return jsonResponse(
          {
            success: false,
            error: "Cron não autorizado.",
          },
          401
        );
      }
    }

    const orgIds = await getTargetOrgIds(orgIdFromBody);
    const runId = await createRunLog(orgIdFromBody, source, resources);

    const finalResult: Record<string, unknown> = {
      source,
      resources,
      orgs: [],
    };

    let totalErrors = 0;

    for (const orgId of orgIds) {
      const orgResult: Record<string, unknown> = {
        orgId,
      };

      if (resources.includes("open_finance")) {
        try {
          orgResult.open_finance = await syncOpenFinanceForOrg(orgId);
        } catch (err) {
          totalErrors += 1;
          orgResult.open_finance = {
            success: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }

        // A classificação usa o que a sincronização acabou de gravar.
        // Não depende de alguém estar com o navegador aberto.
        if (!orgResult.open_finance || (orgResult.open_finance as { success?: boolean }).success !== false) {
          try {
            const classification = await runPendingClassification(
              supabaseAdmin,
              SUPABASE_URL,
              SUPABASE_SERVICE_ROLE_KEY,
              orgId,
            );
            orgResult.classification = classification;
            if (classification.more && !classification.skipped) {
              const task = fetch(`${SUPABASE_URL}/functions/v1/scheduled-refresh`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
                  apikey: SUPABASE_SERVICE_ROLE_KEY,
                },
                body: JSON.stringify({ resume: true, chain: 1, org_id: orgId }),
              });
              const runtime = (globalThis as { EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void } }).EdgeRuntime;
              if (runtime?.waitUntil) runtime.waitUntil(task);
              else void task;
            }
          } catch (err) {
            orgResult.classification = {
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      }

      if (resources.includes("erp")) {
        const { data: orgRow } = await supabaseAdmin
          .from("organizations")
          .select("erp_payment_import_enabled")
          .eq("id", orgId)
          .maybeSingle();
        if (orgRow?.erp_payment_import_enabled !== true) {
          orgResult.erp = {
            skipped: true,
            reason: "importação do ERP desligada",
          };
        } else {
          try {
            orgResult.erp = await syncErpForOrg(orgId);
          } catch (err) {
            totalErrors += 1;
            orgResult.erp = {
              success: false,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
      }

      (finalResult.orgs as unknown[]).push(orgResult);
    }

    const status = totalErrors > 0 ? "partial_success" : "success";

    await finishRunLog(runId, status, finalResult);

    return jsonResponse({
      success: true,
      status,
      syncedAt: new Date().toISOString(),
      result: finalResult,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    return jsonResponse(
      {
        success: false,
        error: message,
      },
      500
    );
  }
});