// Coleta da Mavi para a Central CS (GitHub Actions), a cada 2 horas das 7h às 19h.
// 1) Lê /api/v1/central_cs/report do mês corrente até hoje (uma chamada para todas as clínicas).
// 2) Guarda também os números de cada dia (ontem e hoje; com DIAS=todos, cada dia do período).
// 3) Grava só os números da Mavi em mavi.enc (pequeno, criptografado com a senha do site). O data.enc não muda.
// O log é público: não imprime nomes de clínicas, números nem a chave.
import fs from "node:fs";
import { webcrypto as wc } from "node:crypto";

const TOKEN = (process.env.MAVI_API_TOKEN || "").trim();
const SENHA = (process.env.CENTRAL_SENHA || "").trim();
const BASE = (process.env.MAVI_BASE || "https://api.iamavi.com.br").replace(/\/$/, "");
const ARQ_SITE = "data.enc", ARQ_MAVI = "mavi.enc";
if (!TOKEN) { console.log("Falta o segredo MAVI_API_TOKEN."); process.exit(1); }
if (!SENHA) { console.log("Falta o segredo CENTRAL_SENHA (senha do site)."); process.exit(1); }

// período: do dia 1 do mês até hoje (fuso de São Paulo), ou o informado na execução manual
const hojeSP = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
const ontemSP = new Date(hojeSP); ontemSP.setDate(ontemSP.getDate() - 1);
const iso = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const HOJE = iso(hojeSP), ONTEM = iso(ontemSP);
const TO = (process.env.ATE || "").trim() || HOJE;
const FROM = (process.env.DE || "").trim() || TO.slice(0, 8) + "01";
if (FROM.slice(0, 7) !== TO.slice(0, 7)) { console.log("O período precisa estar dentro de um único mês."); process.exit(1); }
console.log("Período:", FROM, "a", TO);

async function get(path) {
  for (let t = 0; t < 5; t++) {
    const r = await fetch(BASE + path, { headers: { Accept: "application/json", Authorization: "Bearer " + TOKEN } });
    if (r.status === 429 || r.status === 503) { const s = Number(r.headers.get("retry-after")) || 15; console.log("Mavi pediu espera de", s, "s"); await new Promise(x => setTimeout(x, s * 1000)); continue; }
    if (!r.ok) throw new Error("HTTP " + r.status + " em " + path.split("?")[0]);
    return r.json();
  }
  throw new Error("Mavi continuou ocupada");
}
const espera = () => new Promise(x => setTimeout(x, 6500)); // a API aceita 10 chamadas por minuto

async function chave(salt, uso) {
  const base = await wc.subtle.importKey("raw", new TextEncoder().encode(SENHA), "PBKDF2", false, ["deriveKey"]);
  return wc.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, [uso]);
}
async function abrir(arq) {
  const buf = new Uint8Array(fs.readFileSync(arq));
  const pt = await wc.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(16, 28) }, await chave(buf.slice(0, 16), "decrypt"), buf.slice(28));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function fechar(arq, obj) {
  const salt = wc.getRandomValues(new Uint8Array(16)), iv = wc.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await wc.subtle.encrypt({ name: "AES-GCM", iv }, await chave(salt, "encrypt"), new TextEncoder().encode(JSON.stringify(obj))));
  const out = new Uint8Array(28 + ct.length); out.set(salt, 0); out.set(iv, 16); out.set(ct, 28);
  fs.writeFileSync(arq, out);
}

// mapa clínica da Mavi -> cliente da Central (fica no data.enc do site)
let site;
try { site = (await abrir(ARQ_SITE)).snap; } catch (e) { console.log("Não consegui abrir data.enc: confira o segredo CENTRAL_SENHA."); process.exit(1); }
const mapa = site.mapaMavi || {};
// números já coletados: mavi.enc; na primeira vez, os funis da Mavi que estão no data.enc
let mavi = null;
if (fs.existsSync(ARQ_MAVI)) { try { mavi = await abrir(ARQ_MAVI); } catch (e) { console.log("Não consegui abrir mavi.enc; recomeçando a partir do data.enc."); } }
const docs = new Map(((mavi && mavi.funil) || ((site.db && site.db.funil) || []).filter(d => d.fonte === "mavi-api")).map(d => [d.__id, d]));

