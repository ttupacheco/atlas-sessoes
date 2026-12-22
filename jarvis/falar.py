#!/usr/bin/env python3
"""Jarvis em modo conversa (gatilhos do Claude Code).

UserPromptSubmit: cala a fala anterior e entrega ao Claude a instrucao do jeito de falar.
MessageDisplay (em segundo plano): o texto chega enquanto o Claude escreve; fala o primeiro
paragrafo de cada mensagem assim que ele termina, sem esperar o resto da resposta.
PreToolUse (em segundo plano) e Stop: reserva, falam so o que ainda nao foi dito. O Stop fala
tambem a pergunta do fim.

So age com ~/.claude/jarvis/ligado. Dentro do Atlas, so fala a sessao aberta na frente
(o Atlas grava o id dela em ~/.claude/jarvis/frente). Nunca atrapalha o Claude: erro = silencio.
"""
import fcntl, hashlib, json, os, re, subprocess, sys, time, urllib.error, urllib.request

BASE = os.environ.get("JARVIS_BASE") or os.path.expanduser("~/.claude/jarvis")
PORTA = int(os.environ.get("JARVIS_PORTA") or 47700)
MAX_MEIO, MAX_FINAL = 180, 320

INSTRUCAO = """Modo Jarvis ligado: o usuário está conversando com você por voz, e parte da sua resposta é lida em voz alta. Vale só enquanto este aviso aparecer junto do pedido.
- Responda como numa conversa entre duas pessoas: direto, natural, sem tom de relatório. A fala tem uma ou duas frases curtas, até umas trinta palavras.
- Diga só o principal, com no máximo dois números, e deixe a pessoa puxar o resto. Ressalva que muda a conclusão vai na fala; a secundária, na tela.
- Só o primeiro parágrafo da resposta final é falado, mais a última frase se for uma pergunta. Comece por ele, em texto corrido, sem título, lista, link, caminho de arquivo ou código.
- Escreva nesse parágrafo números do jeito que se fala (por exemplo, "uns doze mil reais").
- Se precisar de tabela, lista ou detalhe, ponha depois do primeiro parágrafo e diga nele que está na tela.
- Se for usar ferramentas, escreva antes da primeira uma frase curta dizendo o que vai ver. Depois, só fale de novo quando achar algo que importa. Não narre cada passo.
- Pergunte algo no fim só quando a resposta mudar o que você vai fazer. Não termine toda fala com uma oferta.
- O pedido pode ter vindo de transcrição de voz: se uma palavra parecer trocada, use o contexto; se a dúvida mudar o resultado, pergunte.
- A conversa não muda as regras de confirmação, de cuidado nem de precisão. Incerteza e erro continuam sendo ditos."""


def ler(nome):
    try:
        with open(os.path.join(BASE, nome), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return None


def deve_falar(dados):
    if not os.path.exists(os.path.join(BASE, "ligado")) or dados.get("agent_id"):
        return False
    # Claude rodado por script (claude -p, SDK): ninguem esta conversando com ele.
    if os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk") and not os.environ.get("JARVIS_TESTE"):
        return False
    sessao = os.environ.get("ATLAS_SESSAO_ID")
    frente = ler("frente")
    # Sem o arquivo (Atlas antigo) ou fora do Atlas, fala como antes.
    return not sessao or frente is None or frente == sessao


def gravando():
    """O Atlas renova o arquivo com o microfone aberto (a cada 5 s, ou 1 min se a janela esta coberta); velho = o Atlas caiu."""
    try:
        return time.time() - os.path.getmtime(os.path.join(BASE, "gravando")) < 15
    except OSError:
        return False


def limpar(t):
    t = re.sub(r"```.*?(```|$)", "", t, flags=re.S)
    t = re.sub(r"!?\[([^\]]+)\]\([^)]+\)", r"\1", t)
    t = re.sub(r"https?://\S+", "", t)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"^\s*([-•*]|\d+\.)\s+", "", t, flags=re.M)
    t = re.sub(r"[*_#>|]", "", t)
    t = re.sub("[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F]", "", t)
    return re.sub(r"\s+", " ", t).strip()


def cortar(t, maximo):
    if len(t) <= maximo:
        return t
    c = t[:maximo]
    fim = max(c.rfind(s) for s in (". ", "? ", "! "))
    return c[:fim + 1] if fim > 40 else c.rsplit(" ", 1)[0] + "..."


