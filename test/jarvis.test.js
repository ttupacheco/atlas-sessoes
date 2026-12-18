const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { estaLigado, ligar, desligar, vozAtual, definirFrente, definirGravando, falaAtual, calar } = require('../src/jarvis.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-jarvis-'));

test('sem arquivo: desligado', () => {
  assert.equal(estaLigado(tmp()), false);
  assert.equal(estaLigado(path.join(tmp(), 'nao-existe')), false);
});

test('ligar cria o arquivo vazio, inclusive com a pasta ausente', () => {
  const pasta = path.join(tmp(), 'jarvis');
  ligar(pasta);
  assert.equal(estaLigado(pasta), true);
  assert.equal(fs.readFileSync(path.join(pasta, 'ligado'), 'utf8'), '');
  ligar(pasta);
  assert.equal(estaLigado(pasta), true);
});

test('desligar apaga o arquivo e chama matarSay uma vez', () => {
  const pasta = tmp();
  ligar(pasta);
  let chamadas = 0;
  desligar(pasta, () => { chamadas++; });
  assert.equal(estaLigado(pasta), false);
  assert.equal(chamadas, 1);
});

test('desligar já desligado não falha; erro do matarSay é ignorado', () => {
  const pasta = tmp();
  assert.doesNotThrow(() => desligar(pasta, () => { throw new Error('sem say'); }));
  assert.equal(estaLigado(pasta), false);
  assert.doesNotThrow(() => desligar(pasta));
});

test('vozAtual lê o nome, ou null', () => {
  const pasta = tmp();
  assert.equal(vozAtual(pasta), null);
  fs.writeFileSync(path.join(pasta, 'voz'), 'Luciana\n');
  assert.equal(vozAtual(pasta), 'Luciana');
  fs.writeFileSync(path.join(pasta, 'voz'), '  \n');
  assert.equal(vozAtual(pasta), null);
});

test('definirFrente grava e troca o id; sem sessão fica vazio', () => {
  const pasta = path.join(tmp(), 'jarvis');
  for (const [id, esperado] of [['abc', 'abc'], ['def', 'def'], [null, '']]) {
    definirFrente(pasta, id);
    assert.equal(fs.readFileSync(path.join(pasta, 'frente'), 'utf8'), esperado);
  }
  assert.deepEqual(fs.readdirSync(pasta), ['frente']);
});

test('calar manda POST /parar; serviço fora do ar não dá erro', async () => {
  const servidor = http.createServer();
  const chegou = new Promise((ok) => servidor.on('request', (req, res) => { res.writeHead(204).end(); ok(`${req.method} ${req.url}`); }));
  await new Promise((ok) => servidor.listen(0, '127.0.0.1', ok));
  const { port } = servidor.address();
  calar(port);
  assert.equal(await chegou, 'POST /parar');
  await new Promise((ok) => { servidor.close(ok); servidor.closeAllConnections(); });
  calar(port);
  await new Promise((ok) => setTimeout(ok, 50));
});

test('falaAtual: válida, limitada de 0 a 1, e null se acabou, falta ou está estragada', () => {
  const pasta = tmp();
  const gravar = (t) => fs.writeFileSync(path.join(pasta, 'fala.json'), t);
  assert.equal(falaAtual(pasta, 0), null);
  gravar(JSON.stringify({ t: 1000, passo: 50, niveis: [0.5, 7, -1, null] }));
  assert.deepEqual(falaAtual(pasta, 1100), { t: 1000, passo: 50, niveis: [0.5, 1, 0, 0] });
  assert.equal(falaAtual(pasta, 1201), null, 'já acabou');
  for (const ruim of ['{', 'null', '[]', '{"t":1000,"passo":0,"niveis":[1]}', '{"t":1000,"passo":50,"niveis":"x"}']) {
    gravar(ruim);
    assert.equal(falaAtual(pasta, 1000), null, ruim);
  }
});

test('definirGravando cria e apaga o aviso', () => {
  const pasta = path.join(tmp(), 'jarvis');
  definirGravando(pasta, true); definirGravando(pasta, true);
  assert.equal(fs.existsSync(path.join(pasta, 'gravando')), true);
  definirGravando(pasta, false); definirGravando(pasta, false);
  assert.equal(fs.existsSync(path.join(pasta, 'gravando')), false);
});
