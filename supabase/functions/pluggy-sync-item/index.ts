import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  createPluggyApiKey,
  hoursFromNow,
  isItemStillUpdating,
  pluggyGet,
  stringOrNull,
} from "../_shared/pluggy-client.ts";
import { importAccountsAndTransactions, importDateFrom } from "../_shared/pluggy-import.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({ ok: true });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Usuário não autenticado." }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseAnonKey = getEnvKey([
      "SUPABASE_ANON_KEY",
      "SUPABASE_PUBLISHABLE_KEY",
      "SUPABASE_PUBLISHABLE_KEYS",
    ]);
    const supabaseServiceRoleKey = getEnvKey([
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_SECRET_KEY",
      "SUPABASE_SECRET_KEYS",
    ]);
    const pluggyClientId = Deno.env.get("PLUGGY_CLIENT_ID");
    const pluggyClientSecret = Deno.env.get("PLUGGY_CLIENT_SECRET");

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      return json({ error: "Variáveis padrão do Supabase não encontradas." }, 500);
    }
    if (!pluggyClientId || !pluggyClientSecret) {
      return json({ error: "Credenciais Pluggy não configuradas nos Secrets." }, 500);
    }

    const body = await readJson(req);
    const action = String(body.action || body.mode || "import").toLowerCase();
    // connect = primeira importação completa após widget
    // import = GET incremental (permitido a usuários autenticados da org)
    // patch  = somente service role / worker (clientes não disparam update bancário)

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);
    const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    const isServiceRoleRequest = bearerToken === supabaseServiceRoleKey;

    if (action === "patch" && !isServiceRoleRequest) {
      return json({
        error: "Atualização bancária manual não é permitida. O processamento ocorre automaticamente.",
      }, 403);
    }

    let orgId: string | null = getBodyOrgId(body);
    let profileId: string | null = null;

    if (!isServiceRoleRequest) {
      const supabaseUser = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const {
        data: { user },
        error: userError,
      } = await supabaseUser.auth.getUser();
      if (userError || !user) return json({ error: "Sessão inválida." }, 401);

      const { data: profile, error: profileError } = await supabaseAdmin
        .from("profiles")
        .select("id, org_id, email")
        .eq("id", user.id)
        .single();
      if (profileError || !profile?.org_id) {
        return json({ error: "Perfil ou organização não encontrados." }, 403);
      }
      profileId = profile.id;
      orgId = profile.org_id;
      const requestedOrgId = getBodyOrgId(body);
      if (requestedOrgId && requestedOrgId !== orgId) {
        return json({ error: "Organização informada não pertence ao usuário autenticado." }, 403);
      }
    }

    let pluggyItemId = getBodyPluggyItemId(body);
    if (!orgId && pluggyItemId) {
      const { data: itemById } = await supabaseAdmin
        .from("pluggy_items")
        .select("org_id")
        .eq("pluggy_item_id", pluggyItemId)
        .limit(1)
        .maybeSingle();
      orgId = itemById?.org_id || null;
    }
    if (!orgId) {
      return json({ error: "Organização não informada." }, 400);
    }

    if (!pluggyItemId) {
      const { data: latestItem } = await supabaseAdmin
        .from("pluggy_items")
        .select("pluggy_item_id")
        .eq("org_id", orgId)
        .is("disconnected_at", null)
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      pluggyItemId = latestItem?.pluggy_item_id || null;
    }
    if (!pluggyItemId) {
      return json({ error: "Nenhum pluggyItemId encontrado para sincronizar." }, 400);
    }

    const { data: savedItem, error: savedItemError } = await supabaseAdmin
      .from("pluggy_items")
      .select("id, org_id, integration_id, pluggy_item_id, last_import_at, sync_status")
      .eq("org_id", orgId)
      .eq("pluggy_item_id", pluggyItemId)
      .maybeSingle();

    if (savedItemError) {
      return json({ error: "Erro ao validar item Pluggy.", details: savedItemError.message }, 500);
    }
    if (!savedItem) {
      return json({ error: "Item Pluggy não pertence à organização informada." }, 403);
    }

    // PATCH é exclusivo do worker; este endpoint rejeita patch de usuário acima.
    if (action === "patch") {
      return json({
        error: "Use pluggy-sync-worker para solicitações PATCH.",
      }, 400);
    }

    const apiKey = await createPluggyApiKey(pluggyClientId, pluggyClientSecret);
    let itemData: any = null;
    try {
      itemData = await pluggyGet(apiKey, `/items/${pluggyItemId}`);
    } catch (err) {
      return json({
        ok: false,
        error: "Não foi possível consultar o item na Pluggy.",
        details: err instanceof Error ? err.message : String(err),
      }, 502);
    }

    // Conexão inicial: se ainda estiver criando, espera um pouco (somente connect)
    if (action === "connect" && isItemStillUpdating(itemData)) {
      for (let i = 0; i < 8; i += 1) {
        await sleep(3000);
        itemData = await pluggyGet(apiKey, `/items/${pluggyItemId}`);
        if (!isItemStillUpdating(itemData)) break;
      }
    }

    const dateFrom = action === "connect"
      ? (getBodyDateFrom(body) || null)
      : (getBodyDateFrom(body) || importDateFrom(savedItem.last_import_at));

    await supabaseAdmin
      .from("pluggy_items")
      .update({
        sync_status: "importing",
        sync_lock_until: new Date(Date.now() + 5 * 60_000).toISOString(),
        status: itemData?.status || null,
        execution_status: itemData?.executionStatus || null,
        connector_name: itemData?.connector?.name || itemData?.connectorName || null,
        raw: itemData || {},
        last_pluggy_updated_at: stringOrNull(itemData?.lastUpdatedAt),
        updated_at: new Date().toISOString(),
      })
      .eq("id", savedItem.id);

    const importResult = await importAccountsAndTransactions({
      apiKey,
      supabaseAdmin,
      orgId,
      pluggyItemId,
      itemData,
      dateFrom,
      maxPages: 20,
    });

    const finishedAt = new Date().toISOString();
    const hasTransactionErrors = importResult.transactionErrors.length > 0;
    const lastUpdatedAt = stringOrNull(itemData?.lastUpdatedAt) || finishedAt;

    await supabaseAdmin
      .from("pluggy_items")
      .update({
        status: itemData?.status || null,
        execution_status: itemData?.executionStatus || null,
        connector_name: itemData?.connector?.name || itemData?.connectorName || null,
        raw: itemData || {},
        last_sync_at: finishedAt,
        last_import_at: finishedAt,
        last_pluggy_updated_at: lastUpdatedAt,
        last_bank_update_success_at: lastUpdatedAt,
        sync_status: hasTransactionErrors ? "error" : "idle",
        sync_error: hasTransactionErrors
          ? JSON.stringify(importResult.transactionErrors.slice(0, 3)).slice(0, 500)
          : null,
        sync_lock_until: null,
        updated_at: finishedAt,
        last_error: hasTransactionErrors
          ? JSON.stringify(importResult.transactionErrors.slice(0, 3))
          : null,
      })
      .eq("id", savedItem.id);

    if (savedItem.integration_id) {
      await supabaseAdmin
        .from("integrations")
        .update({ status: "conectado", connected_at: finishedAt })
        .eq("id", savedItem.integration_id);
    } else {
      await supabaseAdmin
        .from("integrations")
        .update({ status: "conectado", connected_at: finishedAt })
        .eq("org_id", orgId)
        .eq("provider", "pluggy");
    }

    const syncStatus = hasTransactionErrors ? "partial_success" : "success";

    return json({
      ok: true,
      success: true,
      status: syncStatus,
      action,
      source: isServiceRoleRequest ? "service_role" : "user_session",
      orgId,
      userId: profileId,
      pluggyItemId,
      itemUpdateStarted: false,
      itemUpdateError: null,
      itemStatus: itemData?.status || null,
      itemExecutionStatus: itemData?.executionStatus || null,
      accountsSynced: importResult.accountsSynced,
      transactionsSynced: importResult.transactionsSynced,
      transactionErrors: importResult.transactionErrors,
      warnings: hasTransactionErrors
        ? ["Uma ou mais contas tiveram erro ao sincronizar transações."]
        : [],
      message: syncStatus === "success"
        ? "Dados Pluggy importados com sucesso."
        : "Importação Pluggy parcial.",
      syncedAt: finishedAt,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return json({
      ok: false,
      success: false,
      error: "Erro inesperado ao sincronizar item Pluggy.",
    }, 500);
  }
});

function getBodyOrgId(body: Record<string, unknown>): string | null {
  return (
    stringOrNull(body.orgId) ||
    stringOrNull(body.org_id) ||
    stringOrNull(body.organizationId) ||
    null
  );
}

function getBodyPluggyItemId(body: Record<string, unknown>): string | null {
  return (
    stringOrNull(body.pluggyItemId) ||
    stringOrNull(body.pluggy_item_id) ||
    stringOrNull(body.itemId) ||
    stringOrNull(body.item_id) ||
    null
  );
}

function getBodyDateFrom(body: Record<string, unknown>): string | null {
  return (
    stringOrNull(body.dateFrom) ||
    stringOrNull(body.from) ||
    stringOrNull(body.from_date) ||
    null
  );
}

function getEnvKey(names: string[]): string | undefined {
  for (const name of names) {
    const raw = Deno.env.get(name);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "string") return parsed;
      if (parsed?.default && typeof parsed.default === "string") return parsed.default;
      const firstStringValue = Object.values(parsed).find((value) => typeof value === "string");
      if (typeof firstStringValue === "string") return firstStringValue;
    } catch {
      return raw;
    }
  }
  return undefined;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
