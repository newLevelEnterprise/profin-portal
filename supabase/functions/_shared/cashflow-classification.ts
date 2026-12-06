// Cash-flow classification and counterparty derivation — the rules that decide
// which transactions are excluded from the cash view, each one's effective
// amount, and who the money moved to or from.
//
// This is a verbatim port of what used to run in the browser
// (openfinance-dashboard.js). It moved here so the results can be computed
// once, on a schedule, and persisted. The browser previously had to download
// every transaction's full `raw` payload — roughly 90% of each row's bytes —
// purely to evaluate these rules on the client.
//
// The browser copy was deleted in the same change that introduced this file.
// That is not incidental tidiness: two implementations of a rule that decides
// whether money counts would eventually disagree, and the same account would
// show different totals depending on which one produced them. If this logic
// needs to change, it changes here, and only here.
//
// The bodies below are unmodified from the original so the behaviour is
// identical by construction rather than by careful re-reading. Types are
// intentionally loose for the same reason — tightening them would mean
// touching the logic.

// deno-lint-ignore-file no-explicit-any


const OF_CASHFLOW_TYPES = {
  FCO: {
    label: "Operacional (FCO)",
    shortLabel: "FCO",
    color: "#2dd4a0",
  },
  FCI: {
    label: "Investimento (FCI)",
    shortLabel: "FCI",
    color: "#f0a93c",
  },
  FCF: {
    label: "Financiamento (FCF)",
    shortLabel: "FCF",
    color: "#9b86fb",
  },
  IGNORAR: {
    label: "Ignorada",
    shortLabel: "Ignorar",
    color: "#828798",
  },
};

function ofGetAccountId(account) {
  return account?.pluggy_account_id || account?.account_id || account?.id || null;
}

function ofGetTransactionAccountId(transaction) {
  return (
    transaction?.pluggy_account_id ||
    transaction?.account_id ||
    transaction?.accountId ||
    transaction?.raw?.accountId ||
    transaction?.raw_json?.accountId ||
    null
  );
}

function ofNormalizeRuleText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function ofGetRuleText(transaction) {
  const raw = transaction?.raw || transaction?.raw_json || transaction?.metadata || {};

  return ofNormalizeRuleText(
    [
      transaction?.description,
      transaction?.category,
      transaction?.category_id,
      transaction?.categoryId,
      transaction?.type,
      transaction?.provider_code,
      transaction?.providerCode,
      transaction?.payment_method,
      raw.description,
      raw.category,
      raw.categoryId,
      raw.type,
      raw.providerCode,
      raw.paymentData?.payer?.name,
      raw.paymentData?.receiver?.name,
      raw.paymentData?.reason,
      raw.creditCardMetadata?.billId,
      raw.merchant?.name,
    ]
      .filter(Boolean)
      .join(" ")
  );
}
function ofGetRawTransaction(transaction) {
  return transaction?.raw || transaction?.raw_json || transaction?.metadata || {};
}


function ofNormalizeCategory(value) {
  return ofNormalizeRuleText(value)
    .replace(/\s*\/\s*/g, " / ")
    .replace(/\s+/g, " ")
    .trim();
}

function ofGetTransactionCategory(transaction) {
  const raw = ofGetRawTransaction(transaction);

  return ofNormalizeCategory(
    transaction?.category ||
    raw.category ||
    ""
  );
}

function ofGetTransactionCategoryId(transaction) {
  const raw = ofGetRawTransaction(transaction);

  return String(
    transaction?.category_id ||
    transaction?.categoryId ||
    raw.categoryId ||
    ""
  ).trim();
}

function ofGetTransactionOperationType(transaction) {
  const raw = ofGetRawTransaction(transaction);

  return ofNormalizeRuleText(
    transaction?.operation_type ||
    transaction?.operationType ||
    raw.operationType ||
    raw.operationTypeAdditionalInfo ||
    ""
  );
}


function ofNormalizeDocument(value) {
  return String(value || "").replace(/\D/g, "");
}

function ofGetDocumentNumberValue(documentNumber) {
  if (!documentNumber) return null;

  if (typeof documentNumber === "string") {
    return ofNormalizeDocument(documentNumber);
  }

  if (typeof documentNumber === "object") {
    return ofNormalizeDocument(documentNumber.value);
  }

  return null;
}

function ofGetPaymentDocument(transaction, side) {
  const raw = ofGetRawTransaction(transaction);
  const paymentData = raw.paymentData || {};

  return ofGetDocumentNumberValue(paymentData?.[side]?.documentNumber);
}

