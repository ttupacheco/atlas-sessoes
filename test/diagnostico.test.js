const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { criarDiagnostico, criarVigiaPulso } = require('../src/diagnostico.js');

const pasta = () => fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-diag-'));

test('registrar grava uma linha por fato, com hora, numa linha só', () => {
  const arquivo = path.join(pasta(), 'sub', 'diagnostico.log');
  const d = criarDiagnostico({ arquivo, agora: () => new Date(2026, 10, 27, 12, 20, 5).getTime() });
  d.registrar('tela parada\ncom quebra');
  d.registrar('outra');
  assert.equal(fs.readFileSync(arquivo, 'utf8'), '[2026-11-27 12:20:05] tela parada com quebra\n[2026-11-27 12:20:05] outra\n');
});

test('passou do limite: o atual vira .1 e começa outro', () => {
  const arquivo = path.join(pasta(), 'diagnostico.log');
  const d = criarDiagnostico({ arquivo, maxBytes: 60 });
  d.registrar('a'.repeat(30));
  d.registrar('b'.repeat(30));
  assert.match(fs.readFileSync(arquivo + '.1', 'utf8'), /a{30}/);
  assert.match(fs.readFileSync(arquivo, 'utf8'), /^\[[^\]]+\] b{30}\n$/);
});

test('sem arquivo só espelha; erro de disco não derruba', () => {
  const linhas = [];
  criarDiagnostico({ arquivo: null, espelho: (l) => linhas.push(l) }).registrar('x');
  assert.equal(linhas.length, 1);
  const bloqueio = path.join(pasta(), 'arquivo');
  fs.writeFileSync(bloqueio, '');
  assert.doesNotThrow(() => criarDiagnostico({ arquivo: path.join(bloqueio, 'dentro.log') }).registrar('x'));
});

test('vigia: sem sinal além do limite registra uma vez, e a volta também', () => {
  const rel = { t: 1000000 };
  const reg = [];
  const v = criarVigiaPulso({ agora: () => rel.t, limite: 10000, registrar: (s) => reg.push(s) });
  v.conferir(); // nunca deu sinal: nada
  assert.equal(reg.length, 0);
  v.pulso({ clique: rel.t - 3000, tecla: rel.t - 1000, alvo: 'div.cartao' });
  rel.t += 9000;
  v.conferir();
  assert.equal(reg.length, 0);
  rel.t += 2000;
  v.conferir();
  v.conferir();
  assert.equal(reg.length, 1);
  assert.match(reg[0], /tela parada: sem sinal há 11 s/);
  assert.match(reg[0], /último clique há 14 s \(em div\.cartao\)/);
  assert.ok(v.estaParada());
  rel.t += 4000;
  v.pulso({});
  assert.match(reg[1], /voltou a dar sinal depois de 15 s/);
  assert.ok(!v.estaParada());
});

test('vigia: dado estranho da tela vira vazio; reiniciar zera', () => {
  const v = criarVigiaPulso({ agora: () => 5000 });
  v.pulso({ clique: 'x', tecla: -1, alvo: '<script>'.repeat(30) });
  assert.match(v.retrato(), /último clique nunca \(em script/);
  assert.ok(v.retrato().length < 300);
  v.reiniciar();
  assert.match(v.retrato(), /último sinal da tela nunca/);
});
