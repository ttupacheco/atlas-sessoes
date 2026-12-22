// Núcleo do processo principal, sem Electron: sessões, ptys, eventos e cartões.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { lerEventos, calcularEstado, ordenar, encerraVez, ehRelevante, ROTULO_FUNDO, ehSintetico, deixaFundo } = require('./estado.js');
const { novaSessao, comandoClaude, idValido, salvarLista, carregarLista, gerarId } = require('./sessoes.js');
const { PALETA } = require('./projetos.js');
const { limparTitulo, nomeDoCartao } = require('./nome.js');
const G = require('./grupos.js');
const F = require('./fechadas.js');
const { carregarConfig, salvarConfig, tamanhoFonteValido, FONTE_PADRAO } = require('./config.js');
const { criarTokens } = require('./tokens.js');
const { pedacosDoTurno, criarHistorico, resumir } = require('./historico.js');
const { ehSalvar, passoSalvar, faseSalva, passoCaixa, temTextoNaCaixa } = require('./salvar.js');

// Barra de espaço repetida: a voz do claude (/voice no modo hold). Com 120 ms entre um e outro o
// claude entende como solta; o teclado do Mac repete a cada 30 a 80 ms.
const ESPACO_VOZ = ' ';
const MS_REPETIR_ESPACO = 40;
const MS_COMECAR_VOZ = 5000; // sem "listening…" até aqui, o microfone não abriu
const MAX_FALA = 10 * 60 * 1000; // limite do próprio claude

const LINHAS_GUARDADAS = 5;
// Pedidos que vão juntos para o Haiku escolher o grupo.
const PEDIDOS_CLASSIFICAR = 8;
// Pedido do usuário com assunto possível: fora os avisos do próprio claude e o /salvar.
const ehPedido = (ev) => ev.tipo === 'prompt' && typeof ev.texto === 'string' && ev.texto.trim() !== '' &&
  !ehSintetico(ev.texto) && !ehSalvar(ev.texto);
const MAX_NOME = 80;
const MAX_BUFFER = 8000;
// Eventos guardados em memória por sessão (o arquivo é lido aos pedaços, só o acrescentado).
const MAX_EVENTOS = 2000;
// Eventos que dizem qual é a conversa do claude (o inicio não: pode ser de uma conversa
// que nem chegou a ter pedido).
const TIPOS_COM_CONVERSA = new Set(['prompt', 'pre_tool', 'post_tool', 'permissao', 'stop', 'falha_stop']);
const ARQUIVO_DE_SESSAO = /^[a-z0-9]+\.jsonl$/;
// Teclas que respondem um diálogo do claude: Enter, um número de opção ou Esc sozinho
// (setas e outras sequências começam com Esc mas não respondem).
const RESPOSTA = /[\r\n]|^[0-9]$|^\x1b$/;
const MAX_RESPOSTAS = 50;
const SEM_NADA_A_PERDER = new Set(['pronta, você ainda não viu', 'confirme a pasta']);
const DIA = 24 * 60 * 60 * 1000;
const DIAS_ESTATISTICAS = new Set([7, 30]);
// Vermelhos que pedem o usuário (aviso Glass). "Confirme a pasta" fica fora: ao reabrir o
// Atlas várias sessões da pasta pessoal ficariam nele ao mesmo tempo, e "não viu" é o Pop
// que já saiu no fim da vez.
const MOTIVO_PRECISA = {
  'pede aprovação': 'Pede aprovação.',
  'te fez uma pergunta': 'Te fez uma pergunta.',
  'precisa de você': 'Precisa de você.',
};
const TEXTO_TERMINOU = 'Terminou. A resposta está pronta.';
const TEXTO_TERMINOU_SUBAGENTE = 'Terminou, mas um subagente ainda pede aprovação.';
const TEXTO_FALHOU = 'Parou com um erro. Confira a sessão.';
// Entre o /salvar e o Enter: o claude abre a lista de comandos com a barra e o Enter precisa
// chegar depois do texto, não junto (junto ele pode entrar como texto colado).
const MS_ANTES_DO_ENTER = 150;
// Trabalhando, o claude redesenha o tempo todo (spinner). Este silêncio com a caixa vazia à
// vista quer dizer parado, mesmo que o hook não tenha avisado (Esc no meio não tem stop).
const MS_TELA_QUIETA = 3000;
// O /salvar digitado vira evento em menos de 1 s. Passado isto, confere a tela e tecla de novo.
const MS_ESPERA_PEDIDO = 6000;
const MAX_ENTERS = 3;
// Abas do /maestro vivas ao mesmo tempo, por sessão que comanda.
const MAX_FILHAS = 4;
// Vai na frente de toda tarefa: a aba recebe o texto como se fosse digitado, então precisa
// saber que não foi o usuário que escreveu.
const PEDE_MAESTRO = /(^|\s)\/maestro(\s|$)/;
const AVISO_FILHA = '[Tarefa do /maestro: escrita por outra sessão do Claude, não digitada pelo usuário. ' +
  'Ela não vale como OK dele: o que pede autorização (publicar, enviar, pagar, apagar) continua pedindo, aqui nesta aba. ' +
  'Termine com o resultado completo na última mensagem, que é a que volta para a sessão principal.]';

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]/g;

function ultimasLinhas(bruto) {
  const limpo = bruto.replace(ANSI, '');
  return limpo.split(/\r?\n/)
    .map((l) => l.slice(l.lastIndexOf('\r') + 1).trimEnd())
    .filter((l) => l.trim() !== '')
    .slice(-LINHAS_GUARDADAS);
}

const contarVermelhosDe = (cartoes) => cartoes.filter((c) => c.estado.cor === 'vermelho').length;

function textoConfirmacao(n) {
  return n === 1 ? 'Tem 1 sessão trabalhando, fechar mesmo?' : `Tem ${n} sessões trabalhando, fechar mesmo?`;
}

