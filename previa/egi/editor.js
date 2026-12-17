// ============================================================
// SafeSeg · Gestão de Brigada — aba "EGI / PAE"
// Edita os dados dos cartões da brigada (Equipe de Gestão de
// Incidentes, atribuições do PAE, brigadistas e centro de controle).
//
// Os dados ficam no Firestore (projeto portal-safeseg) CRIPTOGRAFADOS
// com a mesma chave do QR dos cartões já impressos. Quem não tem o
// cartão não consegue ler nada; só o admin do Portal grava.
// ============================================================
import {
  db, auth, obterMeuPerfil, registrarAuditoria,
  doc, getDoc, setDoc, onAuthStateChanged, signOut
} from "/Central/assets/js/firebase-init.js";

const DOC_DADOS = ["brigada_mbrf", "egi"];
const DOC_CHAVE = ["brigada_mbrf_priv", "chave"];
const DOC_GESTAO = ["brigada_mbrf_priv", "gestao"];
const FLAGS = { P: "Prof. Segurança", B: "Bombeiro Civil", A: "Resgate NR-35", C: "Resgate NR-33", Q: "Produtos químicos", I: "Comando de incidentes" };
const TURNOS = ["1º Turno", "2º Turno", "3º Turno", "Comercial"];

const root = document.getElementById("egiRoot");
const tabBtn = document.querySelector('.tab-btn[data-tab="egi"]');

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const b64d = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64e = u => { let s = ""; u.forEach(b => s += String.fromCharCode(b)); return btoa(s); };
const chaveDoLink = t => { const m = String(t || "").match(/k=([A-Za-z0-9_-]{20,})/); return m ? m[1] : (/^[A-Za-z0-9_-]{40,}$/.test(String(t || "").trim()) ? String(t).trim() : null); };

async function importar(k, uso) { return crypto.subtle.importKey("raw", b64d(k), "AES-GCM", false, [uso]); }
async function abrir(blob, k) {
  const raw = b64d(blob), key = await importar(k, "decrypt");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function fechar(obj, k) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), key = await importar(k, "encrypt");
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64e(out);
}
async function dadosDoCartaoImpresso() {
  const html = await (await fetch("egi/index.html", { cache: "no-store" })).text();
  const m = html.match(/const DATA="([^"]+)"/);
  if (!m) throw new Error("sem DATA");
  return m[1];
}

let D = null, K = null, perfil = null, sub = "contatos", alterado = false, busca = "", origem = "";

// ---------- telas ----------
function tela(html) { root.innerHTML = html; }
function telaEntrar(msg) {
  tela(`<div class="card"><h2>EGI · Comando de Incidentes (PAE)</h2>
    <p class="hint">Aqui você edita os contatos da EGI, as atribuições do PAE e a lista de brigadistas que aparecem no cartão com QR code. Qualquer pessoa com o cartão vê; só o administrador do Portal SafeSeg edita.</p>
    ${msg ? `<div class="egi-aviso">${esc(msg)}</div>` : ""}
    <div class="actions"><button class="btn-amber" id="egiEntrar">Entrar com o login do Portal</button>
    <a class="btn-ghost egi-link" href="egi/">Abrir a página do cartão</a></div></div>`);
  root.querySelector("#egiEntrar").onclick = iniciar;
}
function telaChave(msg) {
  tela(`<div class="card"><h2>Falta a chave dos cartões</h2>
    <p class="hint">Os dados do PAE ficam protegidos pela chave que está no QR dos cartões. É preciso informar só uma vez: depois ela fica guardada com acesso só seu.</p>
    <p class="hint">Escaneie o QR de um cartão com a câmera do celular e copie o link que abrir, ou abra a página do cartão pelo QR e toque em <b>Editar</b> no fim dela.</p>
    ${msg ? `<div class="egi-aviso">${esc(msg)}</div>` : ""}
    <label for="egiLink">Link do QR do cartão</label><input type="text" id="egiLink" placeholder="https://safesegtreinamentos.github.io/Brigada/egi/#k=..." autocomplete="off">
    <div class="actions"><button class="btn-amber" id="egiUsar">Usar esta chave</button></div></div>`);
  root.querySelector("#egiUsar").onclick = async () => {
    const k = chaveDoLink(root.querySelector("#egiLink").value);
    if (!k) return telaChave("Esse link não tem a chave. Copie o link inteiro que o QR abre.");
    await carregar(k, true);
  };
}

