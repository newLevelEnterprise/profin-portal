import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildConciliatedLeaves,
  natureBreakdown,
  roundMoney,
  signedContributions,
  summarizeWithConciliation,
} from "../../src/domain/cluster-conciliation.js";

const amountOf = (t) => t.amount;
const SALARIOS = { id: "cat-salarios", name: "Salarios", conciliacao: true };
const SALARIOS_OFF = { ...SALARIOS, conciliacao: false };
function cats(...list) { return new Map(list.map((c) => [c.id, c])); }

describe("tabela do spec", () => {
  const cases = [
    { name: "off", amounts: [-8000, 2000], on: false, expected: { entradas: 2000, saidas: 8000 } },
    { name: "on net saida", amounts: [-8000, 2000], on: true, expected: { entradas: 0, saidas: 6000 } },
    { name: "on net entrada", amounts: [8000, -2000], on: true, expected: { entradas: 6000, saidas: 0 } },
    { name: "on oculta", amounts: [-8000, 8000], on: true, expected: { entradas: 0, saidas: 0 } },
    { name: "on -2000+8000", amounts: [-2000, 8000], on: true, expected: { entradas: 6000, saidas: 0 } },
    { name: "on so saida", amounts: [-8000], on: true, expected: { entradas: 0, saidas: 8000 } },
    { name: "on so entrada", amounts: [8000], on: true, expected: { entradas: 8000, saidas: 0 } },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const category = { ...SALARIOS, conciliacao: c.on };
      const txs = c.amounts.map((amount, i) => ({ id: "t"+i, amount, cluster_category_id: category.id, cluster_label: category.name }));
      const totals = summarizeWithConciliation(txs, amountOf, cats(category));
      assert.equal(totals.entradas, c.expected.entradas);
      assert.equal(totals.saidas, c.expected.saidas);
    });
  }
});

describe("extras", () => {
  it("liquido igual no toggle", () => {
    const txs = [
      { amount: -8000, cluster_category_id: "cat-salarios", cluster_label: "Salarios" },
      { amount: 2000, cluster_category_id: "cat-salarios", cluster_label: "Salarios" },
    ];
    assert.equal(
      summarizeWithConciliation(txs, amountOf, cats(SALARIOS_OFF)).liquido,
      summarizeWithConciliation(txs, amountOf, cats(SALARIOS)).liquido
    );
  });
  it("ids distintos mesmo nome", () => {
    const a = { id: "a", name: "Salarios", conciliacao: true };
    const b = { id: "b", name: "Salarios", conciliacao: true };
    const t = summarizeWithConciliation([
      { amount: -8000, cluster_category_id: "a", cluster_label: "Salarios" },
      { amount: 2000, cluster_category_id: "b", cluster_label: "Salarios" },
    ], amountOf, cats(a, b));
    assert.equal(t.entradas, 2000);
    assert.equal(t.saidas, 8000);
  });
  it("cartao usa efetivo", () => {
    const t = summarizeWithConciliation([
      { amount: 149.9, cashflow_effective_amount: -149.9, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 49.9, cashflow_effective_amount: 49.9, cluster_category_id: "cat-salarios", cluster_label: "S" },
    ], (x) => Number(x.cashflow_effective_amount), cats(SALARIOS));
    assert.equal(t.saidas, 100);
    assert.equal(t.entradas, 0);
  });
  it("drilldown preserva txs", () => {
    const sides = natureBreakdown([
      { id: "a", amount: -8000, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { id: "b", amount: 2000, cluster_category_id: "cat-salarios", cluster_label: "S" },
    ], amountOf, cats(SALARIOS));
    assert.deepEqual(sides[1].clusters[0].transactions.map((t) => t.id).sort(), ["a", "b"]);
    assert.equal(sides[1].clusters[0].conciliacao, true);
  });
  it("precisao centavos", () => {
    assert.equal(roundMoney(0.1 + 0.2 - 0.3), 0);
  });
  it("signedContributions", () => {
    const c = signedContributions([
      { amount: -8000, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 2000, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 500, cluster_category_id: "cat-outros", cluster_label: "O" },
    ], amountOf, cats(SALARIOS, { id: "cat-outros", name: "O", conciliacao: false }));
    assert.deepEqual(c.map((x) => x.amount).sort((a, b) => a - b), [-6000, 500]);
  });
  it("respeita filtro de periodo aplicado a montante", () => {
    const all = [
      { amount: -8000, date: "2026-01-10", cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 2000, date: "2026-02-10", cluster_category_id: "cat-salarios", cluster_label: "S" },
    ];
    const period = all.filter((t) => t.date >= "2026-01-01" && t.date <= "2026-01-31");
    const t = summarizeWithConciliation(period, amountOf, cats(SALARIOS));
    assert.equal(t.saidas, 8000);
    assert.equal(t.entradas, 0);
  });
  it("isolamento por empresa a montante", () => {
    const all = [
      { amount: -8000, company_id: "c1", cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 2000, company_id: "c2", cluster_category_id: "cat-salarios", cluster_label: "S" },
    ];
    const t = summarizeWithConciliation(all.filter((x) => x.company_id === "c1"), amountOf, cats(SALARIOS));
    assert.equal(t.saidas, 8000);
    assert.equal(t.entradas, 0);
  });
  it("toggle true para false restaura bruto", () => {
    const txs = [
      { amount: -8000, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 2000, cluster_category_id: "cat-salarios", cluster_label: "S" },
    ];
    const on = summarizeWithConciliation(txs, amountOf, cats(SALARIOS));
    const off = summarizeWithConciliation(txs, amountOf, cats(SALARIOS_OFF));
    assert.equal(on.saidas, 6000);
    assert.equal(off.entradas, 2000);
    assert.equal(off.saidas, 8000);
  });
  it("buildConciliatedLeaves alinha com natureBreakdown", () => {
    const txs = [
      { amount: -8000, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 2000, cluster_category_id: "cat-salarios", cluster_label: "S" },
      { amount: 500, cluster_category_id: "cat-outros", cluster_label: "O" },
    ];
    const leaves = buildConciliatedLeaves(
      txs,
      amountOf,
      cats(SALARIOS, { id: "cat-outros", name: "O", conciliacao: false })
    );
    assert.deepEqual(
      leaves.map((l) => `${l.side}:${l.total}`).sort(),
      ["entrada:500", "saida:6000"]
    );
  });
});
