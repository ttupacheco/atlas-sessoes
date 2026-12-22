const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { criarGerente } = require('../src/gerente.js');
const { criarCanal, limparTexto } = require('../src/maestro.js');
const { carregarLista } = require('../src/sessoes.js');

const SID = '0a1b2c3d-0000-4000-8000-00000000000a';

function montar() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-maestro-'));
  const ptys = {};
  const arquivoLista = path.join(d, 'sessoes.json');
  const g = criarGerente({
    abrirPty: (s, cfg, aoDados, aoSair) => (ptys[s.id] = { argv: cfg.argv, escrito: [], aoSair, escrever(t) { this.escrito.push(t); }, redimensionar() {}, matar() {} }),
    pastaEventos: d, arquivoLista, casa: '/Users/m', pastaProjetos: path.join(d, 'projects'),
    adiar: (fn) => setTimeout(fn, 5),
  });
  g.restaurar();
  const mae = g.nova('/Users/m');
  g.selecionar(mae);
  const evento = (id, ev) => {
    fs.appendFileSync(path.join(d, id + '.jsonl'), JSON.stringify({ t: Date.now(), session_id: SID, ...ev }) + '\n');
    g.aoMudarEventos(id);
  };
  const cartao = (id) => g.listar().find((c) => c.id === id);
  const canal = criarCanal({ pasta: path.join(d, 'pedidos'), gerente: g });
  fs.mkdirSync(path.join(d, 'pedidos'));
  const pedir = async (p, nome = 'abcdefgh') => {
    fs.writeFileSync(path.join(d, 'pedidos', nome + '.json'), typeof p === 'string' ? p : JSON.stringify(p));
    await canal.conferir();
    const f = path.join(d, 'pedidos', nome + '.resposta');
    if (!fs.existsSync(f)) return null;
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.rmSync(f);
    return r;
  };
  return { d, g, mae, ptys, evento, cartao, pedir, arquivoLista, canal };
}

const abrir = (m, nome = 'Parte 1') => m.pedir({ acao: 'abrir', mae: m.mae, nome, texto: 'faça a parte 1' });

test('abre a aba com a tarefa, no grupo da mãe, sem trocar a seleção', async () => {
  const m = montar();
  const gr = m.g.criarGrupo('Teste do maestro');
  m.g.moverParaGrupo(m.mae, gr.id);
  const r = await abrir(m);
  assert.equal(r.ok, true);
  const argv = m.ptys[r.id].argv;
  assert.equal(argv.length, 2);
  assert.match(argv[1], /^\[Tarefa do \/maestro[\s\S]*faça a parte 1$/);
  const c = m.cartao(r.id);
  assert.equal(c.nome, 'Parte 1');
  assert.equal(c.grupoId, gr.id);
  assert.equal(c.filha, true);
  assert.equal(m.cartao(m.mae).selecionada, true);
  assert.equal(m.cartao(m.mae).filha, false);
});

test('teto de 4 abas, também com pedidos juntos; encerrada libera a vaga', async () => {
  const m = montar();
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(m.d, 'pedidos', `pedido0${i}.json`), JSON.stringify({ acao: 'abrir', mae: m.mae, nome: `P${i}`, texto: 'x' }));
  }
  await m.canal.conferir();
  assert.equal(m.g.listar().filter((c) => c.filha).length, 4);
  const id = m.g.listar().find((c) => c.filha).id;
  m.ptys[id].aoSair(0);
  assert.equal((await abrir(m)).ok, true);
  assert.match((await abrir(m)).erro, /teto de 4/);
});

