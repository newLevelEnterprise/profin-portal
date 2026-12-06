import type { createClient } from "jsr:@supabase/supabase-js@2";
import {
  extractBalance,
  extractOwner,
  numberOrNull,
  pluggyGet,
  stringOrNull,
} from "./pluggy-client.ts";

type AdminClient = ReturnType<typeof createClient>;

export async function importAccountsAndTransactions(args: {
  apiKey: string;
  supabaseAdmin: AdminClient;
  orgId: string;
  pluggyItemId: string;
  itemData?: Record<string, unknown> | null;
  dateFrom?: string | null;
  maxPages?: number;
}): Promise<{
  accountsSynced: number;
  transactionsSynced: number;
  transactionErrors: Array<Record<string, unknown>>;
}> {
  const accountsResponse = await pluggyGet(
    args.apiKey,
    `/accounts?itemId=${encodeURIComponent(args.pluggyItemId)}`,
  );

  const accounts = Array.isArray(accountsResponse?.results)
    ? accountsResponse.results
    : Array.isArray(accountsResponse)
    ? accountsResponse
    : [];

  const now = new Date().toISOString();
  const accountRows = accounts.map((account: Record<string, unknown>) => ({
    org_id: args.orgId,
    pluggy_item_id: args.pluggyItemId,
    pluggy_account_id: String(account.id),
    type: stringOrNull(account.type),
    subtype: stringOrNull(account.subtype),
    name: stringOrNull(account.name),
    marketing_name: stringOrNull(account.marketingName),
    number: stringOrNull(account.number),
    owner: extractOwner(account.owner),
    balance: extractBalance(account),
    currency_code: stringOrNull(account.currencyCode),
    raw: account,
    updated_at: now,
  }));

  if (accountRows.length > 0) {
    const { error: accountsError } = await args.supabaseAdmin
      .from("pluggy_accounts")
      .upsert(accountRows, { onConflict: "org_id,pluggy_account_id" });
    if (accountsError) {
      throw new Error(`Erro ao salvar contas Pluggy: ${accountsError.message}`);
    }
  }

  let totalTransactions = 0;
  const transactionErrors: Array<Record<string, unknown>> = [];
  const maxPages = args.maxPages ?? 20;

  for (const account of accounts) {
    const accountId = String(account.id);
    try {
      const synced = await syncTransactionsForAccount({
        apiKey: args.apiKey,
        supabaseAdmin: args.supabaseAdmin,
        orgId: args.orgId,
        pluggyItemId: args.pluggyItemId,
        accountId,
        dateFrom: args.dateFrom || undefined,
        maxPages,
      });
      totalTransactions += synced;
    } catch (err) {
      transactionErrors.push({
        accountId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    accountsSynced: accountRows.length,
    transactionsSynced: totalTransactions,
    transactionErrors,
  };
}

async function syncTransactionsForAccount(args: {
  apiKey: string;
  supabaseAdmin: AdminClient;
  orgId: string;
  pluggyItemId: string;
  accountId: string;
  dateFrom?: string;
  maxPages: number;
}): Promise<number> {
  let after: string | null = null;
  let totalTransactions = 0;
  let page = 0;

  do {
    page += 1;
    const url = new URL("https://api.pluggy.ai/v2/transactions");
    url.searchParams.set("accountId", args.accountId);
    if (args.dateFrom) url.searchParams.set("dateFrom", args.dateFrom);
    if (after) url.searchParams.set("after", after);

    const data = await pluggyGet(args.apiKey, url.toString());
    const transactions = Array.isArray(data?.results) ? data.results : [];

    const rows = transactions.map((tx: Record<string, unknown>) => ({
      org_id: args.orgId,
      pluggy_item_id: args.pluggyItemId,
      pluggy_account_id: args.accountId,
      pluggy_transaction_id: String(tx.id),
      date: stringOrNull(tx.date)?.slice(0, 10) || null,
      description: stringOrNull(tx.description),
      amount: numberOrNull(tx.amount),
      currency_code: stringOrNull(tx.currencyCode),
      type: stringOrNull(tx.type),
      status: stringOrNull(tx.status),
      category: stringOrNull(tx.category),
      category_id: stringOrNull(tx.categoryId),
      raw: tx,
      updated_at: new Date().toISOString(),
    }));

    if (rows.length > 0) {
      const { error } = await args.supabaseAdmin
        .from("pluggy_transactions")
        .upsert(rows, { onConflict: "org_id,pluggy_transaction_id" });
      if (error) throw new Error(error.message);
    }

    totalTransactions += rows.length;

    if (data?.next) {
      const nextUrl = new URL(data.next, "https://api.pluggy.ai");
      after = nextUrl.searchParams.get("after");
    } else {
      after = null;
    }
  } while (after && page < args.maxPages);

  return totalTransactions;
}

export function importDateFrom(lastImportAt: string | null | undefined): string | null {
  if (!lastImportAt) return null;
  const base = new Date(lastImportAt);
  if (Number.isNaN(base.getTime())) return null;
  // Overlap de segurança de 3 dias para não perder lançamentos tardios.
  base.setUTCDate(base.getUTCDate() - 3);
  return base.toISOString().slice(0, 10);
}
