"use strict";
const $ = (id) => document.getElementById(id);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const reais = (c) => (c / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const hoje = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); };
const lerCodigo = (t) => (t.match(/c=([\w-]{16,})/) || t.trim().match(/^([\w-]{16,})$/) || [])[1];

// ---------- armazenamento no celular ----------
let banco;
const abrirBanco = () => new Promise((ok, ruim) => {
  const r = indexedDB.open("viagem", 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore("gastos", { keyPath: "id" });
    r.result.createObjectStore("fotos", { keyPath: "gasto_id" });
    r.result.createObjectStore("pessoas", { keyPath: "id" });
  };
  r.onsuccess = () => ok(r.result); r.onerror = () => ruim(r.error);
});
// Só termina quando a gravação foi concluída; falha vira erro visível.
function tx(lojas, modo, fn) {
  return new Promise((ok, ruim) => {
    const t = banco.transaction(lojas, modo); let r;
    t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => ruim(t.error);
    r = fn(t);
  });
}
const todos = (loja) => tx(loja, "readonly", (t) => t.objectStore(loja).getAll());
const pegar = (loja, id) => tx(loja, "readonly", (t) => t.objectStore(loja).get(id));
// Altera um registro lendo e gravando na mesma transação.
const mudar = (loja, id, fn) => tx(loja, "readwrite", (t) => {
  const s = t.objectStore(loja), r = s.get(id);
  r.onsuccess = () => { const n = fn(r.result); if (n) s.put(n); };
});

// ---------- nuvem ----------
let codigo = lerCodigo(location.hash) || localStorage.codigo || "";
async function api(caminho, opcoes = {}) {
  const c = new AbortController(), relogio = setTimeout(() => c.abort(), 30000);
  try {
    const r = await fetch(CONFIG.url + "/rest/v1/" + caminho, {
      ...opcoes, signal: c.signal, cache: "no-store",
      headers: { apikey: CONFIG.chave, "x-viagem": codigo, "Content-Type": "application/json", ...opcoes.headers },
    });
    if (!r.ok) throw Object.assign(new Error("nuvem " + r.status), { status: r.status });
    return await r.json();
  } finally { clearTimeout(relogio); }
}
async function enviar(tabela, chave, linha) {
  const r = await api(`${tabela}?on_conflict=${chave}&select=${chave}`, {
    method: "POST", body: JSON.stringify(linha),
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
  });
  if (r.length !== 1 || r[0][chave] !== linha[chave]) throw new Error("nuvem não confirmou");
}
const limpo = ({ id, item, centavos, pago_por, dia, criado_em, apagado, tem_foto, para = null }) => ({ id, item, centavos, pago_por, dia, criado_em, apagado, tem_foto, para });

let rodando = null, denovo = false, situacao = "ok", ultima = null;
function sincronizar() {
  if (rodando) { denovo = true; return rodando; }
  rodando = (async () => {
    do { denovo = false; await umaVez(); } while (denovo);
  })().finally(() => { rodando = null; });
  return rodando;
}
async function umaVez() {
  try {
    if ((await api("rpc/tem_acesso", { method: "POST", body: "{}" })) !== true) { situacao = "codigo"; await desenhar(); return; }
    localStorage.codigo = codigo;
    let falhou = null;
    const tentar = async (loja, chave, tabela, corpo) => {
      for (const l of await todos(loja)) if (l.pendente) {
        try {
          await enviar(tabela, chave, corpo(l));
          // Se foi editado durante o envio, "pendente" mudou e continua na fila.
          await mudar(loja, l[chave], (a) => a && a.pendente === l.pendente ? { ...a, pendente: 0 } : null);
        } catch (e) { falhou = e; if (!e.status) throw e; } // sem rede: para; recusa: tenta os outros
      }
    };
    await tentar("pessoas", "id", "pessoas", ({ id, nome, casal }) => ({ id, nome, casal }));
    await tentar("gastos", "id", "gastos", limpo);
    await tentar("fotos", "gasto_id", "fotos", ({ gasto_id, jpeg }) => ({ gasto_id, jpeg }));

    for (const p of await api("pessoas?select=*&order=id")) await mudar("pessoas", p.id, (a) => a && a.pendente ? null : { ...p, pendente: 0 });
    const vistos = new Set();
    for (let i = 0; ; i += 500) {
      const pagina = await api(`gastos?select=*&order=id&limit=500&offset=${i}`);
      for (const g of pagina) { vistos.add(g.id); await mudar("gastos", g.id, (a) => a && a.pendente ? null : { ...g, pendente: 0 }); }
      if (pagina.length < 500) break;
    }
    // A nuvem nunca apaga linhas. Se algo sumiu de lá, este celular devolve.
    for (const g of await todos("gastos")) if (!g.pendente && !vistos.has(g.id)) {
      const n = Date.now(); denovo = true;
      await mudar("gastos", g.id, (a) => ({ ...a, pendente: n }));
      await mudar("fotos", g.id, (a) => a && { ...a, pendente: n });
    }
    if (falhou) throw falhou;
    situacao = "ok"; ultima = new Date();
  } catch (e) { situacao = e.status ? "recusa" : "rede"; console.warn(e); }
  await desenhar();
}

