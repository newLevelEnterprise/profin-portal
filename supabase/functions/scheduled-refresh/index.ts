import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { classifyTransactions, getTransactionOrigin } from "../_shared/cashflow-classification.ts";
import { runPendingClassification } from "../_shared/classify-pending.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

// This job deliberately does NOT sync connections. A pre-existing cron
// ('cfo4u-sync-integrations-hourly-weekdays') already calls sync-integrations
// every hour on weekdays, so pulling from Pluggy here would duplicate work
// that is already happening far more often than this runs. What was actually
// missing was the classification pass over what that sync brings in, which is
// all this does.

// Supabase Edge Functions are killed at roughly 150s of wall clock. This job
// fans out over every org, so it budgets its own time and stops cleanly
// rather than being cut off mid-flight: whatever it didn't reach this run is
// reported in the response and picked up by the next scheduled run (or by a
// user opening the dashboard, which still classifies on demand).
const TIME_BUDGET_MS = 120_000;

// Uma invocação classifica no máximo 8 lotes. O restante segue numa
// invocação nova, com memória limpa, para não estourar o limite do worker.
const MAX_CLASSIFY_CHAINS = 8;

type OrgOutcome = {
  org_id: string;
  classify_batches: number;
  classified: number;
  cashflow_rows: number;
  more: boolean;
  skipped: boolean;
  error: string | null;
};

// Columns the cash-flow pass needs. `raw` is unavoidable here — the rules read
// paymentData and merchant out of it. Pulling it server-side once a day is
// exactly the point: the browser no longer has to.
const CASHFLOW_INPUT_COLUMNS =
  "id, pluggy_account_id, pluggy_item_id, date, description, amount, currency_code, type, category, category_id, ai_cashflow_type, nature_source, raw";

const CASHFLOW_PAGE_SIZE = 1000;
const CASHFLOW_WRITE_CHUNK = 500;

function timeLeft(startedAt: number): number {
  return TIME_BUDGET_MS - (Date.now() - startedAt);
}

function handoffRefresh(supabaseUrl: string, serviceRoleKey: string, payload: Record<string, unknown>) {
  const task = fetch(`${supabaseUrl}/functions/v1/scheduled-refresh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${serviceRoleKey}`,
      apikey: serviceRoleKey,
    },
    body: JSON.stringify(payload),
  });
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil: (promise: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(task);
  else void task.catch((err) => console.error("continuação da classificação falhou:", err));
}

