/**
 * Prévia da reaplicação das regras adicionais.
 * Não altera valor, não tira classificação antiga quando nada corresponde
 * e separa o que já está fora do fluxo de caixa.
 */
import { decideCluster, normalizeExtraText } from "./bank-cluster.js";

/**
 * @typedef {object} ExtraPlanTransaction
 * @property {string} id
 * @property {string | null} [description]
 * @property {unknown} [amount]
 * @property {string | null} [pluggy_account_id]
 * @property {string | null} [cluster_source]
 * @property {string | null} [cluster_label]
 * @property {string | null} [cluster_extra_rule_id]
 * @property {boolean | null} [cashflow_ignore]
 * @property {unknown} [cashflow_effective_amount]
 * @property {object | null} [raw]
 */

/**
 * Cartão entra com sinal invertido, como o fluxo de caixa já faz.
 * @param {{ amount?: unknown }} transaction
 * @param {{ type?: string | null, subtype?: string | null, name?: string | null, marketing_name?: string | null, number?: string | null, pluggy_account_id?: string | null } | null | undefined} account
 * @returns {"entrada" | "saida"}
 */
export function transactionDirection(transaction, account) {
  const amount = Number(transaction?.amount || 0);
  const text = normalizeExtraText([
    account?.type,
    account?.subtype,
    account?.name,
    account?.marketing_name,
    account?.number,
  ].join(" "));
  const credit = text.includes("credit") || text.includes("cartao") || text.includes("credito");
  const signed = credit && amount !== 0 ? -amount : amount;
  return signed < 0 ? "saida" : "entrada";
}

/**
 * @param {ReadonlyArray<ExtraPlanTransaction>} transactions
 * @param {{ accounts?: Array<{ pluggy_account_id?: string | null, type?: string | null, subtype?: string | null, name?: string | null, marketing_name?: string | null, number?: string | null }>, rules?: Array<{ cnpj?: string | null, cluster_label?: string | null, cluster_category_id?: string | null, applies_to?: string | null, supplier_name?: string | null }>, extraRules?: object[], ownDocuments?: Set<string> | string[] }} [input]
 */
export function planExtraReprocess(transactions, input) {
  const accounts = new Map((input?.accounts || []).map((account) => [account.pluggy_account_id, account]));
  const changes = [];
  const conflicts = [];
  for (const tx of transactions || []) {
    const decision = decideCluster({
      clusterSource: tx.cluster_source,
      currentLabel: tx.cluster_label,
      extraRuleId: tx.cluster_extra_rule_id,
      description: tx.description,
      raw: tx.raw,
      direction: transactionDirection(tx, accounts.get(tx.pluggy_account_id)),
      rules: input?.rules || [],
      extraRules: input?.extraRules || [],
      ownDocuments: input?.ownDocuments || [],
      erpEnabled: false,
    });
    if (decision.reason === "extra_conflict") {
      conflicts.push({
        id: tx.id,
        previous: tx.cluster_label || null,
        rules: (decision.conflict_rules || []).map((rule) => ({
          id: rule.id || null,
          label: rule.cluster_label,
          description_contains: rule.description_contains || null,
          document: rule.document || null,
          priority: Number(rule.priority ?? 100),
        })),
      });
      continue;
    }
    if (decision.action !== "extra") continue;
    const ignored = tx.cashflow_ignore === true;
    const effective = ignored ? 0 : Number(tx.cashflow_effective_amount ?? tx.amount ?? 0);
    changes.push({
      id: tx.id,
      previous: tx.cluster_label || null,
      previousSource: tx.cluster_source || null,
      next: decision.cluster_label,
      nextCategoryId: decision.cluster_category_id,
      ruleId: decision.extra_rule_id,
      tier: decision.reason,
      direction: transactionDirection(tx, accounts.get(tx.pluggy_account_id)),
      ignored,
      effectiveAmount: effective,
    });
  }

  const moved = new Map();
  for (const change of changes) {
    if (!change.effectiveAmount) continue;
    const from = change.previous || "Sem classificação";
    const key = `${from} → ${change.next}`;
    const row = moved.get(key) || { from, to: change.next, count: 0, amount: 0 };
    row.count += 1;
    row.amount += Math.abs(change.effectiveAmount);
    moved.set(key, row);
  }

  return {
    affected: changes.length,
    changes,
    conflicts,
    cashflow: [...moved.values()],
    ignoredAffected: changes.filter((change) => change.ignored).length,
  };
}