// ---------- fluxo ----------
async function iniciar() {
  tela(`<div class="card"><p class="hint">Conferindo o acesso…</p></div>`);
  if (!perfil) { try { perfil = await obterMeuPerfil(); } catch (e) { perfil = null; } }
  if (perfil && perfil.role === "admin") ativarAdmin();
  if (!perfil || perfil.role !== "admin") {
    return telaEntrar(perfil ? "Este login não é de administrador. Só o administrador do Portal edita os cartões." : "Não foi possível confirmar o login.");
  }
  let k = null;
  try { const s = await getDoc(doc(db, ...DOC_CHAVE)); if (s.exists()) k = s.data().k || null; } catch (e) { /* regra ainda não colada */ }
  if (!k) { try { k = sessionStorage.getItem("egik"); } catch (e) {} }
  if (!k) return telaChave();
  await carregar(k, false);
}

async function carregar(k, novaChave) {
  tela(`<div class="card"><p class="hint">Abrindo os dados do PAE…</p></div>`);
  let blobNuvem = null, quando = "";
  try {
    const s = await getDoc(doc(db, ...DOC_DADOS));
    if (s.exists()) { blobNuvem = s.data().blob; quando = s.data().atualizadoEm || ""; }
  } catch (e) { /* sem regra ainda: segue com o cartão impresso */ }
  try {
    if (blobNuvem) { D = await abrir(blobNuvem, k); origem = quando ? "Última edição salva em " + new Date(quando).toLocaleString("pt-BR") : "Dados salvos na nuvem"; }
    else { D = await abrir(await dadosDoCartaoImpresso(), k); origem = "Dados da versão impressa dos cartões (ainda sem edição salva)"; }
  } catch (e) {
    return telaChave(novaChave ? "Essa chave não abre os dados. Confira se o link é do cartão da brigada." : "A chave guardada não abriu os dados. Informe o link do QR de novo.");
  }
  D.egi.forEach(f => { if (!Array.isArray(D.atr[f.id])) D.atr[f.id] = ["", "", [], [], []]; });
  K = k; alterado = false;
  try { sessionStorage.setItem("egik", k); } catch (e) {}
  render();
}

// ---------- editor ----------
function render() {
  const abas = [["contatos", "Contatos da EGI"], ["funcoes", "Atribuições do PAE"], ["brigada", "Brigadistas do cartão"], ["cce", "Centro de controle"]];
  tela(`<div class="card egi-topo">
      <div><h2>EGI · Comando de Incidentes (PAE)</h2><p class="hint" style="margin:0">${esc(origem)} · ${esc(perfil.email || perfil.nome || "admin")}</p></div>
      <div class="actions" style="margin:0">
        <button class="btn-amber" id="egiSalvar">Salvar e atualizar os cartões</button>
        <a class="btn-ghost egi-link" id="egiVer" href="egi/#k=${esc(K)}" target="_blank" rel="noopener">Ver como no cartão</a>
        <button class="btn-ghost btn-sm" id="egiImportar">Levar brigadistas para a Gestão</button>
        <button class="btn-ghost btn-sm" id="egiSair">Sair</button>
      </div>
      <div class="egi-status" id="egiStatus" role="status">${alterado ? "Há alterações não salvas." : ""}</div>
    </div>
    <div class="egi-sub">${abas.map(([id, t]) => `<button class="${id === sub ? "on" : ""}" data-sub="${id}">${t}</button>`).join("")}</div>
    <div id="egiCorpo">${V[sub]()}</div>`);
  root.querySelectorAll("[data-sub]").forEach(b => b.onclick = () => { sub = b.dataset.sub; render(); });
  root.querySelector("#egiSalvar").onclick = salvar;
  root.querySelector("#egiImportar").onclick = importarParaGestao;
  root.querySelector("#egiSair").onclick = async () => { if (alterado && !confirm("Sair sem salvar as alterações?")) return; sairTudo(); };
  ligar();
}
const marcar = () => { alterado = true; const s = document.getElementById("egiStatus"); if (s) s.textContent = "Há alterações não salvas."; };

