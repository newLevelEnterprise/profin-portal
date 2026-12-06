// Espelha src/domain/bank-cluster.js, que é onde a ordem do cluster tem teste.
// Manual preservada, regra adicional, DE/PARA e pendente. Sem alteração de valor.

export function clusterDocument(value) {
  if (value == null) return null;
  const raw = typeof value === "object" && value && "value" in value ? value.value : value;
  if (raw == null) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length !== 11 && digits.length !== 14) return null;
  if (/^0+$/.test(digits)) return null;
  return digits;
}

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

export function normalizeExtraText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeExtraDocument(value) {
  return clusterDocument(value);
}

export function extraPriority(rule) {
  const value = Number(rule && rule.priority);
  return Number.isFinite(value) ? value : 100;
}

export function extraRuleShape(rule) {
  const description = normalizeExtraText(rule && rule.description_contains);
  const document = normalizeExtraDocument(rule && rule.document);
  if (description && document) return "both";
  if (description) return "description";
  if (document) return "document";
  return "invalid";
}

/** Espaço no fim do termo da planilha faz parte da busca: "PIX TRANSF " não casa com "PIX TRANSFERENCIA". */
export function extraNeedle(value) {
  const raw = String(value ?? "");
  const trailing = /\s$/.test(raw);
  const text = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ");
  return trailing ? `${text.trimEnd()} ` : text.trim();
}

function isGenericSupplierLabel(label) {
  const key = normalizeExtraText(label);
  return key === "fornecedores a identificar" || key === "fornecedores diversos";
}

function dropShorterNeedles(rules) {
  return rules.filter((rule) => {
    const needle = extraNeedle(rule.description_contains);
    return !rules.some((other) => {
      const otherNeedle = extraNeedle(other.description_contains);
      return otherNeedle.length > needle.length && otherNeedle.includes(needle);
    });
  });
}

export function matchExtraRules(input) {
  const description = normalizeExtraText(input && input.description);
  const document = normalizeExtraDocument(input && input.document);
  const active = ((input && input.rules) || []).filter((rule) => rule.active !== false && extraRuleShape(rule) !== "invalid");
  const tiers = ["both", "description", "document"];
  for (const tier of tiers) {
    const matching = active.filter((rule) => {
      if (extraRuleShape(rule) !== tier) return false;
      const needle = extraNeedle(rule.description_contains);
      const ruleDocument = normalizeExtraDocument(rule.document);
      if ((tier === "both" || tier === "description") && (!needle.trim() || !description.includes(needle))) return false;
      if ((tier === "both" || tier === "document") && (!ruleDocument || ruleDocument !== document)) return false;
      return true;
    });
    if (!matching.length) continue;
    const best = Math.min(...matching.map((rule) => extraPriority(rule)));
    const top = dropShorterNeedles(matching.filter((rule) => extraPriority(rule) === best));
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
    if (isGenericSupplierLabel(label)) {
      const depara = classifyByDepara(input, party);
      if (depara.action === "rule") return depara;
    }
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

  // Regra especial e DE/PARA já gravados ficam. IA, ERP e qualquer outra
  // origem antiga não bloqueiam essas duas fontes.
  if (source === "extra" || source === "rule") {
    return { action: "keep", reason: "historical", cluster_label: null, cluster_category_id: null, cluster_source: null };
  }

  return classifyByDepara(input, party);
}

function classifyByDepara(input, party) {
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

export function shouldConsultErp(decision, direction, amount, date, erpEnabled) {
  return erpEnabled === true
    && decision.action === "pending"
    && decision.reason !== "conflict"
    && direction === "saida"
    && Number(amount) < 0
    && !!date;
}

function pending(reason, input) {
  void input;
  return { action: "pending", reason, cluster_label: null, cluster_category_id: null, cluster_source: null };
}
