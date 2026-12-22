const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { criarTokens } = require('../src/tokens.js');
const { resumir } = require('../src/historico.js');
const { formatarTokens } = require('../src/tela/util.js');

const H = 3600000;
const T = Date.parse('2026-12-20T12:00:00Z');
const linha = (id, t, [i, w, o, r]) => JSON.stringify({ type: 'assistant', timestamp: new Date(t).toISOString(),
  message: { id, usage: { input_tokens: i, cache_creation_input_tokens: w, output_tokens: o, cache_read_input_tokens: r } } }) + '\n';

function montar() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-tokens-'));
  const proj = path.join(d, 'projects');
  fs.mkdirSync(path.join(proj, '-x', 'conv1', 'subagents'), { recursive: true });
  const novo = () => criarTokens({ caminhoCache: path.join(d, 'tokens.json'), caminhoConversas: path.join(d, 'conversas.json'), pastaProjetos: proj, agora: () => T });
  return { d, novo, arq: path.join(proj, '-x', 'conv1.jsonl'), sub: path.join(proj, '-x', 'conv1', 'subagents', 'a.jsonl') };
}

test('soma novos, sem repetir a mesma resposta, com subagentes e cache à parte', async () => {
  const { novo, arq, sub } = montar();
  fs.writeFileSync(arq, linha('m1', T, [2, 100, 5, 9000]) + linha('m1', T, [2, 100, 30, 9000]) + '{estragada "usage"\n' + linha('m2', T, [1, 0, 10, 50]));
  fs.writeFileSync(sub, linha('s1', T, [0, 0, 7, 0]));
  const t = novo();
  t.anotarConversa('sess1', 'conv1');
  t.anotarConversa('sess2', 'conv1'); // a mesma conversa noutro cartão não conta de novo
  await t.atualizar();
  assert.deepEqual([...t.porSessao(T - H, T)], [['sess1', { novos: 132 + 11 + 7, saida: 47, cache: 9050 }]]);
});

test('lê só o acrescentado, inclusive linha pela metade e resposta repetida depois de reabrir', async () => {
  const { novo, arq } = montar();
  const l2 = linha('m2', T, [0, 0, 20, 0]);
  fs.writeFileSync(arq, linha('m1', T, [0, 0, 10, 0]) + l2.slice(0, 40));
  let t = novo();
  t.anotarConversa('s', 'conv1');
  await t.atualizar();
  assert.equal(t.porSessao(T - H, T).get('s').novos, 10);
  fs.appendFileSync(arq, l2.slice(40));
  t = novo();
  await t.atualizar();
  fs.appendFileSync(arq, linha('m2', T, [0, 0, 25, 0]));
  t = novo();
  await t.atualizar();
  assert.equal(t.porSessao(T - H, T).get('s').novos, 35);
  fs.rmSync(arq); // o claude apagou a conversa: a soma fica
  t = novo();
  await t.atualizar();
  assert.equal(t.porSessao(T - H, T).get('s').novos, 35);
});

test('respeita o período; arquivo maior que um pedaço de leitura', async () => {
  const { novo, arq } = montar();
  const cheia = JSON.stringify({ type: 'user', texto: 'x'.repeat(2.5 * 1024 * 1024) }) + '\n';
  fs.writeFileSync(arq, linha('m1', T - 10 * 24 * H, [0, 0, 1, 0]) + cheia + linha('m2', T, [0, 0, 2, 0]));
  const t = novo();
  t.anotarConversa('s', 'conv1');
  await t.atualizar();
  assert.equal(t.porSessao(T - 7 * 24 * H, T).get('s').novos, 2);
  assert.equal(t.porSessao(T - 30 * 24 * H, T).get('s').novos, 3);
});

test('resumir põe tokens no total, no grupo e na sessão', () => {
  const reg = (sessaoId, grupoId, fim) => ({ sessaoId, grupoId, nome: sessaoId, inicio: 0, fim });
  const tk = { a: { novos: 5, saida: 1, cache: 2 }, b: { novos: 7, saida: 2, cache: 3 } };
  const r = resumir([reg('a', 'g1', 100), reg('a', 'g1', 200), reg('b', 'g1', 50), reg('c', null, 10)], {
    desde: 0, ate: 1000, grupoAtual: () => undefined, nomeAtual: () => undefined, nomesGrupos: new Map([['g1', 'G']]), tokensDe: (id) => tk[id],
  });
  assert.deepEqual(r.tokens, { novos: 12, saida: 3, cache: 5 });
  assert.equal(r.porGrupo.find((g) => g.nome === 'G').tokens.novos, 12);
  assert.equal(r.porGrupo.find((g) => g.nome === 'Sem grupo').tokens, undefined);
  assert.equal(r.topSessoes[0].tokens.novos, 5);
});

test('formatarTokens', () => {
  assert.deepEqual([0, 950, 12345, 999600, 3.44e6, 25e6, 999.6e6, 1.23e9].map(formatarTokens),
    ['0', '950', '12 mil', '1 mi', '3,4 mi', '25 mi', '1 bi', '1,2 bi']);
});
