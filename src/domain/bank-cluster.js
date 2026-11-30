/**
 * Ordem do cluster de um lançamento bancário: manual, regra adicional
 * (descrição e documento, depois só descrição, depois só documento),
 * DE/PARA por CPF/CNPJ, ERP e, sem correspondência, pendente.
 * Não escolhe regra por nome e não devolve alteração de valor.
 */

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function clusterDocument(value) {
  if (value == null) return null;
  const raw = typeof value === "object" && value && "value" in value ? value.value : value;
  if (raw == null) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length !== 11 && digits.length !== 14) return null;
  if (/^0+$/.test(digits)) return null;
  return digits;
}

/**
 * Saída: quem recebeu. Entrada: quem pagou. Cartão, sem paymentData, usa o
 * estabelecimento. O outro lado do pagamento não entra como substituto.
 *
 * @param {{ paymentData?: { receiver?: { name?: string | null, documentNumber?: unknown } | null, payer?: { name?: string | null, documentNumber?: unknown } | null } | null, merchant?: { cnpj?: unknown, businessName?: string | null, name?: string | null } | null } | null | undefined} raw
 * @param {"entrada" | "saida"} direction
 * @returns {{ document: string | null, name: string | null }}
 */
export function counterpartyFromRaw(raw, direction) {
  const payload = raw || {};
  const payment = payload.paymentData || {};
  const side = direction === "saida" ? payment.receiver : payment.payer;
  if (side) {
    return { document: clusterDocument(side.documentNumber), name: side.name || null };
  }
  const merchant = payload.merchant;
  if (merchant) {
    return {
      document: clusterDocument(merchant.cnpj),
      name: merchant.businessName || merchant.name || null,
    };
  }
  return { document: null, name: null };
}

/**
 * @param {Array<{ cnpj?: string | null, cluster_label?: string | null, cluster_category_id?: string | null, applies_to?: string | null, supplier_name?: string | null }>} rules
 * @param {string} document
 * @param {"entrada" | "saida"} direction
 * @returns {{ conflict: boolean, rule: { cluster_label: string, cluster_category_id: string | null } | null }}
 */
