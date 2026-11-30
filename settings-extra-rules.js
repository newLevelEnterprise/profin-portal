let _extraRules = [];
let _extraCategories = [];
let _extraSession = null;
let _extraPlan = null;
let _extraApi = null;

async function extraApi() {
  if (_extraApi) return _extraApi;
  const [rules, plan] = await Promise.all([
    import("./src/domain/extra-classification-rules.js"),
    import("./src/domain/extra-classification-plan.js"),
  ]);
  _extraApi = { ...rules, ...plan };
  return _extraApi;
}

function extraStatus(text) {
  const el = document.getElementById("extraRulesStatus");
  if (el) el.textContent = text || "";
}

function extraRuleKey(rule) {
  return `${(rule.description_contains || "").trim().toLowerCase()}|${rule.document || ""}|${(rule.cluster_label || "").trim().toLowerCase()}`;
}

async function loadExtraCategories(orgId) {
  const { data, error } = await supabaseClient
    .from("cluster_categories")
    .select("id, name, sort_order")
    .eq("org_id", orgId)
    .order("sort_order");
  if (error) throw new Error(error.message);
  _extraCategories = data || [];
}

function fillExtraCategorySelect(selectedId) {
  const select = document.getElementById("extraRuleCategory");
  select.innerHTML = _extraCategories
    .map((category) => `<option value="${category.id}" ${category.id === selectedId ? "selected" : ""}>${escapeHtml(category.name)}</option>`)
    .join("");
}

async function ensureExtraCategory(label) {
  const normalize = (value) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  const found = _extraCategories.find((category) => normalize(category.name) === normalize(label));
  if (found) return found;
  const sort = _extraCategories.reduce((max, category) => Math.max(max, category.sort_order || 0), 0) + 1;
  const { data, error } = await supabaseClient
    .from("cluster_categories")
    .insert({ org_id: _extraSession.orgId, name: label, sort_order: sort })
    .select("id, name, sort_order")
    .single();
  if (error) throw new Error(error.message);
  _extraCategories.push(data);
  return data;
}

