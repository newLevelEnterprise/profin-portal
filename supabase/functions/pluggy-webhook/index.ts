import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { runPendingClassification } from "../_shared/classify-pending.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-pluggy-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function scheduleClassificationAfterSync(
  supabaseAdmin: ReturnType<typeof createClient>,
  supabaseUrl: string,
  serviceRoleKey: string,
  orgId: string,
) {
  const task = (async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await runPendingClassification(supabaseAdmin, supabaseUrl, serviceRoleKey, orgId);
      if (result.skipped && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 15_000));
        continue;
      }
      if (result.more && !result.skipped) {
        await fetch(`${supabaseUrl}/functions/v1/scheduled-refresh`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${serviceRoleKey}`,
            apikey: serviceRoleKey,
          },
          body: JSON.stringify({ resume: true, chain: 1, org_id: orgId }),
        });
      }
      return;
    }
  })().catch((err) => console.error("classificação pós-sincronização:", err));

  const runtime = (globalThis as { EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(task);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return json({ ok: true });
  }

  if (req.method !== "POST") {
    return json({ error: "Método não permitido." }, 405);
  }

  try {
    const expectedSecret = Deno.env.get("PLUGGY_WEBHOOK_SECRET");

    if (!expectedSecret) {
      return json({ error: "PLUGGY_WEBHOOK_SECRET não configurado." }, 500);
    }

    const url = new URL(req.url);
    const querySecret = url.searchParams.get("secret");
    const headerSecret = req.headers.get("x-pluggy-webhook-secret");

    if (querySecret !== expectedSecret && headerSecret !== expectedSecret) {
      return json({ error: "Webhook secret inválido." }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseServiceRoleKey = getEnvKey([
      "SUPABASE_SERVICE_ROLE_KEY",
      "SUPABASE_SECRET_KEY",
      "SUPABASE_SECRET_KEYS",
    ]);

    const pluggyClientId = Deno.env.get("PLUGGY_CLIENT_ID");
    const pluggyClientSecret = Deno.env.get("PLUGGY_CLIENT_SECRET");

    if (!supabaseUrl || !supabaseServiceRoleKey) {
      return json({ error: "Variáveis padrão do Supabase não encontradas." }, 500);
    }

    if (!pluggyClientId || !pluggyClientSecret) {
      return json({ error: "Credenciais Pluggy não configuradas." }, 500);
    }

    const body = await readJson(req);
    const eventName = getWebhookEventName(body);
    const normalizedEvent = eventName.toLowerCase();
    const pluggyItemId = extractPluggyItemId(body);
    const eventId =
      stringOrNull(body.eventId) ||
      stringOrNull((body.data as Record<string, unknown> | undefined)?.eventId) ||
      null;
    const triggeredBy =
      stringOrNull(body.triggeredBy) ||
      stringOrNull((body.data as Record<string, unknown> | undefined)?.triggeredBy) ||
      null;
    const payloadClientId =
      stringOrNull(body.clientId) ||
      stringOrNull((body.data as Record<string, unknown> | undefined)?.clientId) ||
      null;

    if (payloadClientId && pluggyClientId && payloadClientId !== pluggyClientId) {
      return json({ ok: true, ignored: true, reason: "clientId não pertence a esta aplicação." });
    }

    console.log(
      "Pluggy webhook recebido:",
      JSON.stringify({
        event: eventName,
        eventId,
        pluggyItemId,
        triggeredBy,
      })
    );

    if (!pluggyItemId) {
      return json({
        ok: true,
        ignored: true,
        reason: "Webhook sem itemId.",
        event: eventName,
      });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    if (eventId) {
      const { data: existingEvent } = await supabaseAdmin
        .from("pluggy_webhook_events")
        .select("event_id, status")
        .eq("event_id", eventId)
        .maybeSingle();

      if (existingEvent?.status === "processed" || existingEvent?.status === "ignored") {
        return json({
          ok: true,
          deduped: true,
          eventId,
          event: eventName,
        });
      }

      if (!existingEvent) {
        await supabaseAdmin.from("pluggy_webhook_events").insert({
          event_id: eventId,
          event_name: eventName || "unknown",
          pluggy_item_id: pluggyItemId,
          triggered_by: triggeredBy,
          payload: {
            event: eventName,
            eventId,
            itemId: pluggyItemId,
            triggeredBy,
            accountId: stringOrNull(body.accountId),
          },
          status: "received",
        });
      }
    }

    if (isItemDeletedEvent(eventName)) {
      const deletedResult = await markPluggyItemAsDeleted({
        supabaseAdmin,
        pluggyItemId,
        webhookBody: body,
        reason: "Item removido pela Pluggy via webhook.",
      });

      return json({
        ok: true,
        source: "pluggy-webhook",
        event: eventName,
        pluggyItemId,
        action: "marked_deleted_without_remote_lookup",
        result: deletedResult,
      });
    }

    const apiKey = await createPluggyApiKey(pluggyClientId, pluggyClientSecret);

    if (normalizedEvent.includes("transactions/created")) {
      const itemContext = await resolvePluggyItemContext({
        apiKey,
        supabaseAdmin,
        pluggyItemId,
        webhookBody: body,
      });

      if (!itemContext?.org_id) {
        return json(
          {
            ok: false,
            accepted: true,
            event: eventName,
            pluggyItemId,
            error: "Item Pluggy ainda não encontrado localmente para salvar transações criadas.",
          },
          202
        );
      }

      const accountId = stringOrNull(body.accountId);
      const createdTransactionsLink = stringOrNull(body.createdTransactionsLink);

      if (!accountId || !createdTransactionsLink) {
        return json({
          ok: true,
          ignored: true,
          event: eventName,
          pluggyItemId,
          reason: "transactions/created sem accountId ou createdTransactionsLink.",
        });
      }

      const syncResult = await syncTransactionsFromCreatedLink({
        apiKey,
        supabaseAdmin,
        orgId: itemContext.org_id,
        pluggyItemId,
        accountId,
        createdTransactionsLink,
      });

      scheduleClassificationAfterSync(supabaseAdmin, supabaseUrl, supabaseServiceRoleKey, itemContext.org_id);
      if (eventId) {
        await supabaseAdmin
          .from("pluggy_webhook_events")
          .update({ status: "processed", processed_at: new Date().toISOString(), org_id: itemContext.org_id })
          .eq("event_id", eventId);
      }

      return json({
        ok: true,
        source: "pluggy-webhook",
        event: eventName,
        eventId,
        pluggyItemId,
        accountId,
        syncedFromCreatedTransactionsLink: true,
        syncResult: {
          totalTransactions: syncResult?.totalTransactions,
        },
      });
    }

    if (normalizedEvent.includes("transactions/updated")) {
      const itemContext = await resolvePluggyItemContext({
        apiKey,
        supabaseAdmin,
        pluggyItemId,
        webhookBody: body,
      });

      if (!itemContext?.org_id) {
        return json(
          {
            ok: false,
            accepted: true,
            event: eventName,
            pluggyItemId,
            error: "Item Pluggy ainda não encontrado localmente para atualizar transações.",
          },
          202
        );
      }

      const accountId = stringOrNull(body.accountId);
      const transactionIds = extractTransactionIds(body);

      if (!accountId || transactionIds.length === 0) {
        return json({
          ok: true,
          ignored: true,
          event: eventName,
          pluggyItemId,
          reason: "transactions/updated sem accountId ou transactionIds.",
        });
      }

      const syncResult = await syncTransactionsByIds({
        apiKey,
        supabaseAdmin,
        orgId: itemContext.org_id,
        pluggyItemId,
        accountId,
        transactionIds,
      });

      scheduleClassificationAfterSync(supabaseAdmin, supabaseUrl, supabaseServiceRoleKey, itemContext.org_id);
      if (eventId) {
        await supabaseAdmin
          .from("pluggy_webhook_events")
          .update({ status: "processed", processed_at: new Date().toISOString(), org_id: itemContext.org_id })
          .eq("event_id", eventId);
      }

      return json({
        ok: true,
        source: "pluggy-webhook",
        event: eventName,
        eventId,
        pluggyItemId,
        accountId,
        syncedFromTransactionIds: true,
        syncResult: {
          totalTransactions: syncResult?.totalTransactions,
        },
      });
    }

    if (normalizedEvent.includes("transactions/deleted")) {
      const itemContext = await findExistingPluggyItem({
        supabaseAdmin,
        pluggyItemId,
      });

      if (!itemContext?.org_id) {
        return json({
          ok: true,
          ignored: true,
          event: eventName,
          pluggyItemId,
          reason: "Item local não encontrado para marcar transações deletadas.",
        });
      }

      const transactionIds = extractTransactionIds(body);

      const deleteResult = await markTransactionsAsDeleted({
        supabaseAdmin,
        orgId: itemContext.org_id,
        pluggyItemId,
        transactionIds,
        webhookBody: body,
      });

      return json({
        ok: true,
        source: "pluggy-webhook",
        event: eventName,
        pluggyItemId,
        markedTransactionsAsDeleted: true,
        deleteResult,
      });
    }

    let itemData: Record<string, any> | null = null;

    try {
      itemData = await pluggyGet(apiKey, `/items/${pluggyItemId}`);
    } catch (err) {
      if (isPluggyItemNotFoundError(err)) {
        const deletedResult = await markPluggyItemAsDeleted({
          supabaseAdmin,
          pluggyItemId,
          webhookBody: body,
          reason: String(err),
        });

        return json({
          ok: true,
          source: "pluggy-webhook",
          event: eventName,
          pluggyItemId,
          action: "item_not_found_marked_deleted",
          result: deletedResult,
        });
      }

      throw err;
    }

    const savedItem = await findOrCreatePluggyItem({
      supabaseAdmin,
      pluggyItemId,
      itemData,
      webhookBody: body,
    });

    if (!savedItem?.org_id) {
      return json(
        {
          ok: false,
          accepted: true,
          error: "Não foi possível identificar a organização do item Pluggy.",
          event: eventName,
          pluggyItemId,
          itemData,
        },
        202
      );
    }

    const webhookError = extractWebhookError(body);
    const shouldSync = shouldSyncTransactionsForEvent(eventName, itemData);

    await updatePluggyItemFromWebhook({
      supabaseAdmin,
      orgId: savedItem.org_id,
      pluggyItemId,
      itemData,
      webhookBody: body,
      lastError: webhookError,
      preserveDisconnectedAt: true,
    });

    const lastUpdatedAt = stringOrNull(itemData?.lastUpdatedAt);
    const isUpdatedEvent =
      normalizedEvent.includes("item/updated") ||
      normalizedEvent.includes("item.updated") ||
      normalizedEvent.includes("login_succeeded");
    const isErrorEvent =
      normalizedEvent.includes("item/error") ||
      normalizedEvent.includes("item.error") ||
      normalizedEvent.includes("waiting_user_input") ||
      normalizedEvent.includes("waiting_user_action") ||
      normalizedEvent.includes("login_error");

    if (isErrorEvent) {
      const suspendConsent =
        String(webhookError || itemData?.error?.code || "")
          .toUpperCase()
          .includes("AUTHORIZATION") ||
        String(itemData?.status || "").toUpperCase() === "LOGIN_ERROR" ||
        String(itemData?.status || "").toUpperCase() === "WAITING_USER_INPUT";

      await supabaseAdmin
        .from("pluggy_items")
        .update({
          sync_status: suspendConsent ? "suspended" : "error",
          sync_suspend_reason: suspendConsent ? "consent_or_credentials" : "item_error",
          sync_suspended_until: suspendConsent
            ? new Date(Date.now() + 7 * 24 * 3600_000).toISOString()
            : null,
          sync_error: (webhookError || stringOrNull(itemData?.error?.message) || "item_error")?.slice(0, 500),
          last_triggered_by: triggeredBy,
          last_webhook_event_id: eventId,
          updated_at: new Date().toISOString(),
        })
        .eq("org_id", savedItem.org_id)
        .eq("pluggy_item_id", pluggyItemId);

      if (eventId) {
        await supabaseAdmin
          .from("pluggy_webhook_events")
          .update({ status: "processed", processed_at: new Date().toISOString(), org_id: savedItem.org_id })
          .eq("event_id", eventId);
      }

      return json({
        ok: true,
        source: "pluggy-webhook",
        event: eventName,
        pluggyItemId,
        synced: false,
        reason: "Evento de erro registrado; atualizações suspensas se aplicável.",
      });
    }

    if (isUpdatedEvent && lastUpdatedAt) {
      await supabaseAdmin
        .from("pluggy_items")
        .update({
          last_pluggy_updated_at: lastUpdatedAt,
          last_bank_update_success_at: lastUpdatedAt,
          last_triggered_by: triggeredBy || "SYNC",
          last_webhook_event_id: eventId,
          sync_status: "import_pending",
          sync_error: null,
          sync_suspended_until: null,
          sync_suspend_reason: null,
          sync_lock_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq("org_id", savedItem.org_id)
        .eq("pluggy_item_id", pluggyItemId);
    }

    if (!shouldSync) {
      if (eventId) {
        await supabaseAdmin
          .from("pluggy_webhook_events")
          .update({ status: "ignored", processed_at: new Date().toISOString(), org_id: savedItem.org_id })
          .eq("event_id", eventId);
      }
      return json({
        ok: true,
        source: "pluggy-webhook",
        event: eventName,
        pluggyItemId,
        itemStatus: itemData?.status || null,
        itemExecutionStatus: itemData?.executionStatus || null,
        synced: false,
        reason: "Evento não exige sincronização de contas/transações.",
      });
    }

    const syncResult = await syncPluggyItem({
      apiKey,
      supabaseAdmin,
      orgId: savedItem.org_id,
      pluggyItemId,
      itemData,
    });

    await supabaseAdmin
      .from("pluggy_items")
      .update({
        last_import_at: new Date().toISOString(),
        last_sync_at: new Date().toISOString(),
        last_pluggy_updated_at: lastUpdatedAt || new Date().toISOString(),
        last_bank_update_success_at: lastUpdatedAt || new Date().toISOString(),
        sync_status: "idle",
        sync_lock_until: null,
        last_triggered_by: triggeredBy,
        last_webhook_event_id: eventId,
        updated_at: new Date().toISOString(),
      })
      .eq("org_id", savedItem.org_id)
      .eq("pluggy_item_id", pluggyItemId);

    scheduleClassificationAfterSync(supabaseAdmin, supabaseUrl, supabaseServiceRoleKey, savedItem.org_id);

    if (eventId) {
      await supabaseAdmin
        .from("pluggy_webhook_events")
        .update({ status: "processed", processed_at: new Date().toISOString(), org_id: savedItem.org_id })
        .eq("event_id", eventId);
    }

    return json({
      ok: true,
      source: "pluggy-webhook",
      event: eventName,
      eventId,
      triggeredBy,
      pluggyItemId,
      itemStatus: itemData?.status || null,
      itemExecutionStatus: itemData?.executionStatus || null,
      synced: true,
      directSync: {
        accountsSynced: syncResult?.accountsSynced,
        transactionsSynced: syncResult?.transactionsSynced,
      },
    });
  } catch (err) {
    console.error("Erro pluggy-webhook:", err instanceof Error ? err.message : "unknown");

    return json(
      {
        error: "Erro inesperado no webhook Pluggy.",
      },
      500
    );
  }
});

async function resolvePluggyItemContext(args: {
  apiKey: string;
  supabaseAdmin: ReturnType<typeof createClient>;
  pluggyItemId: string;
  webhookBody: Record<string, unknown>;
}): Promise<{ org_id: string; integration_id?: string | null } | null> {
  const existingItem = await findExistingPluggyItem({
    supabaseAdmin: args.supabaseAdmin,
    pluggyItemId: args.pluggyItemId,
  });

  if (existingItem?.org_id) {
    return existingItem;
  }

  let itemData: Record<string, any> | null = null;

  try {
    itemData = await pluggyGet(args.apiKey, `/items/${args.pluggyItemId}`);
  } catch (err) {
    if (isPluggyItemNotFoundError(err)) {
      return null;
    }

    throw err;
  }

  return await findOrCreatePluggyItem({
    supabaseAdmin: args.supabaseAdmin,
    pluggyItemId: args.pluggyItemId,
    itemData,
    webhookBody: args.webhookBody,
  });
}

async function findExistingPluggyItem(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  pluggyItemId: string;
}): Promise<{ org_id: string; integration_id?: string | null } | null> {
  const { data, error } = await args.supabaseAdmin
    .from("pluggy_items")
    .select("org_id, integration_id")
    .eq("pluggy_item_id", args.pluggyItemId)
    .maybeSingle();

  if (error) {
    throw new Error(`Erro ao buscar item Pluggy existente: ${error.message}`);
  }

  return data || null;
}

async function findOrCreatePluggyItem(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  pluggyItemId: string;
  itemData: Record<string, any>;
  webhookBody: Record<string, unknown>;
}): Promise<{ org_id: string; integration_id?: string | null } | null> {
  const { data: existingItem, error: existingError } = await args.supabaseAdmin
    .from("pluggy_items")
    .select("org_id, integration_id, pluggy_item_id")
    .eq("pluggy_item_id", args.pluggyItemId)
    .maybeSingle();

  if (existingError) {
    throw new Error(`Erro ao buscar pluggy_items: ${existingError.message}`);
  }

  if (existingItem?.org_id) {
    return existingItem;
  }

  const clientUserId =
    stringOrNull(args.itemData?.clientUserId) ||
    stringOrNull(args.webhookBody?.clientUserId) ||
    stringOrNull((args.webhookBody?.item as Record<string, unknown> | undefined)?.clientUserId) ||
    stringOrNull((args.webhookBody?.data as Record<string, unknown> | undefined)?.clientUserId) ||
    stringOrNull((args.webhookBody?.payload as Record<string, unknown> | undefined)?.clientUserId);

  if (!clientUserId || !clientUserId.includes(":")) {
    return null;
  }

  const [orgId, userId] = clientUserId.split(":");

  const { data: integration } = await args.supabaseAdmin
    .from("integrations")
    .select("id")
    .eq("org_id", orgId)
    .eq("provider", "pluggy")
    .maybeSingle();

  const { error: insertError } = await args.supabaseAdmin.from("pluggy_items").upsert(
    {
      org_id: orgId,
      integration_id: integration?.id || null,
      user_id: userId || null,
      pluggy_item_id: args.pluggyItemId,
      client_user_id: clientUserId,
      connector_name: args.itemData?.connector?.name || args.itemData?.connectorName || null,
      status: args.itemData?.status || null,
      execution_status: args.itemData?.executionStatus || null,
      raw: buildRawPayload(args.itemData, args.webhookBody),
      disconnected_at: null,
      last_error: null,
      updated_at: new Date().toISOString(),
    },
    {
      onConflict: "org_id,pluggy_item_id",
    }
  );

  if (insertError) {
    throw new Error(`Erro ao criar pluggy_items via webhook: ${insertError.message}`);
  }

  return {
    org_id: orgId,
    integration_id: integration?.id || null,
  };
}

async function updatePluggyItemFromWebhook(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  itemData: Record<string, any>;
  webhookBody: Record<string, unknown>;
  lastError: string | null;
  preserveDisconnectedAt?: boolean;
}) {
  const updatePayload: Record<string, unknown> = {
    status: args.itemData?.status || null,
    execution_status: args.itemData?.executionStatus || null,
    connector_name: args.itemData?.connector?.name || args.itemData?.connectorName || null,
    raw: buildRawPayload(args.itemData, args.webhookBody),
    updated_at: new Date().toISOString(),
    last_error: args.lastError,
  };

  if (!args.preserveDisconnectedAt) {
    updatePayload.disconnected_at = null;
  }

  const { error } = await args.supabaseAdmin
    .from("pluggy_items")
    .update(updatePayload)
    .eq("org_id", args.orgId)
    .eq("pluggy_item_id", args.pluggyItemId);

  if (error) {
    throw new Error(`Erro ao atualizar pluggy_items: ${error.message}`);
  }
}

async function markPluggyItemAsDeleted(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  pluggyItemId: string;
  webhookBody: Record<string, unknown>;
  reason: string;
}) {
  const now = new Date().toISOString();

  const { data: existingItem, error: existingError } = await args.supabaseAdmin
    .from("pluggy_items")
    .select("org_id, integration_id, pluggy_item_id")
    .eq("pluggy_item_id", args.pluggyItemId)
    .maybeSingle();

  if (existingError) {
    throw new Error(`Erro ao buscar item para marcar como deletado: ${existingError.message}`);
  }

  if (!existingItem) {
    return {
      found: false,
      message: "Item não existia localmente; webhook aceito sem criar novo registro.",
    };
  }

  const { error: updateError } = await args.supabaseAdmin
    .from("pluggy_items")
    .update({
      status: "deleted",
      execution_status: "deleted",
      disconnected_at: now,
      updated_at: now,
      last_error: args.reason,
      raw: {
        webhook: args.webhookBody,
        deletedByWebhook: true,
        deletedAt: now,
      },
    })
    .eq("pluggy_item_id", args.pluggyItemId);

  if (updateError) {
    throw new Error(`Erro ao marcar item como deletado: ${updateError.message}`);
  }

  return {
    found: true,
    org_id: existingItem.org_id,
    integration_id: existingItem.integration_id,
  };
}

async function syncPluggyItem(args: {
  apiKey: string;
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  itemData: Record<string, any>;
}) {
  const accountsResponse = await pluggyGet(
    args.apiKey,
    `/accounts?itemId=${encodeURIComponent(args.pluggyItemId)}`
  );

  const accounts = Array.isArray(accountsResponse?.results)
    ? accountsResponse.results
    : Array.isArray(accountsResponse)
      ? accountsResponse
      : [];

  const now = new Date().toISOString();

  const accountRows = accounts.map((account: Record<string, unknown>) => ({
    org_id: args.orgId,
    pluggy_item_id: args.pluggyItemId,
    pluggy_account_id: String(account.id),

    type: stringOrNull(account.type),
    subtype: stringOrNull(account.subtype),
    name: stringOrNull(account.name),
    marketing_name: stringOrNull(account.marketingName),
    number: stringOrNull(account.number),
    owner: extractOwner(account.owner),

    balance: extractBalance(account),
    currency_code: stringOrNull(account.currencyCode),

    raw: account,
    updated_at: now,
  }));

  if (accountRows.length > 0) {
    const { error: accountsError } = await args.supabaseAdmin
      .from("pluggy_accounts")
      .upsert(accountRows, {
        onConflict: "org_id,pluggy_account_id",
      });

    if (accountsError) {
      throw new Error(`Erro ao salvar contas: ${accountsError.message}`);
    }
  }

  let totalTransactions = 0;
  const transactionErrors: Array<Record<string, unknown>> = [];

  for (const account of accounts) {
    const accountId = String(account.id);

    const result = await syncTransactionsForAccount({
      apiKey: args.apiKey,
      supabaseAdmin: args.supabaseAdmin,
      orgId: args.orgId,
      pluggyItemId: args.pluggyItemId,
      accountId,
    });

    totalTransactions += result.totalTransactions;

    if (result.error) {
      transactionErrors.push({
        accountId,
        error: result.error,
      });
    }
  }

  const lastError =
    transactionErrors.length > 0
      ? JSON.stringify(transactionErrors.slice(0, 3))
      : null;

  await args.supabaseAdmin
    .from("pluggy_items")
    .update({
      status: args.itemData?.status || null,
      execution_status: args.itemData?.executionStatus || null,
      connector_name: args.itemData?.connector?.name || args.itemData?.connectorName || null,
      raw: args.itemData || {},
      last_sync_at: now,
      updated_at: now,
      last_error: lastError,
    })
    .eq("org_id", args.orgId)
    .eq("pluggy_item_id", args.pluggyItemId);

  await args.supabaseAdmin
    .from("integrations")
    .update({
      status: "conectado",
      connected_at: now,
    })
    .eq("org_id", args.orgId)
    .eq("provider", "pluggy");

  return {
    accountsSynced: accountRows.length,
    transactionsSynced: totalTransactions,
    transactionErrors,
  };
}

async function syncTransactionsForAccount(args: {
  apiKey: string;
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  accountId: string;
}): Promise<{ totalTransactions: number; error?: string }> {
  try {
    let after: string | null = null;
    let totalTransactions = 0;
    let page = 0;
    const maxPages = 20;

    do {
      page += 1;

      const url = new URL("https://api.pluggy.ai/v2/transactions");
      url.searchParams.set("accountId", args.accountId);

      if (after) {
        url.searchParams.set("after", after);
      }

      const data = await pluggyGet(args.apiKey, url.toString());
      const transactions = Array.isArray(data?.results) ? data.results : [];

      await upsertPluggyTransactions({
        supabaseAdmin: args.supabaseAdmin,
        orgId: args.orgId,
        pluggyItemId: args.pluggyItemId,
        accountId: args.accountId,
        transactions,
      });

      totalTransactions += transactions.length;

      if (data?.next) {
        const nextUrl = new URL(data.next, "https://api.pluggy.ai");
        after = nextUrl.searchParams.get("after");
      } else {
        after = null;
      }
    } while (after && page < maxPages);

    return { totalTransactions };
  } catch (err) {
    return {
      totalTransactions: 0,
      error: String(err),
    };
  }
}

async function syncTransactionsFromCreatedLink(args: {
  apiKey: string;
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  accountId: string;
  createdTransactionsLink: string;
}): Promise<{ totalTransactions: number; pages: number }> {
  let nextUrl: string | null = args.createdTransactionsLink;
  let totalTransactions = 0;
  let pages = 0;
  const maxPages = 50;

  while (nextUrl && pages < maxPages) {
    pages += 1;

    const data = await pluggyGet(args.apiKey, nextUrl);
    const transactions = Array.isArray(data?.results) ? data.results : [];

    await upsertPluggyTransactions({
      supabaseAdmin: args.supabaseAdmin,
      orgId: args.orgId,
      pluggyItemId: args.pluggyItemId,
      accountId: args.accountId,
      transactions,
    });

    totalTransactions += transactions.length;

    nextUrl = typeof data?.next === "string" && data.next ? data.next : null;
  }

  await touchPluggyItemSync({
    supabaseAdmin: args.supabaseAdmin,
    orgId: args.orgId,
    pluggyItemId: args.pluggyItemId,
  });

  return {
    totalTransactions,
    pages,
  };
}

async function syncTransactionsByIds(args: {
  apiKey: string;
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  accountId: string;
  transactionIds: string[];
}): Promise<{ totalTransactions: number; errors: Array<Record<string, unknown>> }> {
  const transactions: Record<string, unknown>[] = [];
  const errors: Array<Record<string, unknown>> = [];

  for (const transactionId of args.transactionIds) {
    try {
      const tx = await pluggyGetTransactionById(args.apiKey, transactionId);
      transactions.push(tx);
    } catch (err) {
      errors.push({
        transactionId,
        error: String(err),
      });
    }
  }

  await upsertPluggyTransactions({
    supabaseAdmin: args.supabaseAdmin,
    orgId: args.orgId,
    pluggyItemId: args.pluggyItemId,
    accountId: args.accountId,
    transactions,
  });

  await touchPluggyItemSync({
    supabaseAdmin: args.supabaseAdmin,
    orgId: args.orgId,
    pluggyItemId: args.pluggyItemId,
    lastError: errors.length > 0 ? JSON.stringify(errors.slice(0, 3)) : null,
  });

  return {
    totalTransactions: transactions.length,
    errors,
  };
}

async function pluggyGetTransactionById(
  apiKey: string,
  transactionId: string
): Promise<Record<string, unknown>> {
  try {
    return await pluggyGet(apiKey, `/transactions/${encodeURIComponent(transactionId)}`);
  } catch (firstErr) {
    try {
      return await pluggyGet(apiKey, `/v2/transactions/${encodeURIComponent(transactionId)}`);
    } catch {
      throw firstErr;
    }
  }
}

async function upsertPluggyTransactions(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  accountId: string;
  transactions: Record<string, unknown>[];
}) {
  const rows = args.transactions.map((tx) => ({
    org_id: args.orgId,
    pluggy_item_id: args.pluggyItemId,
    pluggy_account_id: args.accountId,
    pluggy_transaction_id: String(tx.id),

    date: stringOrNull(tx.date)?.slice(0, 10) || null,
    description: stringOrNull(tx.description),
    amount: numberOrNull(tx.amount),
    currency_code: stringOrNull(tx.currencyCode),

    type: stringOrNull(tx.type),
    status: stringOrNull(tx.status),
    category: stringOrNull(tx.category),
    category_id: stringOrNull(tx.categoryId),

    raw: tx,
    updated_at: new Date().toISOString(),
  }));

  if (rows.length === 0) return;

  const { error } = await args.supabaseAdmin
    .from("pluggy_transactions")
    .upsert(rows, {
      onConflict: "org_id,pluggy_transaction_id",
    });

  if (error) {
    throw new Error(`Erro ao salvar transações Pluggy: ${error.message}`);
  }
}

async function markTransactionsAsDeleted(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  transactionIds: string[];
  webhookBody: Record<string, unknown>;
}) {
  if (args.transactionIds.length === 0) {
    return {
      total: 0,
      updated: 0,
    };
  }

  const now = new Date().toISOString();

  const { data, error } = await args.supabaseAdmin
    .from("pluggy_transactions")
    .update({
      status: "DELETED",
      raw: {
        deletedByWebhook: true,
        webhook: args.webhookBody,
        deletedAt: now,
      },
      updated_at: now,
    })
    .eq("org_id", args.orgId)
    .eq("pluggy_item_id", args.pluggyItemId)
    .in("pluggy_transaction_id", args.transactionIds)
    .select("pluggy_transaction_id");

  if (error) {
    throw new Error(`Erro ao marcar transações como deletadas: ${error.message}`);
  }

  await touchPluggyItemSync({
    supabaseAdmin: args.supabaseAdmin,
    orgId: args.orgId,
    pluggyItemId: args.pluggyItemId,
  });

  return {
    total: args.transactionIds.length,
    updated: data?.length || 0,
  };
}

async function touchPluggyItemSync(args: {
  supabaseAdmin: ReturnType<typeof createClient>;
  orgId: string;
  pluggyItemId: string;
  lastError?: string | null;
}) {
  const now = new Date().toISOString();

  const { error } = await args.supabaseAdmin
    .from("pluggy_items")
    .update({
      last_sync_at: now,
      updated_at: now,
      last_error: args.lastError ?? null,
    })
    .eq("org_id", args.orgId)
    .eq("pluggy_item_id", args.pluggyItemId);

  if (error) {
    throw new Error(`Erro ao atualizar last_sync_at do item Pluggy: ${error.message}`);
  }
}

function shouldSyncTransactionsForEvent(
  eventName: string,
  itemData: Record<string, any> | null
): boolean {
  const event = eventName.toLowerCase();

  if (
    event.includes("transactions/created") ||
    event.includes("transactions/updated") ||
    event.includes("transactions/deleted")
  ) {
    return false;
  }

  if (
    event.includes("item/deleted") ||
    event.includes("item.error") ||
    event.includes("item/error") ||
    event.includes("waiting_user_input") ||
    event.includes("waiting_mfa") ||
    event.includes("login_error")
  ) {
    return false;
  }

  const status = String(itemData?.status || "").toLowerCase();
  const executionStatus = String(itemData?.executionStatus || "").toLowerCase();

  if (
    ["deleted", "disconnected", "revoked"].includes(status) ||
    ["error", "failed", "login_error", "waiting_user_input", "waiting_mfa"].includes(executionStatus)
  ) {
    return false;
  }

  return (
    event.includes("account") ||
    event.includes("login_succeeded") ||
    event.includes("item/updated") ||
    event.includes("item.created") ||
    event.includes("item/created")
  );
}

function isItemDeletedEvent(eventName: string): boolean {
  const event = eventName.toLowerCase();

  return (
    event.includes("item/deleted") ||
    event.includes("item.deleted")
  );
}

function isPluggyItemNotFoundError(err: unknown): boolean {
  const message = String(err);

  return (
    message.includes("ITEM_NOT_FOUND") ||
    message.toLowerCase().includes("item not found")
  );
}

function getWebhookEventName(body: Record<string, unknown>): string {
  return (
    stringOrNull(body.event) ||
    stringOrNull(body.type) ||
    stringOrNull(body.eventName) ||
    stringOrNull((body.data as Record<string, unknown> | undefined)?.event) ||
    stringOrNull((body.payload as Record<string, unknown> | undefined)?.event) ||
    "unknown"
  );
}

function extractWebhookError(body: Record<string, unknown>): string | null {
  const candidates = [
    body.error,
    body.message,
    body.code,
    body.errorCode,
    body.statusDetail,
    (body.item as Record<string, unknown> | undefined)?.error,
    (body.item as Record<string, unknown> | undefined)?.errorCode,
    (body.data as Record<string, unknown> | undefined)?.error,
    (body.data as Record<string, unknown> | undefined)?.message,
    (body.payload as Record<string, unknown> | undefined)?.error,
    (body.payload as Record<string, unknown> | undefined)?.message,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;

    if (typeof candidate === "object") {
      return JSON.stringify(candidate);
    }

    const text = stringOrNull(candidate);

    if (text) return text;
  }

  return null;
}

async function createPluggyApiKey(clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch("https://api.pluggy.ai/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      clientId,
      clientSecret,
    }),
  });

  if (!res.ok) {
    throw new Error(`Falha ao autenticar na Pluggy: ${await res.text()}`);
  }

  const data = await res.json();

  if (!data?.apiKey) {
    throw new Error("Pluggy não retornou apiKey.");
  }

  return data.apiKey;
}

async function pluggyGet(apiKey: string, path: string): Promise<any> {
  const url = path.startsWith("http") ? path : `https://api.pluggy.ai${path}`;

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-API-KEY": apiKey,
    },
  });

  if (!res.ok) {
    throw new Error(`Erro Pluggy GET ${path}: ${await res.text()}`);
  }

  return await res.json();
}

