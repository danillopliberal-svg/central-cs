// Coleta diária da Mavi para a Central CS (GitHub Actions).
// 1) Lê /api/v1/central_cs/report do mês corrente até ontem (uma chamada para todas as clínicas).
// 2) Abre data.enc com a senha do site, atualiza o funil de cada clínica e criptografa de novo.
// O log é público: não imprime nomes de clínicas, números nem a chave.
import fs from "node:fs";
import { webcrypto as wc } from "node:crypto";

const TOKEN = (process.env.MAVI_API_TOKEN || "").trim();
const SENHA = (process.env.CENTRAL_SENHA || "").trim();
const BASE = (process.env.MAVI_BASE || "https://api.iamavi.com.br").replace(/\/$/, "");
const ARQ = "data.enc";
if (!TOKEN) { console.log("Falta o segredo MAVI_API_TOKEN."); process.exit(1); }
if (!SENHA) { console.log("Falta o segredo CENTRAL_SENHA (senha do site)."); process.exit(1); }

// período: do dia 1 do mês de ontem até ontem (fuso de São Paulo), ou o informado na execução manual
const hojeSP = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
const ontem = new Date(hojeSP); ontem.setDate(ontem.getDate() - 1);
const iso = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const TO = process.env.ATE || iso(ontem);
const FROM = process.env.DE || TO.slice(0, 8) + "01";
const MES = TO.slice(0, 7);
if (FROM.slice(0, 7) !== MES) { console.log("O período precisa estar dentro de um único mês."); process.exit(1); }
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

async function chave(salt, uso) {
  const base = await wc.subtle.importKey("raw", new TextEncoder().encode(SENHA), "PBKDF2", false, ["deriveKey"]);
  return wc.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, [uso]);
}

const rep = await get(`/api/v1/central_cs/report?from=${FROM}&to=${TO}`);
const clinicas = rep.clinics || [];
console.log("Clínicas na resposta:", clinicas.length);

// abre os dados do site
const buf = new Uint8Array(fs.readFileSync(ARQ));
let payload;
try {
  const pt = await wc.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(16, 28) }, await chave(buf.slice(0, 16), "decrypt"), buf.slice(28));
  payload = JSON.parse(new TextDecoder().decode(pt));
} catch (e) { console.log("Não consegui abrir data.enc: confira o segredo CENTRAL_SENHA."); process.exit(1); }
const snap = payload.snap; snap.db = snap.db || {}; snap.db.funil = snap.db.funil || [];
const mapa = snap.mapaMavi || {};

let atualizadas = 0, semMapa = 0;
const agora = new Date().toISOString();
for (const c of clinicas) {
  const cart = mapa[c.clinic_id];
  if (!cart) { semMapa++; continue; }
  const f = c.funnel || {};
  const leads = Number(f.leads) || 0, qual = Number(f.qualificados) || 0;
  const motivos = (c.loss_reasons || []).map(m => ({ motivo: m.motivo, n: Number(m.total) || 0 })).filter(m => m.n > 0).sort((a, b) => b.n - a.n);
  const desq = motivos.reduce((a, m) => a + m.n, 0);
  const id = `${cart}_${MES}`;
  const i = snap.db.funil.findIndex(d => d.__id === id);
  const antes = i >= 0 ? snap.db.funil[i] : {};
  const doc = {
    ...antes, __id: id, cliente: cart, mes: MES, origem: "total", fonte: "mavi-api", periodo: `${FROM.slice(8, 10)}/${FROM.slice(5, 7)} a ${TO.slice(8, 10)}/${TO.slice(5, 7)}`, atualizadoEm: agora,
    leads, oportunidades: qual, desqualificados: desq, outros: Math.max(0, leads - qual - desq),
    agendados: Number(f.agendados) || 0, consultas: Number(f.agendados) || 0, comparecimentos: Number(f.compareceram) || 0,
    fechamentos: (Number(f.vendas) || 0) + (Number(f.vendas_follow) || 0), coorteAgendaram: Number(f.coorte_agendaram) || 0,
    motivos, futuras: null, desmarcadas: null, faltaram: null, semDesfecho: null, agCrc: null, agMavi: null,
    api: { vendas: Number(f.vendas) || 0, vendasFollow: Number(f.vendas_follow) || 0, followUpsIA: Number(c.ai_follow_ups_sent) || 0, workstation: Number(c.workstation_entries) || 0, ligacoesCrc: Number(c.crc_call_attempts) || 0, ligacoesFila: Number(c.crc_call_attempts_for_entries) || 0 }
  };
  if (i >= 0) snap.db.funil[i] = doc; else snap.db.funil.push(doc);
  atualizadas++;
}
console.log("Clínicas atualizadas:", atualizadas, "| sem correspondência na Central:", semMapa);

// números dia a dia (para o calendário da Central): DIAS=todos coleta cada dia do período; sem isso, só o último dia (ontem)
const diaDe = c => { const f = c.funnel || {}; const leads = Number(f.leads) || 0, qual = Number(f.qualificados) || 0;
  const desq = (c.loss_reasons || []).reduce((a, m) => a + (Number(m.total) || 0), 0); const ag = Number(f.agendados) || 0;
  return { leads, oportunidades: qual, desqualificados: desq, outros: Math.max(0, leads - qual - desq), agendados: ag, consultas: ag, comparecimentos: Number(f.compareceram) || 0, fechamentos: (Number(f.vendas) || 0) + (Number(f.vendas_follow) || 0) }; };
const dias = [];
if ((process.env.DIAS || "").trim() === "todos") { for (let d = new Date(FROM + "T12:00:00Z"); iso(d) <= TO; d.setUTCDate(d.getUTCDate() + 1)) dias.push(d.toISOString().slice(0, 10)); }
else dias.push(TO);
let nDias = 0;
for (const dia of dias) {
  await new Promise(x => setTimeout(x, 6500)); // a API aceita 10 chamadas por minuto
  const rd = await get(`/api/v1/central_cs/report?from=${dia}&to=${dia}`);
  for (const c of rd.clinics || []) {
    const cart = mapa[c.clinic_id]; if (!cart) continue;
    const doc = snap.db.funil.find(d => d.__id === `${cart}_${MES}`); if (!doc) continue;
    doc.dias = { ...(doc.dias || {}), [dia]: diaDe(c) };
  }
  nDias++;
}
console.log("Dias coletados:", nDias);
snap.coletaMavi = { em: agora, de: FROM, ate: TO };

// criptografa de novo e grava
const salt = wc.getRandomValues(new Uint8Array(16)), iv = wc.getRandomValues(new Uint8Array(12));
const ct = new Uint8Array(await wc.subtle.encrypt({ name: "AES-GCM", iv }, await chave(salt, "encrypt"), new TextEncoder().encode(JSON.stringify(payload))));
const out = new Uint8Array(28 + ct.length); out.set(salt, 0); out.set(iv, 16); out.set(ct, 28);
fs.writeFileSync(ARQ, out);
console.log("data.enc atualizado.");