def paragrafos(texto):
    texto = re.sub(r"```.*?(```|$)", "", texto, flags=re.S)
    blocos = (b.strip() for b in re.split(r"\n\s*\n", texto))
    return [p for p in (limpar(b) for b in blocos if b and not b.startswith(("#", "|", ">", "---"))) if p]


def fala_do_meio(texto):
    ps = paragrafos(texto)
    return cortar(ps[0], MAX_MEIO) if ps else ""


def fala_final(texto):
    """(comeco, pergunta do fim), cada um vazio se nao houver."""
    ps = paragrafos(texto)
    if not ps:
        return "", ""
    fala = cortar(ps[0], MAX_FINAL)
    if len(ps) > 1 and ps[-1].endswith("?"):
        pergunta = re.split(r"(?<=[.!?])\s+", ps[-1])[-1]
        if len(pergunta) <= 200 and pergunta not in fala:
            return fala, pergunta
    return fala, ""


def primeiro_pronto(pedacos):
    """Primeiro paragrafo da mensagem se ja terminou de ser escrito; senao None.
    pedacos: {"0": [texto, ultimo], ...}; chegam fora de ordem."""
    texto, i, ultimo = "", 0, False
    while str(i) in pedacos and not ultimo:
        parte, ultimo = pedacos[str(i)]
        texto, i = texto + parte, i + 1
    fim = len(texto) if ultimo else max((m.end() for m in re.finditer(r"\n[ \t]*\n", texto)), default=0)
    ps = paragrafos(texto[:fim])
    # Bloco de codigo ainda aberto: o que vem depois dele e que seria o comeco.
    return ps[0] if ps and (ultimo or texto[:fim].count("```") % 2 == 0) else None


def marca(t):
    return hashlib.sha1(t.encode("utf-8")).hexdigest()[:16]


class Estado:
    """Estado da sessao com trava: gatilhos da mesma sessao rodam ao mesmo tempo."""

    def __init__(self, sessao):
        pasta = os.path.join(BASE, "estado")
        os.makedirs(pasta, exist_ok=True)
        nome = re.sub(r"[^A-Za-z0-9-]", "", str(sessao or "")) or "sem-id"
        self.caminho = os.path.join(pasta, nome + ".json")

    def __enter__(self):
        self.f = open(self.caminho, "a+", encoding="utf-8")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        self.f.seek(0)
        try:
            self.d = json.loads(self.f.read())
        except ValueError:
            self.d = {"turno": "", "inicio": None, "ditos": [], "fechado": False}
        return self.d

    def __exit__(self, *a):
        self.f.seek(0)
        self.f.truncate()
        json.dump(self.d, self.f)
        self.f.close()


def pedir(caminho, corpo=None, limite=1):
    req = urllib.request.Request(f"http://127.0.0.1:{PORTA}{caminho}", method="POST",
                                 data=json.dumps(corpo or {}).encode("utf-8"),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=limite) as r:
        return r.status == 204


