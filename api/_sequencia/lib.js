/**
 * Sequência de e-mails para leads Inbound (board Negociações do Monday → SendGrid).
 *
 * Regras:
 *   - Só entram itens com Origem = "Inbound", criados a partir de SEQ_INICIO.
 *   - 4 e-mails: D0, D+3, D+7, D+14 (dias corridos desde a criação do item).
 *   - Para quando a Etapa sai de "Contato Feito" ou quando os 4 foram enviados.
 *   - O passo enviado fica na coluna numérica "Email seq." e vira uma atualização no item.
 *
 * Variáveis de ambiente (Vercel → studio-fh-site):
 *   MONDAY_API_TOKEN     (já existe)
 *   MONDAY_BOARD_ID      (já existe, padrão 18409461674)
 *   SENDGRID_API_KEY     chave com permissão "Mail Send"
 *   SEQ_ENABLED          "1" liga os envios; sem isso nada é disparado
 *   SEQ_INICIO           data AAAA-MM-DD: itens criados antes disso são ignorados
 *   SEQ_SOMENTE_PARA     (opcional) lista de e-mails separada por vírgula — modo teste,
 *                        só processa leads com esses e-mails
 *   SEQ_DRY_RUN          "1" monta tudo e registra no log, mas não envia nem grava no Monday
 *   SEQ_FROM_EMAIL       padrão pedro@freehelper.com.br
 *   SEQ_FROM_NAME        padrão "Pedro | studio.fh"
 *   SEQ_LINK_AGENDAR     link de agendamento (sem ele, o CTA pede para responder o e-mail)
 *   SEQ_LINK_LINKEDIN    LinkedIn da empresa (sem ele, o e-mail 4 não cita o LinkedIn)
 *   SEQ_UNSUB_GROUP_ID   (opcional) grupo de descadastro do SendGrid (ASM)
 */

const MONDAY_TOKEN = process.env.MONDAY_API_TOKEN;
const BOARD_ID = process.env.MONDAY_BOARD_ID || "18409461674";
const SENDGRID_KEY = process.env.SENDGRID_API_KEY;

const cfg = () => ({
  enabled: process.env.SEQ_ENABLED === "1",
  dryRun: process.env.SEQ_DRY_RUN === "1",
  inicio: process.env.SEQ_INICIO ? new Date(`${process.env.SEQ_INICIO}T00:00:00-03:00`) : null,
  somentePara: (process.env.SEQ_SOMENTE_PARA || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  fromEmail: process.env.SEQ_FROM_EMAIL || "pedro@freehelper.com.br",
  fromName: process.env.SEQ_FROM_NAME || "Pedro | studio.fh",
  linkAgendar: process.env.SEQ_LINK_AGENDAR || "",
  linkLinkedin: process.env.SEQ_LINK_LINKEDIN || "",
  unsubGroup: Number(process.env.SEQ_UNSUB_GROUP_ID) || null,
});

// Dia (desde a criação do item) em que cada e-mail sai. Índice 0 = e-mail 1.
const OFFSETS = [0, 3, 7, 14];

const ETAPA_INICIAL = "Contato Feito";
const ORIGEM = "Inbound";

// Colunas localizadas pelo título (IDs mudam se alguém recriar a coluna).
const TITULOS = {
  etapa: "Etapa",
  origem: "Origem",
  seq: "Email seq.",
};
// Colunas fixas do formulário (mesmas do api/cadastro.js)
const COL_NOME = "short_textrwx4id6g";
const COL_EMAIL = "emailvin8ygky";

// ---------------------------------------------------------------- Monday

async function monday(query, variables) {
  const r = await fetch("https://api.monday.com/v2", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: MONDAY_TOKEN, "API-Version": "2025-04" },
    body: JSON.stringify({ query, variables }),
  });
  const data = await r.json().catch(() => null);
  if (!data || data.errors || data.error_message) {
    const msg = data?.errors?.[0]?.message || data?.error_message || `HTTP ${r.status}`;
    throw new Error(`Monday: ${msg}`);
  }
  return data.data;
}

