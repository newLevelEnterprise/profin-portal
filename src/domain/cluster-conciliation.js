/**
 * Conciliação por classificação financeira.
 *
 * A classificação das transações (sinal efetivo, cartão, ignore) já veio do
 * servidor em `cashflow_effective_amount`. Aqui só a consolidação por
 * classificação: quando `cluster_categories.conciliacao` é true, positivos e
 * negativos do mesmo id se compensam e só o líquido aparece em entradas ou
 * saídas. Classificações diferentes nunca se compensam — nem com o mesmo nome.
 *
 * Não altera o amount efetivo das linhas. O saldo líquido geral
 * (entradas − saídas) permanece o mesmo com a opção ligada ou desligada.
 *
 * Fonte única: o frontend importa este módulo (mesmo padrão de
 * settings-extra-rules.js). Não espelhar a matemática nos scripts da UI.
 */

/**
 * @typedef {{ id?: string | null, name?: string | null, conciliacao?: boolean | null }} ClusterCategory
 * @typedef {{ cluster_category_id?: string | null, cluster_label?: string | null }} ClassifiedRow
 */

/** @param {number} value */
export function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} categoriesById
 * @param {string | null | undefined} id
 * @returns {ClusterCategory | null}
 */
function categoryOf(categoriesById, id) {
  if (!id || !categoriesById) return null;
  if (typeof categoriesById.get === "function") {
    return /** @type {Map<string, ClusterCategory>} */ (categoriesById).get(id) || null;
  }
  return /** @type {Record<string, ClusterCategory>} */ (categoriesById)[id] || null;
}

/**
 * Chave estável por id de classificação. Sem id, cai no rótulo (comportamento
 * legado) — e sem conciliação, porque só o cadastro em cluster_categories tem
 * a flag.
 *
 * @template {ClassifiedRow} T
 * @param {T} transaction
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} categoriesById
 */
export function classificationGroupMeta(transaction, categoriesById) {
  const id = transaction.cluster_category_id || null;
  const rawLabel = (transaction.cluster_label ?? "").trim() || "Sem classificação";
  const category = categoryOf(categoriesById, id);
  const label = (category?.name || rawLabel).trim() || "Sem classificação";
  const conciliacao = Boolean(category?.conciliacao);
  const key = id ? `id:${id}` : `label:${rawLabel.toLocaleLowerCase("pt-BR")}`;
  return { key, id, label, conciliacao };
}

/**
 * @template {ClassifiedRow} T
 * @param {ReadonlyArray<T>} transactions
 * @param {(t: T) => number} amountOf
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} categoriesById
 * @returns {Array<{ key: string, id: string | null, label: string, conciliacao: boolean, net: number, transactions: T[] }>}
 */
export function buildClassificationBuckets(transactions, amountOf, categoriesById) {
  /** @type {Map<string, { key: string, id: string | null, label: string, conciliacao: boolean, net: number, transactions: T[] }>} */
  const buckets = new Map();
  for (const transaction of transactions) {
    const amount = amountOf(transaction);
    if (!amount) continue;
    const meta = classificationGroupMeta(transaction, categoriesById);
    const bucket = buckets.get(meta.key) ?? {
      key: meta.key,
      id: meta.id,
      label: meta.label,
      conciliacao: meta.conciliacao,
      net: 0,
      transactions: /** @type {T[]} */ ([]),
    };
    bucket.net = roundMoney(bucket.net + amount);
    bucket.transactions.push(transaction);
    buckets.set(meta.key, bucket);
  }
  return [...buckets.values()];
}

/**
 * Natureza em dois níveis com conciliação opcional por classificação.
 *
 * @template {ClassifiedRow} T
 * @param {ReadonlyArray<T>} transactions
 * @param {(t: T) => number} amountOf
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} [categoriesById]
 */
