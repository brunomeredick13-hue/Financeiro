-- Gera os fixos/parcelas do mês sem duplicar:
-- pula o que já foi gerado pelo fixo e o que foi lançado à mão no mês (mesma descrição e tipo).
CREATE OR REPLACE FUNCTION public.gerar_mes(p_mes date DEFAULT CURRENT_DATE)
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
declare
  v_mes    date := date_trunc('month', p_mes)::date;
  v_ultimo int  := extract(day from (v_mes + interval '1 month - 1 day'))::int;
  v_qtd    int;
begin
  perform pg_advisory_xact_lock(hashtext('gerar_mes:' || auth.uid()::text));

  insert into lancamentos (data, competencia, descricao, conta_id, categoria_id, tipo, pf_pj,
                           valor, status, recorrente_id, parcela, total_parcelas)
  select v_mes + (least(coalesce(r.dia, 1), v_ultimo) - 1),
         v_mes,
         r.descricao, r.conta_id, r.categoria_id, r.tipo, r.pf_pj,
         r.valor, 'pendente', r.id,
         case when r.total_parcelas is not null then
           ((extract(year from v_mes) - extract(year from r.inicio)) * 12
            + extract(month from v_mes) - extract(month from r.inicio))::int + 1
         end,
         r.total_parcelas
  from recorrentes r
  where r.ativo
    and r.user_id = auth.uid()
    and v_mes >= date_trunc('month', r.inicio)::date
    and (r.total_parcelas is null
         or v_mes < (date_trunc('month', r.inicio) + make_interval(months => r.total_parcelas))::date)
    and not exists (select 1 from lancamentos l
                    where l.recorrente_id = r.id and l.competencia = v_mes)
    and not exists (select 1 from lancamentos l
                    where l.user_id = auth.uid() and l.competencia = v_mes and l.tipo = r.tipo
                      and lower(trim(l.descricao)) = lower(trim(r.descricao)));

  get diagnostics v_qtd = row_count;
  return v_qtd;
end;
$function$;
