// PostgREST devolve no máximo 1000 linhas por resposta (max_rows). Uma leitura
// que precisa da tabela inteira da organização, como o DE/PARA, pagina até
// vir uma página incompleta; sem isso as regras além da milésima somem em
// silêncio. A consulta precisa de uma ordem estável para a paginação não
// pular nem repetir linha.
export const READ_ALL_PAGE = 1000;

// deno-lint-ignore no-explicit-any
export async function readAll<T>(build: (from: number, to: number) => any, page = READ_ALL_PAGE): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += page) {
    const { data, error } = await build(offset, offset + page - 1);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < page) return rows;
  }
}
