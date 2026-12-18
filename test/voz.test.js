const test = require('node:test');
const assert = require('node:assert/strict');
const { criarVoz } = require('../src/tela/voz.js');

function montar({ recusa = false } = {}) {
  const m = { t: 10000, estados: {}, feitos: [] };
  m.voz = criarVoz({
    agora: () => m.t,
    estado: (id) => m.estados[id] || 'parado',
    comecar: (id) => { m.feitos.push(`comecar ${id}`); return Promise.resolve(!recusa); },
    parar: (id, visto) => { m.feitos.push(`parar ${id} ${visto}`); return Promise.resolve(!m.recusaParar); },
    cancelar: (id) => m.feitos.push(`cancelar ${id}`),
  });
  m.passa = (ms) => { for (let i = 0; i < ms; i += 100) { m.t += 100; m.voz.tique(); } };
  return m;
}

test('acende grava, apaga para e envia', () => {
  const m = montar();
  m.voz.caps(true, 'a');
  m.estados.a = 'gravando'; m.passa(1000);
  m.voz.caps(false, 'a');
  assert.deepEqual(m.feitos, ['comecar a', 'parar a true']);
  assert.equal(m.voz.ativa(), false);
});

test('liga e desliga rápido: espera a gravação aparecer e fecha', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.t += 50; m.voz.caps(false, 'a');
  assert.deepEqual(m.feitos, ['comecar a']);
  m.passa(300); m.estados.a = 'gravando'; m.passa(300);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a true']);
});

test('trocar de sessão cancela a antiga e não abre na nova; apagar a luz depois não faz nada', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.estados.a = 'gravando'; m.passa(1000);
  m.voz.saiu('a'); m.estados.a = 'parado'; m.passa(1000);
  m.voz.caps(false, 'b'); m.passa(1000);
  assert.deepEqual(m.feitos, ['comecar a', 'cancelar a']);
});

test('trocar de sessão antes de a gravação aparecer também cancela', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.voz.saiu('a');
  m.passa(500); m.estados.a = 'gravando'; m.passa(100);
  assert.deepEqual(m.feitos, ['comecar a', 'cancelar a']);
});

test('fala já enviada, transcrevendo: trocar de sessão não cancela', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.estados.a = 'gravando'; m.passa(1000);
  m.voz.caps(false, 'a'); m.estados.a = 'transcrevendo';
  m.voz.saiu('a'); m.passa(3000);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a true']);
});

test('parou sozinha: apagar a luz não abre de novo', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.estados.a = 'gravando'; m.passa(1000);
  m.estados.a = 'parado'; m.passa(200);
  m.voz.caps(false, 'a'); m.passa(3000);
  assert.deepEqual(m.feitos, ['comecar a']);
});

test('sem sessão na frente não grava; recusada pelo gerente esquece', async () => {
  const m = montar();
  m.voz.caps(true, null); m.passa(500);
  assert.deepEqual(m.feitos, []);
  const r = montar({ recusa: true });
  r.voz.caps(true, 'a'); await new Promise(setImmediate);
  assert.equal(r.voz.ativa(), false);
});

test('acender durante a transcrição anterior espera ela acabar', () => {
  const m = montar();
  m.estados.a = 'transcrevendo'; m.voz.caps(true, 'a'); m.passa(500);
  assert.deepEqual(m.feitos, []);
  m.estados.a = 'parado'; m.passa(100);
  assert.deepEqual(m.feitos, ['comecar a']);
});

test('gravação aberta pelo botão: a luz apagando para, e sair cancela', () => {
  const m = montar();
  m.estados.a = 'gravando'; m.voz.caps(false, 'a');
  assert.deepEqual(m.feitos, ['parar a true']);
  const n = montar();
  n.voz.tocou('a'); n.voz.saiu('a'); n.estados.a = 'gravando'; n.passa(500);
  assert.deepEqual(n.feitos, ['cancelar a']);
});

test('gravação nunca visível: ao apagar, pede para parar às cegas uma vez', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.t += 1000; m.voz.caps(false, 'a'); m.passa(3000);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a false']);
});

test('fechada há um instante, com REC ainda na tela: nem toca de novo nem cancela o envio', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.estados.a = 'gravando'; m.passa(1000);
  m.voz.caps(false, 'a'); m.voz.caps(false, 'a'); m.voz.saiu('a'); m.passa(300);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a true']);
});

test('parar pelo botão e trocar de sessão na sequência: o envio não é cancelado', () => {
  const m = montar();
  m.voz.tocou('a'); m.estados.a = 'gravando'; m.passa(1000);
  m.voz.tocou('a'); m.voz.saiu('a'); m.passa(300);
  assert.deepEqual(m.feitos, []);
});

test('apagar e acender na hora: espera a anterior sair da tela e grava de novo', () => {
  const m = montar();
  m.voz.caps(true, 'a'); m.estados.a = 'gravando'; m.passa(1000);
  m.voz.caps(false, 'a'); m.voz.caps(true, 'a'); m.passa(200);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a true']);
  m.estados.a = 'parado'; m.passa(100);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a true', 'comecar a']);
});

test('parar às cegas recusado: fecha quando a gravação atrasada aparece', async () => {
  const m = montar();
  m.recusaParar = true;
  m.voz.caps(true, 'a'); m.t += 500; m.voz.caps(false, 'a'); m.passa(2000);
  await new Promise(setImmediate);
  m.estados.a = 'gravando'; m.passa(100);
  assert.deepEqual(m.feitos, ['comecar a', 'parar a false', 'parar a true']);
});