export function natureBreakdown(transactions, amountOf, categoriesById) {
  const entrada = {
    side: "entrada",
    label: "Entradas",
    total: 0,
    count: 0,
    clusters: /** @type {Map<string, { label: string, total: number, count: number, transactions: T[], conciliacao: boolean, classificationId: string | null }>} */ (new Map()),
  };
  const saida = {
    side: "saida",
    label: "Saídas",
    total: 0,
    count: 0,
    clusters: /** @type {Map<string, { label: string, total: number, count: number, transactions: T[], conciliacao: boolean, classificationId: string | null }>} */ (new Map()),
  };

  /** @param {typeof entrada} side @param {{ key: string, id: string | null, label: string, conciliacao: boolean }} meta @param {number} absTotal @param {T[]} rows */
  const addCluster = (side, meta, absTotal, rows) => {
    if (!absTotal || !rows.length) return;
    const cluster = side.clusters.get(meta.key) ?? {
      label: meta.label,
      total: 0,
      count: 0,
      transactions: /** @type {T[]} */ ([]),
      conciliacao: meta.conciliacao,
      classificationId: meta.id,
    };
    cluster.total = roundMoney(cluster.total + absTotal);
    cluster.count += rows.length;
    cluster.transactions.push(...rows);
    side.clusters.set(meta.key, cluster);
    side.total = roundMoney(side.total + absTotal);
    side.count += rows.length;
  };

  for (const bucket of buildClassificationBuckets(transactions, amountOf, categoriesById)) {
    if (bucket.conciliacao) {
      const net = roundMoney(bucket.net);
      if (net === 0) continue;
      const side = net > 0 ? entrada : saida;
      addCluster(side, bucket, Math.abs(net), bucket.transactions);
      continue;
    }

    /** @type {T[]} */
    const positives = [];
    /** @type {T[]} */
    const negatives = [];
    let posTotal = 0;
    let negTotal = 0;
    for (const transaction of bucket.transactions) {
      const amount = amountOf(transaction);
      if (amount > 0) {
        positives.push(transaction);
        posTotal = roundMoney(posTotal + amount);
      } else if (amount < 0) {
        negatives.push(transaction);
        negTotal = roundMoney(negTotal + Math.abs(amount));
      }
    }
    addCluster(entrada, bucket, posTotal, positives);
    addCluster(saida, bucket, negTotal, negatives);
  }

  return [entrada, saida].map((side) => ({
    side: side.side,
    label: side.label,
    total: side.total,
    count: side.count,
    clusters: [...side.clusters.values()].sort(
      (a, b) => b.total - a.total || a.label.localeCompare(b.label, "pt")
    ),
  }));
}

/**
 * Folhas entrada/saída já conciliadas — usada pela distribuição por cluster.
 *
 * @template {ClassifiedRow} T
 * @param {ReadonlyArray<T>} transactions
 * @param {(t: T) => number} amountOf
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} [categoriesById]
 * @returns {Array<{ label: string, total: number, count: number, transactions: T[], side: "entrada" | "saida", categoryId: string | null }>}
 */
export function buildConciliatedLeaves(transactions, amountOf, categoriesById) {
  /** @type {Array<{ label: string, total: number, count: number, transactions: T[], side: "entrada" | "saida", categoryId: string | null }>} */
  const leaves = [];
  for (const side of natureBreakdown(transactions, amountOf, categoriesById)) {
    for (const cluster of side.clusters) {
      leaves.push({
        label: cluster.label,
        total: cluster.total,
        count: cluster.count,
        transactions: cluster.transactions,
        side: /** @type {"entrada" | "saida"} */ (side.side),
        categoryId: cluster.classificationId,
      });
    }
  }
  return leaves;
}

/**
 * Totais de entradas/saídas após conciliação por classificação.
 * O líquido (entradas − saídas) coincide com a soma dos efetivos originais.
 *
 * @template {ClassifiedRow} T
 * @param {ReadonlyArray<T>} transactions
 * @param {(t: T) => number} amountOf
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} [categoriesById]
 */
export function summarizeWithConciliation(transactions, amountOf, categoriesById) {
  const [entradasSide, saidasSide] = natureBreakdown(transactions, amountOf, categoriesById);
  return {
    entradas: entradasSide?.total || 0,
    saidas: saidasSide?.total || 0,
    recebimentos: entradasSide?.count || 0,
    pagamentos: saidasSide?.count || 0,
    liquido: roundMoney((entradasSide?.total || 0) - (saidasSide?.total || 0)),
  };
}

/**
 * Contribuições assinadas já conciliadas, para séries temporais / gráficos que
 * somam entradas e saídas sem reagrupar por classificação na tela.
 *
 * Cada classificação com conciliação vira no máximo uma contribuição (o
 * líquido). As demais seguem uma contribuição por transação.
 *
 * @template {ClassifiedRow} T
 * @param {ReadonlyArray<T>} transactions
 * @param {(t: T) => number} amountOf
 * @param {ReadonlyMap<string, ClusterCategory> | Record<string, ClusterCategory> | null | undefined} [categoriesById]
 * @returns {Array<{ amount: number, label: string, classificationId: string | null, conciliacao: boolean, transactions: T[] }>}
 */
export function signedContributions(transactions, amountOf, categoriesById) {
  /** @type {Array<{ amount: number, label: string, classificationId: string | null, conciliacao: boolean, transactions: T[] }>} */
  const out = [];
  for (const bucket of buildClassificationBuckets(transactions, amountOf, categoriesById)) {
    if (bucket.conciliacao) {
      const net = roundMoney(bucket.net);
      if (net === 0) continue;
      out.push({
        amount: net,
        label: bucket.label,
        classificationId: bucket.id,
        conciliacao: true,
        transactions: bucket.transactions,
      });
      continue;
    }
    for (const transaction of bucket.transactions) {
      const amount = amountOf(transaction);
      if (!amount) continue;
      out.push({
        amount,
        label: bucket.label,
        classificationId: bucket.id,
        conciliacao: false,
        transactions: [transaction],
      });
    }
  }
  return out;
}