const agora = new Date().toISOString();
let semMapa = 0;
async function coletarMes(de, ate) {
  const mes = ate.slice(0, 7);
  const rep = await get(`/api/v1/central_cs/report?from=${de}&to=${ate}`);
  let n = 0; semMapa = 0;
  for (const c of rep.clinics || []) {
    const cart = mapa[c.clinic_id];
    if (!cart) { semMapa++; continue; }
    const f = c.funnel || {};
    const leads = Number(f.leads) || 0, qual = Number(f.qualificados) || 0;
    const motivos = (c.loss_reasons || []).map(m => ({ motivo: m.motivo, n: Number(m.total) || 0 })).filter(m => m.n > 0).sort((a, b) => b.n - a.n);
    const desq = motivos.reduce((a, m) => a + m.n, 0);
    const id = `${cart}_${mes}`;
    const antes = docs.get(id) || {};
    docs.set(id, {
      ...antes, __id: id, cliente: cart, mes, origem: "total", fonte: "mavi-api", periodo: `${de.slice(8, 10)}/${de.slice(5, 7)} a ${ate.slice(8, 10)}/${ate.slice(5, 7)}`, atualizadoEm: agora,
      leads, oportunidades: qual, desqualificados: desq, outros: Math.max(0, leads - qual - desq),
      agendados: Number(f.agendados) || 0, consultas: Number(f.agendados) || 0, comparecimentos: Number(f.compareceram) || 0,
      fechamentos: (Number(f.vendas) || 0) + (Number(f.vendas_follow) || 0), coorteAgendaram: Number(f.coorte_agendaram) || 0,
      motivos, futuras: null, desmarcadas: null, faltaram: null, semDesfecho: null, agCrc: null, agMavi: null,
      api: { vendas: Number(f.vendas) || 0, vendasFollow: Number(f.vendas_follow) || 0, followUpsIA: Number(c.ai_follow_ups_sent) || 0, workstation: Number(c.workstation_entries) || 0, ligacoesCrc: Number(c.crc_call_attempts) || 0, ligacoesFila: Number(c.crc_call_attempts_for_entries) || 0 }
    });
    n++;
  }
  console.log("Mês", mes, "· clínicas atualizadas:", n, "| sem correspondência na Central:", semMapa);
}

const manual = !!((process.env.DE || "").trim() || (process.env.ATE || "").trim());
await coletarMes(FROM, TO);
// virada de mês: fecha o mês anterior com o último dia completo
if (!manual && ONTEM.slice(0, 7) !== TO.slice(0, 7)) { await espera(); await coletarMes(ONTEM.slice(0, 8) + "01", ONTEM); }

// números dia a dia (calendário da Central)
const diaDe = c => { const f = c.funnel || {}; const leads = Number(f.leads) || 0, qual = Number(f.qualificados) || 0;
  const desq = (c.loss_reasons || []).reduce((a, m) => a + (Number(m.total) || 0), 0); const ag = Number(f.agendados) || 0;
  return { leads, oportunidades: qual, desqualificados: desq, outros: Math.max(0, leads - qual - desq), agendados: ag, consultas: ag, comparecimentos: Number(f.compareceram) || 0, fechamentos: (Number(f.vendas) || 0) + (Number(f.vendas_follow) || 0) }; };
let dias = [];
if ((process.env.DIAS || "").trim() === "todos") { for (let d = new Date(FROM + "T12:00:00Z"); d.toISOString().slice(0, 10) <= TO; d.setUTCDate(d.getUTCDate() + 1)) dias.push(d.toISOString().slice(0, 10)); }
else dias = [...new Set([ONTEM, HOJE])].filter(d => d <= TO);
for (const dia of dias) {
  await espera();
  const rd = await get(`/api/v1/central_cs/report?from=${dia}&to=${dia}`);
  for (const c of rd.clinics || []) {
    const cart = mapa[c.clinic_id]; if (!cart) continue;
    const doc = docs.get(`${cart}_${dia.slice(0, 7)}`); if (!doc) continue;
    doc.dias = { ...(doc.dias || {}), [dia]: diaDe(c) };
  }
}
console.log("Dias coletados:", dias.length);

// últimos 7 dias até ontem, direto da Mavi (a soma dos dias conta remarcação mais de uma vez; o intervalo não)
const menos = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() - n); return x.toISOString().slice(0, 10); };
if (!manual) {
  const de7 = menos(ONTEM, 6), chave7 = `${de7}|${ONTEM}`;
  await espera();
  const r7 = await get(`/api/v1/central_cs/report?from=${de7}&to=${ONTEM}`);
  for (const c of r7.clinics || []) {
    const cart = mapa[c.clinic_id]; if (!cart) continue;
    const doc = docs.get(`${cart}_${TO.slice(0, 7)}`) || docs.get(`${cart}_${ONTEM.slice(0, 7)}`); if (!doc) continue;
    const velhas = Object.entries(doc.faixas || {}).filter(([k]) => k.split("|")[1] >= menos(ONTEM, 3));
    doc.faixas = { ...Object.fromEntries(velhas), [chave7]: diaDe(c) };
  }
  console.log("Últimos 7 dias coletados.");
}

// guarda os últimos 3 meses
const meses = [...new Set([...docs.values()].map(d => d.mes))].sort().slice(-3);
const funil = [...docs.values()].filter(d => meses.includes(d.mes));
await fechar(ARQ_MAVI, { coleta: { em: agora, de: FROM, ate: TO }, funil });
console.log("mavi.enc atualizado.");