// Best-effort supplier/counterparty display name — mirrors the extraction
// classify-transactions uses server-side to match cluster rules. Prefers
// merchant.businessName over merchant.name: for card transactions Pluggy
// often gives a fuller registered name there (e.g. "TBRH RECURSOS HUMANOS
// LTDA") while .name is a shorter/lowercased display label.
function ofGetCounterpartyName(transaction) {
  const raw = ofGetRawTransaction(transaction);
  const payer = raw?.paymentData?.payer;
  const receiver = raw?.paymentData?.receiver;
  const merchant = raw?.merchant;
  return receiver?.name || payer?.name || merchant?.businessName || merchant?.name || null;
}

function ofFormatDocumentNumber(digits) {
  if (!digits) return null;
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9, 11)}`;
  }
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12, 14)}`;
  }
  return digits;
}

const OF_PAYMENT_METHOD_LABELS = {
  PIX: "PIX",
  TED: "TED",
  DOC: "DOC",
  BOLETO: "Boleto",
  OTHER: "Transferência",
};

// The payment channel (PIX/TED/DOC/Boleto) only exists on paymentData
// transfers; card purchases have a merchant instead and no paymentMethod.
function ofGetPaymentMethodLabel(transaction) {
  const raw = ofGetRawTransaction(transaction);
  const method = raw?.paymentData?.paymentMethod;
  if (method) return OF_PAYMENT_METHOD_LABELS[method] || method;
  if (raw?.merchant) return "Cartão";
  return null;
}

// Origin/destination info for the "Origem/Destino" column: who the money
// came from or went to, their CPF/CNPJ (masked/formatted), and how it moved.
// Pulled from the same raw payload extractCounterparty() reads server-side,
// so this always matches what classify-transactions used for cluster rules.
function ofGetTransactionOrigin(transaction) {
  const raw = ofGetRawTransaction(transaction);
  const payer = raw?.paymentData?.payer;
  const receiver = raw?.paymentData?.receiver;
  const merchant = raw?.merchant;

  const name = ofGetCounterpartyName(transaction);
  const documentType = receiver?.documentNumber?.type || payer?.documentNumber?.type || (merchant?.cnpj ? "CNPJ" : null);
  const documentDigits = ofNormalizeDocument(
    receiver?.documentNumber?.value || payer?.documentNumber?.value || merchant?.cnpj || ""
  );
  const document = ofFormatDocumentNumber(documentDigits);
  const method = ofGetPaymentMethodLabel(transaction);

  return { name, document, documentType, method };
}

function ofRuleTextHasTerm(text, term) {
  const normalizedText = ofNormalizeRuleText(text);
  const normalizedTerm = ofNormalizeRuleText(term);

  if (!normalizedTerm) return false;

  if (normalizedTerm.includes(" ")) {
    return normalizedText.includes(normalizedTerm);
  }

  const tokens = normalizedText
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);

  return tokens.includes(normalizedTerm);
}

function ofRuleTextHasAnyTerm(text, terms) {
  return terms.some((term) => ofRuleTextHasTerm(text, term));
}

function ofMakeCashflowClassification(type, source) {
  const config = OF_CASHFLOW_TYPES[type] || OF_CASHFLOW_TYPES.FCO;

  return {
    cashflow_type: type,
    cashflow_label: config.label,
    cashflow_classification_source: source,
  };
}

function ofIsSamePersonTransferCategory(transaction) {
  const category = ofGetTransactionCategory(transaction);
  const categoryId = ofGetTransactionCategoryId(transaction);

  return categoryId === "04000000" || category === "same person transfer";
}

function ofIsCreditCardPaymentCategory(transaction) {
  const category = ofGetTransactionCategory(transaction);

  return category === "credit card payment";
}

function ofIsSameDocumentTransfer(transaction) {
  if (!ofIsTransferCandidate(transaction)) return false;

  const payerDocument = ofGetPaymentDocument(transaction, "payer");
  const receiverDocument = ofGetPaymentDocument(transaction, "receiver");

  return !!payerDocument && !!receiverDocument && payerDocument === receiverDocument;
}
function ofRoundCents(value) {
  return Math.round(Number(value || 0) * 100);
}

function ofDiffDays(dateA, dateB) {
  if (!dateA || !dateB) return 999;

  const a = new Date(`${dateA}T00:00:00`);
  const b = new Date(`${dateB}T00:00:00`);

  return Math.abs((a.getTime() - b.getTime()) / 86400000);
}

