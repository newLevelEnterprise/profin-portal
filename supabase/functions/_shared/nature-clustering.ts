// Shared helpers for bank classification corrections and cluster categories.
// The bank classifier does not call a model. Balancete classification lives
// in analyze-document and classify-document.

// The client-specific granular chart-of-accounts list (their own "Histórico"
// codes, e.g. "005031-ALUGUEIS") that supplier/CNPJ rules assign to.
export type ClusterCategory = {
  id?: string;
  code?: string | null;
  name: string;
  sort_order?: number;
};

export type ClusterRule = {
  id: string;
  supplier_name: string;
  cnpj: string | null;
  historico_hint: string | null;
  cluster_category_id: string | null;
  cluster_label: string;
};

// ── Load an org's cluster categories, seeding from the DB-side default list
// (public.get_default_cluster_categories()) if the org has none yet.
export async function loadOrSeedClusterCategories(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  orgId: string
): Promise<ClusterCategory[]> {
  const { data: existing } = await supabase
    .from("cluster_categories")
    .select("*")
    .eq("org_id", orgId)
    .order("sort_order");

  if (existing && existing.length > 0) return existing;

  const { data: defaults, error: rpcErr } = await supabase.rpc("get_default_cluster_categories");
  if (rpcErr || !defaults) {
    throw new Error("Failed to load default cluster categories: " + (rpcErr?.message ?? "no data"));
  }

  const toInsert = (defaults as ClusterCategory[]).map((c) => ({ ...c, org_id: orgId }));
  const { data: inserted, error: insertErr } = await supabase
    .from("cluster_categories")
    .insert(toInsert)
    .select("*");
  if (insertErr) throw new Error("Failed to seed cluster categories: " + insertErr.message);

  return inserted || [];
}

// ── Normalization helpers for matching a Pluggy transaction against a rule ──
export function normalizeCnpj(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/\D/g, "");
  return digits.length > 0 ? digits : null;
}

const DIACRITICS_RE = new RegExp("[\\u0300-\\u036f]", "g");

