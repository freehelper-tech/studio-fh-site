/**
 * GET /api/sequencia
 *
 * Cron da sequência de e-mails Inbound (ver api/_sequencia/lib.js).
 * Agendado no vercel.json para dias úteis às 9h (Brasília).
 *
 * Protegido por CRON_SECRET: a Vercel manda "Authorization: Bearer <CRON_SECRET>"
 * automaticamente nas chamadas do cron. Para rodar na mão:
 *   curl -H "Authorization: Bearer $CRON_SECRET" https://studio-fh-site.vercel.app/api/sequencia
 */

const { rodarSequencia, cfg } = require("./_sequencia/lib");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return res.status(401).json({ ok: false, error: "Não autorizado" });
  }
  if (!cfg().enabled) return res.status(200).json({ ok: true, desligado: true });

  try {
    const resultados = await rodarSequencia();
    const enviados = resultados.filter((r) => r.enviado || r.dryRun);
    const erros = resultados.filter((r) => r.erro);
    console.log(`[sequencia] ${enviados.length} enviados, ${erros.length} erros`, JSON.stringify(enviados));
    return res.status(erros.length ? 207 : 200).json({ ok: erros.length === 0, enviados, erros, total: resultados.length });
  } catch (err) {
    console.error("[sequencia] falhou", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