function ofIsCreditCardAccount(account) {
  if (!account) return false;

  const type = ofNormalizeRuleText(account.type);
  const subtype = ofNormalizeRuleText(account.subtype);
  const name = ofNormalizeRuleText(
    `${account.name || ""} ${account.marketing_name || ""} ${account.number || ""}`
  );

  return (
    type.includes("credit") ||
    subtype.includes("credit") ||
    type.includes("cartao") ||
    subtype.includes("cartao") ||
    name.includes("cartao") ||
    name.includes("credito") ||
    name.includes("credit card")
  );
}

// Pluggy signs a card's transactions from the card's point of view: a purchase
// is a positive amount (it raises the debt) and a payment or refund is
// negative. Cash flow reads every line from the company's point of view, so a
// card line is flipped — a purchase is money out. Bank accounts already come
// that way. Before this, card purchases were summed as Entradas.
function ofCashSignedAmount(transaction, account) {
  const amount = Number(transaction?.amount || 0);
  return ofIsCreditCardAccount(account) && amount !== 0 ? -amount : amount;
}

function ofHasCreditCardData(transactions, accountsById) {
  for (const account of accountsById.values()) {
    if (ofIsCreditCardAccount(account)) return true;
  }

  for (const transaction of transactions || []) {
    const account = accountsById.get(ofGetTransactionAccountId(transaction));
    const raw = transaction?.raw || transaction?.raw_json || {};
    const text = ofGetRuleText(transaction);

    if (ofIsCreditCardAccount(account)) return true;

    if (
      raw.creditCardMetadata ||
      text.includes("credit card") ||
      text.includes("cartao de credito") ||
      text.includes("cartao credito")
    ) {
      return true;
    }
  }

  return false;
}

function ofIsCardBillPaymentCandidate(transaction, account, hasCreditCardData) {
  if (!hasCreditCardData) return false;
  if (Number(transaction?.amount || 0) >= 0) return false;
  if (ofIsCreditCardAccount(account)) return false;

  if (ofIsCreditCardPaymentCategory(transaction)) {
    return true;
  }

  const text = ofGetRuleText(transaction);

  return ofRuleTextHasAnyTerm(text, [
    "pagamento fatura",
    "pagamento de fatura",
    "fatura cartao",
    "fatura de cartao",
    "cartao de credito",
    "cartao credito",
    "pagamento cartao",
    "pagamento de cartao",
    "pgto cartao",
    "pgto fatura",
    "debito automatico cartao",
    "credit card payment",
    "credit card bill",
    "card bill",
  ]);
}

function ofIsTransferCandidate(transaction) {
  const category = ofGetTransactionCategory(transaction);
  const categoryId = ofGetTransactionCategoryId(transaction);
  const text = ofGetRuleText(transaction);

  if (
    categoryId === "04000000" ||
    categoryId === "05000000" ||
    category === "same person transfer" ||
    category === "transfers" ||
    category === "third-party transfers"
  ) {
    return true;
  }

  return ofRuleTextHasAnyTerm(text, [
    "transferencia",
    "transfer",
    "ted",
    "doc",
    "pix transfer",
    "pix enviado",
    "pix recebido",
    "entre contas",
    "mesma titularidade",
    "mesma pessoa",
    "same ownership",
    "same person transfer",
    "internal transfer",
    "bank transfer",
  ]);
}

function ofFindInternalTransferIndexes(transactions, accountsById = new Map()) {
  const ignoredIndexes = new Set();

  const candidates = (transactions || [])
    .map((transaction, index) => ({
      transaction,
      index,
      amountCents: ofRoundCents(transaction.amount),
      absAmountCents: Math.abs(ofRoundCents(transaction.amount)),
      accountId: ofGetTransactionAccountId(transaction),
    }))
    .filter((item) => {
      const account = accountsById.get(item.accountId);

      return (
        item.absAmountCents > 0 &&
        item.accountId &&
        item.transaction.date &&
        account &&
        !ofIsCreditCardAccount(account) &&
        ofIsTransferCandidate(item.transaction)
      );
    });

  // Only transactions sharing the exact same absolute cent amount can ever
  // match (see checks below), so bucketing by amount first turns what used
  // to be an O(candidates²) scan into O(candidates) grouping plus a tiny
  // O(k²) scan within each same-amount bucket — k is normally a handful of
  // rows even when `candidates` itself is in the thousands, which is what
  // made this the slowest part of classification on large orgs.
  const byAmount = new Map();
  for (const item of candidates) {
    if (!byAmount.has(item.absAmountCents)) byAmount.set(item.absAmountCents, []);
    byAmount.get(item.absAmountCents).push(item);
  }

  for (const bucket of byAmount.values()) {
    for (let i = 0; i < bucket.length; i += 1) {
      const current = bucket[i];

      if (ignoredIndexes.has(current.index)) continue;

      for (let j = i + 1; j < bucket.length; j += 1) {
        const other = bucket[j];

        if (ignoredIndexes.has(other.index)) continue;

        const oppositeSigns =
          Math.sign(current.amountCents) !== Math.sign(other.amountCents);
        const differentAccounts = current.accountId !== other.accountId;
        const closeDates = ofDiffDays(current.transaction.date, other.transaction.date) <= 3;

        if (oppositeSigns && differentAccounts && closeDates) {
          ignoredIndexes.add(current.index);
          ignoredIndexes.add(other.index);
          break;
        }
      }
    }
  }

  return ignoredIndexes;
}