// ---------- tela ----------
let pessoas = [], gastos = [], acertos = [];
const nome = (id) => (pessoas.find((p) => p.id === id) || {}).nome || "?";
const somar = (l) => l.reduce((s, g) => s + g.centavos, 0);
const casalDe = (id) => pessoas.find((p) => p.id === id).casal;
const nomesCasal = (id) => pessoas.filter((p) => p.casal === casalDe(id)).map((p) => p.nome).join(" e ");

// ---------- divisão ----------
// Tudo em centavos inteiros. A sobra da divisão vai alternando entre os casais, para a soma bater sempre.
function contas() {
  if (pessoas.length < 4) return null;
  const total = somar(gastos), base = Math.floor(total / 4), sobra = total % 4;
  return pessoas.map((p) => {
    const pagou = somar(gastos.filter((g) => g.pago_por === p.id)), parte = base + ([1, 3, 2, 4].indexOf(p.id) < sobra ? 1 : 0);
    const mandou = somar(acertos.filter((g) => g.pago_por === p.id)), recebeu = somar(acertos.filter((g) => g.para === p.id));
    return { id: p.id, casal: p.casal, pagou, parte, mandou, recebeu, saldo: pagou - parte + mandou - recebeu };
  });
}
// Menor número de transferências: primeiro quem se resolve com um Pix exato, depois os maiores valores.
function porPessoa(c) {
  const s = c.map(({ id, saldo }) => ({ id, saldo })), r = [];
  const passar = (d, q) => { const v = Math.min(-d.saldo, q.saldo); r.push({ de: d.id, para: q.id, centavos: v }); d.saldo += v; q.saldo -= v; };
  for (const d of s) if (d.saldo < 0) { const q = s.find((x) => x.saldo === -d.saldo); if (q) passar(d, q); }
  for (;;) { s.sort((a, b) => a.saldo - b.saldo); if (!(s[0].saldo < 0)) return r; passar(s[0], s[s.length - 1]); }
}
// Um Pix só: do casal que deve para o outro, entre quem mais deve e quem mais tem a receber.
function porCasal(c) {
  const v = c.filter((x) => x.casal === 1).reduce((s, x) => s + x.saldo, 0); if (!v) return [];
  const o = [...c].sort((a, b) => a.saldo - b.saldo), deve = v < 0 ? 1 : 2;
  return [{ de: o.find((x) => x.casal === deve).id, para: o.reverse().find((x) => x.casal !== deve).id, centavos: Math.abs(v) }];
}
let confirmando = "", assinatura = {};
// Só refaz a tela quando algo mudou, para não atrapalhar quem está tocando nela.
const mudou = (id, ...x) => { const n = JSON.stringify(x), m = assinatura[id] !== n; assinatura[id] = n; return m; };
const doisToques = (chave, texto, fn) => {
  const b = el("button", "botao", confirmando === chave ? "Toque para confirmar" : texto);
  b.onclick = async () => {
    if (confirmando !== chave) { confirmando = chave; return desenhar(); }
    confirmando = ""; b.disabled = true;
    try { await fn(); } catch (e) { console.error(e); b.disabled = false; b.textContent = "NÃO foi salvo. Tente de novo."; }
  };
  return b;
};
async function gravarAcerto(g) {
  await tx("gastos", "readwrite", (t) => { t.objectStore("gastos").put({ ...limpo(g), pendente: versao() }); });
  await desenhar(); sincronizar();
}
function desenharDivisao(c, pendentes) {
  const modo = localStorage.modo || "casal";
  if (!mudou("divisao", pessoas, gastos, acertos, modo, confirmando, [...pendentes])) return;
  if (!c || !gastos.length) return $("divisao").replaceChildren(el("p", "vazio", "Lance o primeiro gasto para ver quem deve para quem."));
  const partes = [el("h2", "", "Quem manda para quem")], m = el("div", "modo");
  for (const [k, t] of [["casal", "Por casal"], ["pessoa", "Por pessoa"]]) { const b = el("button", "", t); b.setAttribute("aria-pressed", k === modo); b.onclick = () => { localStorage.modo = k; confirmando = ""; desenhar(); }; m.append(b); }
  const ts = modo === "casal" ? porCasal(c) : porPessoa(c);
  partes.push(m, el("p", "nota", modo === "casal" ? "O jeito mais fácil: no máximo um Pix, e cada casal se entende entre si." : "Cada um paga exatamente a sua parte, com o menor número de Pix."));
  if (!ts.length) partes.push(el("div", "pix", modo === "casal" ? "Os casais estão quites." : "Todo mundo está quite."));
  for (const t of ts) {
    const d = el("div", "pix", `${nome(t.de)} manda para ${nome(t.para)}`);
    d.append(el("b", "", reais(t.centavos)), doisToques(`${t.de}-${t.para}-${t.centavos}`, "Já mandou", () => gravarAcerto({ id: crypto.randomUUID(), item: "Acerto", centavos: t.centavos, pago_por: t.de, para: t.para, dia: hoje(), criado_em: new Date().toISOString(), apagado: false, tem_foto: false })));
    partes.push(d);
  }
  partes.push(el("h2", "", "A conta de cada um"));
  for (const x of c) {
    const d = el("div", "pessoa"), e = el("span", "", nome(x.id));
    e.append(el("small", "", `Pagou ${reais(x.pagou)}`), el("small", "", `Sua parte é ${reais(x.parte)}`));
    if (x.mandou) e.append(el("small", "", `Já mandou ${reais(x.mandou)}`)); if (x.recebeu) e.append(el("small", "", `Já recebeu ${reais(x.recebeu)}`));
    d.append(e, el("span", "", !x.saldo ? "Quite" : `${x.saldo > 0 ? "Recebe" : "Deve"} ${reais(Math.abs(x.saldo))}`)); partes.push(d);
  }
  if (acertos.length) partes.push(el("h2", "", "Acertos já feitos"));
  for (const g of acertos) {
    const d = el("div", "pix", `${nome(g.pago_por)} mandou ${reais(g.centavos)} para ${nome(g.para)}`);
    if (pendentes.has(g.id)) d.append(el("p", "nota", "Ainda não foi para a nuvem"));
    d.append(doisToques("x" + g.id, "Desfazer", () => gravarAcerto({ ...g, apagado: true }))); partes.push(d);
  }
  $("divisao").replaceChildren(...partes);
}