function renderExtraRules() {
  const container = document.getElementById("extraRulesList");
  if (!_extraRules.length) {
    container.innerHTML = `<div style="text-align:center;padding:32px;color:var(--muted)">Nenhuma regra adicional</div>`;
    return;
  }
  const rows = _extraRules.map((rule) => `
    <tr>
      <td>${escapeHtml(rule.description_contains || "—")}</td>
      <td>${escapeHtml(formatCnpjCpf(rule.document) || "—")}</td>
      <td>${escapeHtml(rule.cluster_label || "")}</td>
      <td>${rule.priority}</td>
      <td>${rule.active ? "Ativa" : "Inativa"}</td>
      <td style="white-space:nowrap">
        <button type="button" class="btn-secondary" style="font-size:12px" data-extra-edit="${rule.id}">Editar</button>
        <button type="button" class="btn-secondary" style="font-size:12px" data-extra-toggle="${rule.id}">${rule.active ? "Desativar" : "Ativar"}</button>
        <button type="button" class="btn-secondary" style="font-size:12px" data-extra-delete="${rule.id}">Excluir</button>
      </td>
    </tr>`).join("");
  container.innerHTML = `
    <table class="saldo-table list-table" style="font-size:13px">
      <thead><tr><th>Descrição contém</th><th>CPF/CNPJ</th><th>Categoria</th><th>Prioridade</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function loadExtraRules() {
  const { data, error } = await supabaseClient
    .from("classification_extra_rules")
    .select("id, description_contains, document, cluster_category_id, cluster_label, priority, active")
    .eq("org_id", _extraSession.orgId)
    .order("priority")
    .order("description_contains");
  if (error) throw new Error(error.message);
  _extraRules = data || [];
  renderExtraRules();
}

function openExtraRuleModal(id) {
  const rule = id ? _extraRules.find((item) => item.id === id) : null;
  document.getElementById("extraRuleModalTitle").textContent = rule ? "Editar regra adicional" : "Adicionar regra adicional";
  document.getElementById("extraRuleId").value = rule?.id || "";
  document.getElementById("extraRuleDescription").value = rule?.description_contains || "";
  document.getElementById("extraRuleDocument").value = rule?.document ? formatCnpjCpf(rule.document) : "";
  document.getElementById("extraRulePriority").value = rule?.priority ?? 100;
  document.getElementById("extraRuleActive").checked = rule ? rule.active !== false : true;
  document.getElementById("extraRuleError").textContent = "";
  fillExtraCategorySelect(rule?.cluster_category_id || _extraCategories[0]?.id || "");
  document.getElementById("extraRuleModalRoot").style.display = "flex";
}

function closeExtraRuleModal() {
  document.getElementById("extraRuleModalRoot").style.display = "none";
}

async function saveExtraRules(rules) {
  const existing = new Set(_extraRules.map(extraRuleKey));
  let inserted = 0;
  for (const draft of rules) {
    const category = await ensureExtraCategory(draft.cluster_label);
    const row = {
      org_id: _extraSession.orgId,
      description_contains: draft.description_contains,
      document: draft.document,
      cluster_category_id: category.id,
      cluster_label: category.name,
      priority: draft.priority,
      active: draft.active !== false,
    };
    if (existing.has(extraRuleKey(row))) continue;
    const { error } = await supabaseClient.from("classification_extra_rules").insert(row);
    if (error) throw new Error(error.message);
    existing.add(extraRuleKey(row));
    inserted += 1;
  }
  await loadExtraRules();
  return inserted;
}

function renderExtraPreview(plan, rulesById) {
  const box = document.getElementById("extraRulesPreview");
  const money = (value) => Number(value || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  const sample = plan.changes.slice(0, 30).map((change) => {
    const rule = rulesById.get(change.ruleId);
    const criterion = [rule?.description_contains, rule?.document ? formatCnpjCpf(rule.document) : ""].filter(Boolean).join(" + ");
    return `<tr>
      <td>${escapeHtml(change.previous || "Sem classificação")}</td>
      <td>${escapeHtml(change.next || "")}</td>
      <td>${escapeHtml(criterion || change.tier)}</td>
      <td>${change.ignored ? "fora do fluxo" : money(change.effectiveAmount)}</td>
    </tr>`;
  }).join("");
  const impact = plan.cashflow.length
    ? plan.cashflow.map((row) => `<li>${escapeHtml(row.from)} → ${escapeHtml(row.to)}: ${row.count} lançamentos, ${money(row.amount)}</li>`).join("")
    : "<li>Nenhum valor que entra no fluxo muda de categoria.</li>";
  const conflicts = plan.conflicts.length
    ? `<p>${plan.conflicts.length} conflitos de mesma prioridade. A classificação anterior desses lançamentos será mantida.</p>`
    : "<p>Nenhum conflito.</p>";
  box.innerHTML = `
    <div style="padding:12px 0">
      <strong>${plan.affected} lançamentos seriam reclassificados.</strong>
      <p>${plan.ignoredAffected} deles já estão fora do fluxo (transferência interna ou fatura) e só mudam o rótulo. Os valores originais não são alterados.</p>
      <p>Impacto no fluxo de caixa</p>
      <ul>${impact}</ul>
      ${conflicts}
      ${sample ? `<table class="saldo-table list-table" style="font-size:13px"><thead><tr><th>Classificação anterior</th><th>Nova classificação</th><th>Regra</th><th>Fluxo</th></tr></thead><tbody>${sample}</tbody></table>` : ""}
      ${plan.changes.length > 30 ? `<p>Mostrando 30 de ${plan.changes.length}.</p>` : ""}
      <button type="button" id="btnExtraApply" class="btn-primary" style="margin-top:8px" ${plan.affected || plan.conflicts.length ? "" : "disabled"}>Aplicar reprocessamento</button>
    </div>`;
  document.getElementById("btnExtraApply")?.addEventListener("click", applyExtraReprocess);
}

async function previewExtraReprocess() {
  extraStatus("Montando a prévia…");
  const api = await extraApi();
  const { data: accounts, error: accountError } = await supabaseClient
    .from("pluggy_accounts")
    .select("pluggy_account_id, type, subtype, name, marketing_name, number")
    .eq("org_id", _extraSession.orgId);
  if (accountError) throw new Error(accountError.message);
  const { data: depara, error: deparaError } = await supabaseClient
    .from("transaction_cluster_rules")
    .select("cnpj, cluster_label, cluster_category_id, applies_to")
    .eq("org_id", _extraSession.orgId);
  if (deparaError) throw new Error(deparaError.message);
  const transactions = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseClient
      .from("pluggy_transactions")
      .select("id, description, amount, pluggy_account_id, cluster_source, cluster_label, cluster_category_id, cluster_extra_rule_id, cashflow_ignore, cashflow_effective_amount, raw")
      .eq("org_id", _extraSession.orgId)
      .is("deleted_at", null)
      .order("id")
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    transactions.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  _extraPlan = api.planExtraReprocess(transactions, {
    accounts: accounts || [],
    rules: depara || [],
    extraRules: _extraRules.filter((rule) => rule.active !== false),
  });
  renderExtraPreview(_extraPlan, new Map(_extraRules.map((rule) => [rule.id, rule])));
  extraStatus("");
}

async function applyExtraReprocess() {
  if (!_extraPlan) return;
  if (!window.confirm(`Aplicar ${_extraPlan.affected} reclassificações? Lançamentos sem regra correspondente e conflitos permanecem como estão.`)) return;
  extraStatus("Aplicando…");
  const rulesById = new Map(_extraRules.map((rule) => [rule.id, rule]));
  for (let index = 0; index < _extraPlan.changes.length; index += 25) {
    const batch = _extraPlan.changes.slice(index, index + 25);
    await Promise.all(batch.map(async (change) => {
      const { error } = await supabaseClient.from("pluggy_transactions").update({
        cluster_label: change.next,
        cluster_category_id: change.nextCategoryId,
        cluster_source: "extra",
        cluster_extra_rule_id: change.ruleId,
        cluster_classified_at: new Date().toISOString(),
      }).eq("id", change.id).eq("org_id", _extraSession.orgId);
      if (error) throw new Error(error.message);
      const rule = rulesById.get(change.ruleId);
      await supabaseClient.from("classification_extra_applications").insert({
        org_id: _extraSession.orgId,
        transaction_id: change.id,
        rule_id: change.ruleId,
        description_contains: rule?.description_contains || null,
        document: rule?.document || null,
        cluster_label: change.next,
      });
    }));
  }
  if (_extraPlan.conflicts.length) {
    const { error } = await supabaseClient.from("classification_extra_conflicts").upsert(
      _extraPlan.conflicts.map((conflict) => ({
        org_id: _extraSession.orgId,
        transaction_id: conflict.id,
        rule_ids: conflict.rules.map((rule) => rule.id).filter(Boolean),
        labels: [...new Set(conflict.rules.map((rule) => rule.label))],
      })),
      { onConflict: "transaction_id" },
    );
    if (error) throw new Error(error.message);
  }
  _extraPlan = null;
  document.getElementById("extraRulesPreview").innerHTML = "";
  extraStatus("Reprocessamento aplicado. Uma segunda execução não duplica essas classificações.");
}

async function initExtraRules(session) {
  _extraSession = session;
  const list = document.getElementById("extraRulesList");
  if (!list || !session?.orgId) return;
  try {
    await extraApi();
    await loadExtraCategories(session.orgId);
    await loadExtraRules();
  } catch (err) {
    list.innerHTML = `<div style="padding:24px;color:var(--muted)">As regras adicionais ainda não estão disponíveis neste ambiente.</div>`;
    extraStatus(err.message || String(err));
    return;
  }

  document.getElementById("btnAddExtraRule").addEventListener("click", () => openExtraRuleModal(null));
  document.getElementById("extraRuleModalClose").addEventListener("click", closeExtraRuleModal);
  document.getElementById("extraRuleCancel").addEventListener("click", closeExtraRuleModal);
  document.getElementById("extraRulesList").addEventListener("click", async (event) => {
    const edit = event.target.closest("[data-extra-edit]")?.getAttribute("data-extra-edit");
    const toggle = event.target.closest("[data-extra-toggle]")?.getAttribute("data-extra-toggle");
    const remove = event.target.closest("[data-extra-delete]")?.getAttribute("data-extra-delete");
    try {
      if (edit) openExtraRuleModal(edit);
      if (toggle) {
        const rule = _extraRules.find((item) => item.id === toggle);
        const { error } = await supabaseClient.from("classification_extra_rules").update({ active: !rule.active, updated_at: new Date().toISOString() }).eq("id", toggle);
        if (error) throw new Error(error.message);
        await loadExtraRules();
      }
      if (remove && window.confirm("Excluir esta regra adicional?")) {
        const { error } = await supabaseClient.from("classification_extra_rules").delete().eq("id", remove);
        if (error) throw new Error(error.message);
        await loadExtraRules();
      }
    } catch (err) {
      extraStatus(err.message || String(err));
    }
  });
  document.getElementById("extraRuleForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorEl = document.getElementById("extraRuleError");
    errorEl.textContent = "";
    try {
      const api = await extraApi();
      const category = _extraCategories.find((item) => item.id === document.getElementById("extraRuleCategory").value);
      const validated = api.validateExtraRule({
        description_contains: document.getElementById("extraRuleDescription").value,
        document: document.getElementById("extraRuleDocument").value,
        cluster_label: category?.name || "",
        priority: document.getElementById("extraRulePriority").value,
      });
      if (!validated.ok) {
        errorEl.textContent = validated.error;
        return;
      }
      const payload = {
        description_contains: validated.rule.description_contains,
        document: validated.rule.document,
        cluster_label: category.name,
        cluster_category_id: category.id,
        priority: validated.rule.priority,
        active: document.getElementById("extraRuleActive").checked,
        updated_at: new Date().toISOString(),
      };
      const id = document.getElementById("extraRuleId").value;
      const query = id
        ? supabaseClient.from("classification_extra_rules").update(payload).eq("id", id).eq("org_id", session.orgId)
        : supabaseClient.from("classification_extra_rules").insert({ ...payload, org_id: session.orgId });
      const { error } = await query;
      if (error) throw new Error(error.message);
      closeExtraRuleModal();
      await loadExtraRules();
    } catch (err) {
      errorEl.textContent = err.message || String(err);
    }
  });
  document.getElementById("btnExtraInitial").addEventListener("click", async () => {
    try {
      extraStatus("Carregando as regras iniciais…");
      const api = await extraApi();
      const inserted = await saveExtraRules(api.INITIAL_EXTRA_RULES);
      extraStatus(inserted ? `${inserted} regras iniciais gravadas.` : "As regras iniciais já estavam cadastradas.");
    } catch (err) {
      extraStatus(err.message || String(err));
    }
  });
  document.getElementById("btnExtraImport").addEventListener("click", () => document.getElementById("extraRulesFile").click());
  document.getElementById("extraRulesFile").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      extraStatus("Lendo a planilha…");
      const api = await extraApi();
      const book = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const sheetName = book.SheetNames.find((name) => name.toLowerCase().includes("regras adicionais")) || book.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { header: 1, defval: null });
      const parsed = api.parseExtraRuleRows(rows);
      if (!parsed.ok) throw new Error(parsed.error);
      const inserted = await saveExtraRules(parsed.rules);
      extraStatus(`${inserted} regras importadas de "${sheetName}". ${parsed.invalid.length ? parsed.invalid.length + " linhas recusadas." : ""}`.trim());
    } catch (err) {
      extraStatus(err.message || String(err));
    }
  });
  document.getElementById("btnExtraPreview").addEventListener("click", async () => {
    try {
      await previewExtraReprocess();
    } catch (err) {
      extraStatus(err.message || String(err));
    }
  });
}
