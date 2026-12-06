import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return json({ ok: true });
  }

  if (req.method !== "POST") {
    return json({ success: false, error: "Método não permitido. Use POST." }, 405);
  }

  try {
    const authHeader = req.headers.get("Authorization");

    if (!authHeader) {
      return json({ success: false, error: "Usuário não autenticado." }, 401);
    }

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
      return json(
        {
          success: false,
          error: "Variáveis padrão do Supabase não encontradas.",
        },
        500
      );
    }

    if (!pluggyClientId || !pluggyClientSecret) {
      return json(
        {
          success: false,
          error: "Credenciais Pluggy não configuradas nos Secrets.",
        },
        500
      );
    }

    const body = await readJson(req);

    const dbItemId =
      typeof body.db_item_id === "string" && body.db_item_id.trim()
        ? body.db_item_id.trim()
        : typeof body.dbItemId === "string" && body.dbItemId.trim()
        ? body.dbItemId.trim()
        : null;

    const pluggyItemIdFromBody =
      typeof body.pluggy_item_id === "string" && body.pluggy_item_id.trim()
        ? body.pluggy_item_id.trim()
        : typeof body.pluggyItemId === "string" && body.pluggyItemId.trim()
        ? body.pluggyItemId.trim()
        : typeof body.itemId === "string" && body.itemId.trim()
        ? body.itemId.trim()
        : null;

    if (!dbItemId && !pluggyItemIdFromBody) {
      return json(
        {
          success: false,
          error: "Informe db_item_id ou pluggy_item_id para desconectar.",
        },
        400
      );
    }

    const supabaseUser = createClient(supabaseUrl, supabaseAnonKey, {
      global: {
        headers: {
          Authorization: authHeader,
        },
      },
    });

    const {
      data: { user },
      error: userError,
    } = await supabaseUser.auth.getUser();

    if (userError || !user) {
      return json({ success: false, error: "Sessão inválida." }, 401);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id, org_id, email")
      .eq("id", user.id)
      .single();

    if (profileError || !profile?.org_id) {
      return json(
        {
          success: false,
          error: "Perfil ou organização não encontrados.",
        },
        403
      );
    }

    let itemQuery = supabaseAdmin
      .from("pluggy_items")
      .select("id, org_id, integration_id, pluggy_item_id, connector_name, status")
      .eq("org_id", profile.org_id)
      .limit(1);

    if (dbItemId) {
      itemQuery = itemQuery.eq("id", dbItemId);
    } else {
      itemQuery = itemQuery.eq("pluggy_item_id", pluggyItemIdFromBody);
    }

    const { data: itemRows, error: itemError } = await itemQuery;

    if (itemError) {
      return json(
        {
          success: false,
          error: "Erro ao buscar conexão Pluggy.",
          details: itemError.message,
        },
        500
      );
    }

    const item = itemRows?.[0];

    if (!item) {
      return json(
        {
          success: false,
          error: "Conexão Pluggy não encontrada para esta organização.",
        },
        404
      );
    }

    const pluggyItemId = item.pluggy_item_id;

    if (!pluggyItemId) {
      return json(
        {
          success: false,
          error: "Conexão encontrada sem pluggy_item_id.",
        },
        400
      );
    }

    const apiKey = await createPluggyApiKey(pluggyClientId, pluggyClientSecret);

    const deleteResponse = await fetch(
      `https://api.pluggy.ai/items/${encodeURIComponent(pluggyItemId)}`,
      {
        method: "DELETE",
        headers: {
          Accept: "application/json",
          "X-API-KEY": apiKey,
        },
      }
    );

    const deleteText = await deleteResponse.text();

    let deleteJson: any = null;

    try {
      deleteJson = deleteText ? JSON.parse(deleteText) : null;
    } catch {
      deleteJson = null;
    }

    if (!deleteResponse.ok && deleteResponse.status !== 404) {
      await supabaseAdmin
        .from("pluggy_items")
        .update({
          last_error:
            deleteJson?.message ||
            deleteJson?.error ||
            deleteText ||
            "Erro ao desconectar item na Pluggy.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.id);

      return json(
        {
          success: false,
          error: "Não foi possível desconectar o item na Pluggy.",
          pluggyStatus: deleteResponse.status,
          details: deleteJson || deleteText,
        },
        502
      );
    }

    const { count: transactionsDeleted, error: transactionsDeleteError } =
      await supabaseAdmin
        .from("pluggy_transactions")
        .delete({ count: "exact" })
        .eq("org_id", profile.org_id)
        .eq("pluggy_item_id", pluggyItemId);

    if (transactionsDeleteError) {
      return json(
        {
          success: false,
          error:
            "Item desconectado na Pluggy, mas não foi possível apagar as transações locais.",
          details: transactionsDeleteError.message,
        },
        500
      );
    }

    const { count: accountsDeleted, error: accountsDeleteError } =
      await supabaseAdmin
        .from("pluggy_accounts")
        .delete({ count: "exact" })
        .eq("org_id", profile.org_id)
        .eq("pluggy_item_id", pluggyItemId);

    if (accountsDeleteError) {
      return json(
        {
          success: false,
          error:
            "Item desconectado na Pluggy, mas não foi possível apagar as contas locais.",
          details: accountsDeleteError.message,
        },
        500
      );
    }

    const now = new Date().toISOString();

    const { error: updateItemError } = await supabaseAdmin
      .from("pluggy_items")
      .update({
        status: "disconnected",
        execution_status: "disconnected",
        last_error: null,
        disconnected_at: now,
        updated_at: now,
      })
      .eq("id", item.id);

    if (updateItemError) {
      return json(
        {
          success: false,
          error:
            "Histórico local apagado, mas não foi possível atualizar o status do item.",
          details: updateItemError.message,
        },
        500
      );
    }

    if (item.integration_id) {
      const { data: remainingItems, error: remainingItemsError } =
        await supabaseAdmin
          .from("pluggy_items")
          .select("id, status")
          .eq("org_id", profile.org_id)
          .eq("integration_id", item.integration_id);

      if (!remainingItemsError) {
        const activeItems = (remainingItems || []).filter((row) =>
          isActivePluggyStatus(row.status)
        );

        if (activeItems.length === 0) {
          await supabaseAdmin
            .from("integrations")
            .update({
              status: "desconectado",
              connected_at: null,
            })
            .eq("id", item.integration_id);
        }
      }
    }

    return json({
      success: true,
      message: "Conexão Pluggy desconectada e histórico local apagado.",
      pluggy_item_id: pluggyItemId,
      db_item_id: item.id,
      pluggy_delete_status:
        deleteResponse.status === 404 ? "already_deleted" : "deleted",
      local_cleanup: {
        accountsDeleted: accountsDeleted || 0,
        transactionsDeleted: transactionsDeleted || 0,
      },
    });
  } catch (err) {
    console.error("Erro inesperado em pluggy-disconnect-item:", err);

    return json(
      {
        success: false,
        error: "Erro inesperado ao desconectar item Pluggy.",
        details: String(err),
      },
      500
    );
  }
});

function isActivePluggyStatus(status: unknown) {
  const normalized = String(status || "").toLowerCase();

  return ![
    "disconnected",
    "desconectado",
    "deleted",
    "removido",
    "revoked",
    "revogado",
    "error_disconnected",
  ].includes(normalized);
}

async function createPluggyApiKey(
  clientId: string,
  clientSecret: string
): Promise<string> {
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

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}