function ofClassifyTransactionByKeywords(transaction) {
  // The DB-backed AI classification (classify-transactions edge function,
  // reading the description into the org's configured Posição por Natureza
  // categories) takes priority over the client-side keyword heuristics below
  // whenever it's available.
  if (transaction.ai_cashflow_type && OF_CASHFLOW_TYPES[transaction.ai_cashflow_type]) {
    return ofMakeCashflowClassification(transaction.ai_cashflow_type, "ai_nature_classification");
  }

  const category = ofGetTransactionCategory(transaction);
  const categoryId = ofGetTransactionCategoryId(transaction);
  const operationType = ofGetTransactionOperationType(transaction);
  const text = ofGetRuleText(transaction);

  const categoryClassificationMap = {
    "income": "FCO",
    "late payment and overdraft costs": "FCO",
    "interests charged": "FCO",
    "same person transfer": "IGNORAR",
    "transfers": "FCO",
    "third-party transfers": "FCO",
    "credit card payment": "FCO",
    "legal obligations": "FCO",
    "services": "FCO",
    "shopping": "FCO",
    "digital services": "FCO",
    "groceries": "FCO",
    "food and drinks": "FCO",
    "travel": "FCO",
    "donations": "FCO",
    "gambling": "FCO",
    "taxes": "FCO",
    "bank fees": "FCO",
    "housing": "FCO",
    "utilities": "FCO",
    "healthcare": "FCO",
    "transportation": "FCO",
    "automotive": "FCO",
    "insurance": "FCO",
    "leisure": "FCO",
    "other": "FCO",
    "loans and financing / loans": "FCF",
    "loans and financing / financing": "FCF",
    "investments": "FCI",
    "proceeds interests and dividends": "FCI",
  };

  const categoryIdClassificationMap = {
    "03000000": "FCI",
    "04000000": "IGNORAR",
    "05000000": "FCO",
  };

  const categoryIdClassification = categoryIdClassificationMap[categoryId];

  if (categoryIdClassification) {
    return ofMakeCashflowClassification(categoryIdClassification, "pluggy_category_id_rule");
  }

  const categoryClassification = categoryClassificationMap[category];

  if (categoryClassification) {
    return ofMakeCashflowClassification(categoryClassification, "pluggy_category_rule");
  }

  if (
    operationType.includes("aplic") ||
    operationType.includes("resgate_aplic") ||
    operationType.includes("invest")
  ) {
    return ofMakeCashflowClassification("FCI", "operation_type_investment_rule");
  }

  if (
    operationType.includes("emprest") ||
    operationType.includes("financ") ||
    operationType.includes("loan")
  ) {
    return ofMakeCashflowClassification("FCF", "operation_type_financing_rule");
  }

  if (
    ofRuleTextHasAnyTerm(text, [
      "aplicacao financeira",
      "resgate investimento",
      "investimento",
      "cdb",
      "rdb",
      "lci",
      "lca",
      "tesouro",
      "renda fixa",
      "fundo",
      "fundos",
      "acao",
      "acoes",
      "cripto",
      "ativo imobilizado",
      "imobilizado",
      "maquina",
      "equipamento",
      "veiculo",
      "capex",
    ])
  ) {
    return ofMakeCashflowClassification("FCI", "safe_keyword_investment_rule");
  }

  if (
    ofRuleTextHasAnyTerm(text, [
      "emprestimo",
      "financiamento",
      "amortizacao",
      "parcela financiamento",
      "parcela emprestimo",
      "capital social",
      "aporte de socio",
      "aporte socio",
      "integralizacao",
      "distribuicao de lucros",
      "dividendos",
      "juros sobre capital",
      "consorcio",
      "loan",
      "financing",
      "debt",
    ])
  ) {
    return ofMakeCashflowClassification("FCF", "safe_keyword_financing_rule");
  }

  return ofMakeCashflowClassification("FCO", "default_operational");
}