test('recusa mãe desconhecida, neta, tarefa vazia, JSON estragado e pedido velho', async () => {
  const m = montar();
  assert.equal((await m.pedir({ acao: 'abrir', mae: 'naoexiste', nome: 'a', texto: 'x' })).ok, false);
  const f = await abrir(m);
  assert.match((await m.pedir({ acao: 'abrir', mae: f.id, nome: 'a', texto: 'x' })).erro, /não abre outras/);
  assert.equal((await m.pedir({ acao: 'abrir', mae: m.mae, nome: 'a', texto: ' ' })).ok, false);
  assert.equal((await m.pedir('{estragado')).ok, false);
  const velho = path.join(m.d, 'pedidos', 'velho000.json');
  fs.writeFileSync(velho, JSON.stringify({ acao: 'abrir', mae: m.mae, nome: 'a', texto: 'x' }));
  fs.utimesSync(velho, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  await m.canal.conferir();
  assert.equal(fs.existsSync(velho), false);
  assert.equal(m.g.listar().length, 2);
});

test('filha não pede /salvar; a mãe continua pedindo', async () => {
  const m = montar();
  const f = await abrir(m);
  m.evento(f.id, { tipo: 'prompt', texto: 'x' });
  m.evento(m.mae, { tipo: 'prompt', texto: 'y' });
  assert.equal(m.cartao(f.id).salva, true);
  assert.equal(m.cartao(m.mae).salva, false);
  assert.equal(m.g.contarNaoSalvas(), 1);
});

test('a tarefa fica guardada até a conversa começar; depois é --resume', async () => {
  const m = montar();
  const f = await abrir(m);
  const guardada = () => carregarLista(m.arquivoLista).find((s) => s.id === f.id);
  assert.match(guardada().pedidoInicial, /parte 1/);
  assert.equal(guardada().mae, m.mae);
  m.evento(f.id, { tipo: 'prompt', texto: 'x' });
  assert.equal(guardada().pedidoInicial, undefined);
  assert.equal(guardada().claudeSessionId, SID);
});

test('mandar: só com a aba parada, colado, com Enter à parte e sem teclas de controle', async () => {
  const m = montar();
  const f = await abrir(m);
  const p = { acao: 'mandar', mae: m.mae, id: f.id, texto: 'linha 1\nlinha 2\x1b[201~\x03' };
  m.evento(f.id, { tipo: 'prompt', texto: 'x' });
  assert.match((await m.pedir(p)).erro, /ocupada/);
  assert.deepEqual(m.ptys[f.id].escrito, []);
  m.evento(f.id, { tipo: 'stop' });
  assert.equal((await m.pedir(p)).ok, true);
  const [colado, enter] = m.ptys[f.id].escrito;
  assert.ok(colado.startsWith('\x1b[200~') && colado.endsWith('linha 1\nlinha 2[201~\x1b[201~'));
  assert.equal(colado.split('\x1b').length, 3);
  assert.equal(enter, '\r');
  m.g.escrever(f.id, 'rascunho');
  assert.match((await m.pedir(p)).erro, /caixa/);
  assert.equal((await m.pedir({ ...p, id: m.mae })).ok, false, 'só nas próprias filhas');
});

test('fechar: recusa a que trabalha, fecha a pronta', async () => {
  const m = montar();
  const f = await abrir(m);
  const p = { acao: 'fechar', mae: m.mae, id: f.id };
  m.evento(f.id, { tipo: 'prompt', texto: 'x' });
  assert.match((await m.pedir(p)).erro, /não terminou/);
  m.evento(f.id, { tipo: 'stop', fundo: ['shell'] });
  assert.match((await m.pedir(p)).erro, /não terminou/);
  m.evento(f.id, { tipo: 'stop' });
  assert.equal((await m.pedir(p)).ok, true);
  assert.equal(m.cartao(f.id), undefined);
});

test('limparTexto tira controles e mantém linhas', () => {
  assert.equal(limparTexto(' a\r\nb\x1b\tc\x00 '), 'a\nb\tc');
});

test('abas.py de ponta a ponta: abre, espera o resultado, manda de novo e fecha', async () => {
  const m = montar();
  const w = m.canal.observar();
  const timer = setInterval(() => m.canal.conferir(), 100);
  const proj = path.join(m.d, 'projects', '-x');
  fs.mkdirSync(proj, { recursive: true });
  const rodar = (args, entrada = '') => new Promise((ok) => {
    const f = execFile('python3', [path.join(__dirname, '..', 'maestro', 'abas.py'), ...args], {
      env: { ...process.env, ATLAS_SESSAO_ID: m.mae, ATLAS_PASTA: m.d, ATLAS_PROJETOS: path.join(m.d, 'projects'), ATLAS_LISTA: m.arquivoLista },
    }, (err, out, errOut) => ok({ codigo: err ? err.code : 0, out, errOut }));
    f.stdin.end(entrada);
  });
  const falar = (texto) => fs.appendFileSync(path.join(proj, SID + '.jsonl'),
    JSON.stringify({ type: 'user', message: { content: 'x' } }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: texto }] } }) + '\n');
  try {
    const a = await rodar(['abrir', 'Parte ç'], 'tarefa com "aspas" e $HOME');
    assert.equal(a.codigo, 0, a.errOut);
    const id = /aberta: ([a-z0-9]+)/.exec(a.out)[1];
    assert.match(m.ptys[id].argv[1], /"aspas" e \$HOME$/);
    assert.match((await rodar(['estado'])).out, /confirme a pasta/);
    m.evento(id, { tipo: 'prompt', texto: 'x' });
    const espera = rodar(['esperar']);
    // Subagente e claude aninhado terminando não contam como o fim da aba.
    m.evento(id, { tipo: 'stop', agente: 'a1' });
    m.evento(id, { tipo: 'stop', session_id: 'outra' });
    let acabou = false;
    espera.then(() => { acabou = true; });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(acabou, false);
    falar('resultado um');
    m.evento(id, { tipo: 'stop' });
    const e = await espera;
    assert.match(e.out, /Parte ç .*pronta[\s\S]*resultado um/);
    assert.equal((await rodar(['mandar', id], 'mais uma')).codigo, 0);
    assert.doesNotMatch((await rodar(['estado'])).out, /pronta/, 'o fim anterior não conta para o pedido novo');
    m.evento(id, { tipo: 'prompt', texto: 'x' });
    falar('resultado dois');
    m.evento(id, { tipo: 'stop' });
    const e2 = await rodar(['esperar', id]);
    assert.match(e2.out, /resultado dois/);
    assert.doesNotMatch(e2.out, /resultado um/);
    assert.equal((await rodar(['fechar', id])).codigo, 0);
    assert.equal(m.cartao(id), undefined);
  } finally {
    clearInterval(timer);
    w.close();
  }
});