/** Descobre os IDs das colunas pelo título; cria "Email seq." se ainda não existir. */
async function resolverColunas() {
  const d = await monday(`query ($b: [ID!]) { boards(ids: $b) { columns { id title type } } }`, { b: [BOARD_ID] });
  const cols = d.boards[0].columns;
  const achar = (t) => cols.find((c) => c.title.trim().toLowerCase() === t.toLowerCase())?.id;

  const ids = { etapa: achar(TITULOS.etapa), origem: achar(TITULOS.origem), seq: achar(TITULOS.seq) };
  if (!ids.etapa || !ids.origem) throw new Error(`Colunas não encontradas: ${JSON.stringify(ids)}`);

  if (!ids.seq) {
    const c = await monday(
      `mutation ($b: ID!, $t: String!) { create_column(board_id: $b, title: $t, column_type: numbers, description: "Último e-mail da sequência Inbound enviado (1–4). Preenchido automaticamente.") { id } }`,
      { b: BOARD_ID, t: TITULOS.seq }
    );
    ids.seq = c.create_column.id;
    console.log(`[sequencia] coluna "${TITULOS.seq}" criada: ${ids.seq}`);
  }
  return ids;
}

async function listarItens(ids) {
  const colunas = [ids.etapa, ids.origem, ids.seq, COL_NOME, COL_EMAIL];
  const campos = `id name created_at updated_at column_values(ids: $c) { id text ... on EmailValue { email } }`;
  const itens = [];

  let d = await monday(
    `query ($b: [ID!], $c: [String!]) { boards(ids: $b) { items_page(limit: 500) { cursor items { ${campos} } } } }`,
    { b: [BOARD_ID], c: colunas }
  );
  let page = d.boards[0].items_page;
  itens.push(...page.items);
  while (page.cursor) {
    d = await monday(
      `query ($k: String!, $c: [String!]) { next_items_page(limit: 500, cursor: $k) { cursor items { ${campos} } } }`,
      { k: page.cursor, c: colunas }
    );
    page = d.next_items_page;
    itens.push(...page.items);
  }
  return itens.map((it) => lerItem(it, ids));
}

async function buscarItem(itemId, ids) {
  const d = await monday(
    `query ($i: [ID!], $c: [String!]) { items(ids: $i) { id name created_at column_values(ids: $c) { id text ... on EmailValue { email } } } }`,
    { i: [String(itemId)], c: [ids.etapa, ids.origem, ids.seq, COL_NOME, COL_EMAIL] }
  );
  return d.items[0] ? lerItem(d.items[0], ids) : null;
}

function lerItem(it, ids) {
  const v = Object.fromEntries(it.column_values.map((c) => [c.id, c]));
  return {
    id: it.id,
    empresa: it.name,
    criadoEm: new Date(it.created_at),
    etapa: (v[ids.etapa]?.text || "").trim(),
    origem: (v[ids.origem]?.text || "").trim(),
    seq: Number(v[ids.seq]?.text) || 0,
    nome: (v[COL_NOME]?.text || "").trim(),
    email: (v[COL_EMAIL]?.email || v[COL_EMAIL]?.text || "").trim().toLowerCase(),
  };
}

async function registrarEnvio(item, passo, ids, assunto) {
  await monday(
    `mutation ($b: ID!, $i: ID!, $c: String!, $v: String!) { change_simple_column_value(board_id: $b, item_id: $i, column_id: $c, value: $v) { id } }`,
    { b: BOARD_ID, i: item.id, c: ids.seq, v: String(passo) }
  );
  await monday(`mutation ($i: ID!, $t: String!) { create_update(item_id: $i, body: $t) { id } }`, {
    i: item.id,
    t: `📧 Sequência Inbound: e-mail ${passo}/4 enviado para ${item.email}<br>Assunto: “${assunto}”`,
  });
}

// ---------------------------------------------------------------- Regras

const DIA_MS = 24 * 60 * 60 * 1000;

