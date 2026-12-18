// Caps Lock com outro app na frente: a tela do Atlas não recebe a tecla, então um osascript lê só
// a luz do Caps Lock (nenhuma tecla digitada) e avisa quando ela apaga. Só roda a pedido, durante
// uma gravação. Sai sozinho se a luz apagar, em 11 min (o claude grava 10 no máximo) ou se o
// Atlas cair.
const { spawn } = require('node:child_process');

const ROTEIRO = `
ObjC.import('Cocoa'); ObjC.import('unistd');
var pai = $.getppid(), saida = 'fim';
for (var i = 0; i < 4400; i++) {
  if (!($.NSEvent.modifierFlags & 65536)) { saida = 'apagado'; break; }
  if ($.getppid() !== pai) break;
  delay(0.15);
}
saida;`;

function criarVigiaCaps({ aoApagar, abrir = () => spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', ROTEIRO], { stdio: ['ignore', 'pipe', 'ignore'] }) }) {
  let filho = null;
  function parar() {
    const f = filho;
    filho = null;
    if (f) f.kill();
  }
  function vigiar() {
    if (filho) return;
    const f = abrir();
    filho = f;
    let texto = '';
    f.stdout.on('data', (d) => { texto += d; });
    f.on('error', (err) => { console.error('caps:', err.message); if (filho === f) filho = null; });
    f.on('close', () => {
      if (filho !== f) return; // parado de propósito
      filho = null;
      if (texto.trim() === 'apagado') aoApagar();
    });
  }
  return { vigiar, parar };
}

module.exports = { criarVigiaCaps };