test('botão do maestro: caixa vazia, com texto, clique duplo, diálogo e aba filha', async () => {
  const m = montar();
  const { g, mae, ptys, evento } = m;
  const esperar = () => new Promise((r) => setTimeout(r, 25));
  assert.equal(g.maestro(mae, true), false, 'ainda abrindo');
  evento(mae, { tipo: 'prompt', texto: 'oi' });
  evento(mae, { t: Date.now() + 1, tipo: 'stop' });
  ptys[mae].escrito.length = 0;
  assert.equal(g.maestro(mae, true), true);
  assert.equal(g.maestro(mae, true), false, 'clique duplo manda um só');
  await esperar();
  assert.deepEqual(ptys[mae].escrito, ['/maestro ', '\r']);
  ptys[mae].escrito.length = 0;
  g.escrever(mae, 'arruma o banner');
  assert.equal(g.maestro(mae, false), true);
  await esperar();
  assert.deepEqual(ptys[mae].escrito, ['arruma o banner', ' /maestro ', '\r']);
  evento(mae, { t: Date.now() + 2, tipo: 'permissao', ferramenta: 'Bash' });
  assert.equal(g.maestro(mae, true), false, 'as teclas responderiam à aprovação');
  assert.equal(g.maestro('outra', true), false);
});

test('modo ativo: do pedido até a vez acabar, e enquanto houver aba aberta', async () => {
  const m = montar();
  const aceso = () => m.cartao(m.mae).maestro;
  let t = Date.now();
  const ev = (tipo, texto) => m.evento(m.mae, { t: ++t, tipo, texto });
  ev('prompt', 'oi'); assert.equal(aceso(), false);
  ev('stop');
  ev('prompt', '/maestro'); assert.equal(aceso(), true);
  ev('stop'); assert.equal(aceso(), true, 'perguntou qual é a tarefa e espera');
  ev('prompt', 'arruma o banner'); assert.equal(aceso(), true);
  const f = await abrir(m);
  assert.equal(m.cartao(f.id).maestro, false);
  ev('stop'); assert.equal(aceso(), true, 'aba aberta');
  m.ptys[f.id].aoSair(0); assert.equal(aceso(), false);
  ev('prompt', 'arruma o banner /maestro'); assert.equal(aceso(), true);
  ev('stop'); assert.equal(aceso(), false, 'fez sozinho, sem abas');
});
