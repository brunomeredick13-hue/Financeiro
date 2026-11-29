// Integração Pluggy (Meu Pluggy) -> lançamentos
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';

const API = 'https://api.pluggy.ai';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

let chaves: { id: string; secret: string; cron: string } | null = null;
async function getChaves() {
  if (!chaves) {
    const { data, error } = await sb.rpc('pluggy_chaves');
    if (error) throw new Error('chaves: ' + error.message);
    chaves = data;
  }
  return chaves!;
}
let apiKey = '';
async function pluggy(path: string, init: RequestInit = {}) {
  if (!apiKey) {
    // reaproveita a chave de acesso guardada (vale ~2h) para evitar o /auth
    const { data: c } = await sb.from('pluggy_cache').select('api_key, expira').eq('id', 1).maybeSingle();
    if (c?.api_key && new Date(c.expira) > new Date()) apiKey = c.api_key;
  }
  if (!apiKey) {
    const k = await getChaves();
    let ultimo = '';
    for (let i = 0; i < 6 && !apiKey; i++) {
      if (i) await new Promise((ok) => setTimeout(ok, 1500 * i));
      try {
        const r = await fetch(API + '/auth', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'financeiro/1.0' }, body: JSON.stringify({ clientId: k.id, clientSecret: k.secret }) });
        const t = await r.text();
        if (r.ok) apiKey = JSON.parse(t).apiKey; else ultimo = String(r.status);
      } catch (e) { ultimo = String(e); }
    }
    if (!apiKey) throw new Error('a Pluggy está instável agora (erro ' + ultimo + '). Tente de novo em alguns minutos.');
    await sb.from('pluggy_cache').upsert({ id: 1, api_key: apiKey, expira: new Date(Date.now() + 100 * 60e3).toISOString() });
  }
  const r = await fetch(API + path, { ...init, headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'financeiro/1.0', 'X-API-KEY': apiKey, ...(init.headers || {}) } });
  if ((r.status === 401 || r.status === 403) && !(init.headers as Record<string, string> | undefined)?.['x-retry']) {
    apiKey = ''; await sb.from('pluggy_cache').delete().eq('id', 1);
    return pluggy(path, { ...init, headers: { ...(init.headers || {}), 'x-retry': '1' } });
  }
  const t = await r.text();
  if (!r.ok) throw new Error(`Pluggy ${path}: ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : {};
}

const mes = (d: string) => d.slice(0, 7) + '-01';
const proxMes = (d: string) => { const [y, m] = d.slice(0, 7).split('-').map(Number); return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`; };
const iso = (d: Date) => d.toISOString().slice(0, 10);