function extractPluggyItemId(body: Record<string, unknown>): string | null {
  const direct =
    stringOrNull(body.itemId) ||
    stringOrNull(body.item_id) ||
    stringOrNull(body.id);

  if (direct) return direct;

  const item = body.item as Record<string, unknown> | undefined;
  const data = body.data as Record<string, unknown> | undefined;
  const payload = body.payload as Record<string, unknown> | undefined;

  return (
    stringOrNull(item?.id) ||
    stringOrNull(item?.itemId) ||
    stringOrNull(data?.itemId) ||
    stringOrNull(data?.item_id) ||
    stringOrNull((data?.item as Record<string, unknown> | undefined)?.id) ||
    stringOrNull(payload?.itemId) ||
    stringOrNull((payload?.item as Record<string, unknown> | undefined)?.id) ||
    null
  );
}

function extractTransactionIds(body: Record<string, unknown>): string[] {
  const raw =
    body.transactionIds ||
    body.transaction_ids ||
    (body.data as Record<string, unknown> | undefined)?.transactionIds ||
    (body.payload as Record<string, unknown> | undefined)?.transactionIds ||
    [];

  if (!Array.isArray(raw)) return [];

  return raw
    .map((item) => stringOrNull(item))
    .filter((item): item is string => !!item);
}