/** Qual e-mail (1–4) este item deve receber agora, ou null com o motivo. */
function proximoPasso(item, agora = new Date()) {
  const c = cfg();
  if (!item.origem.split(",").map((s) => s.trim()).includes(ORIGEM)) return { passo: null, motivo: "origem" };
  if (c.inicio && item.criadoEm < c.inicio) return { passo: null, motivo: "anterior ao início" };
  if (c.somentePara.length && !c.somentePara.includes(item.email)) return { passo: null, motivo: "fora do teste" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.email)) return { passo: null, motivo: "sem e-mail" };
  // Etapa vazia = item recém-criado (a automação do Monday preenche "Contato Feito" logo depois)
  if (item.etapa && item.etapa !== ETAPA_INICIAL) return { passo: null, motivo: `etapa "${item.etapa}"` };
  if (item.seq >= OFFSETS.length) return { passo: null, motivo: "concluída" };

  const passo = item.seq + 1;
  const dias = (agora - item.criadoEm) / DIA_MS;
  if (dias < OFFSETS[passo - 1]) return { passo: null, motivo: `aguardando D+${OFFSETS[passo - 1]}` };
  return { passo };
}

// ---------------------------------------------------------------- E-mails

const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
const primeiroNome = (n) => n.split(/\s+/)[0] || "";

function montarEmail(passo, item) {
  const c = cfg();
  const nome = primeiroNome(item.nome);
  const oi = nome ? `Oi, ${nome}! Tudo bem?` : "Oi, tudo bem?";
  const cta = (texto) =>
    c.linkAgendar
      ? { html: `${esc(texto)} <a href="${esc(c.linkAgendar)}">${esc(c.linkAgendar)}</a>`, txt: `${texto} ${c.linkAgendar}` }
      : { html: "É só responder este e-mail com um ou dois horários que funcionam pra você.", txt: "É só responder este e-mail com um ou dois horários que funcionam pra você." };

  const E = [
    // 1 — D0
    () => {
      const k = cta("Escolhe o melhor horário aqui:");
      return {
        assunto: nome ? `${nome}, obrigado pelo interesse no studio.fh` : "Obrigado pelo interesse no studio.fh",
        paragrafos: [
          oi,
          "Aqui é o Pedro, do studio.fh. Vi seu cadastro e fiquei feliz com o interesse em gerar impacto social junto com a gente.",
          "O primeiro passo é uma conversa rápida, de uns 30 minutos. Nela eu entendo o momento da sua empresa, o que vocês já fazem em voluntariado e investimento social, e onde querem chegar. É com isso que a gente consegue propor algo que faça sentido pra vocês, e não um pacote genérico.",
          k,
        ],
        assinatura: ["Abraço,", "Pedro Eilert", "studio.fh | Freehelper"],
      };
    },
    // 2 — D+3
    () => {
      const k = cta("Bora começar?");
      return {
        assunto: "Como a gente trabalha no studio.fh",
        paragrafos: [
          nome ? `Oi, ${nome}!` : "Oi!",
          "Queria te contar rapidinho como funciona o nosso trabalho. A gente não começa com uma proposta pronta. Começa com um diagnóstico: entender a cultura da empresa, o engajamento dos colaboradores e os objetivos de impacto. Só depois desenhamos a solução.",
          "Esse diagnóstico começa na primeira reunião, então já dá pra sair dela com um mapa mais claro.",
          k,
        ],
        assinatura: ["Pedro"],
      };
    },
    // 3 — D+7
    () => {
      const k = cta("Se fizer sentido pra vocês também, ainda dá tempo de marcar nossa conversa:");
      const caso = "https://studio.freehelper.com.br/case-fh/mapfre/";
      return {
        assunto: "O que Stone, Ambev e Mapfre fizeram com o studio.fh",
        paragrafos: [
          nome ? `Oi, ${nome}!` : "Oi!",
          "Empresas como Stone, Ambev, Gestamp, Red Bull Bragantino e Mapfre já constroem com a gente programas de voluntariado e impacto social que engajam os colaboradores e geram resultado de verdade.",
          {
            html: `Um exemplo: <a href="${caso}">o programa de voluntariado da MAPFRE</a>, 100% remoto, que em 3 edições já alcançou mais de 186 mil pessoas e gerou mais de 100 soluções profissionais para ONGs.`,
            txt: `Um exemplo: o programa de voluntariado da MAPFRE, 100% remoto, que em 3 edições já alcançou mais de 186 mil pessoas e gerou mais de 100 soluções profissionais para ONGs. ${caso}`,
          },
          k,
        ],
        assinatura: ["Pedro"],
      };
    },
    // 4 — D+14
    () => ({
      assunto: nome ? `Vou pausar por aqui, ${nome}` : "Vou pausar por aqui",
      paragrafos: [
        nome ? `Oi, ${nome}!` : "Oi!",
        "Como não conseguimos conversar, imagino que a frente social não seja prioridade agora, e tudo bem. Vou pausar os contatos pra não lotar sua caixa.",
        c.linkLinkedin
          ? {
              html: `Quando fizer sentido, é só responder este e-mail. Enquanto isso, se quiser acompanhar o que a gente anda fazendo: <a href="${esc(c.linkLinkedin)}">nosso LinkedIn</a>.`,
              txt: `Quando fizer sentido, é só responder este e-mail. Enquanto isso, se quiser acompanhar o que a gente anda fazendo: ${c.linkLinkedin}`,
            }
          : "Quando fizer sentido, é só responder este e-mail.",
      ],
      assinatura: ["Abraço,", "Pedro"],
    }),
  ];

  const e = E[passo - 1]();
  const partes = e.paragrafos.map((p) => (typeof p === "string" ? { html: esc(p), txt: p } : p));
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1a1a2e;max-width:560px">` +
    partes.map((p) => `<p style="margin:0 0 14px">${p.html}</p>`).join("") +
    `<p style="margin:18px 0 0">${e.assinatura.map(esc).join("<br>")}</p>` +
    `</div>`;
  const text = [...partes.map((p) => p.txt), e.assinatura.join("\n")].join("\n\n");
  return { assunto: e.assunto, html, text };
}

