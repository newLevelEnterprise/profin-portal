-- Conciliacao por classificacao financeira (cluster_categories.conciliacao).
ALTER TABLE public.cluster_categories
  ADD COLUMN IF NOT EXISTS conciliacao boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.cluster_categories.conciliacao IS
  'Quando true, compensa positivos e negativos desta classificacao na consolidacao, exibindo apenas o saldo liquido.';