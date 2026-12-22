// Tokens por sessão, lidos das conversas do claude (~/.claude/projects/<pasta>/<id>.jsonl e os
// subagentes em <id>/). Cada resposta traz o uso; aqui ele vira somas por hora, guardadas em
// tokens.json, e a leitura seguinte só pega o que foi acrescentado. O claude apaga conversas
// antigas: a soma guardada continua valendo.
const fs = require('node:fs');
const path = require('node:path');
const { lerJson, gravarJson } = require('./arquivo.js');

const HORA = 3600000;
const PEDACO = 1024 * 1024;
const MARCA = Buffer.from('"usage"');
const DIAS_GUARDADOS = 90;

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
// novos: o que foi processado de novo (pedido, contexto gravado e resposta). cache: o contexto
// relido a cada passo, que pesa pouco no plano e esconderia o resto na soma.
const usoDe = (u) => [
  num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.output_tokens),
  num(u.output_tokens),
  num(u.cache_read_input_tokens),
];

function criarTokens({ caminhoCache, caminhoConversas, pastaProjetos, agora = Date.now }) {
  const objeto = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {});
  // conversa -> sessão do Atlas (a primeira que a abriu: nunca conta duas vezes).
  let donos = null;
  let cache = null;
  let rodando = null;

  const lerDonos = () => (donos = donos || objeto(lerJson(caminhoConversas)));

  function anotarConversa(sessaoId, conversa) {
    const d = lerDonos();
    if (Object.hasOwn(d, conversa)) return;
    d[conversa] = sessaoId;
    try { gravarJson(caminhoConversas, d); } catch { /* tenta de novo na próxima conversa */ }
  }

  // Uma resposta ocupa várias linhas com o mesmo id e o uso repetido (ou crescendo): vale a última.
  function somar(a, linha) {
    if (linha.indexOf(MARCA) < 0) return;
    let d;
    try { d = JSON.parse(linha.toString('utf8')); } catch { return; }
    const m = d && d.type === 'assistant' ? d.message : null;
    const t = Date.parse(d && d.timestamp);
    if (!m || !m.usage || typeof m.id !== 'string' || !Number.isFinite(t)) return;
    const uso = usoDe(m.usage);
    const antes = a.ultimas.find((u) => u.id === m.id);
    const h = antes ? antes.h : Math.floor(t / HORA);
    const soma = a.horas[h] || (a.horas[h] = [0, 0, 0]);
    for (let i = 0; i < 3; i++) soma[i] += uso[i] - (antes ? antes.uso[i] : 0);
    if (antes) antes.uso = uso;
    else a.ultimas = [...a.ultimas, { id: m.id, h, uso }].slice(-20);
  }

  // Aos pedaços e assíncrono: a tela e os terminais seguem respondendo na primeira leitura.
  async function lerArquivo(caminho) {
    const st = await fs.promises.stat(caminho);
    let a = cache[caminho];
    if (a && st.size === a.lido) return false;
    if (!a || st.size < a.lido) a = { lido: 0, horas: {}, ultimas: [] };
    const fd = await fs.promises.open(caminho, 'r');
    try {
      let partes = [];
      let pos = a.lido;
      const buf = Buffer.alloc(Math.min(PEDACO, Math.max(1, st.size - pos)));
      while (pos < st.size) {
        const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, st.size - pos), pos);
        if (!bytesRead) break;
        pos += bytesRead;
        const b = Buffer.from(buf.subarray(0, bytesRead));
        let ini = 0;
        for (let fim = b.indexOf(10); fim >= 0; fim = b.indexOf(10, ini)) {
          partes.push(b.subarray(ini, fim));
          const linha = partes.length === 1 ? partes[0] : Buffer.concat(partes);
          partes = [];
          somar(a, linha);
          a.lido += linha.length + 1;
          ini = fim + 1;
        }
        if (ini < b.length) partes.push(b.subarray(ini)); // linha sem fim: fica para depois
      }
    } finally {
      await fd.close();
    }
    cache[caminho] = a;
    return true;
  }

  async function arquivosDe(conversas) {
    const achados = [];
    let pastas = [];
    try { pastas = await fs.promises.readdir(pastaProjetos); } catch { return achados; }
    for (const p of pastas) {
      const base = path.join(pastaProjetos, p);
      let nomes;
      try { nomes = await fs.promises.readdir(base, { withFileTypes: true }); } catch { continue; }
      for (const n of nomes) {
        if (n.isFile() && n.name.endsWith('.jsonl') && conversas.has(n.name.slice(0, -6))) achados.push(path.join(base, n.name));
        else if (n.isDirectory() && conversas.has(n.name)) {
          let dentro = [];
          try { dentro = await fs.promises.readdir(path.join(base, n.name), { recursive: true }); } catch { /* sumiu */ }
          for (const f of dentro) if (f.endsWith('.jsonl')) achados.push(path.join(base, n.name, f));
        }
      }
    }
    return achados;
  }

  async function lerTudo() {
    if (!cache) cache = objeto(lerJson(caminhoCache));
    let mudou = false;
    for (const f of await arquivosDe(new Set(Object.keys(lerDonos())))) {
      try { mudou = (await lerArquivo(f)) || mudou; } catch { /* arquivo sumiu ou sem permissão */ }
    }
    const limite = Math.floor((agora() - DIAS_GUARDADOS * 24 * HORA) / HORA);
    for (const a of Object.values(cache)) {
      for (const h of Object.keys(a.horas)) if (Number(h) < limite) { delete a.horas[h]; mudou = true; }
    }
    if (mudou) try { gravarJson(caminhoCache, cache); } catch { /* segue em memória */ }
  }

  // Duas páginas abertas em seguida dividem a mesma leitura.
  function atualizar() {
    if (!rodando) rodando = lerTudo().finally(() => { rodando = null; });
    return rodando;
  }

  // Map sessaoId -> { novos, saida, cache } no período. Sessão sem conversa lida fica de fora.
  function porSessao(desde, ate) {
    const soma = new Map();
    const d = lerDonos();
    for (const [caminho, a] of Object.entries(cache || {})) {
      const conversa = path.relative(pastaProjetos, caminho).split(path.sep)[1].replace(/\.jsonl$/, '');
      if (!Object.hasOwn(d, conversa)) continue;
      const s = soma.get(d[conversa]) || { novos: 0, saida: 0, cache: 0 };
      soma.set(d[conversa], s);
      for (const [h, [novos, saida, relido]] of Object.entries(a.horas)) {
        if ((Number(h) + 1) * HORA <= desde || Number(h) * HORA > ate) continue;
        s.novos += novos; s.saida += saida; s.cache += relido;
      }
    }
    return soma;
  }

  return { anotarConversa, atualizar, porSessao };
}

module.exports = { criarTokens };