async function enviarEmail(item, email) {
  const c = cfg();
  const body = {
    personalizations: [{ to: [{ email: item.email, name: item.nome || undefined }] }],
    from: { email: c.fromEmail, name: c.fromName },
    reply_to: { email: c.fromEmail, name: c.fromName },
    subject: email.assunto,
    content: [
      { type: "text/plain", value: email.text },
      { type: "text/html", value: email.html },
    ],
    categories: ["sequencia-inbound"],
    custom_args: { monday_item: String(item.id) },
    // E-mail pessoal: sem reescrever links (evita o domínio do SendGrid nos links e filtros de spam).
    tracking_settings: { click_tracking: { enable: false, enable_text: false } },
  };
  if (c.unsubGroup) body.asm = { group_id: c.unsubGroup };

  const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${SENDGRID_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`SendGrid ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

// ---------------------------------------------------------------- Orquestração

/** Envia o próximo e-mail do item, se for a hora. Retorna um resumo para log. */
async function processarItem(item, ids, agora = new Date()) {
  const { passo, motivo } = proximoPasso(item, agora);
  if (!passo) return { id: item.id, pulou: motivo };

  const email = montarEmail(passo, item);
  if (cfg().dryRun) return { id: item.id, passo, assunto: email.assunto, dryRun: true };

  await enviarEmail(item, email);
  await registrarEnvio(item, passo, ids, email.assunto);
  return { id: item.id, passo, assunto: email.assunto, enviado: true };
}

/** Rodada do cron: percorre o board e envia o que estiver pendente. */
async function rodarSequencia(agora = new Date()) {
  checarConfig();
  const ids = await resolverColunas();
  const itens = await listarItens(ids);
  const resultados = [];
  for (const item of itens) {
    try {
      resultados.push(await processarItem(item, ids, agora));
    } catch (err) {
      console.error(`[sequencia] item ${item.id} falhou`, err);
      resultados.push({ id: item.id, erro: err.message });
    }
  }
  return resultados;
}

/** Chamado pelo /api/cadastro logo depois de criar o item: manda o e-mail 1 na hora. */
async function enviarBoasVindas(itemId) {
  if (!cfg().enabled || !SENDGRID_KEY) return { pulou: "desligado" };
  const ids = await resolverColunas();
  const item = await buscarItem(itemId, ids);
  if (!item) return { pulou: "item não encontrado" };
  return processarItem(item, ids);
}

function checarConfig() {
  if (!MONDAY_TOKEN) throw new Error("MONDAY_API_TOKEN ausente");
  if (!SENDGRID_KEY && !cfg().dryRun) throw new Error("SENDGRID_API_KEY ausente");
  if (!cfg().inicio) throw new Error("SEQ_INICIO ausente (evita disparar para leads antigos)");
}

module.exports = { rodarSequencia, enviarBoasVindas, montarEmail, proximoPasso, cfg, OFFSETS };