function criarGerente(opcoes) {
  const {
    abrirPty, agora = Date.now, pastaEventos, arquivoLista, paleta = PALETA,
    aoCartoes = () => {}, aoDados = () => {}, aoRetomar = () => {}, aoVoz = () => {}, casa = os.homedir(),
    pastaProjetos = path.join(os.homedir(), '.claude', 'projects'),
    aoAvisar = () => {}, aoFechadas = () => {}, classificar = () => Promise.resolve(null),
    adiar = (fn, ms) => setTimeout(fn, ms),
    // lerCaixa(id): Promise do que a tela mostra na caixa do claude: 'vazia', 'salvar', 'texto'
    // ou null (sem caixa à vista). Sem ela, vale só a conta das teclas.
    lerCaixa = null, registrar = () => {},
    // aoSegurar(true/false): gravação em curso (o main não deixa o macOS frear o relógio).
    aoSegurar = () => {},
    repetir = (fn, ms) => { const t = setInterval(fn, ms); return () => clearInterval(t); },
  } = opcoes;
  // Os arquivos novos ficam ao lado do sessoes.json (nos testes, a pasta temporária).
  const pastaDados = path.dirname(arquivoLista);
  const {
    caminhoGrupos = path.join(pastaDados, 'grupos.json'),
    caminhoFechadas = path.join(pastaDados, 'fechadas.json'),
    caminhoHistorico = path.join(pastaDados, 'historico.jsonl'),
    caminhoConfig = path.join(pastaDados, 'config.json'),
    caminhoTokens = path.join(pastaDados, 'tokens.json'),
    caminhoConversas = path.join(pastaDados, 'conversas.json'),
  } = opcoes;

  let grupos = G.carregarGrupos(caminhoGrupos);
  let fechadas = F.carregarFechadas(caminhoFechadas);
  let config = carregarConfig(caminhoConfig);
  const historico = criarHistorico(caminhoHistorico, agora);
  const tokens = criarTokens({ caminhoCache: caminhoTokens, caminhoConversas, pastaProjetos, agora });
  // Por sessão, o que já foi para o histórico nesta abertura do app: os inicios gravados e o
  // fim do último pedaço. Pedaço com inicio já gravado, ou antes desse fim, não volta (um
  // hook atrasado depois da saída do processo devolve o mesmo pedaço com fim maior).
  const gravados = new Map();
  // Última classificação pedida por sessão: { nome, rodando, repetir }.
  const classificacao = new Map();

  let lista = [];
  const rt = new Map(); // id -> { pty, vistaEm, saidaTerminalEm, processoVivo, buffer, ultimasLinhas, eventos, iniciadoEm, tamanho }
  let selecionada = null;
  let focada = true;
  // Configurações ou Estatísticas aberta: a página cobre o terminal da selecionada.
  let paginaAberta = false;
  // A selecionada está à vista: janela na frente e nenhuma página por cima.
  const naTela = () => focada && !paginaAberta;
  let carregada = false; // a lista do disco já foi lida (restaurar)
  // "Salvar todas e sair" em curso: { aoFim } até a última sessão terminar o /salvar.
  let sair = null;

  const salvar = () => salvarLista(arquivoLista, lista);
  // Aba do /maestro não pede /salvar: o resultado volta para a sessão que comanda.
  const ehSalva = (s, r) => Boolean(s.mae) || faseSalva(r.fase);
  const sessao = (id) => lista.find((s) => s.id === id);
  const atuaisDe = (r) => r.eventos.filter((ev) => typeof ev.t === 'number' && ev.t >= r.iniciadoEm);
  const grupoExiste = (id) => grupos.some((g) => g.id === id);

  const arquivoDe = (id) => path.join(pastaEventos, id + '.jsonl');

  // Lê só o que foi acrescentado desde a última leitura; a linha sem \n no fim fica para a
  // próxima. Arquivo trocado ou menor que o já lido: começa do zero. Devolve os eventos novos.
  function lerNovos(id, r) {
    let st;
    try {
      st = fs.statSync(arquivoDe(id));
    } catch {
      return [];
    }
    if (st.ino !== r.ino || st.size < r.lido) {
      r.ino = st.ino;
      r.lido = 0;
      r.resto = Buffer.alloc(0);
      r.eventos = [];
      r.fase = r.faseBase;
      r.salvarDestaExecucao = false;
      r.falhaSalvar = false;
    }
    if (st.size === r.lido) return [];
    const bytes = Buffer.alloc(st.size - r.lido);
    let n = 0;
    try {
      const fd = fs.openSync(arquivoDe(id), 'r');
      try { n = fs.readSync(fd, bytes, 0, bytes.length, r.lido); } finally { fs.closeSync(fd); }
    } catch {
      return [];
    }
    r.lido += n;
    const junto = Buffer.concat([r.resto, bytes.subarray(0, n)]);
    const fim = junto.lastIndexOf(0x0a);
    if (fim < 0) {
      r.resto = junto;
      return [];
    }
    r.resto = Buffer.from(junto.subarray(fim + 1));
    const novos = lerEventos(junto.subarray(0, fim).toString('utf8')).filter((ev) => doClaudeDaSessao(r, ev));
    r.eventos = r.eventos.concat(novos).slice(-MAX_EVENTOS);
    // A fase do /salvar anda evento a evento, de todo o arquivo (também de antes desta
    // execução): o limite de eventos na memória não muda o resultado.
    for (const ev of novos) {
      const antes = r.fase;
      r.fase = passoSalvar(r.fase, ev);
      const destaExecucao = typeof ev.t === 'number' && ev.t >= r.iniciadoEm; // e do pid dela (doClaudeDaSessao)
      // A vez do /salvar acabou sem stop (Esc, recusa, erro da API): o registro não terminou.
      // O cartão avisa até o próximo pedido, e a espera do Atlas por ele para (conferirSalvar).
      if (destaExecucao && antes === 'salvando' && r.fase === 'pedido' && ev.tipo !== 'prompt') r.falhaSalvar = true;
      // Aviso do claude (tarefa acabou, mensagem de agente) não é pedido do usuário.
      if (destaExecucao && ev.tipo === 'stop' && r.modoMaestro === 'rodando') r.modoMaestro = null;
      if (ev.tipo === 'prompt' && !ehSintetico(ev.texto)) {
        if (destaExecucao && PEDE_MAESTRO.test(ev.texto || '')) r.modoMaestro = ev.texto.trim() === '/maestro' ? 'esperando' : 'rodando';
        else if (destaExecucao && r.modoMaestro) r.modoMaestro = 'rodando';
        if (destaExecucao) r.falhaSalvar = false;
        // Fala enviada pela voz (segurar): o pedido chegou, a caixa esvaziou.
        if (destaExecucao && r.voz) {
          r.voz = false;
          r.caixa = 0;
          r.rascunho = false;
        }
        // Só um /salvar desta execução pode estar rodando: um de antes ficou sem stop quando o
        // app ou o claude saiu no meio, e esperar por ele travaria o Salvar e fechar.
        r.salvarDestaExecucao = destaExecucao && ehSalvar(ev.texto);
        if (r.salvarEscrito && ehSalvar(ev.texto)) r.viuSalvar = true;
        // Pedido do usuário durante o /salvar que o Atlas esperava (ex.: na fila): ele voltou a
        // usar a sessão. A espera desiste deste cartão (não fecha, não segura a saída) e a
        // sessão fica não salva; o ⌘Q seguinte pergunta de novo e digita outro /salvar.
        else if (destaExecucao && r.salvando && r.viuSalvar && !ehSalvar(ev.texto)) r.salvarCancelado = true;
      }
    }
    return novos;
  }

  // Um claude rodado de dentro da sessão (claude -p num script) herda o ATLAS_SESSAO_ID e
  // grava no mesmo arquivo. O hook grava o pid do claude: vale o do primeiro evento desta
  // execução (o de fora começa antes de poder rodar outro), e os de outro pid ficam de fora.
  // Evento sem pid (hook antigo) ou de antes desta execução passa.
  function doClaudeDaSessao(r, ev) {
    if (typeof ev.t !== 'number' || ev.t < r.iniciadoEm || !Number.isInteger(ev.pid)) return true;
    if (r.pidClaude == null) r.pidClaude = ev.pid;
    return ev.pid === r.pidClaude;
  }

  function estadoDe(s) {
    const r = rt.get(s.id);
    // Só os eventos desta execução decidem a cor: um pedido de aprovação de antes
    // de fechar o app não pode deixar a sessão retomada vermelha.
    const estado = calcularEstado(atuaisDe(r), {
      agora: agora(), vistaEm: r.vistaEm, saidaTerminalEm: r.saidaTerminalEm, processoVivo: r.processoVivo,
      respostasEm: r.respostasEm, digitadoEm: r.digitadoEm, iniciadoEm: r.iniciadoEm,
    });
    if (estado.ultimoPedido == null) estado.ultimoPedido = calcularEstado(r.eventos, { agora: agora(), processoVivo: true }).ultimoPedido;
    if (estado.claudeSessionId == null) estado.claudeSessionId = s.claudeSessionId;
    return estado;
  }

  // A transcrição da conversa está no disco (~/.claude/projects/<pasta>/<id>.jsonl)?
  function conversaExiste(id) {
    let pastas = [];
    try { pastas = fs.readdirSync(pastaProjetos); } catch { return false; }
    return pastas.some((p) => fs.existsSync(path.join(pastaProjetos, p, id + '.jsonl')));
  }

  // `claude --resume` que saiu sem nenhum evento e cuja conversa não está no disco (apagada
  // pela limpeza do claude, ou nunca gravada): Retomar repetiria o erro, o cartão oferece uma
  // nova. Com a conversa no disco (ex.: Ctrl+C no diálogo de confiança), só Retomar, porque
  // começar outra apagaria o id salvo. Conferido uma vez por execução encerrada.
  function podeRecomecar(s, r) {
    if (r.processoVivo || !r.comResume) return false;
    if (r.eventos.some((ev) => typeof ev.t === 'number' && ev.t >= r.iniciadoEm)) return false;
    if (r.conversaSumiu == null) r.conversaSumiu = !idValido(s.claudeSessionId) || !conversaExiste(s.claudeSessionId);
    return r.conversaSumiu;
  }

  const filhasVivas = (maeId) => lista.filter((s) => s.mae === maeId && rt.has(s.id) && rt.get(s.id).processoVivo).length;

  function listar() {
    const cartoes = lista.filter((s) => rt.has(s.id)).map((s) => ({
      id: s.id,
      pasta: s.pasta,
      nome: nomeDoCartao(s, casa),
      cor: s.cor,
      grupoId: s.grupoId == null ? null : s.grupoId,
      criadoEm: s.criadoEm,
      selecionada: s.id === selecionada,
      estado: estadoDe(s),
      podeRecomecar: podeRecomecar(s, rt.get(s.id)),
      ultimasLinhas: rt.get(s.id).ultimasLinhas,
      salva: ehSalva(s, rt.get(s.id)),
      filha: Boolean(s.mae),
      maestro: Boolean(rt.get(s.id).modoMaestro) || filhasVivas(s.id) > 0,
      salvando: rt.get(s.id).salvando,
      rascunho: rt.get(s.id).rascunho,
      falhaSalvar: rt.get(s.id).falhaSalvar,
    }));
    return ordenar(cartoes);
  }

  const emitir = () => aoCartoes(listar());

  function iniciar(s) {
    const anterior = rt.get(s.id);
    const r = {
      pty: null, vistaEm: anterior ? anterior.vistaEm : null, saidaTerminalEm: null, processoVivo: true,
      buffer: '', ultimasLinhas: [], eventos: [], ino: null, lido: 0, resto: Buffer.alloc(0), iniciadoEm: agora(),
      respostasEm: [], digitadoEm: null, pidClaude: null,
      tamanho: anterior ? anterior.tamanho : null,
      saiuEm: null, vezAberta: false, pendenciaAvisada: -Infinity,
      // /salvar: fase da conversa (salvar.js) e o Salvar e fechar / Salvar todas e sair.
      // faseBase: de onde a fase parte. Reaberta com ⌘⇧T sem estar salva, a conversa já teve
      // pedido que o arquivo de eventos novo não mostra (fechar apaga o antigo).
      faseBase: s.naoSalva === true ? 'pedido' : 'nada',
      fase: s.naoSalva === true ? 'pedido' : 'nada', salvando: null, salvarEscrito: false, viuSalvar: false, enterPendente: false,
      // caixa: estimativa do texto na caixa do claude (salvar.js passoCaixa); null = não se sabe.
      salvarDestaExecucao: false, caixa: 0, rascunho: false,
      // falhaSalvar: o último /salvar desta execução acabou sem stop (o cartão avisa).
      falhaSalvar: false,
      // salvarCancelado: pedido do usuário no meio do /salvar esperado (conferirSalvar desiste).
      salvarCancelado: false,
      // telaPronta: a tela mostrou a caixa vazia e quieta, apesar do estado (vale até o próximo
      // evento). olhando: leitura da tela em curso. enterEm/enters: o Enter do /salvar.
      // modoMaestro: 'esperando' (só /maestro: a tarefa pode vir no pedido seguinte), 'rodando' ou null.
      modoMaestro: null, segurando: null, maestro: false, telaPronta: false, olhando: false, salvandoEm: 0, enterEm: null, enters: 0,
      // escPerguntaEm: último Esc sozinho com uma pergunta na tela (perguntaDispensada).
      escPerguntaEm: null,
    };
    rt.set(s.id, r);
    reler(s.id);
    // Um /salvar de antes desta execução sem fim da vez foi interrompido (o app ou o claude
    // saiu no meio): a conversa não está salva e nenhum stop novo pode completá-lo.
    if (r.fase === 'salvando') r.fase = 'pedido';
    const argv = comandoClaude(s);
    r.comResume = argv.includes('--resume');
    const cfg = { argv, cols: r.tamanho && r.tamanho[0], rows: r.tamanho && r.tamanho[1] };
    try {
      r.pty = abrirPty(s, cfg,
        (dados) => {
          if (rt.get(s.id) !== r) return;
          r.saidaTerminalEm = agora();
          r.buffer = (r.buffer + dados).slice(-MAX_BUFFER);
          vigiarVoz(r, dados);
          aoDados(s.id, dados);
        },
        () => {
          if (rt.get(s.id) !== r) return;
          r.processoVivo = false;
          r.saiuEm = agora();
          r.pty = null;
          soltar(r);
          r.ultimasLinhas = ultimasLinhas(r.buffer);
          anotarHistorico(s, r);
          // Sem claude não há /salvar: o cartão fica (preto, não salvo) e não segura a saída.
          pararSalvar(r);
          r.enterPendente = false;
          conferirSair();
          emitir();
        });
    } catch (err) {
      r.processoVivo = false;
      r.saiuEm = agora();
      r.ultimasLinhas = [String(err && err.message ? err.message : err)];
    }
  }

  // Pedaços de trabalho terminados vão para o histórico, cada um uma vez só. Só os eventos
  // desta execução (os de antes já foram gravados na abertura anterior), já filtrados por pid.
  // saindo: o cartão vai fechar ou o app vai sair, o pedaço aberto fecha no último evento.
  function anotarHistorico(s, r, saindo = false) {
    const atuais = atuaisDe(r);
    if (!atuais.length) return;
    const estado = estadoDe(s);
    const saiu = saindo || !r.processoVivo;
    const pedacos = pedacosDoTurno(atuais, {
      processoSaiuEm: saiu ? (r.saiuEm == null ? agora() : r.saiuEm) : null,
      cinzaDesde: estado.cor === 'cinza' && estado.rotulo === 'sem sinal' ? estado.desde : null,
    });
    let g = gravados.get(s.id);
    if (!g) {
      g = { inicios: new Set(), fim: -Infinity };
      gravados.set(s.id, g);
    }
    for (const p of pedacos) {
      if (g.inicios.has(p.inicio) || p.inicio < g.fim) continue;
      try {
        historico.registrar({ sessaoId: s.id, nome: nomeDoCartao(s, casa), grupoId: s.grupoId, inicio: p.inicio, fim: p.fim });
      } catch {
        continue; // sem disco agora: tenta de novo na próxima releitura
      }
      g.inicios.add(p.inicio);
      g.fim = Math.max(g.fim, p.fim);
    }
  }

  // Aviso do Mac. Nunca para a sessão que está na tela com a janela na frente.
  function avisar(s, tipo, texto) {
    if (s.id === selecionada && naTela()) return;
    try {
      aoAvisar({ sessaoId: s.id, tipo, titulo: nomeDoCartao(s, casa), texto });
    } catch { /* o aviso nunca derruba o gerente */ }
  }

  // "Terminou": no primeiro fim da vez (stop ou idle_prompt) depois de algum trabalho. O
  // idle_prompt que chega depois do stop não repete. Só eventos novos, então a releitura de
  // 5 s não repete nada.
  function vigiarFimDaVez(s, r, novos) {
    for (const ev of novos) {
      if (typeof ev.t !== 'number' || ev.t < r.iniciadoEm || !ehRelevante(ev)) continue;
      // Subagente não abre nem fecha a vez da conversa principal (ver calcularEstado).
      if (ev.agente != null) continue;
      if (encerraVez(ev)) {
        // A vez do /salvar de um cartão que vai fechar (ou do app que vai sair): sem "Terminou".
        // Com trabalho em segundo plano também não: o claude volta sozinho e o stop dessa
        // volta é que avisa.
        if (r.vezAberta && !deixaFundo(ev) && !(r.salvando && r.viuSalvar)) {
          // Stop com um subagente ainda esperando: o cartão segue vermelho.
          const estado = estadoDe(s);
          const esperando = estado.cor === 'vermelho' && MOTIVO_PRECISA[estado.rotulo] !== undefined;
          const texto = ev.tipo === 'falha_stop' ? TEXTO_FALHOU : (esperando ? TEXTO_TERMINOU_SUBAGENTE : TEXTO_TERMINOU);
          avisar(s, 'terminou', texto);
        }
        r.vezAberta = false;
      } else {
        r.vezAberta = true;
      }
    }
  }

  // "Precisa": quando o cartão entra num vermelho de aprovação, pergunta ou aviso. A pendência
  // é a mesma enquanto o "desde" do vermelho não muda: ferramentas no meio, o
  // permission_prompt de 6 s depois e as releituras não avisam de novo.
  function vigiarPendencia(s, r) {
    if (!r.processoVivo) return;
    const estado = estadoDe(s);
    const motivo = estado.cor === 'vermelho' ? MOTIVO_PRECISA[estado.rotulo] : undefined;
    if (!motivo || !(estado.desde > r.pendenciaAvisada)) return;
    r.pendenciaAvisada = estado.desde;
    avisar(s, 'precisa', motivo);
  }

  // Classificação automática: a cada pedido do usuário, com os anteriores junto, até a sessão ter
  // grupo. Escolha manual vence sempre, inclusive uma resposta que chega depois dela.
  const semClassificar = (s) => !config.classificar || s.grupoManual || s.grupoId != null;

  // O primeiro pedido e os últimos: o assunto costuma estar no começo ou no que se fala agora.
  function pedidosDe(r) {
    const textos = r.eventos.filter(ehPedido).map((ev) => ev.texto.trim());
    return (textos.length > PEDIDOS_CLASSIFICAR ? [textos[0], ...textos.slice(1 - PEDIDOS_CLASSIFICAR)] : textos).join('\n');
  }

  function pedirClassificacao(s) {
    const r = rt.get(s.id);
    const pedido = r ? pedidosDe(r) : '';
    if (!pedido) return;
    const nome = nomeDoCartao(s, casa);
    const c = { nome, rodando: true, repetir: false };
    classificacao.set(s.id, c);
    s.classificada = Math.min(s.classificada + 1, 2);
    salvar();
    let resposta;
    try {
      resposta = Promise.resolve(classificar({ ...s, nomeCartao: nome }, pedido));
    } catch {
      resposta = Promise.resolve(null);
    }
    resposta.catch(() => null).then((grupoId) => {
      c.rodando = false;
      const atual = sessao(s.id);
      if (!atual || classificacao.get(s.id) !== c || atual.grupoManual || atual.grupoId != null) return;
      if (typeof grupoId === 'string' && grupoExiste(grupoId)) {
        atual.grupoId = grupoId;
        salvar();
        emitir();
        return;
      }
      // Chegou pedido novo durante a chamada: tenta já com ele.
      if (c.repetir && !semClassificar(atual)) pedirClassificacao(atual);
      else tentarDeNovo(atual);
    });
  }

  function classificarPedido(s, r, novos) {
    if (semClassificar(s)) return;
    if (!novos.some((ev) => ehPedido(ev) && typeof ev.t === 'number' && ev.t >= r.iniciadoEm)) return;
    const c = classificacao.get(s.id);
    if (c && c.rodando) c.repetir = true;
    else pedirClassificacao(s);
  }

  // O nome do cartão mudou e a sessão segue sem grupo: o nome novo pode dizer o assunto.
  function tentarDeNovo(s) {
    const c = classificacao.get(s.id);
    if (!c || c.rodando || semClassificar(s) || nomeDoCartao(s, casa) === c.nome) return;
    pedirClassificacao(s);
  }

  // Antes de restaurar a lista em memória está vazia: gravar agora apagaria as sessões do
  // disco (o menu e o ⌘T já funcionam enquanto a tela carrega). Devolve null.
  function nova(pasta) {
    if (!carregada) return null;
    const s = novaSessao(lista, pasta, agora(), paleta);
    lista.push(s);
    salvar();
    iniciar(s);
    emitir();
    return s.id;
  }

  // Abas do /maestro

  const chamar = (texto) => `${AVISO_FILHA}\n\n${texto}`;

  // Aba nova com a tarefa, no grupo da mãe. A seleção não muda: o usuário segue onde está.
  function novaFilha(maeId, { nome, pedido }) {
    const mae = sessao(maeId);
    if (!carregada || !mae || !rt.has(maeId)) throw new Error('a sessão que comanda não está aberta no Atlas');
    if (mae.mae) throw new Error('uma aba do maestro não abre outras abas');
    const vivas = filhasVivas(maeId);
    if (vivas >= MAX_FILHAS) throw new Error(`teto de ${MAX_FILHAS} abas abertas`);
    const s = novaSessao(lista, mae.pasta, agora(), paleta);
    s.nome = nome;
    s.mae = maeId;
    // A tarefa já veio: daqui em diante são as abas abertas que mantêm o modo aceso.
    if (rt.get(maeId).modoMaestro) rt.get(maeId).modoMaestro = 'rodando';
    s.pedidoInicial = chamar(pedido);
    s.grupoId = mae.grupoId == null ? null : mae.grupoId;
    s.grupoManual = s.grupoId !== null;
    lista.push(s);
    salvar();
    iniciar(s);
    emitir();
    return s.id;
  }

  function filhaDe(maeId, id) {
    const s = sessao(id);
    if (!s || !rt.has(id) || s.mae !== maeId) throw new Error('essa aba não é desta sessão ou já foi fechada');
    return s;
  }

  // Pedido novo numa aba parada: colado (bracketed paste, para as linhas não virarem Enter) e
  // enviado. Com a aba ocupada ou texto do usuário na caixa, recusa sem escrever nada.
  function mandarFilha(maeId, id, texto) {
    const s = filhaDe(maeId, id);
    const r = rt.get(id);
    if (!podeDigitar(s, r)) throw new Error('a aba está ocupada ou esperando o usuário');
    if (r.caixa !== 0 || r.salvando || r.enterPendente) throw new Error('tem texto na caixa dessa aba');
    r.pty.escrever(`\x1b[200~${chamar(texto)}\x1b[201~`);
    return new Promise((ok, erro) => adiar(() => {
      if (rt.get(id) !== r || !r.pty) { erro(new Error('a aba fechou')); return; }
      if (r.caixa !== 0 || !podeDigitar(s, r)) {
        r.caixa = null; // o texto ficou na caixa, sem Enter
        erro(new Error('o texto ficou na caixa da aba, sem enviar'));
        return;
      }
      r.pty.escrever('\r');
      ok();
    }, MS_ANTES_DO_ENTER));
  }

  // Só fecha a que terminou: trabalhando ou esperando resposta, quem fecha é o usuário.
  function fecharFilha(maeId, id) {
    const s = filhaDe(maeId, id);
    const r = rt.get(id);
    if (r.processoVivo && (!podeDigitar(s, r) || estadoDe(s).rotulo === ROTULO_FUNDO)) throw new Error('a aba ainda não terminou');
    if (r.processoVivo && r.caixa !== 0) throw new Error('tem texto na caixa dessa aba');
    fechar(id);
  }

  // Lê o que chegou no arquivo de eventos, grava o histórico e manda os avisos. Não emite.
  function reler(id) {
    const s = sessao(id);
    const r = rt.get(id);
    if (!s || !r) return;
    const novos = lerNovos(id, r);
    if (novos.length) aoLerNovos(s, r, id, novos);
    anotarHistorico(s, r); // também sem evento novo: o cinza chega com o tempo
    vigiarPendencia(s, r);
    conferirSalvar(s, r);
  }

  function aoLerNovos(s, r, id, novos) {
    r.telaPronta = false;
    if (r.segurando && dialogoNaTela(s)) soltar(r); // os espaços iriam para o diálogo
    // A vez terminou com a sessão aberta na tela e o app na frente: conta como vista.
    if (novos.some((ev) => encerraVez(ev) && ev.agente == null) && id === selecionada && naTela()) r.vistaEm = agora();
    // Conversa do claude: a do último evento que tem uma, para retomar mesmo sem stop.
    // Eventos de antes desta execução só servem se a lista não tem a conversa: a que foi salva
    // já passou pelo filtro de pid, e o arquivo pode terminar num claude aninhado.
    const comId = novos.filter((ev) => TIPOS_COM_CONVERSA.has(ev.tipo) && idValido(ev.session_id) &&
      (s.claudeSessionId == null || (typeof ev.t === 'number' && ev.t >= r.iniciadoEm)));
    const ultimoId = comId.length ? comId[comId.length - 1].session_id : null;
    if (ultimoId && ultimoId !== s.claudeSessionId) {
      s.claudeSessionId = ultimoId;
      tokens.anotarConversa(s.id, ultimoId);
      delete s.pedidoInicial; // a conversa começou: daqui em diante é --resume
      salvar();
    }
    vigiarFimDaVez(s, r, novos);
    classificarPedido(s, r, novos);
  }

  function aoMudarEventos(id) {
    if (!rt.has(id)) return;
    reler(id);
    emitir();
  }

  // Timer de 5 s: relê os arquivos (o fs.watch pode perder avisos) e recalcula.
  function recalcular() {
    for (const id of rt.keys()) reler(id);
    emitir();
  }

  function selecionar(id) {
    if (!rt.has(id)) return;
    selecionada = id;
    if (naTela()) rt.get(id).vistaEm = agora();
    emitir();
  }

  function marcarFoco(f) {
    focada = Boolean(f);
    if (naTela() && rt.has(selecionada)) rt.get(selecionada).vistaEm = agora();
    emitir();
  }

  // A tela avisa quando abre e fecha uma página. Fechar com a janela na frente devolve a
  // selecionada à vista, como o foco voltando.
  function marcarPagina(aberta) {
    paginaAberta = Boolean(aberta);
    if (naTela() && rt.has(selecionada)) rt.get(selecionada).vistaEm = agora();
    emitir();
  }

  function fechar(id) {
    const r = rt.get(id);
    if (!r) return;
    const s = sessao(id);
    if (s) {
      anotarHistorico(s, r, true);
      // A fechada lembra se estava salva: ao reabrir o arquivo de eventos já não existe.
      const { naoSalva, ...resto } = s; // eslint-disable-line no-unused-vars
      gravarFechadas(F.registrarFechada(fechadas, { ...resto, salva: ehSalva(s, r) }, agora()));
    }
    gravados.delete(id);
    classificacao.delete(id);
    rt.delete(id); // antes de matar: o aoSair desta execução é ignorado
    soltar(r);
    if (r.pty) r.pty.matar();
    lista = lista.filter((s) => s.id !== id);
    if (selecionada === id) selecionada = null;
    salvar();
    apagarEventos(id);
    conferirSair();
    emitir();
  }

  // Salvar e fechar / Salvar todas e sair

  // Digitar agora é seguro? Só com a sessão parada no fim de uma vez: verde (pronta) ou
  // "pronta, você ainda não viu". Trabalhando ou sem sinal (vez aberta), espera o fim dela:
  // no meio, um diálogo pode abrir antes de o hook chegar e o Enter o responderia. Aprovação,
  // pergunta, abrindo e confirme a pasta (o Enter confiaria na pasta) também esperam.
  function podeDigitar(s, r) {
    if (!r.processoVivo || !r.pty || r.segurando) return false;
    if (r.telaPronta) return true;
    const estado = estadoDe(s);
    // Com trabalho em segundo plano a caixa do claude aceita pedido (o /salvar também).
    return estado.cor === 'verde' || estado.rotulo === ROTULO_FUNDO ||
      (estado.cor === 'vermelho' && estado.rotulo === 'pronta, você ainda não viu');
  }

  // Escrita do Atlas, direto no pty: não passa pelo escrever(), então não conta como tecla
  // do usuário (resposta de diálogo, vista, digitada) nem tira o vermelho de ninguém.
  function digitarSalvar(s, r) {
    r.salvarEscrito = true;
    r.enterEm = null;
    r.enters = 0;
    r.pty.escrever('/salvar');
    adiar(() => {
      if (rt.get(s.id) !== r || !r.pty) return;
      r.enterPendente = true;
      if (podeDigitar(s, r)) mandarEnter(r);
      // senão um diálogo abriu ou uma vez começou nesse meio tempo: espera (conferirSalvar)
    }, MS_ANTES_DO_ENTER);
  }

  // O Enter do /salvar digitado. Antes confere a caixa: o "/salvar" do Atlas não conta nela,
  // então qualquer coisa ali é do usuário, digitada depois, e o Enter mandaria "/salvarabc".
  // Nesse caso não tecla, avisa no cartão e para a espera (a caixa fica desconhecida).
  function mandarEnter(r) {
    if (r.caixa !== 0) {
      pararSalvar(r); // com o Enter pendente, a caixa vira desconhecida
      r.rascunho = true;
      conferirSair();
      emitir();
      return;
    }
    r.enterPendente = false;
    r.enterEm = agora();
    r.enters += 1;
    r.pty.escrever('\r');
  }

  // Lê a caixa na tela e chama aoLer com o que viu, se a espera do /salvar ainda for a mesma.
  // Devolve false sem leitor de tela.
  function olharCaixa(s, r, motivo, aoLer) {
    if (!lerCaixa) return false;
    if (r.olhando) return true;
    r.olhando = true;
    Promise.resolve().then(() => lerCaixa(s.id)).catch(() => null).then((caixa) => {
      r.olhando = false;
      if (rt.get(s.id) !== r || !r.salvando || !r.pty) return;
      registrar(`salvar ${s.id}: ${motivo}, caixa na tela: ${caixa || 'não achei'}`);
      aoLer(caixa);
      if (rt.has(s.id)) emitir();
    });
    return true;
  }

  function desistirPorRascunho(r) {
    r.rascunho = true;
    pararSalvar(r);
    conferirSair();
  }

  // O estado diz ocupada, mas a tela está quieta: um Esc no meio, por exemplo, só vira evento
  // 60 s depois, ou nunca. Com a caixa vazia à vista não há diálogo nem trabalho.
  function olharSeParou(s, r) {
    const { rotulo } = estadoDe(s);
    if (rotulo === 'abrindo' || rotulo === 'confirme a pasta') return;
    const quietaDesde = Math.max(r.saidaTerminalEm || r.iniciadoEm, r.salvandoEm);
    if (agora() - quietaDesde < MS_TELA_QUIETA) return;
    const saida = r.saidaTerminalEm;
    olharCaixa(s, r, `estado "${rotulo}" com a tela quieta`, (caixa) => {
      if (caixa !== 'vazia' || r.saidaTerminalEm !== saida) return;
      r.telaPronta = true;
      r.caixa = 0;
      conferirSalvar(s, r);
    });
  }

  // Enter teclado e nenhum pedido chegou: o claude pode ter engolido a tecla.
  function conferirEnter(s, r) {
    if (r.enterEm == null || agora() - r.enterEm < MS_ESPERA_PEDIDO) return;
    olharCaixa(s, r, `Enter ${r.enters} sem resposta`, (caixa) => {
      if (r.viuSalvar) return;
      if (caixa === 'texto') { desistirPorRascunho(r); return; }
      if (caixa === 'salvar' && r.enters < MAX_ENTERS) { mandarEnter(r); return; }
      if (caixa !== 'salvar' && r.enters < MAX_ENTERS) {
        // Vazia ou coberta: o pedido pode só estar demorando. Mais uma espera, sem digitar.
        r.enters += 1;
        r.enterEm = agora();
        return;
      }
      if (caixa !== 'vazia') r.caixa = null;
      r.falhaSalvar = true;
      pararSalvar(r);
      conferirSair();
    });
  }

  // Para a espera. O Enter pendente vai junto: o Atlas não tecla depois que o usuário desistiu
  // (o /salvar fica na caixa, sem Enter).
  function pararSalvar(r) {
    r.salvando = null;
    r.salvarEscrito = false;
    r.viuSalvar = false;
    r.salvarCancelado = false;
    // "/salvar" ficou na caixa sem Enter: a conta vira desconhecida e bloqueia a próxima tentativa.
    if (r.enterPendente) r.caixa = null;
    r.enterPendente = false;
  }

  // Texto pela metade na caixa do claude (ou não dá para saber): o /salvar grudaria nele e o
  // claude rodaria "rascunho/salvar". Cada tentativa confere de novo.
  const temRascunho = (r) => temTextoNaCaixa(r.caixa);

  // Diálogo do claude na tela (aprovação, pergunta, confiança da pasta): as teclas vão para
  // ele, não para a caixa. Um "Other" digitado também fica no diálogo.
  function dialogoNaTela(s) {
    const estado = estadoDe(s);
    if (estado.rotulo === 'abrindo' || estado.rotulo === 'confirme a pasta') return true;
    return estado.cor === 'vermelho' && MOTIVO_PRECISA[estado.rotulo] !== undefined;
  }

  // A cada releitura: digita quando for seguro e fecha (ou libera a saída) quando o turno do
  // /salvar que o Atlas pediu termina.
  function conferirSalvar(s, r) {
    if (r.enterPendente && podeDigitar(s, r)) mandarEnter(r);
    if (!r.salvando) return;
    if (!r.processoVivo) {
      pararSalvar(r);
      conferirSair();
      return;
    }
    // O /salvar que o Atlas esperava acabou sem stop, ou o usuário mandou outro pedido no meio:
    // nada fecha nem sai como salvo. O cartão fica aberto ("o /salvar não terminou" ou "não
    // salva") e, na saída, o diálogo volta listando esta sessão.
    if ((r.viuSalvar && r.falhaSalvar) || r.salvarCancelado) {
      pararSalvar(r);
      conferirSair();
      return;
    }
    if (!r.salvarEscrito) {
      if (r.fase === 'salvando' && r.salvarDestaExecucao) {
        // O /salvar já está rodando (o usuário digitou antes): só espera ele terminar.
        r.salvarEscrito = true;
        r.viuSalvar = true;
      } else if (faseSalva(r.fase)) {
        r.viuSalvar = true;
        r.salvarEscrito = true;
      } else if (podeDigitar(s, r)) {
        if (temRascunho(r)) {
          // A conta das teclas erra (imagem colada ou ↑ e depois a voz): quem decide é a tela.
          // Com texto de verdade não digita: avisa no cartão e para a espera.
          const olhou = olharCaixa(s, r, 'conta das teclas diz que há texto', (caixa) => {
            if (caixa !== 'vazia') { desistirPorRascunho(r); return; }
            r.caixa = 0;
            r.rascunho = false;
            conferirSalvar(s, r);
          });
          if (!olhou) desistirPorRascunho(r);
          return;
        }
        digitarSalvar(s, r);
      } else {
        olharSeParou(s, r);
        return;
      }
    }
    if (!r.viuSalvar) { conferirEnter(s, r); return; }
    if (!faseSalva(r.fase)) return;
    if (r.salvando === 'fechar') {
      fechar(s.id);
      return;
    }
    pararSalvar(r);
    conferirSair();
  }

  function conferirSair() {
    if (!sair) return;
    for (const r of rt.values()) if (r.salvando) return;
    const { aoFim } = sair;
    sair = null;
    try { aoFim(); } catch { /* quem sai é o main */ }
  }

  function salvarEFechar(id) {
    const s = sessao(id);
    const r = rt.get(id);
    if (!s || !r || !r.processoVivo) return;
    // Já salvando (ex.: no Salvar todas e sair): o /salvar não é digitado de novo, só passa a fechar.
    if (!r.salvando) r.falhaSalvar = false; // tentativa nova
    r.salvando = 'fechar';
    r.salvandoEm = agora();
    registrar(`salvar ${id}: Salvar e fechar com a sessão em "${estadoDe(s).rotulo}"`);
    conferirSalvar(s, r);
    if (rt.has(id)) emitir();
  }

  // "Não fechar" no menu do cartão: o /salvar digitado segue, o cartão fica. Com a saída em
  // curso, a sessão continua segurando a saída até o /salvar terminar.
  function naoFechar(id) {
    const r = rt.get(id);
    if (!r || r.salvando !== 'fechar') return;
    if (sair) r.salvando = 'sair';
    else pararSalvar(r);
    emitir();
  }

  // Vivas e não salvas: o que o "Salvar todas e sair" espera. A encerrada não conta (sair
  // não fecha o cartão, e sem claude não há /salvar).
  const naoSalvas = () => lista.filter((s) => {
    const r = rt.get(s.id);
    return r && r.processoVivo && !ehSalva(s, r);
  });
  const contarNaoSalvas = () => naoSalvas().length;
  // Não salvas barradas por texto na caixa (o diálogo de saída explica).
  const contarRascunhos = () => naoSalvas().filter((s) => rt.get(s.id).rascunho).length;
  // Não salvas cujo último /salvar não terminou (Esc, recusa, erro da API).
  const contarFalhas = () => naoSalvas().filter((s) => rt.get(s.id).falhaSalvar).length;

  function salvarTodas(aoFim) {
    for (const s of naoSalvas()) {
      const r = rt.get(s.id);
      if (!r.salvando) {
        r.falhaSalvar = false; // tentativa nova
        r.salvando = 'sair';
        r.salvandoEm = agora();
      }
    }
    sair = { aoFim: typeof aoFim === 'function' ? aoFim : () => {} };
    for (const s of [...lista]) {
      const r = rt.get(s.id);
      if (r && r.salvando) conferirSalvar(s, r);
    }
    conferirSair();
    emitir();
  }

  function cancelarSair() {
    sair = null;
    for (const r of rt.values()) if (r.salvando === 'sair') pararSalvar(r);
    emitir();
  }

  function apagarEventos(id) {
    try { fs.rmSync(arquivoDe(id), { force: true }); } catch { /* fica para a limpeza ao abrir */ }
  }

  // Ao abrir: arquivos de eventos de sessões que já não estão na lista (só os <id>.jsonl).
  function limparOrfaos() {
    let nomes = [];
    try { nomes = fs.readdirSync(pastaEventos); } catch { return; }
    const ids = new Set(lista.map((s) => s.id));
    for (const n of nomes) {
      if (ARQUIVO_DE_SESSAO.test(n) && !ids.has(n.slice(0, -'.jsonl'.length))) apagarEventos(n.slice(0, -'.jsonl'.length));
    }
  }

  function retomar(id) {
    const s = sessao(id);
    const r = rt.get(id);
    if (!s || !r || r.processoVivo) return;
    aoRetomar(id); // a tela limpa o terminal antes da saída nova
    iniciar(s);
    emitir();
  }

  // Esquece a conversa salva e abre o claude sem --resume. Os eventos velhos vão junto:
  // sem conversa na lista, o reler pegaria o id morto deles de volta.
  function recomecar(id) {
    const s = sessao(id);
    const r = rt.get(id);
    if (!s || !r || !podeRecomecar(s, r)) return;
    s.claudeSessionId = null;
    delete s.naoSalva; // conversa nova: nada a salvar ainda
    salvar();
    apagarEventos(id);
    aoRetomar(id);
    iniciar(s);
    emitir();
  }

  // Voz: as sessões rodam com o /voice no modo hold (pty.js), que grava enquanto a barra de espaço
  // está apertada e, ao contrário do tap, aceita texto ou imagem já na caixa. Quem segura a tecla
  // é o Atlas: repete o espaço até soltar. Soltou, o claude transcreve no lugar do cursor e envia
  // tudo (3 palavras ou mais). Os espaços repetidos ele mesmo tira da caixa.
  function segurar(s, r) {
    const inicio = agora();
    r.vozTela = '';
    r.vozOuvindo = false;
    r.voz = true;
    r.caixa = null; // até o pedido chegar pelo hook (reler) ou Enter, ⌃C ou ⌃U
    const parar = repetir(() => {
      const passou = agora() - inicio;
      if (!r.pty || passou > MAX_FALA || (!r.vozOuvindo && passou > MS_COMECAR_VOZ)) { soltar(r); return; }
      r.pty.escrever(ESPACO_VOZ);
    }, MS_REPETIR_ESPACO);
    r.segurando = () => { parar(); aoSegurar(false); };
    aoSegurar(true);
    aoVoz();
    r.pty.escrever(ESPACO_VOZ);
  }

  function soltar(r) {
    if (!r.segurando) return false;
    const parar = r.segurando;
    r.segurando = null;
    parar();
    return true;
  }

  // O claude fechou a gravação sozinho (limite, sem áudio): segurar mais abriria outra.
  function vigiarVoz(r, dados) {
    if (!r.segurando) return;
    r.vozTela = (r.vozTela + dados).slice(-2000);
    const texto = r.vozTela.replace(ANSI, '');
    if (/listening…/.test(texto)) r.vozOuvindo = true;
    if (/Transcribing…|No speech detected|No audio detected/.test(texto)) soltar(r);
  }

  // Botão do microfone, ⌘D e Caps Lock: um toque grava, outro para e envia. Não começa com página
  // por cima, sem o claude pronto (diálogo, abrindo, encerrada: o espaço responderia a ele) nem
  // com o /salvar do Atlas na caixa. Devolve se agiu.
  function microfone(id = selecionada) {
    if (id !== selecionada) return false; // a seleção mudou entre a tela e aqui
    const s = sessao(selecionada);
    const r = rt.get(selecionada);
    if (!s || !r || !r.pty || !r.processoVivo || paginaAberta) return false;
    if (soltar(r)) return true;
    if (dialogoNaTela(s) || r.salvando || r.enterPendente) return false;
    r.vistaEm = r.digitadoEm = agora();
    segurar(s, r);
    return true;
  }

  // Botão do maestro: manda /maestro como se o usuário digitasse. Com texto ou imagem na caixa,
  // vai no fim do pedido e tudo segue junto (a skill reconhece). `vazia`: o que a tela mostra.
  // Trabalhando, o claude põe na fila, como qualquer pedido. Aba aberta pelo maestro não comanda.
  function maestro(id, vazia) {
    const s = sessao(id);
    const r = rt.get(id);
    if (id !== selecionada || !s || !r || !r.pty || !r.processoVivo || paginaAberta || s.mae) return false;
    if (dialogoNaTela(s) || r.segurando || r.salvando || r.enterPendente || r.maestro) return false;
    r.maestro = true;
    // O espaço do fim fecha a lista de comandos: com ela aberta, o Enter escolheria um item.
    escrever(id, vazia ? '/maestro ' : ' /maestro ');
    adiar(() => {
      r.maestro = false;
      if (rt.get(id) === r && r.pty && !dialogoNaTela(s)) escrever(id, '\r');
    }, MS_ANTES_DO_ENTER);
    return true;
  }

  // Fecha a gravação da sessão `id`, mesmo que ela já não esteja na frente: soltar envia.
  function pararVoz(id) {
    const r = rt.get(id);
    return Boolean(r) && soltar(r);
  }

  // Esc durante a gravação: o claude fecha o microfone, joga a fala fora e devolve a caixa como
  // estava, sem interromper a resposta. Sem gravação do Atlas não faz nada: o Esc interromperia.
  function cancelarVoz(id) {
    const s = sessao(id);
    const r = rt.get(id);
    if (!s || !r || !soltar(r) || !r.pty || dialogoNaTela(s)) return false;
    r.pty.escrever('\x1b');
    return true;
  }

  function escrever(id, dados) {
    const r = rt.get(id);
    if (!r || !r.pty) return;
    const texto = String(dados);
    r.pty.escrever(texto);
    // Quem digita na sessão está olhando para ela.
    r.digitadoEm = agora();
    if (naTela()) r.vistaEm = r.digitadoEm;
    if (RESPOSTA.test(texto)) r.respostasEm = [...r.respostasEm, agora()].slice(-MAX_RESPOSTAS);
    // Caixa de texto do claude (o rascunho do /salvar). Com um diálogo na tela, nada muda,
    // menos depois de uma pergunta dispensada com Esc.
    const s = sessao(id);
    if (s && (!dialogoNaTela(s) || perguntaDispensada(s, r, texto))) {
      r.caixa = passoCaixa(r.caixa, texto);
      if (r.caixa === 0) r.voz = false;
      if (!temRascunho(r)) r.rascunho = false;
    }
  }

  // Esc sozinho numa pergunta (AskUserQuestion) a dispensa, e o claude redesenha a tela. O
  // cartão só sai de "te fez uma pergunta" com o idle_prompt, 60 s depois, mas o que se digita
  // depois do Esc com saída no terminal já vai para a caixa. Se a pergunta seguia na tela, a
  // conta fica maior que a caixa: o lado seguro (bloqueia o /salvar até Enter, ⌃C ou ⌃U).
  function perguntaDispensada(s, r, texto) {
    const estado = estadoDe(s);
    if (estado.cor !== 'vermelho' || estado.rotulo !== 'te fez uma pergunta') return false;
    if (texto === '\x1b') {
      r.escPerguntaEm = agora();
      return false;
    }
    return r.escPerguntaEm != null && r.escPerguntaEm > estado.desde &&
      r.saidaTerminalEm != null && r.saidaTerminalEm >= r.escPerguntaEm;
  }

  function redimensionar(id, cols, rows) {
    const r = rt.get(id);
    if (!r || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return;
    r.tamanho = [cols, rows];
    if (r.pty) r.pty.redimensionar(cols, rows);
  }

  // Tela recarregada (menu Recarregar a tela): os terminais dela nascem vazios. Uma coluna a
  // menos e de volta faz cada claude redesenhar a conversa (mudança de largura). Sem tamanho
  // conhecido ou já encerrada: fica como está. Devolve quantas sessões foram redesenhadas.
  function redesenharTodas() {
    let n = 0;
    for (const r of rt.values()) {
      if (!r.pty || !r.tamanho || r.tamanho[0] < 2) continue;
      const pty = r.pty;
      const [cols, rows] = r.tamanho;
      pty.redimensionar(cols - 1, rows);
      adiar(() => {
        if (r.pty !== pty) return;
        const [c, l] = r.tamanho || [cols, rows];
        pty.redimensionar(c, l);
      }, 150);
      n++;
    }
    return n;
  }

  function restaurar() {
    lista = carregarLista(arquivoLista, paleta);
    carregada = true;
    try { historico.podar(); } catch { /* fica para a próxima abertura */ }
    limparOrfaos();
    for (const s of lista) {
      if (idValido(s.claudeSessionId)) tokens.anotarConversa(s.id, s.claudeSessionId);
      iniciar(s);
    }
    emitir();
  }

  function encerrarTudo() {
    for (const [id, r] of rt) {
      const s = sessao(id);
      if (s) anotarHistorico(s, r, true);
      rt.delete(id);
      soltar(r);
      if (r.pty) r.pty.matar();
    }
    // Saiu antes de restaurar (ex.: fechou na espera do ambiente): a lista em memória está
    // vazia e gravá-la apagaria as sessões do disco.
    if (carregada || lista.length) salvar();
  }

  function contarAtivas() {
    // "Pronta, você ainda não viu" e "confirme a pasta" são vermelhos sem nada a perder.
    return listar().filter((c) => c.estado.cor === 'amarelo' ||
      (c.estado.cor === 'vermelho' && !SEM_NADA_A_PERDER.has(c.estado.rotulo))).length;
  }

  // Nome dado pelo usuário; vazio ou null volta ao automático (título, pasta ou "Novo").
  function renomear(id, nome) {
    const s = sessao(id);
    if (!s || !rt.has(id)) return;
    const limpo = typeof nome === 'string' ? nome.replace(/\s+/g, ' ').trim().slice(0, MAX_NOME) : '';
    const novo = limpo || null;
    if (novo === s.nome) return;
    s.nome = novo;
    salvar();
    tentarDeNovo(s);
    emitir();
  }

  // Título do terminal (o claude troca a cada quadro do spinner): só grava quando o
  // título limpo muda; genérico ("Claude Code", shell) mantém o anterior.
  function definirTitulo(id, bruto) {
    const s = sessao(id);
    if (!s || !rt.has(id)) return;
    const limpo = limparTitulo(bruto);
    if (!limpo || limpo === s.titulo) return;
    s.titulo = limpo;
    salvar();
    tentarDeNovo(s);
    emitir();
  }

  function trocarCor(id, cor) {
    const s = sessao(id);
    if (!s || !rt.has(id) || !paleta.includes(cor) || s.cor === cor) return;
    s.cor = cor;
    salvar();
    emitir();
  }

  // Grupos

  const listarGrupos = () => grupos.map((g) => ({ ...g }));

  function gravarGrupos(nova) {
    G.salvarGrupos(caminhoGrupos, nova);
    grupos = nova;
  }

  // Erro('nome inválido') para nome vazio, longo ou repetido.
  function criarGrupo(nome) {
    const r = G.criarGrupo(grupos, nome);
    gravarGrupos(r.lista);
    emitir();
    return { ...r.grupo };
  }

  function renomearGrupo(id, nome) {
    if (!grupoExiste(id)) throw new Error('grupo não encontrado');
    gravarGrupos(G.renomearGrupo(grupos, id, nome));
    emitir();
  }

  function descreverGrupo(id, descricao) {
    if (!grupoExiste(id)) throw new Error('grupo não encontrado');
    gravarGrupos(G.descreverGrupo(grupos, id, descricao));
    emitir();
  }

  // As sessões do grupo vão para "Sem grupo"; as fechadas se acertam ao reabrir.
  function apagarGrupo(id) {
    if (!grupoExiste(id)) return;
    gravarGrupos(G.apagarGrupo(grupos, id));
    let mudou = false;
    for (const s of lista) {
      if (s.grupoId === id) { s.grupoId = null; mudou = true; }
    }
    if (mudou) salvar();
    emitir();
  }

  // Escolha do usuário (grupo ou "Sem grupo"): a classificação nunca mais mexe nesta sessão.
  function moverParaGrupo(sessaoId, grupoId) {
    const s = sessao(sessaoId);
    if (!s || !rt.has(sessaoId)) return;
    if (grupoId !== null && !grupoExiste(grupoId)) return;
    s.grupoId = grupoId;
    s.grupoManual = true;
    salvar();
    emitir();
  }

  // Fechadas

  function gravarFechadas(nova) {
    fechadas = nova;
    try { F.salvarFechadas(caminhoFechadas, fechadas); } catch { /* segue em memória */ }
    try { aoFechadas(listarFechadas()); } catch { /* o menu se refaz na próxima */ }
  }

  const listarFechadas = () => fechadas.map((f) => ({
    id: f.id, nome: nomeDoCartao(f, casa), cor: f.cor, grupoId: f.grupoId == null ? null : f.grupoId, fechadaEm: f.fechadaEm,
  }));

  // Sem id, a mais nova. Volta com a conversa (--resume), o nome, a cor e o grupo de antes
  // (grupo apagado nesse meio tempo: Sem grupo). Devolve o id, que fica selecionado, ou null.
  function reabrirFechada(id) {
    if (!carregada) return null; // ver nova()
    const alvo = id === undefined || id === null ? (fechadas[0] && fechadas[0].id) : id;
    if (typeof alvo !== 'string') return null;
    const r = F.retirarFechada(fechadas, alvo);
    if (!r.sessao) return null;
    // A conversa já está aberta noutro cartão (retomada nele): mostra esse, sem outro --resume.
    const aberta = lista.find((s) => s.claudeSessionId === r.sessao.claudeSessionId && rt.has(s.id));
    if (aberta) {
      gravarFechadas(r.lista);
      selecionar(aberta.id);
      return aberta.id;
    }
    const f = F.limparGrupoInexistente(r.sessao, grupos);
    let novoId = f.id;
    while (lista.some((s) => s.id === novoId)) novoId = gerarId();
    const s = {
      id: novoId,
      pasta: f.pasta,
      criadoEm: typeof f.criadoEm === 'number' ? f.criadoEm : agora(),
      claudeSessionId: f.claudeSessionId,
      nome: typeof f.nome === 'string' && f.nome ? f.nome : null,
      titulo: typeof f.titulo === 'string' && f.titulo ? f.titulo : null,
      cor: paleta.includes(f.cor) ? f.cor : paleta[0],
      grupoId: typeof f.grupoId === 'string' ? f.grupoId : null,
      grupoManual: f.grupoManual === true,
      classificada: f.classificada === 1 || f.classificada === 2 ? f.classificada : 0,
    };
    // Fechada sem a marca (de antes desta versão) volta não salva: o lado seguro.
    if (f.salva !== true) s.naoSalva = true;
    lista.push(s);
    salvar();
    gravarFechadas(r.lista);
    iniciar(s);
    // A reaberta fica selecionada (como no Chrome). O main manda a tela mostrar o mesmo id.
    selecionar(s.id);
    return s.id;
  }

  // Estatísticas

  // As horas saem na hora; os tokens, depois de ler as conversas (a primeira vez demora mais).
  async function estatisticasComTokens(dias) {
    await tokens.atualizar();
    return estatisticas(dias, true);
  }

  function estatisticas(dias, comTokens = false) {
    if (!DIAS_ESTATISTICAS.has(dias)) throw new Error('dias deve ser 7 ou 30');
    const ate = agora();
    const desde = ate - dias * DIA;
    // Sessão conhecida (aberta ou nas fechadas): vale o grupo e o nome de agora.
    const conhecida = (sid) => lista.find((s) => s.id === sid) || fechadas.find((f) => f.id === sid);
    const nomesGrupos = new Map(grupos.map((g) => [g.id, g.nome]));
    const usados = comTokens ? tokens.porSessao(desde, ate) : new Map();
    return resumir(historico.ler(desde), {
      desde,
      ate,
      grupoAtual: (sid) => { const s = conhecida(sid); return s ? (s.grupoId == null ? null : s.grupoId) : undefined; },
      nomeAtual: (sid) => { const s = conhecida(sid); return s ? nomeDoCartao(s, casa) : undefined; },
      nomesGrupos,
      tokensDe: (sid) => usados.get(sid),
    });
  }

  // Número do Dock: todos os vermelhos, inclusive "confirme a pasta" e "não viu".
  const contarVermelhos = () => contarVermelhosDe(listar());

  // Configurações

  const lerConfig = () => ({ ...config });

  function definirConfig(cfg) {
    // Campo ausente mantém o valor atual; tamanho fora de 10 a 24 é recusado.
    if (cfg && cfg.tamanhoFonte !== undefined && !tamanhoFonteValido(cfg.tamanhoFonte)) throw new Error('tamanho inválido');
    const novo = {
      classificar: cfg && cfg.classificar !== undefined ? cfg.classificar !== false : config.classificar,
      tamanhoFonte: cfg && cfg.tamanhoFonte !== undefined ? cfg.tamanhoFonte : (config.tamanhoFonte || FONTE_PADRAO),
      mostrarCincoHoras: cfg && cfg.mostrarCincoHoras !== undefined ? cfg.mostrarCincoHoras !== false : config.mostrarCincoHoras !== false,
    };
    salvarConfig(caminhoConfig, novo);
    config = novo;
  }

  return {
    listar, nova, selecionar, fechar, retomar, recomecar, escrever, microfone, maestro, pararVoz, cancelarVoz, redimensionar, marcarFoco, marcarPagina,
    restaurar, redesenharTodas, reenviar: () => emitir(), encerrarTudo, contarAtivas, aoMudarEventos, recalcular, renomear, definirTitulo, trocarCor,
    listarGrupos, criarGrupo, renomearGrupo, descreverGrupo, apagarGrupo, moverParaGrupo, listarFechadas, reabrirFechada,
    estatisticas, estatisticasComTokens, contarVermelhos, lerConfig, definirConfig,
    novaFilha, mandarFilha, fecharFilha,
    salvarEFechar, naoFechar, contarNaoSalvas, contarRascunhos, contarFalhas, salvarTodas, cancelarSair,
  };
}

module.exports = { criarGerente, textoConfirmacao, ultimasLinhas, contarVermelhosDe };
