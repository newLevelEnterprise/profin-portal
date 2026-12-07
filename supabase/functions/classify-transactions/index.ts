import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  matchCorrection,
  ownDocuments,
  type ClassificationCorrection,
  type DirectedClusterRule,
} from "../_shared/nature-clustering.ts";
import { decideCluster } from "../_shared/bank-cluster.ts";
import { readAll } from "../_shared/read-all.ts";
import { cashSignedAmount } from "../_shared/cashflow-classification.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// The client (ofRunClassifyTransactions) calls this function repeatedly, batch
// after batch, whenever the response reports remaining:"more".
const BATCH_SIZE = 100;

type PluggyTransaction = {
  id: string;
  pluggy_account_id?: string | null;
  description: string | null;
  amount: number | string | null;
  date?: string | null;
  cashflow_ignore?: boolean | null;
  nature_source: string | null;
  ai_cashflow_type?: string | null;
  cluster_source: string | null;
  cluster_label?: string | null;
  cluster_category_id: string | null;
  cluster_extra_rule_id?: string | null;
  // deno-lint-ignore no-explicit-any
  raw?: any;
  // deno-lint-ignore no-explicit-any
  raw_json?: any;
};

// Cluster comes from the phase-4 order. A nature correction already saved by
// the user can still fill natureza on a saída that does not have one. This
// pass does not call a model and does not invent natureza.
type Patch = {
  nature_category_id?: string | null;
  nature_category_name?: string | null;
  ai_cashflow_type?: string | null;
  nature_source?: "manual";
  nature_classified_at?: string;
  cluster_category_id?: string | null;
  cluster_label?: string | null;
  cluster_source?: "rule" | "extra" | null;
  cluster_extra_rule_id?: string | null;
  cluster_classified_at?: string | null;
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const startedAt = Date.now();
  let orgId: string | null = null;

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) throw new Error("Unauthorized");
    const bearer = authHeader.replace("Bearer ", "").trim();

    // The twice-daily scheduled refresh runs with no human behind it, so it
    // authenticates with the service role key rather than a user JWT. Every
    // other caller still has to be a real signed-in user, and the org
    // membership check below still applies to them — the scheduled caller is
    // trusted for any org precisely because only the platform holds this key.
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const isServiceRole = bearer === serviceRoleKey;

    let user: { id: string } | null = null;
    if (!isServiceRole) {
      const { data, error: authErr } = await supabase.auth.getUser(bearer);
      if (authErr || !data?.user) throw new Error("Unauthorized");
      user = data.user;
    }

    const body = await req.json().catch(() => ({}));
    const requestedOrgId = body.org_id;
    if (!requestedOrgId) throw new Error("org_id is required");
    // "all" percorre a organização. Cluster já preenchido não é reescrito.
    // "pending" pega só lançamento sem cluster.
    const mode: "all" | "pending" = body.mode === "all" ? "all" : "pending";
    // Keyset pagination cursor (a transaction id), so the client can call
    // this repeatedly to work through a large org batch-by-batch without
    // any single call risking Supabase's ~150s wall-clock limit. Ordering by
    // id ascending guarantees forward progress across calls even for a
    // transaction that stays matching the "pending" filter after being
    // touched (e.g. an AI-unresolved cluster) — without it, an unordered
    // query could keep re-returning the same stuck rows every call.
    const cursorId: string | null = typeof body.cursor_id === "string" ? body.cursor_id : null;
    // Identifies one logical run across all its batches — the client
    // generates it once per fresh run, or reuses an existing job's run_id
    // when resuming via "Continuar". Used below both to refuse starting a
    // second, competing run for the same org, and to let a "Parar" click
    // (which flips the job's status to 'cancelled') stop this exact run.
    const runId: string | null = typeof body.run_id === "string" ? body.run_id : null;
    const action: "classify" | "cancel" = body.action === "cancel" ? "cancel" : "classify";

    if (!isServiceRole) {
      const { data: callerProfile } = await supabase
        .from("profiles")
        .select("org_id, is_profix_admin")
        .eq("id", user!.id)
        .single();
      if (!callerProfile || (callerProfile.org_id !== requestedOrgId && !callerProfile.is_profix_admin)) {
        throw new Error("Forbidden");
      }
    }
    orgId = requestedOrgId;

    if (action === "cancel") {
      const { error: cancelErr } = await supabase
        .from("classification_jobs")
        .update({ status: "cancelled", updated_at: new Date().toISOString() })
        .eq("org_id", orgId)
        .eq("status", "running");
      if (cancelErr) throw new Error("Falha ao parar classificação: " + cancelErr.message);
      return new Response(JSON.stringify({ ok: true, action: "cancel" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // A "running" job for a DIFFERENT run_id that's been updated recently
    // means another classification is genuinely in flight for this org right
    // now — refuse to start a second one so nothing steps on its cursor. A
    // job with no recent update is treated as abandoned (e.g. the tab that
    // owned it crashed) rather than a permanent lock.
    const RUN_STALE_MS = 5 * 60 * 1000;
    const { data: existingJob } = await supabase
      .from("classification_jobs")
      .select("run_id, status, updated_at")
      .eq("org_id", orgId)
      .maybeSingle();
    const existingJobIsActive = existingJob?.status === "running" &&
      Date.now() - new Date(existingJob.updated_at).getTime() < RUN_STALE_MS;

    if (existingJobIsActive && existingJob!.run_id !== runId) {
      throw new Error("Já existe uma classificação em andamento para esta organização. Aguarde terminar ou use \"Parar classificação\" antes de iniciar outra.");
    }
    if (existingJob?.status === "cancelled" && runId && existingJob.run_id === runId) {
      // This exact run was cancelled between batches — stop cleanly instead
      // of doing another batch of (wasted) work.
      return new Response(JSON.stringify({ ok: true, cancelled: true, mode, remaining: 0, next_cursor: null }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const effectiveRunId = runId || crypto.randomUUID();

    const allRules = await readAll<DirectedClusterRule>((from, to) =>
      supabase.from("transaction_cluster_rules").select("*").eq("org_id", orgId).order("id").range(from, to)
    );
    const extraRules = await readAll<Record<string, unknown>>((from, to) =>
      supabase.from("classification_extra_rules").select("*").eq("org_id", orgId).eq("active", true).order("id").range(from, to)
    );

    // Inflow vs outflow is read the way cash flow reads it: a card purchase
    // comes from Pluggy as a positive amount but is money out.
    const { data: accountRows } = await supabase.from("pluggy_accounts").select("*").eq("org_id", orgId);
    // deno-lint-ignore no-explicit-any
    const accountById = new Map<string, any>((accountRows || []).map((a: { pluggy_account_id: string }) => [a.pluggy_account_id, a]));

    const { data: companyRows } = await supabase.from("companies").select("cnpj").eq("org_id", orgId);
    const orgDocuments = ownDocuments(companyRows);

    const { data: correctionRows } = await supabase
      .from("transaction_classification_corrections")
      .select("id, match_type, match_value, nature_category_id, nature_category_name, ai_cashflow_type, cluster_category_id, cluster_label")
      .eq("org_id", orgId);
    const corrections: ClassificationCorrection[] = correctionRows || [];

    // ── Load transactions to (re)classify ────────────────────────────────────
    // select("*") rather than an explicit column list: the raw Pluggy payload
    // column name isn't consistent (raw / raw_json / metadata depending on
    // how the row was synced — see extractCounterparty's fallback chain), and
    // naming a column that doesn't exist makes PostgREST hard-error the query.
    // mode "pending" pulls rows with no cluster. mode "all" walks the org.
    // A cluster already stored is not rewritten, and natureza already stored
    // is not rewritten.
    // { count: "exact" } piggybacks the total-matching-rows count onto this
    // same query (ignoring the .limit()) — the client uses it, from the
    // first batch's response, to show "lote X de ~Y" instead of just "lote
    // X" with no sense of how much work remains.
    // Rows Pluggy retracted are tombstoned rather than removed (see the
    // deleted_at column) and are skipped here.
    let txQuery = supabase.from("pluggy_transactions").select("*", { count: "exact" }).eq("org_id", orgId).is("deleted_at", null).order("id", { ascending: true });
    if (mode === "pending") {
      // Natureza vazia não recoloca o lançamento na fila. Entram lançamentos
      // sem cluster e os que ainda carregam IA ou ERP, para as duas fontes
      // (regra especial e DE/PARA) poderem classificá-los. extra, rule e
      // manual ficam de fora.
      txQuery = txQuery.or("cluster_source.is.null,cluster_source.in.(ai,erp)");
    }
    if (cursorId) {
      txQuery = txQuery.gt("id", cursorId);
    }
    const { data: transactions, error: txErr, count: totalMatching } = await txQuery.limit(BATCH_SIZE);
    if (txErr) throw new Error("Failed to load transactions: " + txErr.message);

    const pending: PluggyTransaction[] = transactions || [];
    if (pending.length === 0) {
      // Nothing left to do — mark any in-flight job for this org done, so a
      // dashboard that was showing "classificação em andamento" (from a
      // previous batch, possibly in a tab the user already closed) clears it.
      await supabase.from("classification_jobs").upsert({
        org_id: orgId, mode, run_id: effectiveRunId, cursor_id: null, status: "done", total_pending: totalMatching ?? 0, updated_at: new Date().toISOString(),
      }, { onConflict: "org_id" }).then(undefined, (e: Error) => console.warn("classification_jobs upsert failed:", e));

      return new Response(JSON.stringify({
        ok: true, mode, run_id: effectiveRunId, corrections_applied: 0, nature_classified: 0, cluster_matched: 0, cluster_ai_classified: 0, new_suppliers_learned: 0, remaining: 0, next_cursor: null, total_pending: totalMatching ?? 0, batch_size: 0,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const patchById = new Map<string, Patch>();
    const patchFor = (id: string): Patch => {
      let p = patchById.get(id);
      if (!p) { p = {}; patchById.set(id, p); }
      return p;
    };

    // Cluster: manual preservada, DE/PARA por documento, ERP se a org tem base,
    // senão pendente. Natureza já gravada não muda. Correção de natureza já
    // salva ainda vale para saída que está sem natureza.
    let correctionsApplied = 0;
    let clusterMatched = 0;
    let extraMatched = 0;
    let clusterPending = 0;
    const extraConflicts: Array<{ transaction_id: string; rule_ids: string[]; labels: string[] }> = [];

    let entradaSkipped = 0;

    for (const tx of pending) {
      const signed = cashSignedAmount(tx, accountById.get(tx.pluggy_account_id ?? ""));
      const direction = signed < 0 ? "saida" : "entrada";
      if (direction === "entrada") entradaSkipped++;

      if (direction === "saida" && tx.nature_source == null && tx.ai_cashflow_type == null) {
        const correction = corrections.length ? matchCorrection(corrections, tx) : null;
        if (correction?.ai_cashflow_type) {
          Object.assign(patchFor(tx.id), {
            nature_category_id: correction.nature_category_id,
            nature_category_name: correction.nature_category_name,
            ai_cashflow_type: correction.ai_cashflow_type,
            nature_source: "manual" as const,
            nature_classified_at: new Date().toISOString(),
          });
          correctionsApplied++;
        }
      }

      const decision = decideCluster({
        clusterSource: tx.cluster_source,
        currentLabel: tx.cluster_label,
        extraRuleId: tx.cluster_extra_rule_id,
        description: tx.description,
        raw: tx.raw ?? tx.raw_json ?? null,
        direction,
        rules: allRules,
        extraRules,
        ownDocuments: orgDocuments,
        erpEnabled: false,
        erpCategory: null,
      });
      if (decision.reason === "extra_conflict") {
        extraConflicts.push({
          transaction_id: tx.id,
          rule_ids: (decision.conflict_rules || []).map((rule) => rule.id).filter((id): id is string => !!id),
          labels: [...new Set((decision.conflict_rules || []).map((rule) => String(rule.cluster_label || "").trim()).filter(Boolean))],
        });
      } else if (decision.action === "extra") {
        Object.assign(patchFor(tx.id), {
          cluster_category_id: decision.cluster_category_id,
          cluster_label: decision.cluster_label,
          cluster_source: "extra" as const,
          cluster_extra_rule_id: decision.extra_rule_id,
          cluster_classified_at: new Date().toISOString(),
        });
        extraMatched++;
      } else if (decision.action === "rule") {
        Object.assign(patchFor(tx.id), {
          cluster_category_id: decision.cluster_category_id,
          cluster_label: decision.cluster_label,
          cluster_source: "rule" as const,
          cluster_classified_at: new Date().toISOString(),
        });
        clusterMatched++;
      } else if (decision.action === "pending" && (tx.cluster_source === "ai" || tx.cluster_source === "erp")) {
        Object.assign(patchFor(tx.id), {
          cluster_category_id: null,
          cluster_label: null,
          cluster_source: null,
          cluster_extra_rule_id: null,
          cluster_classified_at: null,
        });
        clusterPending++;
      } else if (decision.action === "pending") {
        clusterPending++;
      }
    }

    // Sem regra especial e sem DE/PARA o lançamento permanece sem cluster.
    // ERP não entra nesta passagem e nenhuma categoria nova é criada.
    const erpClassified = 0;

    // ── Persist transaction patches ──────────────────────────────────────────
    // Per-row try/catch: one failed update shouldn't lose every other patch
    // already computed in this run.
    if (extraConflicts.length) {
      const { error: conflictErr } = await supabase.from("classification_extra_conflicts").upsert(
        extraConflicts.map((conflict) => ({
          org_id: orgId,
          transaction_id: conflict.transaction_id,
          rule_ids: conflict.rule_ids,
          labels: conflict.labels,
        })),
        { onConflict: "transaction_id" },
      );
      if (conflictErr) console.error("Falha ao registrar conflito de regra adicional:", conflictErr.message);
    }

    let persistFailures = 0;
    const classifiedAt = new Date().toISOString();
    for (const [id, patch] of patchById.entries()) {
      try {
        // updated_at must move so the dashboard's incremental IndexedDB sync
        // picks up classification changes without a full-year redownload.
        const { error: updateErr } = await supabase
          .from("pluggy_transactions")
          .update({ ...patch, updated_at: classifiedAt })
          .eq("id", id);
        if (updateErr) throw updateErr;
      } catch (updateErr) {
        persistFailures++;
        console.error(`Failed to persist classification for transaction ${id}:`, updateErr);
      }
    }

    const hasMore = pending.length === BATCH_SIZE;
    const nextCursor = hasMore ? pending[pending.length - 1].id : null;

    // Persisted so the dashboard can show "classificação em andamento" and
    // offer to resume from this exact cursor even if the tab that started
    // this run gets closed before it finishes — the loop itself is driven
    // client-side, but its progress now survives independently of any one
    // browser tab.
    await supabase.from("classification_jobs").upsert({
      org_id: orgId, mode, run_id: effectiveRunId, cursor_id: nextCursor, status: hasMore ? "running" : "done",
      total_pending: totalMatching ?? pending.length, updated_at: new Date().toISOString(),
    }, { onConflict: "org_id" }).then(undefined, (e: Error) => console.warn("classification_jobs upsert failed:", e));

    await supabase.from("logs").insert({
      org_id: orgId,
      action: "classify_transactions",
      user_id: user?.id ?? null,
      status: persistFailures ? "partial" : "success",
      duration_ms: Date.now() - startedAt,
      tokens_used: 0,
      metadata: {
        mode,
        entrada_skipped: entradaSkipped,
        corrections_applied: correctionsApplied,
        nature_classified: 0,
        cluster_matched: clusterMatched,
        extra_matched: extraMatched,
        extra_conflicts: extraConflicts.length,
        cluster_pending: clusterPending,
        erp_classified: erpClassified,
        cluster_ai_classified: 0,
        cluster_ai_unresolved: 0,
        new_suppliers_learned: 0,
        batch_size: pending.length,
        failed_ai_chunks: 0,
        persist_failures: persistFailures,
      },
    }).then(undefined, (e: Error) => console.warn("log insert failed:", e));

    return new Response(JSON.stringify({
      ok: true,
      mode,
      run_id: effectiveRunId,
      entrada_skipped: entradaSkipped,
      corrections_applied: correctionsApplied,
      nature_classified: 0,
      cluster_matched: clusterMatched,
      extra_matched: extraMatched,
      extra_conflicts: extraConflicts.length,
      cluster_pending: clusterPending,
      erp_classified: erpClassified,
      cluster_ai_classified: 0,
      cluster_ai_unresolved: 0,
      new_suppliers_learned: 0,
      failed_ai_chunks: 0,
      remaining: hasMore ? "more" : 0,
      next_cursor: nextCursor,
      total_pending: totalMatching ?? pending.length,
      batch_size: pending.length,
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("classify-transactions error:", msg);
    const isAuthError = msg === "Unauthorized" || msg === "Forbidden";

    if (orgId) {
      const supabase = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
      );
      await supabase.from("logs").insert({
        org_id: orgId,
        action: "classify_transactions",
        status: "error",
        duration_ms: Date.now() - startedAt,
        error_text: msg,
      }).then(({ error }: { error: unknown }) => { if (error) console.error("logs insert failed:", error); });
    }

    return new Response(JSON.stringify({ error: msg }), {
      status: isAuthError ? 403 : 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