// Recomputes the cash-flow classification for a whole org and persists it.
//
// This has to run over the org's entire history in one pass, not row by row:
// the internal-transfer rule works by pairing a debit in one imported account
// against the matching credit in another, so a transaction's verdict depends
// on the rest of the set. Classifying an arbitrary subset would mean pairs
// straddling the boundary go unmatched and both sides get counted as real
// movement — double-counting exactly what the rule exists to prevent.
// deno-lint-ignore no-explicit-any
async function recomputeCashflow(supabase: any, orgId: string): Promise<number> {
  const { data: accounts, error: accErr } = await supabase
    .from("pluggy_accounts")
    .select("*")
    .eq("org_id", orgId);
  if (accErr) throw accErr;

  const accountsById = new Map<string, unknown>();
  for (const account of accounts || []) {
    const key = account.pluggy_account_id || account.account_id || account.id;
    if (key) accountsById.set(String(key), account);
  }

  const transactions: Record<string, unknown>[] = [];
  for (let page = 0; ; page += 1) {
    const fromIndex = page * CASHFLOW_PAGE_SIZE;
    const { data, error } = await supabase
      .from("pluggy_transactions")
      .select(CASHFLOW_INPUT_COLUMNS)
      .eq("org_id", orgId)
      // Transactions Pluggy retracted are tombstoned rather than deleted (see
      // the deleted_at column) and must not reach the classifier: they are not
      // real movement, and the internal-transfer pairing heuristic would
      // happily match a tombstone against a live leg and then zero out the
      // wrong one, leaving the real transaction counted as ignored.
      .is("deleted_at", null)
      .order("date", { ascending: false })
      .order("id", { ascending: true })
      .range(fromIndex, fromIndex + CASHFLOW_PAGE_SIZE - 1);
    if (error) throw error;
    transactions.push(...(data || []));
    if (!data || data.length < CASHFLOW_PAGE_SIZE) break;
  }

  if (transactions.length === 0) return 0;

  const classified = classifyTransactions(transactions, accountsById);

  let written = 0;
  for (let i = 0; i < classified.length; i += CASHFLOW_WRITE_CHUNK) {
    // deno-lint-ignore no-explicit-any
    const chunk = classified.slice(i, i + CASHFLOW_WRITE_CHUNK).map((t: any) => {
      // Derived here too, from the same raw payload, so the client can stop
      // fetching `raw` for display as well as for classification.
      const origin = getTransactionOrigin(t);
      return {
        id: t.id,
        cashflow_ignore: !!t.cashflow_ignore,
        cashflow_ignore_reason: t.cashflow_ignore_reason ?? null,
        cashflow_type: t.cashflow_type ?? null,
        cashflow_effective_amount: Number(t.cashflow_effective_amount ?? 0),
        cashflow_source: t.cashflow_classification_source ?? null,
        counterparty_name: origin.name ?? null,
        counterparty_document: origin.document ?? null,
        counterparty_document_type: origin.documentType ?? null,
        payment_method_label: origin.method ?? null,
      };
    });

    const { data, error } = await supabase.rpc("apply_cashflow_classification", {
      p_org_id: orgId,
      p_rows: chunk,
    });
    if (error) throw error;
    written += Number(data || 0);
  }

  return written;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const startedAt = Date.now();
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  try {
    const bearer = (req.headers.get("Authorization") || "").replace("Bearer ", "").trim();
    if (!bearer) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey);

    // Two ways in for the scheduler. The shared cron secret is the one the
    // cron actually uses, matching how the existing hourly sync job
    // authenticates — this project keeps the service role key out of Vault on
    // purpose, and adding it there just for this job would put the most
    // powerful credential it has somewhere it had deliberately avoided.
    // A direct service-role bearer is still accepted for manual curl testing,
    // since Edge Functions always have that key in their own environment.
    const cronSecret =
      Deno.env.get("SYNC_CRON_SECRET") || Deno.env.get("CRON_SECRET") || null;
    const providedCronSecret = req.headers.get("x-cron-secret");
    const isScheduler =
      bearer === serviceRoleKey ||
      (!!cronSecret && !!providedCronSecret && providedCronSecret === cronSecret);

    // A signed-in user can recompute their own org's cash-flow classification
    // on demand. Without this the figures would be wrong from the moment the
    // frontend starts trusting these columns until the next scheduled run —
    // and, more importantly, a user who spots a wrong number has no way to
    // act on it. Deliberately limited to the recompute: syncing connections
    // and the AI pass are heavier and already have their own controls.
    if (!isScheduler) {
      const { data: authData, error: authErr } = await supabase.auth.getUser(bearer);
      if (authErr || !authData?.user) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const body = await req.json().catch(() => ({}));
      const requestedOrgId = body?.org_id;
      if (!requestedOrgId) {
        return new Response(JSON.stringify({ error: "org_id is required" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: profile } = await supabase
        .from("profiles")
        .select("org_id, is_profix_admin")
        .eq("id", authData.user.id)
        .single();
      if (!profile || (profile.org_id !== requestedOrgId && !profile.is_profix_admin)) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const rows = await recomputeCashflow(supabase, requestedOrgId);
      return new Response(
        JSON.stringify({ ok: true, scope: "cashflow_only", org_id: requestedOrgId, cashflow_rows: rows }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const body = await req.json().catch(() => ({}));
    const onlyOrg = typeof body?.org_id === "string" ? body.org_id : null;
    const chain = Number(body?.chain || 0);
    const continuation = body?.resume === true;
    const cashflowOnly = body?.cashflow_only === true;

    // Orgs are discovered from their connections: an org with no Pluggy item
    // has no Open Finance transactions to classify.
    const { data: items, error: itemsErr } = await supabase
      .from("pluggy_items")
      .select("org_id")
      .not("org_id", "is", null);

    if (itemsErr) throw itemsErr;

    let orgIds: string[] = [...new Set((items || []).map((i: { org_id: string }) => i.org_id))];
    if (onlyOrg) orgIds = orgIds.filter((orgId) => orgId === onlyOrg);

    const outcomes: OrgOutcome[] = [];
    let orgsSkipped = 0;

    if (cashflowOnly) {
      for (const orgId of orgIds) {
        const outcome: OrgOutcome = {
          org_id: orgId,
          classify_batches: 0,
          classified: 0,
          cashflow_rows: 0,
          more: false,
          skipped: false,
          error: null,
        };
        try {
          outcome.cashflow_rows = await recomputeCashflow(supabase, orgId);
        } catch (err) {
          outcome.error = err instanceof Error ? err.message : String(err);
          console.error(`cashflow recompute failed for org ${orgId}:`, err);
        }
        outcomes.push(outcome);
      }
    } else {
      for (const orgId of orgIds) {
        if (timeLeft(startedAt) < 25_000) {
          orgsSkipped += 1;
          continue;
        }

        const outcome: OrgOutcome = {
          org_id: orgId,
          classify_batches: 0,
          classified: 0,
          cashflow_rows: 0,
          more: false,
          skipped: false,
          error: null,
        };

        // Uma passagem curta. Se outra já está no meio, esta não começa
        // outra fila e não apaga o cursor da que está andando.
        try {
          const pass = await runPendingClassification(supabase, supabaseUrl, serviceRoleKey, orgId, { continuation });
          outcome.classify_batches = pass.batches;
          outcome.classified = pass.classified;
          outcome.more = pass.more;
          outcome.skipped = pass.skipped;
          if (pass.error) outcome.error = pass.error;
        } catch (err) {
          outcome.error = err instanceof Error ? err.message : String(err);
          console.error(`classification failed for org ${orgId}:`, err);
        }

        outcomes.push(outcome);
      }

      const needsChain = outcomes.some((outcome) => outcome.more && !outcome.skipped) && chain < MAX_CLASSIFY_CHAINS;
      const readyForCashflow = outcomes.filter((outcome) => !outcome.skipped && !outcome.more && !outcome.error);
      if (needsChain) {
        handoffRefresh(supabaseUrl, serviceRoleKey, {
          resume: true,
          chain: chain + 1,
          org_id: onlyOrg,
        });
      } else if (readyForCashflow.length) {
        // O recálculo do caixa lê o histórico inteiro. Ele roda sozinho,
        // numa invocação nova, quando a classificação já consumiu tempo.
        if (Date.now() - startedAt > 20_000) {
          handoffRefresh(supabaseUrl, serviceRoleKey, { cashflow_only: true, org_id: onlyOrg });
        } else {
          for (const outcome of readyForCashflow) {
            try {
              outcome.cashflow_rows = await recomputeCashflow(supabase, outcome.org_id);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              outcome.error = outcome.error ? `${outcome.error}; cashflow: ${msg}` : `cashflow: ${msg}`;
              console.error(`cashflow recompute failed for org ${outcome.org_id}:`, err);
            }
          }
        }
      }
    }

    const anyFailure = outcomes.some((o) => o.error);

    await supabase.from("logs").insert({
      org_id: null,
      action: "scheduled_refresh",
      user_id: null,
      status: anyFailure || orgsSkipped > 0 ? "partial" : "success",
      duration_ms: Date.now() - startedAt,
      metadata: {
        orgs_processed: outcomes.length,
        orgs_skipped_out_of_time: orgsSkipped,
        classified: outcomes.reduce((sum, o) => sum + o.classified, 0),
        cashflow_rows: outcomes.reduce((sum, o) => sum + o.cashflow_rows, 0),
        per_org: outcomes,
      },
    }).then(undefined, (e: Error) => console.warn("logs insert failed:", e));

    return new Response(
      JSON.stringify({
        ok: true,
        orgs_processed: outcomes.length,
        orgs_skipped_out_of_time: orgsSkipped,
        duration_ms: Date.now() - startedAt,
        outcomes,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("scheduled-refresh failed:", err);

    try {
      const supabase = createClient(supabaseUrl, serviceRoleKey);
      await supabase.from("logs").insert({
        org_id: null,
        action: "scheduled_refresh",
        user_id: null,
        status: "error",
        duration_ms: Date.now() - startedAt,
        metadata: { error: msg },
      });
    } catch (_) {
      // Logging the failure must never mask the failure itself.
    }

    return new Response(JSON.stringify({ error: msg }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