const V = {
  contatos: () => D.egi.map((f, fi) => `
    <div class="card egi-func" style="border-left:5px solid ${esc(f.c)}">
      <div class="egi-grid g3">
        <div><label>Função</label><input type="text" data-f="${fi}" data-k="f" value="${esc(f.f)}"></div>
        <div><label>Rádio</label><input type="text" data-f="${fi}" data-k="r" value="${esc(f.r)}" placeholder="Ex.: Canal 7 - SESMT"></div>
        <div><label>Cor no cartão</label><input type="color" data-f="${fi}" data-k="c" value="${esc(f.c)}"></div>
      </div>
      ${f.p.map((p, pi) => `<div class="egi-pessoa">
        <div class="egi-grid g5">
          <div><label>Nome</label><input type="text" data-f="${fi}" data-p="${pi}" data-k="n" value="${esc(p.n)}"></div>
          <div><label>Papel</label><select data-f="${fi}" data-p="${pi}" data-k="t">${["Titular", "Suplente"].concat(["Titular", "Suplente"].includes(p.t) ? [] : [p.t]).map(t => `<option ${t === p.t ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></div>
          <div><label>Cargo / setor</label><input type="text" data-f="${fi}" data-p="${pi}" data-k="s" value="${esc(p.s)}"></div>
          <div><label>Ramal</label><input type="text" inputmode="tel" data-f="${fi}" data-p="${pi}" data-k="ram" value="${esc(p.ram)}" placeholder="(46) 2122-0000"></div>
          <div><label>Celular</label><input type="text" inputmode="tel" data-f="${fi}" data-p="${pi}" data-k="cel" value="${esc(p.cel)}"></div>
        </div>
        <button class="btn-danger btn-sm" data-delp="${fi}:${pi}">Remover pessoa</button></div>`).join("")}
      <div class="actions"><button class="btn-ghost btn-sm" data-addp="${fi}">+ Pessoa nesta função</button>
        <button class="btn-ghost btn-sm" data-up="${fi}" ${fi ? "" : "disabled"}>↑ Subir</button>
        <button class="btn-danger btn-sm" data-delf="${fi}">Remover função</button></div>
    </div>`).join("") + `<div class="actions"><button class="btn-amber" id="egiAddF">+ Nova função</button></div>`,

  funcoes: () => D.egi.map(f => { const a = D.atr[f.id] || ["", "", [], [], []]; return `
    <div class="card egi-func" style="border-left:5px solid ${esc(f.c)}">
      <h3>${esc(f.f)}</h3>
      <div class="egi-grid g4">
        <div style="grid-column:span 1"><label>Item do PAE</label><input type="text" data-a="${esc(f.id)}" data-i="0" value="${esc(a[0])}"></div>
        <div style="grid-column:span 3"><label>Descrição da função</label><textarea data-a="${esc(f.id)}" data-i="1" rows="2">${esc(a[1])}</textarea></div>
      </div>
      <div class="egi-grid g3">
        ${[["Antes da emergência", 2], ["Durante a emergência", 3], ["Depois da emergência", 4]].map(([t, i]) => `<div><label>${t} <span class="egi-mut">(uma por linha)</span></label><textarea data-a="${esc(f.id)}" data-i="${i}" rows="7">${esc((a[i] || []).join("\n"))}</textarea></div>`).join("")}
      </div></div>`; }).join(""),

  brigada: () => `<div class="card">
      <div class="egi-grid g2"><div><label for="egiBusca">Buscar nome ou setor</label><input type="text" id="egiBusca" value="${esc(busca)}" autocomplete="off"></div>
      <div class="actions" style="align-items:end"><button class="btn-amber" id="egiAddB">+ Brigadista</button></div></div>
      <p class="hint" id="egiCnt"></p>
      <div class="egi-tabela-wrap"><table class="egi-tabela"><thead><tr><th>Nome</th><th>Setor</th><th>Turno</th><th>Capacitações</th><th></th></tr></thead><tbody id="egiLista"></tbody></table></div>
      <p class="hint" style="margin-top:10px">Elite no cartão: Resgate NR-35, Resgate NR-33, Produtos químicos e Comando de incidentes.</p></div>`,

  cce: () => `<div class="card"><h3>Centro de Controle de Emergências</h3>
      <label>Informações exibidas no cartão <span class="egi-mut">(uma por linha)</span></label>
      <textarea id="egiCce" rows="6">${esc(D.cce.join("\n"))}</textarea></div>`
};

function listaBrig() {
  const n = s => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(), q = n(busca);
  const idx = D.brig.map((b, i) => i).filter(i => !q || n(D.brig[i][0] + " " + D.brig[i][1]).includes(q));
  document.getElementById("egiCnt").textContent = idx.length + " de " + D.brig.length + " brigadistas";
  document.getElementById("egiLista").innerHTML = idx.map(i => { const b = D.brig[i]; return `<tr>
    <td><input type="text" data-b="${i}" data-i="0" value="${esc(b[0])}"></td>
    <td><input type="text" data-b="${i}" data-i="1" value="${esc(b[1])}"></td>
    <td><select data-b="${i}" data-i="2">${TURNOS.concat(TURNOS.includes(b[2]) ? [] : [b[2]]).map(t => `<option ${t === b[2] ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></td>
    <td class="egi-flags">${Object.keys(FLAGS).map(f => `<label title="${FLAGS[f]}"><input type="checkbox" data-b="${i}" data-fl="${f}" ${b[3].includes(f) ? "checked" : ""}>${FLAGS[f]}</label>`).join("")}</td>
    <td><button class="btn-danger btn-sm" data-delb="${i}" aria-label="Remover ${esc(b[0])}">✕</button></td></tr>`; }).join("") || `<tr><td colspan="5" class="egi-mut">Ninguém encontrado.</td></tr>`;
}

function ligar() {
  const c = document.getElementById("egiCorpo");
  c.addEventListener("input", e => {
    const t = e.target, d = t.dataset;
    if (d.f !== undefined && d.p !== undefined) D.egi[+d.f].p[+d.p][d.k] = t.value;
    else if (d.f !== undefined) { D.egi[+d.f][d.k] = t.value; if (d.k === "c") t.closest(".egi-func").style.borderLeftColor = t.value; }
    else if (d.a !== undefined) { const a = D.atr[d.a]; const i = +d.i; a[i] = i >= 2 ? t.value.split("\n").map(s => s.trim()).filter(Boolean) : t.value; }
    else if (d.b !== undefined && d.fl) { const b = D.brig[+d.b]; const set = new Set(b[3]); t.checked ? set.add(d.fl) : set.delete(d.fl); b[3] = Object.keys(FLAGS).filter(f => set.has(f)).join(""); }
    else if (d.b !== undefined) D.brig[+d.b][+d.i] = t.value;
    else if (t.id === "egiCce") D.cce = t.value.split("\n").map(s => s.trim()).filter(Boolean);
    else if (t.id === "egiBusca") { busca = t.value; listaBrig(); return; }
    else return;
    marcar();
  });
  c.addEventListener("click", e => {
    const t = e.target.closest("button"); if (!t) return; const d = t.dataset;
    if (d.addp !== undefined) { D.egi[+d.addp].p.push({ n: "", t: "Suplente", s: "", ram: "", cel: "" }); }
    else if (d.delp) { const [fi, pi] = d.delp.split(":").map(Number); if (!confirm("Remover " + (D.egi[fi].p[pi].n || "esta pessoa") + "?")) return; D.egi[fi].p.splice(pi, 1); }
    else if (d.delf !== undefined) { const f = D.egi[+d.delf]; if (!confirm("Remover a função " + f.f + " e as atribuições dela?")) return; D.egi.splice(+d.delf, 1); delete D.atr[f.id]; }
    else if (d.up !== undefined) { const i = +d.up; if (!i) return; [D.egi[i - 1], D.egi[i]] = [D.egi[i], D.egi[i - 1]]; }
    else if (t.id === "egiAddF") { const id = "f" + Date.now().toString(36); D.egi.push({ id, f: "Nova função", c: "#455a64", r: "", p: [{ n: "", t: "Titular", s: "", ram: "", cel: "" }] }); D.atr[id] = ["", "", [], [], []]; }
    else if (t.id === "egiAddB") { D.brig.unshift(["", "", "1º Turno", ""]); busca = ""; marcar(); render(); setTimeout(() => { const x = document.querySelector('[data-b="0"][data-i="0"]'); x && x.focus(); }, 0); return; }
    else if (d.delb !== undefined) { const i = +d.delb; if (!confirm("Remover " + (D.brig[i][0] || "este brigadista") + " da lista do cartão?")) return; D.brig.splice(i, 1); marcar(); listaBrig(); return; }
    else return;
    marcar(); render();
  });
  // checkbox e select disparam "change" em alguns navegadores sem "input"
  c.addEventListener("change", e => { if (e.target.type === "checkbox" || e.target.tagName === "SELECT") e.target.dispatchEvent(new Event("input", { bubbles: true })); });
  if (sub === "brigada") listaBrig();
}

function validar() {
  const erros = [];
  D.egi.forEach(f => { if (!f.f.trim()) erros.push("Há uma função sem nome."); f.p.forEach(p => { if (!p.n.trim()) erros.push("Há uma pessoa sem nome em " + (f.f || "uma função") + "."); }); });
  D.brig.forEach(b => { if (!String(b[0]).trim()) erros.push("Há um brigadista sem nome na lista."); });
  return [...new Set(erros)];
}

async function salvar() {
  const st = document.getElementById("egiStatus"), btn = document.getElementById("egiSalvar");
  const erros = validar();
  if (erros.length) { st.textContent = erros.join(" "); st.className = "egi-status erro"; return; }
  btn.disabled = true; btn.textContent = "Salvando…"; st.className = "egi-status"; st.textContent = "";
  try {
    D.egi.forEach(f => { if (!D.atr[f.id]) D.atr[f.id] = ["", "", [], [], []]; });
    const blob = await fechar(D, K);
    const agora = new Date().toISOString();
    await setDoc(doc(db, ...DOC_DADOS), { blob, atualizadoEm: agora, atualizadoPor: perfil.email || perfil.uid });
    try { await setDoc(doc(db, ...DOC_CHAVE), { k: K, atualizadoEm: agora }); } catch (e) {}
    registrarAuditoria("egi_pae_editado", { funcoes: D.egi.length, brigadistas: D.brig.length });
    alterado = false; origem = "Última edição salva em " + new Date(agora).toLocaleString("pt-BR");
    render();
    const s2 = document.getElementById("egiStatus"); s2.className = "egi-status ok"; s2.textContent = "Salvo. Os cartões já mostram os dados novos.";
  } catch (e) {
    btn.disabled = false; btn.textContent = "Salvar e atualizar os cartões";
    st.className = "egi-status erro";
    st.textContent = /permission|insufficient/i.test(String(e && (e.code || e.message))) ? "O Firebase recusou a gravação: falta colar a regra de acesso da brigada nas Regras do Firestore." : "Não foi possível salvar agora. Confira a internet e tente de novo.";
  }
}

window.addEventListener("beforeunload", e => { if (alterado) { e.preventDefault(); e.returnValue = ""; } });

// ---------- modo administrador da Gestão de Brigada ----------
// Logado como admin do Portal, os dados de TODAS as abas da Gestão
// passam a ser salvos no Firestore (acesso só do admin), iguais em
// qualquer aparelho. Sem login, a página funciona como antes.
const bar = document.getElementById("admBar"), barTxt = document.getElementById("admTxt"), barBtn = document.getElementById("admBtn");
let admTimer = null, admAtivo = false;
function barra(estado, extra) {
  if (!bar) return;
  if (estado === "admin") {
    bar.classList.add("on");
    barTxt.innerHTML = `<b>Modo administrador</b> · ${esc(perfil.email || perfil.nome || "")} · ${esc(extra || "as alterações são salvas na nuvem e aparecem em qualquer aparelho.")}`;
    barBtn.textContent = "Sair"; barBtn.className = "btn-ghost btn-sm";
  } else {
    bar.classList.remove("on");
    barTxt.textContent = extra || "Modo visualização · para editar e salvar na nuvem, entre como administrador.";
    barBtn.textContent = "Administrar (entrar)"; barBtn.className = "btn-amber btn-sm";
  }
}
async function salvarGestao(st) {
  try {
    await setDoc(doc(db, ...DOC_GESTAO), { dados: JSON.stringify(st), atualizadoEm: new Date().toISOString(), atualizadoPor: perfil.email || perfil.uid });
    barra("admin", "salvo na nuvem às " + new Date().toLocaleTimeString("pt-BR") + ".");
  } catch (e) {
    barra("admin", /permission|insufficient/i.test(String(e && (e.code || e.message))) ? "NÃO salvou na nuvem: falta colar a regra de acesso no Firebase. Ficou salvo só neste aparelho." : "NÃO salvou na nuvem agora (internet?). Ficou salvo neste aparelho.");
  }
}
async function ativarAdmin() {
  if (admAtivo || !window.__brigada) return; admAtivo = true;
  window.__brigadaAdmin = { ativo: true, salvar: st => { barra("admin", "salvando…"); clearTimeout(admTimer); admTimer = setTimeout(() => salvarGestao(st), 1200); } };
  barra("admin", "carregando os dados da nuvem…");
  try {
    const s = await getDoc(doc(db, ...DOC_GESTAO));
    if (s.exists() && s.data().dados) {
      window.__brigada.set(JSON.parse(s.data().dados));
      barra("admin", "dados da nuvem carregados (última edição " + new Date(s.data().atualizadoEm).toLocaleString("pt-BR") + ").");
    } else {
      // primeira vez: o que já está neste aparelho vira a base da nuvem
      const atual = window.__brigada.get();
      if ((atual.setores || []).length || (atual.grupos || []).length) await salvarGestao(atual);
      else barra("admin", "a nuvem ainda está vazia. Importe a planilha na aba Estrutura ou leve os brigadistas do cartão pela aba EGI.");
    }
  } catch (e) {
    barra("admin", /permission|insufficient/i.test(String(e && (e.code || e.message))) ? "falta colar a regra de acesso no Firebase; por enquanto salva só neste aparelho." : "não consegui ler a nuvem agora; salvando neste aparelho.");
  }
}
async function sairTudo() {
  if (alterado && !confirm("Sair sem salvar as alterações da EGI?")) return;
  clearTimeout(admTimer);
  if (window.__brigadaAdmin && admTimer) { try { await salvarGestao(window.__brigada.get()); } catch (e) {} }
  window.__brigadaAdmin = null; admAtivo = false;
  try { await signOut(auth); } catch (e) {}
  D = K = perfil = null; alterado = false;
  barra("visitante", "Você saiu. Modo visualização · para editar e salvar na nuvem, entre como administrador.");
  telaEntrar();
}
async function entrarAdmin() {
  barra("visitante", "Conferindo o acesso…");
  try { perfil = await obterMeuPerfil(); } catch (e) { perfil = null; }
  if (perfil && perfil.role === "admin") { await ativarAdmin(); if (jaAbriu && !D) iniciar(); }
  else barra("visitante", perfil ? "Este login não é de administrador: só visualização." : "Não foi possível confirmar o login.");
}
barBtn && barBtn.addEventListener("click", () => admAtivo ? sairTudo() : entrarAdmin());

// leva os brigadistas do cartão (EGI) para Setores e Brigadistas da Gestão
const MAPA = { A: "altura", C: "confinado", Q: "quimicos", I: "sci" };
function importarParaGestao() {
  const G = window.__brigada; if (!G) return;
  const st = G.get(); st.setores = st.setores || [];
  const n = x => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
  const ja = new Set(); st.setores.forEach(s => s.brigadistas.forEach(b => ja.add(n(b.nome))));
  const novos = D.brig.filter(b => b[0] && !ja.has(n(b[0])));
  if (!novos.length) { alert("Todos os brigadistas do cartão já estão na Gestão."); return; }
  if (!confirm(`Levar ${novos.length} brigadistas do cartão para a aba Setores e Brigadistas?\n\nEles entram agrupados pelo setor do cartão, com turno e capacitações (NR-35, NR-33, químicos e comando de incidentes) marcadas como concluídas, sem data. Quem já está na Gestão com o mesmo nome não é duplicado.`)) return;
  let setoresNovos = 0;
  novos.forEach(b => {
    let s = st.setores.find(x => n(x.nome) === n(b[1] || "Sem setor"));
    if (!s) { s = { id: G.uid(), nome: b[1] || "Sem setor", grupoId: null, brigadistas: [] }; st.setores.push(s); setoresNovos++; }
    const tr = G.novoTreinamentos(), eq = G.novoEquipeResgate();
    if (tr.basica) tr.basica.feito = true;
    [...(b[3] || "")].forEach(f => { const id = MAPA[f]; if (id) { if (tr[id]) tr[id].feito = true; if (id in eq) eq[id] = true; } });
    const obs = [b[3].includes("P") ? "Profissional de Segurança" : "", b[3].includes("B") ? "Bombeiro Civil" : ""].filter(Boolean).join(", ");
    s.brigadistas.push({ id: G.uid(), matricula: "", nome: b[0], funcao: "", turno: b[2] || "", equipe: "", supervisor: "", emailSupervisor: "",
      status: "Ativo", industriaAgro: "", tipo: "organico", exclusiva: false, isLiderSetor: false, chefeOverrideId: null,
      treinamentos: tr, equipeResgate: eq, observacoes: ("Importado do cartão da EGI. " + obs).trim() });
  });
  G.salvar();
  const st2 = document.getElementById("egiStatus");
  if (st2) { st2.className = "egi-status ok"; st2.textContent = `${novos.length} brigadistas levados para a Gestão (${setoresNovos} setores novos). Confira as datas dos treinamentos na aba Controle.`; }
}

// ---------- entrada ----------
let jaAbriu = false;
function aoAbrirAba() {
  if (jaAbriu) return; jaAbriu = true;
  if (perfil && perfil.role === "admin") return iniciar();
  if (!perfil) telaEntrar();
  else telaEntrar("Este login não é de administrador. Só o administrador do Portal edita os cartões.");
}
tabBtn && tabBtn.addEventListener("click", aoAbrirAba);
// já logado neste aparelho? entra direto no modo administrador
const pararAuth = onAuthStateChanged(auth, async u => {
  pararAuth();
  if (!u) return barra("visitante");
  try { perfil = await obterMeuPerfil(); } catch (e) { perfil = null; }
  if (perfil && perfil.role === "admin") { await ativarAdmin(); if (jaAbriu && !D) iniciar(); }
  else { barra("visitante", "Este login não é de administrador: só visualização."); if (jaAbriu && !D) telaEntrar("Este login não é de administrador. Só o administrador do Portal edita os cartões."); }
});
if (location.hash === "#egi" && tabBtn) { tabBtn.click(); }