async function sincronizarItem(it: { item_id: string; user_id: string; created_at: string }) {
  const res = { item: it.item_id, novos: 0, vinculados: 0, contas_sem_vinculo: 0 };
  const contas = (await pluggy(`/accounts?itemId=${it.item_id}`)).results || [];
  const { data: mapa } = await sb.from('pluggy_contas').select('account_id, conta_id').eq('item_id', it.item_id);
  const mapaConta = new Map((mapa || []).map((m) => [m.account_id, m.conta_id]));
  for (const a of contas) {
    if (!mapaConta.has(a.id)) {
      await sb.from('pluggy_contas').insert({ account_id: a.id, item_id: it.item_id, user_id: it.user_id, nome: a.marketingName || a.name, tipo: a.type });
      mapaConta.set(a.id, null);
    }
  }
  const { data: minhas } = await sb.from('contas').select('id, nome').eq('user_id', it.user_id);
  const de = new Date(new Date(it.created_at).getTime() - 7 * 864e5);

  for (const a of contas) {
    const contaId = mapaConta.get(a.id);
    if (!contaId) { res.contas_sem_vinculo++; continue; }
    const nomeConta = (minhas || []).find((c) => c.id === contaId)?.nome || '';
    const pfpj = /\bpj\b/i.test(nomeConta) ? 'PJ' : 'PF';
    const cartao = a.type === 'CREDIT';

    const venc = new Map<string, string>();
    if (cartao) {
      try { for (const b of (await pluggy(`/bills?accountId=${a.id}`)).results || []) venc.set(b.id, b.dueDate); } catch (_) { /* sem faturas */ }
    }
    const vencAberta: string | undefined = a.creditData?.balanceDueDate;

    let page = 1, total = 1;
    while (page <= total) {
      const r = await pluggy(`/transactions?accountId=${a.id}&from=${iso(de)}&pageSize=500&page=${page}`);
      total = r.totalPages || 1; page++;
      for (const t of r.results || []) {
        const data = String(t.date).slice(0, 10);
        const valor = Math.abs(Number(t.amount));
        if (!valor) continue;
        const tipo = t.type === 'CREDIT' ? 'entrada' : 'saida';
        let competencia = mes(data);
        if (cartao) {
          const dv = (t.creditCardMetadata?.billId && venc.get(t.creditCardMetadata.billId)) || vencAberta;
          competencia = dv ? mes(String(dv)) : proxMes(data);
        }
        const { data: ja } = await sb.from('lancamentos').select('id').eq('pluggy_tx_id', t.id).maybeSingle();
        if (ja) continue;
        // lançamento manual igual (mesma conta, valor e data) -> só vincula
        const { data: igual } = await sb.from('lancamentos').select('id').eq('user_id', it.user_id).eq('conta_id', contaId)
          .eq('valor', valor).eq('data', data).eq('tipo', tipo).is('pluggy_tx_id', null).limit(1).maybeSingle();
        if (igual) { await sb.from('lancamentos').update({ pluggy_tx_id: t.id }).eq('id', igual.id); res.vinculados++; continue; }
        const { error } = await sb.from('lancamentos').insert({
          user_id: it.user_id, descricao: t.description || 'Sem descrição', conta_id: contaId, categoria_id: null,
          tipo, pf_pj: pfpj, valor, data, competencia, status: cartao ? 'pendente' : 'pago', pluggy_tx_id: t.id,
        });
        if (!error) res.novos++;
      }
    }
  }
  await sb.from('pluggy_items').update({ ultima_sync: new Date().toISOString() }).eq('item_id', it.item_id);
  return res;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const acao = body.acao;

    // chamada agendada (cron)
    const cron = req.headers.get('x-cron-key');
    if (cron) {
      if (cron !== (await getChaves()).cron) return json({ erro: 'não autorizado' }, 401);
      if (acao === 'ping') { await pluggy('/connectors/200'); return json({ ok: true }); }
      const { data: itens } = await sb.from('pluggy_items').select('item_id, user_id, created_at');
      const out = [];
      for (const it of itens || []) { try { out.push(await sincronizarItem(it)); } catch (e) { out.push({ item: it.item_id, erro: String(e) }); } }
      return json({ ok: true, out });
    }

    // chamada do site (usuário logado)
    const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: u } = await sb.auth.getUser(jwt);
    const user = u?.user;
    if (!user) return json({ erro: 'faça login' }, 401);

    if (acao === 'token') {
      const r = await pluggy('/connect_token', { method: 'POST', body: JSON.stringify({ options: { clientUserId: user.id } }) });
      return json({ token: r.accessToken });
    }
    if (acao === 'salvar') {
      const id = String(body.itemId || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ erro: 'itemId inválido' }, 400);
      const item = await pluggy(`/items/${id}`);
      if (item.clientUserId && item.clientUserId !== user.id) return json({ erro: 'item de outro usuário' }, 403);
      await sb.from('pluggy_items').upsert({ item_id: id, user_id: user.id, nome: item.connector?.name || 'Banco', status: item.status });
      const { data: it } = await sb.from('pluggy_items').select('item_id, user_id, created_at').eq('item_id', id).single();
      return json({ ok: true, sync: await sincronizarItem(it!) });
    }
    if (acao === 'sync') {
      const { data: itens } = await sb.from('pluggy_items').select('item_id, user_id, created_at').eq('user_id', user.id);
      const out = [];
      for (const it of itens || []) { try { out.push(await sincronizarItem(it)); } catch (e) { out.push({ item: it.item_id, erro: String(e) }); } }
      return json({ ok: true, out });
    }
    return json({ erro: 'ação inválida' }, 400);
  } catch (e) {
    return json({ erro: String(e) }, 500);
  }
});
