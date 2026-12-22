// Canal do /maestro: uma sessão do Atlas pede abas novas por um arquivo em
// ~/.claude/atlas/pedidos/<id>.json e lê a resposta em <id>.resposta. Só arquivo local, sem
// porta aberta. Quem escreve é maestro/abas.py.
const fs = require('node:fs');
const path = require('node:path');
const { gravarJson } = require('./arquivo.js');

const ARQUIVO = /^([a-z0-9]{8,32})\.json$/;
// Pedido velho (feito com o Atlas fechado) não abre aba sozinho na próxima abertura.
const VALIDADE = 30000;
const MAX_BYTES = 200000;
const MAX_TEXTO = 50000;
const MAX_NOME = 80;

const ehId = (v) => typeof v === 'string' && /^[a-z0-9]{1,64}$/.test(v);

// Controles (Esc, ⌃C...) viram teclas no terminal: ficam só \n e \t.
const limparTexto = (v) => String(v).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();

function textoValido(v) {
  const t = typeof v === 'string' ? limparTexto(v) : '';
  if (!t) throw new Error('tarefa vazia');
  if (t.length > MAX_TEXTO) throw new Error('tarefa longa demais');
  return t;
}

async function atender(gerente, p) {
  if (p === null || typeof p !== 'object' || !ehId(p.mae)) throw new Error('pedido inválido');
  if (p.acao === 'abrir') {
    const nome = typeof p.nome === 'string' ? limparTexto(p.nome).replace(/\s+/g, ' ').slice(0, MAX_NOME) : '';
    if (!nome) throw new Error('aba sem nome');
    return { id: gerente.novaFilha(p.mae, { nome, pedido: textoValido(p.texto) }) };
  }
  if (!ehId(p.id)) throw new Error('pedido inválido');
  if (p.acao === 'mandar') {
    await gerente.mandarFilha(p.mae, p.id, textoValido(p.texto));
    return { id: p.id };
  }
  if (p.acao === 'fechar') {
    gerente.fecharFilha(p.mae, p.id);
    return { id: p.id };
  }
  throw new Error('ação desconhecida');
}

function criarCanal({ pasta, gerente, agora = Date.now, registrar = () => {} }) {
  // Um de cada vez, na ordem em que chegaram: o teto de abas vale mesmo com pedidos juntos.
  let fila = Promise.resolve();

  async function um(nome) {
    const id = ARQUIVO.exec(nome)[1];
    const caminho = path.join(pasta, nome);
    let pedido;
    try {
      const st = fs.lstatSync(caminho);
      const velho = agora() - st.mtimeMs > VALIDADE;
      const serve = st.isFile() && st.size <= MAX_BYTES && !velho;
      const bruto = serve ? fs.readFileSync(caminho, 'utf8') : null;
      fs.rmSync(caminho, { force: true }); // antes de atender: nunca roda duas vezes
      if (velho) return;
      pedido = bruto === null ? null : JSON.parse(bruto);
    } catch (err) {
      if (err.code === 'ENOENT') return; // já atendido
      pedido = null;
    }
    let resposta;
    try {
      resposta = { ok: true, ...(await atender(gerente, pedido)) };
    } catch (err) {
      resposta = { ok: false, erro: String(err && err.message ? err.message : err) };
    }
    registrar(`maestro: ${pedido && pedido.acao} · ${resposta.ok ? resposta.id : resposta.erro}`);
    try { gravarJson(path.join(pasta, id + '.resposta'), resposta); } catch { /* quem pediu desiste no prazo */ }
  }

  function conferir() {
    let nomes = [];
    try { nomes = fs.readdirSync(pasta).filter((n) => ARQUIVO.test(n)).sort(); } catch { return fila; }
    for (const n of nomes) fila = fila.then(() => um(n)).catch(() => {});
    return fila;
  }

  function observar() {
    fs.mkdirSync(pasta, { recursive: true, mode: 0o700 });
    const w = fs.watch(pasta, (_t, nome) => { if (ARQUIVO.test(String(nome || ''))) conferir(); });
    w.on('error', (err) => console.error('maestro:', err.message));
    return w;
  }

  return { conferir, observar };
}

module.exports = { criarCanal, atender, limparTexto, VALIDADE };