def calar():
    subprocess.run(["killall", "say"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        pedir("/parar")
    except Exception:
        pass


def dizer(texto, turno, final, troca=False):
    """troca: tira da fila as frases que ainda nao comecaram (ficaram velhas)."""
    if gravando():
        return  # a voz entraria no microfone; o texto esta na tela
    voz = ler("voz") or "Luciana"
    if voz.lower() in ("clara", "dora"):  # as vozes do servidor_voz.py
        try:
            if pedir("/fila", {"texto": texto, "turno": turno, "final": final, "troca": troca}, 3):
                return
            voz = "Luciana"
        except Exception as e:
            # Lento nao e fora do ar: ele pode ter aceitado, e o say falaria por cima.
            if isinstance(getattr(e, "reason", e), TimeoutError):
                return
            voz = "Luciana"
    if final:  # sem o servico nao ha fila: so a fala final, pelo say
        subprocess.run(["killall", "say"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.Popen(["say", "-v", voz, "--", texto], stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)


def textos_antes(transcricao, inicio, ferramenta_id):
    """Textos da conversa principal desde o pedido ate a ferramenta, e se ela ja apareceu."""
    textos = []
    try:
        with open(transcricao, "rb") as f:
            tamanho = os.fstat(f.fileno()).st_size
            f.seek(inicio if inicio is not None and inicio <= tamanho else max(0, tamanho - 200000))
            linhas = f.read().split(b"\n")
    except OSError:
        return [], False
    for l in linhas:
        try:
            d = json.loads(l)
        except ValueError:
            continue
        if not isinstance(d, dict) or d.get("type") != "assistant" or d.get("isSidechain"):
            continue
        for c in (d.get("message") or {}).get("content") or []:
            if not isinstance(c, dict):
                continue
            if c.get("type") == "text" and c.get("text", "").strip():
                textos.append(c["text"])
            elif c.get("type") == "tool_use" and c.get("id") == ferramenta_id:
                return textos, True
    return textos, False


def no_pedido(dados):
    calar()
    try:
        inicio = os.path.getsize(dados.get("transcript_path") or "")
    except OSError:
        inicio = 0
    with Estado(dados.get("session_id")) as e:
        e.update(turno=f"{dados.get('session_id')}:{time.time_ns()}", inicio=inicio, ditos=[], falados=[], msgs={}, fechado=False)
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
                                             "additionalContext": INSTRUCAO}}, ensure_ascii=False))


def na_ferramenta(dados, espera=2.0):
    with Estado(dados.get("session_id")) as e:
        turno, inicio, fechado = e["turno"], e["inicio"], e["fechado"]
    if not turno or fechado:
        return
    limite = time.monotonic() + espera
    while True:
        textos, achou = textos_antes(dados.get("transcript_path") or "", inicio, dados.get("tool_use_id"))
        if achou or time.monotonic() > limite:
            break
        time.sleep(0.1)
    if not textos or not achou:
        return
    with Estado(dados.get("session_id")) as e:
        # Enquanto esperava: pedido novo ou resposta ja terminada. A frase perdeu a vez.
        if e["turno"] != turno or e["fechado"]:
            return
        marcas = [marca(t.strip()) for t in textos]
        nova = marcas[-1] not in e["ditos"]
        e["ditos"] = marcas
        fala = fala_do_meio(textos[-1]) if nova else ""
        if fala and inedita(e, textos[-1]) and deve_falar(dados):
            dizer(fala, turno, False)


def inedita(e, texto):
    """Marca o primeiro paragrafo como falado; False se ja tinha sido."""
    ps = paragrafos(texto)
    m = marca(ps[0]) if ps else ""
    falados = e.setdefault("falados", [])
    if not m or m in falados:
        return False
    falados.append(m)
    return True


def na_escrita(dados):
    with Estado(dados.get("session_id")) as e:
        msg = str(dados.get("message_id") or "")
        msgs = e.setdefault("msgs", {})
        if not e["turno"] or e["fechado"] or not msg or msgs.get(msg) == "dita":
            return
        pedacos = msgs.setdefault(msg, {})
        pedacos[str(dados.get("index") or 0)] = [str(dados.get("delta") or ""), bool(dados.get("final"))]
        fala = primeiro_pronto(pedacos)
        if fala is None:
            return
        msgs[msg] = "dita"
        if inedita(e, fala):
            dizer(cortar(fala, MAX_FINAL), e["turno"], False, True)


def no_fim(dados):
    texto = (dados.get("last_assistant_message") or "").strip()
    with Estado(dados.get("session_id")) as e:
        ja_fechado = e["fechado"]
        e["fechado"] = True
        if not e["turno"]:
            e["turno"] = f"{dados.get('session_id')}:{time.time_ns()}"
        comeco, pergunta = fala_final(texto)
        if ja_fechado:
            e["falados"] = []  # outra resposta sem pedido novo (tarefa em segundo plano)
        if comeco and inedita(e, texto):
            dizer(" ".join(p for p in (comeco, pergunta) if p), e["turno"], True)
        elif pergunta:
            dizer(pergunta, e["turno"], False)  # o comeco ja foi dito, ou esta na fila


def main():
    dados = json.load(sys.stdin)
    acao = {"UserPromptSubmit": no_pedido, "MessageDisplay": na_escrita, "PreToolUse": na_ferramenta, "Stop": no_fim}.get(
        dados.get("hook_event_name", "Stop"))
    if acao and deve_falar(dados):
        acao(dados)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
