// Microfone pelo Caps Lock: luz acesa grava, apagada para e envia. Uma gravação por vez, sempre
// na sessão em que começou; sair dela (outra sessão ou página por cima) cancela sem enviar.
// Sem efeitos próprios: recebe como ler o estado e como agir, e anda a cada tique().
(function (raiz) {
  const ESPERA_INICIO = 2000; // a gravação demora um instante para aparecer na tela do claude
  const DESISTE = 5000;
  const MS_ENTRE_TOQUES = 400;

  // estado(id): 'parado' | 'gravando' | 'transcrevendo'. comecar(id) devolve promessa (false =
  // não mandou). parar(id, visto): visto = a tela mostrou a gravação. cancelar(id): sem enviar.
  function criarVoz({ estado, comecar, parar, cancelar, agora = Date.now }) {
    let g = null; // gravação: { id, toque, visto, fim: null | 'parar' | 'cancelar' }
    let fechada = { id: null, em: 0 }; // última que fechamos: a tela ainda mostra REC por um instante
    let quer = null; // começo esperando a transcrição anterior: { id, desde }

    const aberta = (id) => estado(id) === 'gravando' && !(fechada.id === id && agora() - fechada.em < 1000);
    function fechar(id, fim) {
      g = null;
      fechada = { id, em: agora() };
      if (fim === 'cancelar') cancelar(id); else parar(id, true);
    }

    function registrar(id) { g = { id, toque: agora(), visto: false, fim: null }; }

    function tentarComecar() {
      if (agora() - quer.desde > DESISTE) { quer = null; return; }
      const e = estado(quer.id);
      if (e === 'transcrevendo' || (e === 'gravando' && !aberta(quer.id))) return; // a anterior ainda na tela
      const { id } = quer;
      quer = null;
      registrar(id);
      if (e === 'gravando') { g.visto = true; return; } // já aberta pelo botão
      const esta = g;
      Promise.resolve(comecar(id)).then((ok) => { if (ok === false && g === esta) g = null; }, () => { if (g === esta) g = null; });
    }

    function tique() {
      if (quer && !g) tentarComecar();
      if (!g) return;
      const e = estado(g.id);
      if (e === 'gravando') g.visto = true;
      const passou = agora() - g.toque;
      if (!g.fim) {
        // Parou sozinha (silêncio, limite), foi enviada pelo botão ou nunca começou.
        if (e !== 'gravando' && (g.visto || passou > DESISTE)) g = null;
        return;
      }
      if (e === 'gravando') {
        if (passou < MS_ENTRE_TOQUES) return;
        fechar(g.id, g.fim);
      } else if (g.visto || e === 'transcrevendo') {
        g = null;
      } else if (passou > ESPERA_INICIO) {
        // Nunca apareceu na tela: no parar, o gerente toca só se a gravação começou de caixa vazia.
        // Recusado: segue esperando ela aparecer, até desistir.
        const esta = g;
        if (g.fim === 'parar' && !g.cego) {
          g.cego = true;
          Promise.resolve(parar(g.id, false)).then((ok) => { if (ok !== false && g === esta) g = null; }, () => {});
        }
        if (passou > DESISTE) g = null;
      }
    }

    return {
      // id: a sessão da frente, ou null se não dá para gravar agora.
      caps(ligado, id) {
        if (ligado) {
          if (id && !(g && !g.fim)) quer = { id, desde: agora() };
        } else {
          quer = null;
          if (!g && id && aberta(id)) { registrar(id); g.toque = 0; }
          if (g && !g.fim) g.fim = 'parar';
        }
        tique();
      },
      // Toque dado pelo botão ou ⌘D.
      tocou(id) {
        if (estado(id) !== 'gravando') { if (!g) registrar(id); return; }
        g = null; // toque de parar: a fala já vai ser enviada
        fechada = { id, em: agora() };
      },
      // A sessão saiu da frente.
      saiu(id) {
        if (quer && quer.id === id) quer = null;
        if (!g && aberta(id)) { registrar(id); g.toque = 0; }
        if (g && g.id === id && g.fim !== 'parar') g.fim = 'cancelar';
        tique();
      },
      tique,
      ativa: () => Boolean(g || quer),
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { criarVoz };
  else raiz.criarVoz = criarVoz;
})(typeof window !== 'undefined' ? window : globalThis);