export function normalizeSupplierName(value: string | null | undefined): string {
  return String(value ?? "")
    .normalize("NFD").replace(DIACRITICS_RE, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Best-effort extraction of a counterparty name/CNPJ from a Pluggy
// transaction's raw payload — Pluggy nests these under paymentData for PIX/TED
// and under merchant for card transactions; neither is a flat column. Which
// column actually holds this payload varies by how the row was synced (see
// ofGetRawTransaction in openfinance-dashboard.js for the same fallback).
export function extractCounterparty(transaction: {
  description?: string | null;
  // deno-lint-ignore no-explicit-any
  raw?: any;
  // deno-lint-ignore no-explicit-any
  raw_json?: any;
  // deno-lint-ignore no-explicit-any
  metadata?: any;
}): { name: string | null; cnpj: string | null } {
  const raw = transaction.raw ?? transaction.raw_json ?? transaction.metadata ?? {};
  const payer = raw?.paymentData?.payer;
  const receiver = raw?.paymentData?.receiver;
  const merchant = raw?.merchant;

  // businessName is the fuller registered name Pluggy returns for card
  // merchants (e.g. "TBRH RECURSOS HUMANOS LTDA") vs the shorter/lowercased
  // .name display label — prefer it when present.
  const name = receiver?.name || payer?.name || merchant?.businessName || merchant?.name || null;
  const cnpj = normalizeCnpj(
    receiver?.documentNumber?.value || payer?.documentNumber?.value || merchant?.cnpj || null
  );

  return { name, cnpj };
}

// A manual correction a user made to one specific transaction, generalized
// to every other transaction from the same counterparty (matched by CNPJ
// when known, otherwise by normalized supplier name). Cluster propagation
// lives on the DE/PARA; this match is what still copies a saved natureza.
export type ClassificationCorrection = {
  id: string;
  match_type: "cnpj" | "supplier_name";
  match_value: string;
  nature_category_id: string | null;
  nature_category_name: string | null;
  ai_cashflow_type: "FCO" | "FCI" | "FCF" | null;
  cluster_category_id: string | null;
  cluster_label: string | null;
};

// Unlike matchClusterRule, this is an exact match on match_value — both the
// write path (correct-transaction-classification) and this read path derive
// match_value identically via extractCounterparty + normalizeSupplierName, so
// a substring match isn't needed and would risk over-matching.
export function matchCorrection(
  corrections: ClassificationCorrection[],
  transaction: { description?: string | null; raw?: unknown; raw_json?: unknown; metadata?: unknown }
): ClassificationCorrection | null {
  const { name, cnpj } = extractCounterparty(transaction);

  if (cnpj) {
    const byCnpj = corrections.find((c) => c.match_type === "cnpj" && c.match_value === cnpj);
    if (byCnpj) return byCnpj;
  }

  const normalizedName = normalizeSupplierName(name);
  if (normalizedName) {
    const byName = corrections.find(
      (c) => c.match_type === "supplier_name" && c.match_value === normalizedName
    );
    if (byName) return byName;
  }

  return null;
}

// Try CNPJ match first (unambiguous), then a normalized supplier-name
// contains-match against the free-text description as a fallback (bank
// descriptions often embed the supplier name Pluggy didn't structure).
export function matchClusterRule(
  rules: ClusterRule[],
  transaction: { description?: string | null; raw?: unknown; raw_json?: unknown; metadata?: unknown }
): ClusterRule | null {
  const { name, cnpj } = extractCounterparty(transaction);

  if (cnpj) {
    const byCnpj = rules.find((r) => r.cnpj && normalizeCnpj(r.cnpj) === cnpj);
    if (byCnpj) return byCnpj;
  }

  const haystacks = [normalizeSupplierName(name), normalizeSupplierName(transaction.description)]
    .filter(Boolean);

  for (const rule of rules) {
    const needle = normalizeSupplierName(rule.supplier_name);
    if (!needle) continue;
    if (haystacks.some((h) => h.includes(needle))) return rule;
  }

  return null;
}

// ── Inflows and rule direction ──────────────────────────────────────────────
// Rules historically only ever applied to outflows (inflows skip the cluster
// machinery entirely). A rule now says which side it is for; rows that
// predate the column are outflow rules, which is how they were always used.
export type DirectedClusterRule = ClusterRule & { applies_to?: string | null };

export function rulesFor(rules: DirectedClusterRule[], direction: "saida" | "entrada"): DirectedClusterRule[] {
  return rules.filter((r) => (r.applies_to ?? "saida") === direction);
}

export type InflowCluster = {
  cluster_category_id: string | null;
  cluster_label: string;
  cluster_source: "rule" | "manual";
};

// The legacy answer for every inflow — what the classifier wrote before an
// org could configure anything. An org with no inflow label keeps getting
// exactly this, byte for byte.
export const LEGACY_INFLOW_CLUSTER: InflowCluster = Object.freeze({
  cluster_category_id: null,
  cluster_label: "Entrada",
  cluster_source: "manual",
});

// An org that set organizations.inflow_cluster_label gets its inflows
// labeled: by an inflow rule when one matches (a loan credit is not a client
// receipt), else by the org's default inflow label.
export function resolveInflowCluster(
  transaction: { description?: string | null; raw?: unknown; raw_json?: unknown; metadata?: unknown },
  inflowLabel: string | null | undefined,
  inflowRules: ClusterRule[],
  categoryIdByName: Map<string, string | undefined>
): InflowCluster {
  const label = (inflowLabel ?? "").trim();
  if (!label) return { ...LEGACY_INFLOW_CLUSTER };

  const rule = inflowRules.length ? matchClusterRule(inflowRules, transaction) : null;
  if (rule) {
    return {
      cluster_category_id: rule.cluster_category_id ?? categoryIdByName.get(rule.cluster_label) ?? null,
      cluster_label: rule.cluster_label,
      cluster_source: "rule",
    };
  }
  return { cluster_category_id: categoryIdByName.get(label) ?? null, cluster_label: label, cluster_source: "manual" };
}

// A row classified from the client's ERP payment base is evidence tied to
// that specific bank line; a supplier-level correction or rule must not
// overwrite it on a later pass.
export function isErpClassified(transaction: { cluster_source?: string | null }): boolean {
  return transaction.cluster_source === "erp";
}

// ── The org's own documents ────────────────────────────────────────────────
// Pluggy puts the account holder as the counterparty of most bank-side lines
// (fees, IOF, interest, discounted receivables, payroll batches). A rule or
// correction keyed by the org's OWN CNPJ therefore matches all of those at
// once: Timbre had "TBRH → Pessoal temporário" learned by the AI three times
// in one afternoon, pulling every fee into payroll. Nothing supplier-level is
// ever keyed by a document that belongs to the org itself.
export function ownDocuments(companies: Array<{ cnpj?: string | null }> | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const c of companies ?? []) {
    const digits = normalizeCnpj(c?.cnpj ?? null);
    if (digits) out.add(digits);
  }
  return out;
}

export function isOwnDocument(document: string | null | undefined, own: Set<string>): boolean {
  const digits = normalizeCnpj(document ?? null);
  return !!digits && own.has(digits);
}
