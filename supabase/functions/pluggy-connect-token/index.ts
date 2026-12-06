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
    return json({ error: "Método não permitido." }, 405);
  }

  try {
    const authHeader = req.headers.get("Authorization");

    if (!authHeader) {
      return json({ error: "Usuário não autenticado." }, 401);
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

    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      return json(
        {
          error: "Variáveis padrão do Supabase não encontradas na Edge Function.",
        },
        500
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
      return json({ error: "Sessão inválida." }, 401);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select("id, org_id, email")
      .eq("id", user.id)
      .single();

    if (profileError || !profile?.org_id) {
      return json({ error: "Perfil ou organização não encontrados." }, 403);
    }

    const pluggyClientId = Deno.env.get("PLUGGY_CLIENT_ID");
    const pluggyClientSecret = Deno.env.get("PLUGGY_CLIENT_SECRET");

    if (!pluggyClientId || !pluggyClientSecret) {
      return json({ error: "Credenciais Pluggy não configuradas nos Secrets." }, 500);
    }

    const authRes = await fetch("https://api.pluggy.ai/auth", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        clientId: pluggyClientId,
        clientSecret: pluggyClientSecret,
      }),
    });

    if (!authRes.ok) {
      const details = await authRes.text();

      return json(
        {
          error: "Falha ao autenticar na Pluggy.",
          details,
        },
        502
      );
    }

    const authData = await authRes.json();

    if (!authData?.apiKey) {
      return json(
        {
          error: "A Pluggy não retornou apiKey.",
        },
        502
      );
    }

    const body = await readJson(req);
    const itemId = typeof body.itemId === "string" ? body.itemId : undefined;

    const clientUserId = `${profile.org_id}:${user.id}`;

    const tokenPayload: Record<string, unknown> = {
      options: {
        clientUserId,
        avoidDuplicates: true,
      },
    };

    if (itemId) {
      tokenPayload.itemId = itemId;
    }

    const tokenRes = await fetch("https://api.pluggy.ai/connect_token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-API-KEY": authData.apiKey,
      },
      body: JSON.stringify(tokenPayload),
    });

    if (!tokenRes.ok) {
      const details = await tokenRes.text();

      return json(
        {
          error: "Falha ao criar connect token da Pluggy.",
          details,
        },
        502
      );
    }

    const tokenData = await tokenRes.json();

    if (!tokenData?.accessToken) {
      return json(
        {
          error: "A Pluggy não retornou accessToken.",
        },
        502
      );
    }

    // Regulated (Open Finance) connectors only. For the same bank Pluggy also
    // lists the older credential-based connector, and the widget showed both:
    // two near-identical choices, one of which nobody should pick. Every type
    // stays (personal, business, payment accounts, investments), so no
    // organization loses an option it uses. An empty list leaves the widget
    // unfiltered rather than blocking the connection.
    let connectorIds: number[] = [];
    try {
      const connRes = await fetch("https://api.pluggy.ai/connectors?countries=BR&isOpenFinance=true", {
        headers: { Accept: "application/json", "X-API-KEY": authData.apiKey },
      });
      if (connRes.ok) {
        const connData = await connRes.json();
        connectorIds = (Array.isArray(connData?.results) ? connData.results : [])
          .filter((c: Record<string, unknown>) => c?.isOpenFinance === true)
          .map((c: Record<string, unknown>) => Number(c.id))
          .filter((n: number) => Number.isFinite(n));
      }
    } catch (err) {
      console.warn("Não foi possível listar os conectores de Open Finance:", err);
    }

    return json({
      accessToken: tokenData.accessToken,
      clientUserId,
      // New field; older pages ignore it.
      connectorIds,
    });
  } catch (err) {
    console.error(err);

    return json(
      {
        error: "Erro inesperado ao criar token Pluggy.",
        details: String(err),
      },
      500
    );
  }
});

async function getVaultSecret(
  supabaseAdmin: ReturnType<typeof createClient>,
  name: string
): Promise<string> {
  const { data, error } = await supabaseAdmin.rpc("get_pluggy_vault_secret", {
    secret_name: name,
  });

  if (error) {
    throw new Error(`Erro ao buscar secret "${name}": ${error.message}`);
  }

  if (!data || typeof data !== "string") {
    throw new Error(`Secret "${name}" vazio ou inválido.`);
  }

  return data;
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