// ---------- gráfico ----------
let diaEscolhido = "";
const porExtenso = (d) => new Date(d + "T12:00").toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });
function desenharGrafico() {
  if (!mudou("grafico", pessoas, gastos, diaEscolhido)) return;
  if (!gastos.length) return $("grafico").replaceChildren(el("p", "vazio", "O gráfico aparece depois do primeiro gasto."));
  const dias = [], ate = gastos[0].dia, soma = {}; for (const g of gastos) soma[g.dia] = (soma[g.dia] || 0) + g.centavos;
  const d = new Date(gastos[gastos.length - 1].dia + "T12:00Z");
  // Mostra também os dias sem gasto; se uma data errada esticar demais, fica só com os dias que têm gasto.
  for (; dias.length <= 60; d.setUTCDate(d.getUTCDate() + 1)) { const k = d.toISOString().slice(0, 10); if (k > ate) break; dias.push(k); }
  if (dias.length > 60) dias.splice(0, 99, ...Object.keys(soma).sort());
  const sel = dias.includes(diaEscolhido) ? diaEscolhido : ate, max = Math.max(...Object.values(soma));
  const caixa = el("div", "dias");
  for (const k of dias) {
    const v = soma[k] || 0, b = el("button"), i = el("i"); i.style.height = v ? Math.max(3, v / max * 160) + "px" : "0";
    b.setAttribute("aria-pressed", k === sel); b.setAttribute("aria-label", `${porExtenso(k)}: ${reais(v)}`); b.append(i, el("span", "", k.slice(8) + "/" + k.slice(5, 7)));
    b.onclick = () => { diaEscolhido = k; desenhar(); }; caixa.append(b);
  }
  const rola = $("grafico").querySelector(".dias"), x = rola ? rola.scrollLeft : 1e6;
  const partes = [el("h2", "", "Gastos por dia"), el("p", "leitura", `${porExtenso(sel)}: ${reais(soma[sel] || 0)}`), caixa, el("h2", "", "Quem pagou até agora")];
  const pago = pessoas.map((p) => somar(gastos.filter((g) => g.pago_por === p.id))), mp = Math.max(...pago, 1);
  pessoas.forEach((p, n) => { const f = el("div", "faixa"), l = el("div"), i = el("i"); l.append(el("span", "", p.nome), el("span", "preco", reais(pago[n]))); i.style.width = pago[n] / mp * 100 + "%"; f.append(l, i); partes.push(f); });
  const det = el("details"), tab = el("table"), lin = (tag, ...v) => { const r = el("tr"); r.append(...v.map((t) => el(tag, "", t))); tab.append(r); };
  const velho = $("grafico").querySelector("details"); det.open = !!velho && velho.open;
  lin("th", "Dia", "No dia", "Acumulado"); let ac = 0; for (const k of dias) if (soma[k]) lin("td", k.slice(8) + "/" + k.slice(5, 7), reais(soma[k]), reais(ac += soma[k]));
  det.append(el("summary", "", "Ver em tabela"), tab); partes.push(det);
  $("grafico").replaceChildren(...partes); caixa.scrollLeft = x;
}
function irPara(aba) {
  $("principal").dataset.aba = aba; confirmando = "";
  $("titulo").textContent = { gastos: "Ilha do Mel", acerto: "Acerto", grafico: "Gráfico" }[aba];
  document.querySelectorAll("[data-ir]").forEach((b) => b.dataset.ir === aba ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
  scrollTo(0, 0); desenhar().then(() => { const d = $("grafico").querySelector(".dias"); if (d && aba === "grafico") d.scrollLeft = 1e6; });
}
async function desenhar() {
  pessoas = (await todos("pessoas")).sort((a, b) => a.id - b.id);
  const tudo = await todos("gastos"), fotos = await todos("fotos");
  const pendFoto = new Set(fotos.filter((f) => f.pendente).map((f) => f.gasto_id));
  const vivos = tudo.filter((g) => !g.apagado).sort((a, b) => b.dia.localeCompare(a.dia) || Date.parse(b.criado_em) - Date.parse(a.criado_em));
  gastos = vivos.filter((g) => !g.para); acertos = vivos.filter((g) => g.para);
  const pendentes = new Set([...tudo.filter((g) => g.pendente).map((g) => g.id), ...pendFoto]);

  $("total").textContent = reais(somar(gastos));
  const c = contas(), [t] = c && porCasal(c) || [];
  $("acerto").hidden = !c || !gastos.length;
  $("acerto").textContent = !t ? "Os casais estão quites." : `${nomesCasal(t.de)} devem ${reais(t.centavos)} para ${nomesCasal(t.para)}`;
  desenharDivisao(c, pendentes); desenharGrafico();

  const n = pendentes.size, e = $("estado");
  e.className = n || situacao !== "ok" ? "pendente" : "";
  const fila = n ? `${n} ${n > 1 ? "lançamentos ainda estão" : "lançamento ainda está"} só neste celular. ` : "";
  e.textContent = situacao === "codigo" ? fila + "O código da viagem não foi aceito." :
    situacao === "recusa" ? fila + "A nuvem recusou o envio. Avise o Lucas e não apague o app." :
    situacao === "rede" ? fila + (n ? "Abra o app com internet para enviar." : "Sem internet. Você pode lançar normalmente.") :
    n ? fila + "Enviando." : ultima ? `Tudo salvo na nuvem às ${ultima.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}` : "Conectando.";

  const partes = []; let dia, ult;
  for (const g of gastos) {
    if (g.dia !== dia) { if (ult) ult.classList.add("fim"); dia = g.dia; partes.push(el("h2", "", dia === hoje() ? "Hoje" : new Date(dia + "T12:00").toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" }))); }
    const b = el("button", "gasto"), m = el("span", "meio", g.item);
    m.append(el("small", "", nome(g.pago_por) + (g.tem_foto ? ", com foto" : "")));
    if (pendentes.has(g.id)) m.append(el("small", "pend", "Ainda não foi para a nuvem"));
    b.append(m, el("span", "preco", reais(g.centavos))); b.onclick = () => abrirGasto(g); partes.push(b); ult = b;
  }
  if (ult) ult.classList.add("fim"); else partes.push(el("p", "vazio", "Nenhum gasto ainda. O primeiro que alguém lançar aparece aqui para todos."));
  $("lista").replaceChildren(...partes);
  passos();
}
function mostrar(d) { if (!d.open) d.showModal(); }
function passos() {
  if (situacao === "codigo" || !codigo) return mostrar($("dCodigo"));
  $("dCodigo").close(); $("principal").hidden = false;
  if (!pessoas.length) { if (situacao === "ok" && ultima) abrirPessoas(); return; }
  if (!nomesManuais) $("dPessoas").close();
  if (!localStorage.eu) escolherEu();
}
let nomesManuais = false;
function abrirPessoas() {
  if ($("dPessoas").open) return;
  for (const p of pessoas) $("p" + p.id).value = p.nome;
  mostrar($("dPessoas"));
}
function opcoes(caixa, atual, aoEscolher) {
  caixa.replaceChildren(...pessoas.map((p) => { const b = el("button", "", p.nome); b.type = "button"; b.setAttribute("aria-pressed", p.id === atual); b.onclick = () => aoEscolher(p.id); return b; }));
}
function escolherEu() { opcoes($("eus"), +localStorage.eu, (id) => { localStorage.eu = id; $("dEu").close(); }); mostrar($("dEu")); }

// A tag preenche o campo. Se já houver texto digitado, ela entra na frente: "Mercado: gelo".
const TAGS = ["Mercado", "Bebida", "Comida", "Transporte", "Passeio", "Hospedagem", "Farmácia", "Lembrança"];
const separar = (t) => { const tag = TAGS.find((x) => t === x || t.startsWith(x + ":")); return [tag, (tag ? t.slice(tag.length + 1) : t).trim()]; };
function desenharTags() {
  const [atual] = separar($("item").value.trim());
  for (const b of $("tags").children) b.setAttribute("aria-pressed", b.textContent === atual);
}
$("tags").append(...TAGS.map((t) => { const b = el("button", "", t); b.type = "button"; b.onclick = () => {
  const [atual, resto] = separar($("item").value.trim());
  $("item").value = (t === atual ? resto : resto ? `${t}: ${resto}` : t).slice(0, 200); $("eGasto").textContent = ""; desenharTags();
}; return b; }));
$("item").oninput = desenharTags;

let editando = null, quem = 0, centavos = 0, novaFoto = null, lendoFoto = 0;
const marcarQuem = (id) => { quem = id; opcoes($("quem"), id, marcarQuem); };
const previa = (jpeg) => { $("previa").hidden = !jpeg; if (jpeg) $("previa").src = "data:image/jpeg;base64," + jpeg; else $("previa").removeAttribute("src"); };
async function abrirGasto(g) {
  editando = g || null; novaFoto = null; lendoFoto++; centavos = g ? g.centavos : 0;
  $("fGasto").reset(); previa(null); $("eGasto").textContent = ""; $("salvar").disabled = false;
  $("tGasto").textContent = g ? "Editar gasto" : "Novo gasto"; $("apagar").style.visibility = g ? "" : "hidden";
  $("apagar").textContent = "Apagar";
  $("valor").value = g ? reais(g.centavos) : ""; $("item").value = g ? g.item : ""; desenharTags(); $("dia").value = g ? g.dia : hoje();
  $("tFoto").textContent = g && g.tem_foto ? "Trocar foto" : "Adicionar foto";
  marcarQuem(g ? g.pago_por : +localStorage.eu); mostrar($("dGasto")); if (!g) $("valor").focus();
  if (g && g.tem_foto) {
    let f = await pegar("fotos", g.id);
    if (!f || !f.pendente) try {
      const [r] = await api(`fotos?select=*&gasto_id=eq.${g.id}`);
      if (r) { await mudar("fotos", g.id, (a) => a && a.pendente ? null : { ...r, pendente: 0 }); f = r; }
    } catch { /* sem internet: usa a cópia do celular, se houver */ }
    if (editando !== g || novaFoto) return;
    if (f) previa(f.jpeg); else $("eGasto").textContent = "A foto ainda não chegou neste celular.";
  }
}
$("valor").oninput = () => { centavos = Math.min(+$("valor").value.replace(/\D/g, "") || 0, 99999999); $("valor").value = centavos ? reais(centavos) : ""; };
$("foto").onchange = async () => {
  const arq = $("foto").files[0]; if (!arq) return;
  const vez = ++lendoFoto; $("salvar").disabled = true; $("tFoto").textContent = "Preparando foto"; $("eGasto").textContent = "";
  const url = URL.createObjectURL(arq);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const k = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight)), c = el("canvas");
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const jpeg = c.toDataURL("image/jpeg", 0.72).split(",")[1];
    if (vez !== lendoFoto) return;
    if (!jpeg) throw 0;
    novaFoto = jpeg; previa(jpeg); $("tFoto").textContent = "Trocar foto";
  } catch { if (vez === lendoFoto) { $("eGasto").textContent = "Não consegui abrir essa foto. Tente outra."; $("tFoto").textContent = "Adicionar foto"; } }
  finally { URL.revokeObjectURL(url); if (vez === lendoFoto) { $("salvar").disabled = false; $("foto").value = ""; } }
};
let relogioV = 0;
const versao = () => (relogioV = Math.max(Date.now(), relogioV + 1));
async function gravar(g) {
  const v = versao();
  await tx(["gastos", "fotos"], "readwrite", (t) => {
    t.objectStore("gastos").put({ ...limpo(g), pendente: v });
    if (novaFoto) t.objectStore("fotos").put({ gasto_id: g.id, jpeg: novaFoto, pendente: v });
  });
  await desenhar(); $("dGasto").close(); editando = null; sincronizar();
}
$("fGasto").onsubmit = async (ev) => {
  ev.preventDefault(); if ($("salvar").disabled) return;
  const item = $("item").value.trim(), erro = !centavos ? "Coloque o valor." : !item ? "Escreva o que foi ou escolha uma opção." : !quem ? "Escolha quem pagou." : !$("dia").value ? "Escolha o dia." : "";
  $("eGasto").textContent = erro; if (erro) return;
  $("salvar").disabled = true;
  try {
    const base = editando || { id: crypto.randomUUID(), criado_em: new Date().toISOString(), apagado: false, tem_foto: false };
    await gravar({ ...base, item, centavos, pago_por: quem, dia: $("dia").value, tem_foto: base.tem_foto || !!novaFoto });
  } catch (e) { console.error(e); $("eGasto").textContent = "NÃO foi salvo. O celular pode estar sem espaço. Tente de novo."; $("salvar").disabled = false; }
};
$("apagar").onclick = async () => {
  if ($("apagar").textContent === "Apagar") { $("apagar").textContent = "Toque para confirmar"; return; }
  try { novaFoto = null; await gravar({ ...editando, apagado: true }); } catch { $("eGasto").textContent = "Não consegui apagar. Tente de novo."; }
};
$("fPessoas").onsubmit = async (ev) => {
  ev.preventDefault();
  const ns = [1, 2, 3, 4].map((i) => $("p" + i).value.trim());
  if (ns.some((n) => !n)) { $("ePessoas").textContent = "Preencha os quatro nomes."; return; }
  const v = versao();
  await tx("pessoas", "readwrite", (t) => { ns.forEach((n, i) => t.objectStore("pessoas").put({ id: i + 1, nome: n, casal: i < 2 ? 1 : 2, pendente: v })); });
  $("ePessoas").textContent = ""; nomesManuais = false; $("dPessoas").close(); await desenhar(); sincronizar();
};
$("fCodigo").onsubmit = (ev) => {
  ev.preventDefault(); const c = lerCodigo($("codigo").value);
  if (!c) { $("eCodigo").textContent = "Esse link não parece completo."; return; }
  codigo = c; history.replaceState(null, "", "#c=" + c); $("eCodigo").textContent = "Conferindo.";
  sincronizar().then(() => { $("eCodigo").textContent = situacao === "codigo" ? "Código não aceito." : ""; });
};
$("novo").onclick = () => pessoas.length ? abrirGasto() : sincronizar();
document.querySelectorAll("[data-ir]").forEach((b) => b.onclick = () => irPara(b.dataset.ir));
$("acerto").onclick = () => irPara("acerto");
$("abrirAjustes").onclick = () => mostrar($("dAjustes"));
$("trocarEu").onclick = () => { $("dAjustes").close(); if (pessoas.length) escolherEu(); };
$("trocarNomes").onclick = () => { $("dAjustes").close(); nomesManuais = true; abrirPessoas(); };
document.querySelectorAll("[data-fechar]").forEach((b) => b.onclick = () => b.closest("dialog").close());
for (const id of ["dCodigo", "dPessoas", "dEu"]) $(id).oncancel = (e) => e.preventDefault();
$("copia").onclick = async () => {
  // Apóstrofo impede que um texto seja lido como fórmula na planilha.
  const cel = (t) => `"${String(t).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  const csv = "\ufeffDia;Item;Valor;Quem pagou\r\n" + gastos.map((g) => [g.dia, cel(g.item), (g.centavos / 100).toFixed(2).replace(".", ","), cel(nome(g.pago_por))].join(";")).join("\r\n");
  const f = new File([csv], `gastos-viagem-${hoje()}.csv`, { type: "text/csv" });
  if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch { } return; }
  const a = el("a"); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 6e4);
};

(async () => {
  try { banco = await abrirBanco(); } catch { document.body.textContent = "Este navegador não deixa guardar dados. Abra no Safari, fora da navegação privada."; return; }
  if (codigo) { localStorage.codigo = codigo; if (!lerCodigo(location.hash)) history.replaceState(null, "", "#c=" + codigo); }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  // Versão nova publicada: recarrega sozinho, menos se alguém estiver no meio de um lançamento.
  if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener("controllerchange", () => { if (!document.querySelector("dialog[open]")) location.reload(); });
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(console.warn);
  irPara("gastos"); await desenhar(); if (codigo) sincronizar();
  const volta = () => { if (codigo && document.visibilityState === "visible") sincronizar(); };
  addEventListener("online", volta); document.addEventListener("visibilitychange", volta); setInterval(volta, 20000);
})();
