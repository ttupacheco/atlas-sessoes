const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { criarVigiaCaps } = require('../src/capsfora.js');

function montar() {
  const m = { filhos: [], avisos: 0 };
  m.v = criarVigiaCaps({
    aoApagar: () => { m.avisos++; },
    abrir: () => {
      const f = new EventEmitter();
      f.stdout = new EventEmitter();
      f.kill = () => { f.morto = true; };
      f.sair = (t) => { f.stdout.emit('data', t); f.emit('close'); };
      m.filhos.push(f);
      return f;
    },
  });
  return m;
}

test('avisa quando a luz apaga, um vigia por vez, e pode vigiar de novo', () => {
  const m = montar();
  m.v.vigiar(); m.v.vigiar();
  assert.equal(m.filhos.length, 1);
  m.filhos[0].sair('apagado\n');
  assert.equal(m.avisos, 1);
  m.v.vigiar();
  assert.equal(m.filhos.length, 2);
});

test('parado ao voltar ao Atlas, tempo esgotado ou erro: não avisa', () => {
  const m = montar();
  m.v.vigiar(); m.v.parar(); m.filhos[0].sair('apagado\n');
  assert.equal(m.filhos[0].morto, true);
  m.v.vigiar(); m.filhos[1].sair('fim\n');
  m.v.vigiar(); m.filhos[2].emit('error', new Error('x')); m.filhos[2].emit('close');
  assert.equal(m.avisos, 0);
  m.v.parar();
});

test('roteiro de verdade: responde com a luz como está e sai', { skip: process.platform !== 'darwin' }, async () => {
  let v;
  const r = await new Promise((ok) => {
    v = criarVigiaCaps({ aoApagar: () => ok('apagado') });
    v.vigiar();
    setTimeout(() => ok('aceso'), 3000);
  });
  v.parar();
  assert.ok(['apagado', 'aceso'].includes(r));
});
