// Modo Jarvis: conversa por voz. O falar.py (gatilho do claude) fala as respostas; o Atlas diz
// qual sessão está na frente e manda calar.
// Ligado = existe o arquivo `ligado` na pasta (~/.claude/jarvis); a skill /jarvis usa a mesma regra.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const PORTA_VOZ = 47700; // servidor_voz.py

const arquivo = (pasta, nome) => path.join(pasta, nome);

function estaLigado(pasta) {
  try { return fs.statSync(arquivo(pasta, 'ligado')).isFile(); } catch { return false; }
}

function ligar(pasta) {
  fs.mkdirSync(pasta, { recursive: true });
  fs.writeFileSync(arquivo(pasta, 'ligado'), '');
}

// Apaga o arquivo e pede para parar qualquer fala em andamento. Erro do matarSay é ignorado.
function desligar(pasta, matarSay) {
  fs.rmSync(arquivo(pasta, 'ligado'), { force: true });
  try { if (typeof matarSay === 'function') matarSay(); } catch { /* sem fala em andamento */ }
}

// Nome da voz em `voz`, ou null se o arquivo não existe ou está vazio.
function vozAtual(pasta) {
  try {
    const nome = fs.readFileSync(arquivo(pasta, 'voz'), 'utf8').trim().split('\n')[0].trim();
    return nome || null;
  } catch { return null; }
}

// Sessão aberta na frente, em `frente`: só ela fala. Vazio = nenhuma. Gravação atômica.
function definirFrente(pasta, id) {
  fs.mkdirSync(pasta, { recursive: true });
  const temp = arquivo(pasta, '.frente.tmp');
  fs.writeFileSync(temp, id || '');
  fs.renameSync(temp, arquivo(pasta, 'frente'));
}

// Microfone aberto: o falar.py se cala enquanto `gravando` for recente.
function definirGravando(pasta, gravando) {
  if (gravando) { fs.mkdirSync(pasta, { recursive: true }); fs.writeFileSync(arquivo(pasta, 'gravando'), ''); }
  else fs.rmSync(arquivo(pasta, 'gravando'), { force: true });
}

const MAX_NIVEIS = 2400; // 2 min de fala

// Fala em andamento, gravada pelo servidor_voz.py em `fala.json`: início (ms), passo (ms) e o
// volume de 0 a 1 a cada passo. null se não há, se está estragada ou se já acabou.
function falaAtual(pasta, agora) {
  let d;
  try { d = JSON.parse(fs.readFileSync(arquivo(pasta, 'fala.json'), 'utf8')); } catch { return null; }
  if (!d || !Number.isFinite(d.t) || !(d.passo >= 10 && d.passo <= 1000) || !Array.isArray(d.niveis)) return null;
  const niveis = d.niveis.slice(0, MAX_NIVEIS).map((n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0));
  if (!niveis.length || agora > d.t + niveis.length * d.passo) return null;
  return { t: d.t, passo: d.passo, niveis };
}

// Avisa quando a fala começa ou acaba e quando o modo liga ou desliga (também pelo /jarvis).
function observarJarvis(pasta, aoMudar) {
  fs.mkdirSync(pasta, { recursive: true });
  const w = fs.watch(pasta, (_tipo, nome) => { if (nome === 'fala.json' || nome === 'ligado') aoMudar(); });
  w.on('error', (err) => console.error('jarvis:', err.message));
  return w;
}

// Cala a fala em andamento no serviço de voz local. Serviço fora do ar: nada a calar.
function calar(porta = PORTA_VOZ) {
  const req = http.request({ host: '127.0.0.1', port: porta, path: '/parar', method: 'POST', timeout: 1000 }, (r) => r.resume());
  req.on('timeout', () => req.destroy());
  req.on('error', () => {});
  req.end();
}

module.exports = { estaLigado, ligar, desligar, vozAtual, definirFrente, definirGravando, falaAtual, observarJarvis, calar };
