// Classifica só o que ainda não tem cluster vindo das duas fontes
// (regra especial ou DE/PARA). Cada chamada processa poucos lotes e devolve
// o cursor gravado em classification_jobs. Quem chama continua a partir dele
// numa invocação nova, em vez de segurar a fila inteira no mesmo processo.

const BATCH_LIMIT = 8;
const ACTIVE_MS = 90_000;

export type ClassifyPass = {
  skipped: boolean;
  reason: string | null;
  batches: number;
  classified: number;
  pending: number;
  more: boolean;
  runId: string | null;
  cursor: string | null;
  error: string | null;
};

function emptyPass(partial: Partial<ClassifyPass>): ClassifyPass {
  return {
    skipped: false,
    reason: null,
    batches: 0,
    classified: 0,
    pending: 0,
    more: false,
    runId: null,
    cursor: null,
    error: null,
    ...partial,
  };
}

// deno-lint-ignore no-explicit-any
export async function runPendingClassification(
  supabase: any,
  supabaseUrl: string,
  serviceRoleKey: string,
  orgId: string,
  options?: { continuation?: boolean },
): Promise<ClassifyPass> {
  const { data: job, error: jobError } = await supabase
    .from("classification_jobs")
    .select("run_id, status, updated_at, cursor_id")
    .eq("org_id", orgId)
    .maybeSingle();
  if (jobError) return emptyPass({ error: jobError.message, more: true });

  const updatedAt = job?.updated_at ? new Date(job.updated_at).getTime() : 0;
  const fresh = job?.status === "running" && Date.now() - updatedAt < ACTIVE_MS;
  if (fresh && !options?.continuation) {
    return emptyPass({
      skipped: true,
      reason: "in_progress",
      runId: job?.run_id ?? null,
      cursor: job?.cursor_id ?? null,
      more: true,
    });
  }

  const resume = job?.status === "running";
  let cursor: string | null = resume ? job?.cursor_id ?? null : null;
  let runId: string | null = resume ? job?.run_id ?? null : null;
  let batches = 0;
  let classified = 0;
  let pending = 0;

  while (batches < BATCH_LIMIT) {
    const res = await fetch(`${supabaseUrl}/functions/v1/classify-transactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
      },
      body: JSON.stringify({
        org_id: orgId,
        mode: "pending",
        cursor_id: cursor,
        run_id: runId,
      }),
    });

    const text = await res.text();
    if (!res.ok) {
      if (text.includes("Já existe uma classificação")) {
        return emptyPass({
          skipped: true,
          reason: "in_progress",
          batches,
          classified,
          pending,
          more: true,
          runId,
          cursor,
        });
      }
      return emptyPass({
        batches,
        classified,
        pending,
        more: true,
        runId,
        cursor,
        error: text.slice(0, 300),
      });
    }

    const data = text ? JSON.parse(text) : {};
    batches += 1;
    classified += (data?.cluster_matched || 0) + (data?.extra_matched || 0);
    pending += data?.cluster_pending || 0;
    runId = data?.run_id ?? runId;

    if (data?.remaining !== "more") {
      return emptyPass({ batches, classified, pending, more: false, runId, cursor: null });
    }

    cursor = data?.next_cursor ?? null;
    if (!cursor) {
      return emptyPass({ batches, classified, pending, more: false, runId, cursor: null });
    }
  }

  return emptyPass({ batches, classified, pending, more: true, runId, cursor });
}