function buildRawPayload(
  itemData: Record<string, any> | null,
  webhookBody: Record<string, unknown>
) {
  return {
    item: itemData || null,
    webhook: webhookBody,
    receivedAt: new Date().toISOString(),
  };
}

function getEnvKey(names: string[]): string | undefined {
  for (const name of names) {
    const raw = Deno.env.get(name);

    if (!raw) continue;

    try {
      const parsed = JSON.parse(raw);

      if (typeof parsed === "string") return parsed;

      if (parsed?.default && typeof parsed.default === "string") {
        return parsed.default;
      }

      const firstStringValue = Object.values(parsed).find(
        (value) => typeof value === "string"
      );

      if (typeof firstStringValue === "string") {
        return firstStringValue;
      }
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

function stringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  const text = String(value).trim();

  return text ? text : null;
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === "number") return value;

  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function extractBalance(account: Record<string, unknown>): number | null {
  const directBalance = numberOrNull(account.balance);

  if (directBalance !== null) {
    return directBalance;
  }

  const balance = account.balance as Record<string, unknown> | undefined;

  if (balance && typeof balance === "object") {
    return (
      numberOrNull(balance.current) ??
      numberOrNull(balance.amount) ??
      numberOrNull(balance.available) ??
      null
    );
  }

  return null;
}

function extractOwner(owner: unknown): string | null {
  if (!owner) return null;

  if (typeof owner === "string") {
    return owner;
  }

  if (typeof owner === "object") {
    const ownerObj = owner as Record<string, unknown>;

    return stringOrNull(ownerObj.name) || stringOrNull(ownerObj.fullName);
  }

  return null;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}