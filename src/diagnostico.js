// Registro de diagnóstico: o que a tela fez quando parou de responder. Uma linha por fato em
// diagnostico.log (pasta de dados do Atlas), com a hora local. Passou de 1 MB: o atual vira
// diagnostico.log.1 e começa outro. Nunca derruba o app: erro de disco só perde a linha.
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 1024 * 1024;
const MAX_LINHA = 2000;

const dois = (n) => String(n).padStart(2, '0');
function carimbo(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())} ${dois(d.getHours())}:${dois(d.getMinutes())}:${dois(d.getSeconds())}`;
}

// arquivo null: só o espelho (demo). espelho(linha): cópia da linha (ex.: console).
function criarDiagnostico({ arquivo, agora = Date.now, maxBytes = MAX_BYTES, espelho = null } = {}) {
  function registrar(texto) {
    const limpo = String(texto).replace(/\s+/g, ' ').trim().slice(0, MAX_LINHA);
    const linha = `[${carimbo(agora())}] ${limpo}\n`;
    if (espelho) { try { espelho(linha); } catch { /* espelho não manda */ } }
    if (!arquivo) return;
    try {
      fs.mkdirSync(path.dirname(arquivo), { recursive: true });
      let tamanho = 0;
      try { tamanho = fs.statSync(arquivo).size; } catch { /* ainda não existe */ }
      if (tamanho + linha.length > maxBytes) fs.renameSync(arquivo, arquivo + '.1');
      fs.appendFileSync(arquivo, linha);
    } catch { /* sem disco: perde só esta linha */ }
  }
  return { registrar };
}

// Pulso da tela: ela manda um sinal a cada 2 s com a hora do último clique, da última tecla e
// em que elemento foi o último clique. Sem sinal por mais de `limite`: a tela está parada
// (JavaScript preso). Com sinal chegando e a janela sem aceitar clique: o clique não chega a
// ela (algo do Mac ou uma camada por cima), e o `alvo` diz onde o último clique caiu.
const ehHora = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const textoCurto = (v) => (typeof v === 'string' ? v.replace(/[^\w .#:-]/g, '').slice(0, 80) : '');

function criarVigiaPulso({ agora = Date.now, limite = 10000, registrar = () => {} } = {}) {
  let ultimo = null;
  let parada = false;
  let info = { clique: null, tecla: null, alvo: '' };

  function pulso(dados) {
    const t = agora();
    if (parada) registrar(`tela voltou a dar sinal depois de ${Math.round((t - ultimo) / 1000)} s parada`);
    parada = false;
    ultimo = t;
    const d = dados && typeof dados === 'object' ? dados : {};
    info = { clique: ehHora(d.clique) ? d.clique : null, tecla: ehHora(d.tecla) ? d.tecla : null, alvo: textoCurto(d.alvo) };
  }

  function conferir() {
    if (ultimo == null || parada) return;
    if (agora() - ultimo > limite) {
      parada = true;
      registrar(`tela parada: sem sinal há ${Math.round((agora() - ultimo) / 1000)} s · ${retrato()}`);
    }
  }

  // Tela recarregada: o próximo sinal começa do zero (sem "voltou depois de").
  function reiniciar() {
    ultimo = null;
    parada = false;
  }

  function retrato() {
    const t = agora();
    const ha = (v) => (v == null ? 'nunca' : `há ${Math.max(0, Math.round((t - v) / 1000))} s`);
    return `último sinal da tela ${ha(ultimo)}, último clique ${ha(info.clique)}${info.alvo ? ` (em ${info.alvo})` : ''}, última tecla ${ha(info.tecla)}`;
  }

  return { pulso, conferir, reiniciar, retrato, estaParada: () => parada };
}

module.exports = { criarDiagnostico, criarVigiaPulso, carimbo };