export function lookupDepara(rules, document, direction) {
  /** @type {Map<string, { cluster_label: string, cluster_category_id: string | null }>} */
  const byLabel = new Map();
  for (const rule of rules || []) {
    if ((rule.applies_to || "saida") !== direction) continue;
    if (clusterDocument(rule.cnpj) !== document) continue;
    const label = String(rule.cluster_label || "").trim();
    const key = label.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    if (!key || byLabel.has(key)) continue;
    byLabel.set(key, { cluster_label: label, cluster_category_id: rule.cluster_category_id || null });
  }
  if (byLabel.size > 1) return { conflict: true, rule: null };
  const rule = [...byLabel.values()][0] || null;
  return { conflict: false, rule };
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeExtraText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeExtraDocument(value) {
  return clusterDocument(value);
}

/**
 * @param {{ priority?: number | string | null } | null | undefined} rule
 * @returns {number}
 */
export function extraPriority(rule) {
  const value = Number(rule && rule.priority);
  return Number.isFinite(value) ? value : 100;
}

/**
 * @param {{ description_contains?: unknown, document?: unknown } | null | undefined} rule
 * @returns {"both" | "description" | "document" | "invalid"}
 */
export function extraRuleShape(rule) {
  const description = normalizeExtraText(rule && rule.description_contains);
  const document = normalizeExtraDocument(rule && rule.document);
  if (description && document) return "both";
  if (description) return "description";
  if (document) return "document";
  return "invalid";
}

/**
 * @param {{ description?: unknown, document?: unknown, rules?: Array<{ id?: string | null, description_contains?: unknown, document?: unknown, cluster_label?: string | null, cluster_category_id?: string | null, priority?: number | null, active?: boolean | null }> | null } | null | undefined} input
 */
export function matchExtraRules(input) {
  const description = normalizeExtraText(input && input.description);
  const document = normalizeExtraDocument(input && input.document);
  const active = ((input && input.rules) || []).filter((rule) => rule.active !== false && extraRuleShape(rule) !== "invalid");
  const tiers = ["both", "description", "document"];
  for (const tier of tiers) {
    const matching = active.filter((rule) => {
      if (extraRuleShape(rule) !== tier) return false;
      const needle = normalizeExtraText(rule.description_contains);
      const ruleDocument = normalizeExtraDocument(rule.document);
      if ((tier === "both" || tier === "description") && (!needle || !description.includes(needle))) return false;
      if ((tier === "both" || tier === "document") && (!ruleDocument || ruleDocument !== document)) return false;
      return true;
    });
    if (!matching.length) continue;
    const best = Math.min(...matching.map((rule) => extraPriority(rule)));
    const top = matching.filter((rule) => extraPriority(rule) === best);
    const labels = new Map();
    for (const rule of top) {
      const key = normalizeExtraText(rule.cluster_label);
      if (key && !labels.has(key)) labels.set(key, rule);
    }
    if (labels.size > 1) return { action: "conflict", tier, priority: best, rules: top };
    return { action: "match", tier, priority: best, rule: top[0], rules: top };
  }
  return { action: "none", tier: null, priority: null, rule: null, rules: [] };
}

/**
 * @param {object} input
 * @param {string | null | undefined} input.clusterSource
 * @param {string | null | undefined} [input.currentLabel]
 * @param {string | null | undefined} [input.extraRuleId]
 * @param {string | null | undefined} [input.description]
 * @param {Array<object> | null | undefined} [input.extraRules]
 * @param {{ paymentData?: { receiver?: { name?: string | null, documentNumber?: unknown } | null, payer?: { name?: string | null, documentNumber?: unknown } | null } | null, merchant?: { cnpj?: unknown, businessName?: string | null, name?: string | null } | null } | null | undefined} input.raw
 * @param {"entrada" | "saida"} input.direction
 * @param {Array<{ cnpj?: string | null, cluster_label?: string | null, cluster_category_id?: string | null, applies_to?: string | null, supplier_name?: string | null }>} input.rules
 * @param {Set<string> | string[] | null | undefined} input.ownDocuments
 * @param {boolean} input.erpEnabled
 * @param {string | null | undefined} [input.erpCategory]
 * @param {string | null | undefined} [input.erpCategoryId]
 * @returns {{
 *   action: "keep" | "rule" | "erp" | "pending" | "extra",
 *   reason: string,
 *   cluster_label: string | null,
 *   cluster_category_id: string | null,
 *   cluster_source: "rule" | "erp" | "extra" | null,
 *   extra_rule_id?: string | null,
 *   conflict_rules?: Array<{ id?: string | null, cluster_label?: string | null, description_contains?: string | null, document?: string | null, priority?: number | null }>,
 * }}
 */
export function decideCluster(input) {
  const source = input.clusterSource || null;
  if (source === "manual") {
    return { action: "keep", reason: "manual", cluster_label: null, cluster_category_id: null, cluster_source: null };
  }

  const party = counterpartyFromRaw(input.raw, input.direction);
  const extra = matchExtraRules({
    description: input.description,
    document: party.document,
    rules: input.extraRules,
  });
  if (extra.action === "conflict") {
    return {
      action: "keep",
      reason: "extra_conflict",
      cluster_label: null,
      cluster_category_id: null,
      cluster_source: null,
      conflict_rules: extra.rules.map((rule) => ({
        id: rule.id || null,
        cluster_label: rule.cluster_label || null,
        description_contains: rule.description_contains == null ? null : String(rule.description_contains),
        document: rule.document == null ? null : String(rule.document),
        priority: rule.priority ?? null,
      })),
    };
  }
  if (extra.action === "match" && extra.rule) {
    const label = String(extra.rule.cluster_label || "").trim();
    const sameRule = source === "extra" && input.extraRuleId && input.extraRuleId === extra.rule.id;
    const sameLabel = normalizeExtraText(input.currentLabel) === normalizeExtraText(label);
    if (sameRule && sameLabel) {
      return {
        action: "keep",
        reason: "already_extra",
        cluster_label: label,
        cluster_category_id: extra.rule.cluster_category_id || null,
        cluster_source: "extra",
      };
    }
    return {
      action: "extra",
      reason: extra.tier || "extra",
      cluster_label: label,
      cluster_category_id: extra.rule.cluster_category_id || null,
      cluster_source: "extra",
      extra_rule_id: extra.rule.id || null,
    };
  }

  if (source) {
    return { action: "keep", reason: "historical", cluster_label: null, cluster_category_id: null, cluster_source: null };
  }

  const own = input.ownDocuments instanceof Set ? input.ownDocuments : new Set(input.ownDocuments || []);
  if (party.document && own.has(party.document)) {
    return pending("own_document", input);
  }
  if (!party.document) {
    return pending("no_document", input);
  }
  const found = lookupDepara(input.rules, party.document, input.direction);
  if (found.conflict) {
    return { action: "pending", reason: "conflict", cluster_label: null, cluster_category_id: null, cluster_source: null };
  }
  if (found.rule) {
    return {
      action: "rule",
      reason: "depara",
      cluster_label: found.rule.cluster_label,
      cluster_category_id: found.rule.cluster_category_id,
      cluster_source: "rule",
    };
  }
  return pending("no_match", input);
}

/**
 * O ERP só é consultado depois do DE/PARA, em saída com valor negativo, e
 * nunca quando o documento tem classificações conflitantes.
 *
 * @param {{ action: string, reason: string }} decision
 * @param {"entrada" | "saida"} direction
 * @param {unknown} amount
 * @param {unknown} date
 * @param {boolean} erpEnabled
 */
export function shouldConsultErp(decision, direction, amount, date, erpEnabled) {
  return erpEnabled === true
    && decision.action === "pending"
    && decision.reason !== "conflict"
    && direction === "saida"
    && Number(amount) < 0
    && !!date;
}

/**
 * @param {string} reason
 * @param {{ erpEnabled?: boolean, erpCategory?: string | null, erpCategoryId?: string | null }} input
 * @returns {{ action: "erp" | "pending", reason: string, cluster_label: string | null, cluster_category_id: string | null, cluster_source: "erp" | null }}
 */
function pending(reason, input) {
  if (input.erpEnabled && input.erpCategory) {
    return {
      action: "erp",
      reason: "erp",
      cluster_label: input.erpCategory,
      cluster_category_id: input.erpCategoryId || null,
      cluster_source: "erp",
    };
  }
  return { action: "pending", reason, cluster_label: null, cluster_category_id: null, cluster_source: null };
}
