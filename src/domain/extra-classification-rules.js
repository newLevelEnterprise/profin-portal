/**
 * Regras adicionais de classificação, complementares ao DE/PARA.
 * A descrição e o documento são opcionais sozinhos; pelo menos um é obrigatório.
 */
import { extraRuleShape, normalizeExtraDocument, normalizeExtraText } from "./bank-cluster.js";

export const INITIAL_EXTRA_RULES = [
  { description_contains: "Funcionario", document: null, cluster_label: "Pessoal (todas as modalidades)", priority: 100, active: true },
  { description_contains: "IOF", document: null, cluster_label: "Despesas financeiras", priority: 100, active: true },
  { description_contains: "Juros", document: null, cluster_label: "Despesas financeiras", priority: 100, active: true },
  { description_contains: "Liquidacao de emprestimo", document: null, cluster_label: "Empréstimos", priority: 100, active: true },
  { description_contains: "Pacote PJ", document: null, cluster_label: "Tarifas bancárias", priority: 100, active: true },
  { description_contains: "Pagamento Cartao Credito", document: null, cluster_label: "Gastos gerais", priority: 100, active: true },
  { description_contains: "Pix recebido", document: "04159780000178", cluster_label: "Transferências entre contas", priority: 100, active: true },
  { description_contains: "Pix enviado", document: "04159780000178", cluster_label: "Transferências entre contas", priority: 100, active: true },
  { description_contains: "Salario", document: null, cluster_label: "Pessoal (todas as modalidades)", priority: 100, active: true },
  { description_contains: "Tarifa", document: null, cluster_label: "Tarifas bancárias", priority: 100, active: true },
];

/**
 * Número de planilha perde o zero à esquerda. CPF com 9 ou 10 dígitos e
 * CNPJ com 12 ou 13 voltam a 11 e 14. Texto já digitado não é alterado aqui.
 * @param {unknown} value
 * @returns {string}
 */
export function extraDocumentCell(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const digits = String(Math.trunc(Math.abs(value)));
    if (digits.length > 11 && digits.length < 14) return digits.padStart(14, "0");
    if (digits.length > 0 && digits.length < 11) return digits.padStart(11, "0");
    return digits;
  }
  return value == null ? "" : String(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
/** @param {unknown} value */
function cellText(value) {
  return String(extraDocumentCell(value)).replace(/\s+/g, " ").trim();
}

/**
 * @param {unknown[][] | null | undefined} rows
 * @returns {{ ok: boolean, error: string | null, rules: Array<{ description_contains: string | null, document: string | null, cluster_label: string, priority: number, active: boolean }>, invalid: Array<{ line: number, reason: string }> }}
 */
export function parseExtraRuleRows(rows) {
  const sheet = Array.isArray(rows) ? rows : [];
  let headerIdx = -1;
  let descriptionCol = -1;
  let documentCol = -1;
  let labelCol = -1;
  let priorityCol = -1;
  /** @param {unknown} value */
  const norm = (value) => normalizeExtraText(value);
  for (let i = 0; i < Math.min(sheet.length, 20); i += 1) {
    const header = (sheet[i] || []).map((cell) => norm(cell));
    const description = header.findIndex((cell) => cell.includes("descri"));
    const document = header.findIndex((cell) => cell.includes("documento") || cell.includes("cnpj") || cell.includes("cpf"));
    const label = header.findIndex((cell) => cell.includes("classific") || cell.includes("categoria") || cell.includes("natureza"));
    if (description !== -1 && label !== -1) {
      headerIdx = i;
      descriptionCol = description;
      documentCol = document;
      labelCol = label;
      priorityCol = header.findIndex((cell) => cell.includes("prioridade"));
      break;
    }
  }
  if (headerIdx === -1) {
    return { ok: false, error: "Não foi possível identificar descrição e classificação.", rules: [], invalid: [] };
  }

  const rules = [];
  const invalid = [];
  for (let i = headerIdx + 1; i < sheet.length; i += 1) {
    const row = sheet[i] || [];
    const description = cellText(row[descriptionCol]);
    const document = documentCol === -1 ? "" : cellText(row[documentCol]);
    const label = cellText(row[labelCol]);
    if (!description && !document && !label) continue;
    const draft = {
      description_contains: description || null,
      document: document || null,
      cluster_label: label,
      priority: priorityCol === -1 ? 100 : Number(row[priorityCol] ?? 100),
      active: true,
    };
    if (!label) {
      invalid.push({ line: i + 1, reason: "Informe a categoria." });
      continue;
    }
    if (extraRuleShape(draft) === "invalid") {
      invalid.push({ line: i + 1, reason: "Informe a descrição, o CPF/CNPJ ou os dois." });
      continue;
    }
    rules.push({
      ...draft,
      document: normalizeExtraDocument(extraDocumentCell(row[documentCol])),
      priority: Number.isFinite(draft.priority) ? draft.priority : 100,
    });
  }
  return { ok: true, error: null, rules, invalid };
}

/**
 * @param {{ description_contains?: string | null, document?: string | null, cluster_label?: string | null, priority?: number | null }} input
 * @returns {{ ok: true, rule: { description_contains: string | null, document: string | null, cluster_label: string, priority: number } } | { ok: false, error: string }}
 */
export function validateExtraRule(input) {
  const description = cellText(input?.description_contains);
  const document = normalizeExtraDocument(extraDocumentCell(input?.document));
  const label = cellText(input?.cluster_label);
  const priority = Number(input?.priority);
  const draft = { description_contains: description || null, document, cluster_label: label };
  if (!label) return { ok: false, error: "Informe a categoria." };
  if (extraRuleShape(draft) === "invalid") return { ok: false, error: "Informe a descrição, o CPF/CNPJ ou os dois." };
  if (input?.document && !document) return { ok: false, error: "CPF/CNPJ precisa ter 11 ou 14 dígitos." };
  return {
    ok: true,
    rule: {
      description_contains: description || null,
      document,
      cluster_label: label,
      priority: Number.isFinite(priority) ? priority : 100,
    },
  };
}