function ofClassifyTransactions(transactions, accountsById = new Map()) {
  const safeTransactions = transactions || [];
  const internalTransferIndexes = ofFindInternalTransferIndexes(safeTransactions, accountsById);
  const hasCreditCardData = ofHasCreditCardData(safeTransactions, accountsById);

  return safeTransactions.map((transaction, index) => {
    const account = accountsById.get(ofGetTransactionAccountId(transaction));
    const amount = ofCashSignedAmount(transaction, account);

    // Pluggy's own "same person transfer" category (or a matching payer/
    // receiver document) is a structural fact about the transaction, not a
    // judgment call — it's never a real Natureza position, so it takes
    // priority over any manual/correction-derived classification below.
    // Without this check first, a transaction whose description happened to
    // match an earlier saved correction (e.g. a generic "SISPAG FORNECEDORES"
    // correction rule) would get treated as a real operational expense
    // instead of being zeroed out as a transfer between the org's own
    // accounts, breaking the credit/debit symmetry this rule exists to keep.
    if (ofIsSamePersonTransferCategory(transaction) || ofIsSameDocumentTransfer(transaction)) {
      return {
        ...transaction,
        cashflow_type: "IGNORAR",
        cashflow_label: OF_CASHFLOW_TYPES.IGNORAR.label,
        cashflow_ignore: true,
        cashflow_ignore_reason: "Transferência entre mesma titularidade",
        cashflow_effective_amount: 0,
        cashflow_original_amount: amount,
        cashflow_classification_source: "same_person_transfer_rule",
      };
    }

    // A user-assigned Natureza (via the "Ignoradas por regra" list or the
    // per-transaction edit popup) wins over the remaining, heuristic-based
    // auto-detection rules below — including the transfer-pair/card-bill
    // rules that would otherwise re-ignore it on the next scheduled
    // recompute. Without this check, reclassifying an auto-ignored
    // transaction would only ever last until the next cron run.
    if (
      transaction.nature_source === "manual" &&
      transaction.ai_cashflow_type &&
      OF_CASHFLOW_TYPES[transaction.ai_cashflow_type]
    ) {
      return {
        ...transaction,
        cashflow_type: transaction.ai_cashflow_type,
        cashflow_label: OF_CASHFLOW_TYPES[transaction.ai_cashflow_type].label,
        cashflow_ignore: false,
        cashflow_ignore_reason: null,
        cashflow_effective_amount: amount,
        cashflow_original_amount: amount,
        cashflow_classification_source: "manual_override",
      };
    }

    if (internalTransferIndexes.has(index)) {
      return {
        ...transaction,
        cashflow_type: "IGNORAR",
        cashflow_label: OF_CASHFLOW_TYPES.IGNORAR.label,
        cashflow_ignore: true,
        cashflow_ignore_reason: "Transferência entre contas importadas",
        cashflow_effective_amount: 0,
        cashflow_original_amount: amount,
        cashflow_classification_source: "internal_transfer_pair_rule",
      };
    }

    if (ofIsCardBillPaymentCandidate(transaction, account, hasCreditCardData)) {
      return {
        ...transaction,
        cashflow_type: "IGNORAR",
        cashflow_label: OF_CASHFLOW_TYPES.IGNORAR.label,
        cashflow_ignore: true,
        cashflow_ignore_reason: "Pagamento de fatura com cartão importado",
        cashflow_effective_amount: 0,
        cashflow_original_amount: amount,
        cashflow_classification_source: "credit_card_bill_rule",
      };
    }

    const classification = ofClassifyTransactionByKeywords(transaction);

    if (classification.cashflow_type === "IGNORAR") {
      return {
        ...transaction,
        ...classification,
        cashflow_ignore: true,
        cashflow_ignore_reason: "Não considerar no fluxo",
        cashflow_effective_amount: 0,
        cashflow_original_amount: amount,
      };
    }

    return {
      ...transaction,
      ...classification,
      cashflow_ignore: false,
      cashflow_ignore_reason: null,
      cashflow_effective_amount: amount,
      cashflow_original_amount: amount,
    };
  });
}

export {
  OF_CASHFLOW_TYPES,
  ofCashSignedAmount as cashSignedAmount,
  ofIsCreditCardAccount as isCreditCardAccount,
  ofClassifyTransactions as classifyTransactions,
  ofGetTransactionOrigin as getTransactionOrigin,
};
