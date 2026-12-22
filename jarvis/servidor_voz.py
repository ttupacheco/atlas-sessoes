#!/usr/bin/env python3
"""Jarvis: servico local de voz, com o modelo sempre carregado. Voz em ~/.claude/jarvis/voz:
  Clara  Qwen3-TTS imitando vozes/clara.wav (voz artificial); fala enquanto ainda gera.
  Dora   Kokoro, mais leve. E tambem a reserva se a Clara falhar.

Roda pelo launchd (com.atlas.jarvis-voz) com o Python de ~/.claude/jarvis/.venv.
Escuta so em 127.0.0.1.
  POST /fila   {"texto", "turno", "final", "troca"}: fala em ordem. Turno novo corta o anterior;
               a fala final tira da fila as frases do meio que ainda nao comecaram, e troca
               tira todas as que nao comecaram.
  POST /parar  cala agora e esvazia a fila.
  POST /falar  texto puro (formato antigo): corta o que houver e fala.
"""
import json, os, re, subprocess, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORTA = int(os.environ.get("JARVIS_PORTA") or 47700)
BASE = os.environ.get("JARVIS_BASE") or os.path.expanduser("~/.claude/jarvis")
MODELOS = {"dora": "mlx-community/Kokoro-82M-bf16", "clara": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-4bit"}
AQUECER = "\0aquecer"
VOZ = "pf_dora"  # no Kokoro
VELOCIDADE = 1.05
FOLGA = 1.1  # s de audio antes da Clara comecar (dois pedacos de 0,6)


class Fila:
    """gerar(texto) -> audio ou None; tocar(audio) -> processo com poll/terminate/wait;
    ao_fim() roda quando a fala acaba ou e cortada."""

    def __init__(self, gerar, tocar, ao_fim=lambda: None):
        self.gerar, self.tocar, self.ao_fim = gerar, tocar, ao_fim
        self.cond = threading.Condition()
        self.itens, self.turno, self.corte, self.player = [], None, 0, None
        threading.Thread(target=self._rodar, daemon=True).start()

    def _cortar(self):
        self.itens.clear()
        self.corte += 1
        if self.player and self.player.poll() is None:
            self.player.terminate()

    def parar(self):
        with self.cond:
            self._cortar()

    def por(self, texto, turno=None, final=True, troca=False):
        with self.cond:
            if turno is None or turno != self.turno:
                self._cortar()
                self.turno = turno
            if troca:
                self.itens = []
            elif final:
                self.itens = [i for i in self.itens if i[1]]
            self.itens.append((texto, final))
            self.cond.notify()

    def _rodar(self):
        while True:
            with self.cond:
                while not self.itens:
                    self.cond.wait()
                texto, _ = self.itens.pop(0)
                corte = self.corte
            try:
                audio = self.gerar(texto)
                with self.cond:
                    if audio is None or corte != self.corte:
                        continue  # calado enquanto gerava
                # Fora da trava: abrir um fone Bluetooth demora, e /fila e /parar nao podem esperar.
                player = self.tocar(audio)
                with self.cond:
                    self.player = player
                    if corte != self.corte:
                        player.terminate()
                try:
                    player.wait()
                finally:
                    self.ao_fim()
            except Exception as e:  # uma fala com erro nao derruba as proximas
                print("fala:", repr(e), flush=True)


def taxa_do_fone():
    """Taxa (Hz) da saida de som do Mac se for Bluetooth; None em outro aparelho ou erro."""
    import ctypes
    try:
        ca = ctypes.CDLL("/System/Library/Frameworks/CoreAudio.framework/CoreAudio")

        def ler(objeto, seletor, valor):
            onde = (ctypes.c_uint32 * 3)(int.from_bytes(seletor, "big"), int.from_bytes(b"glob", "big"), 0)
            n = ctypes.c_uint32(ctypes.sizeof(valor))
            if ca.AudioObjectGetPropertyData(ctypes.c_uint32(objeto), onde, 0, None, ctypes.byref(n), ctypes.byref(valor)):
                raise OSError(seletor)
            return valor.value

        saida = ler(1, b"dOut", ctypes.c_uint32())
        if ler(saida, b"tran", ctypes.c_uint32()) != int.from_bytes(b"blue", "big"):
            return None
        return ler(saida, b"nsrt", ctypes.c_double())
    except Exception:
        return None


def esperar_fone(taxa=taxa_do_fone, limite=3.5, passo=0.05):
    """Com o microfone do fone aberto, o som cai para qualidade de ligacao (24 kHz) e leva ~2,3 s
    para voltar depois que ele fecha (medido em 21/12 nos AirPods). Falar antes sai com ruido.
    Com o microfone preso por outro app (uma chamada), desiste no limite e fala assim mesmo."""
    comeco = time.monotonic()
    while (t := taxa()) is not None and t < 44100 and time.monotonic() - comeco < limite:
        time.sleep(passo)
    return time.monotonic() - comeco


PASSO_MS = 50


def volumes(audio, taxa):
    n = max(1, int(taxa * PASSO_MS / 1000))
    return [float((audio[i:i + n] ** 2).mean()) ** 0.5 for i in range(0, len(audio), n)]


def escala(v):
    """Volumes de 0 a 1, um a cada PASSO_MS, para a onda sonora do Atlas."""
    # Cheio = 85% dos trechos com voz ficam abaixo: um pico isolado nao achata o resto.
    voz = sorted(x for x in v if x > max(v) * 0.05)
    topo = voz[int(len(voz) * 0.85)] if voz else 1
    return [round(min(1.0, x / topo), 2) for x in v]


def niveis(audio, taxa):
    return escala(volumes(audio, taxa))


def gravar_fala(t, valores):
    temp = os.path.join(BASE, ".fala.tmp")
    with open(temp, "w") as f:
        json.dump({"t": t, "passo": PASSO_MS, "niveis": valores}, f)
    os.replace(temp, os.path.join(BASE, "fala.json"))


def apagar_fala():
    try:
        os.remove(os.path.join(BASE, "fala.json"))
    except OSError:
        pass


def criar_pedido(fila):
    class Pedido(BaseHTTPRequestHandler):
        def responder(self, codigo):
            self.send_response(codigo)
            self.end_headers()

        def do_POST(self):
            if self.headers.get("Origin"):  # pagina da web nao fala pelo Jarvis
                return self.responder(403)
            if self.path not in ("/fila", "/parar", "/falar"):
                return self.responder(404)
            try:
                corpo = self.rfile.read(min(int(self.headers.get("Content-Length", 0)), 8000)).decode("utf-8", "ignore")
                if self.path == "/parar":
                    fila.parar()
                elif self.path == "/falar":
                    if corpo.strip():
                        fila.por(corpo.strip())
                else:
                    d = json.loads(corpo)
                    texto = str(d.get("texto") or "").strip()
                    if texto:
                        fila.por(texto, d.get("turno"), bool(d.get("final")), bool(d.get("troca")))
            except (ValueError, AttributeError):
                return self.responder(400)
            self.responder(204)

        def do_GET(self):  # saude
            self.responder(200)
            self.wfile.write(b"ok")

        def log_message(self, *a):
            pass

    return Pedido


class TocadorAoVivo:
    """Toca pedacos de audio conforme sao gerados. wait() roda na thread da fila e e ela quem
    puxa o gerador; terminate() vem de outra thread e cala na hora. abrir(callback) -> saida."""

    def __init__(self, pedacos, taxa, abrir, ao_chegar=lambda p: None, folga=0.0, previsto=0.0):
        """folga: segundos de audio guardados antes de comecar, e de novo se faltar no meio.
        previsto: duracao estimada da fala; com o Mac lento, a folga cresce para ela caber."""
        self.folga, self.previsto, self.inicio, self.parou_em = folga, previsto, None, None
        self.pedacos, self.taxa, self.ao_chegar = pedacos, taxa, ao_chegar
        self.juntando, self.buracos = True, 0
        self.trava = threading.Lock()
        self.blocos, self.acabou_de_gerar = [], False
        self.fim, self.cortado = threading.Event(), False
        self.ao_fechar = lambda: None
        self.saida = abrir(self._encher)

    def _encher(self, quadro):
        """quadro: vetor a preencher, chamado pelo som."""
        feito = 0
        with self.trava:
            while not self.juntando and feito < len(quadro) and self.blocos and not self.cortado:
                b = self.blocos[0]
                n = min(len(b), len(quadro) - feito)
                quadro[feito:feito + n] = b[:n]
                feito += n
                if n == len(b):
                    self.blocos.pop(0)
                else:
                    self.blocos[0] = b[n:]
            vazio = not self.blocos and self.acabou_de_gerar
            if not self.juntando and feito < len(quadro) and not self.acabou_de_gerar and not self.cortado:
                self.juntando = True  # faltou audio: uma pausa so, em vez de picotar
                self.buracos += 1
                self.parou_em = time.time()
        quadro[feito:] = 0
        if vazio and feito == 0:
            self.fim.set()

    def _soltar(self):
        # Com a trava. inicio = quando o som comecou, empurrado pelas pausas (a onda segue a voz).
        self.juntando = False
        agora = time.time()
        self.inicio = agora if self.inicio is None else self.inicio + agora - (self.parou_em or agora)

    def _minimo(self, gerado, ritmo):
        falta = max(0.0, self.previsto - gerado)
        if not ritmo or ritmo >= 1.05 or not falta:
            return self.folga
        return max(self.folga, min(8.0, falta * (1 / ritmo - 1) * 1.2 + 0.5))

    def poll(self):
        return 0 if self.fim.is_set() else None

    def terminate(self):
        self.cortado = True
        self.fim.set()

    def wait(self):
        duracao = primeiro = 0.0
        comeco = time.monotonic()
        try:
            for p in self.pedacos:
                if self.cortado:
                    break
                duracao += len(p) / self.taxa
                primeiro = primeiro or duracao  # ja veio pronto: nao conta no ritmo
                gasto = time.monotonic() - comeco
                ritmo = (duracao - primeiro) / gasto if duracao > primeiro and gasto > 0 else None
                with self.trava:
                    self.blocos.append(p)
                    if self.juntando and sum(map(len, self.blocos)) / self.taxa >= self._minimo(duracao, ritmo):
                        self._soltar()
                self.ao_chegar(p)
        finally:
            with self.trava:
                self.acabou_de_gerar = True
                if self.juntando:
                    self._soltar()
            if duracao and not self.cortado:
                self.ao_chegar(None)  # fala curta, solta so agora: a onda ainda nao foi gravada
            try:
                # Teto: se o aparelho de som sumir no meio, a fila nao fica presa.
                self.fim.wait(duracao + 5)
                if not self.cortado:
                    time.sleep(min(1.0, self.saida.latency))  # o fim ainda esta no aparelho
            finally:
                self.ao_fechar()
                self.saida.abort()
                self.saida.close()
                fechar = getattr(self.pedacos, "close", None)
                if fechar:
                    fechar()


def main():
    os.environ.setdefault("HF_HUB_OFFLINE", "1")  # modelos ja baixados: sobe sem internet
    import itertools
    import numpy as np
    import mlx.core as mx
    import sounddevice as sd
    from mlx_audio.tts.utils import load_model
    from mlx_audio.audio_io import write as audio_write

    mx.set_cache_limit(512 * 1024 * 1024)
    wav = os.path.join(BASE, "fala.wav")
    modelos = {}

    def modelo(nome):
        if nome not in modelos:
            modelos[nome] = load_model(model_path=MODELOS[nome])
        return modelos[nome]

    def voz_escolhida():
        try:
            with open(os.path.join(BASE, "voz"), encoding="utf-8") as f:
                return "clara" if f.read().strip().lower() == "clara" else "dora"
        except OSError:
            return "dora"

    def gerar_dora(texto):
        # Uma frase por linha: o Kokoro em portugues corta texto longo sem quebra.
        texto = re.sub(r"(?<=[.!?…])\s+", "\n", texto.strip())
        m = modelo("dora")
        partes = [np.array(r.audio) for r in m.generate(text=texto, voice=VOZ, lang_code="p", speed=VELOCIDADE)
                  if r.audio.size]
        return (np.concatenate(partes), m.sample_rate) if partes else None

    def gerar_clara(texto):
        m = modelo("clara")
        exemplo = os.path.join(BASE, "vozes", "clara")
        with open(exemplo + ".txt", encoding="utf-8") as f:
            dito = f.read().strip()
        mx.random.seed(7)
        # Teto de tamanho: o modelo as vezes nao acha o fim e falaria sem parar.
        fala = m.generate(text=texto, ref_audio=exemplo + ".wav", ref_text=dito, lang_code="portuguese",
                          stream=True, streaming_interval=0.6, max_tokens=max(75, len(texto) * 2))
        pedacos = (np.array(r.audio).astype(np.float32).reshape(-1) for r in fala)
        primeiro = next(pedacos, None)  # so volta quando ja ha o que tocar
        # Portugues falado: uns 13 caracteres por segundo.
        return (itertools.chain([primeiro], pedacos), m.sample_rate, len(texto) / 13) if primeiro is not None else None

    def gerar(texto):
        if voz_escolhida() == "clara":
            try:
                return gerar_clara(texto)
            except Exception as e:
                print("clara:", repr(e), "(foi a Dora)", flush=True)
        return gerar_dora(texto)

    def tocar_dora(audio, taxa):
        audio_write(wav, audio, taxa)
        player = subprocess.Popen(["afplay", wav])
        try:
            gravar_fala(int(time.time() * 1000), niveis(audio, taxa))
        except Exception as e:  # sem a onda, mas com a voz
            print("onda:", repr(e), flush=True)
        return player

    def tocar_clara(pedacos, taxa, previsto):
        vistos, atrasos = [], [0]

        def abrir(encher):
            sd._terminate()  # rele os aparelhos: o fone pode ter entrado ou saido
            sd._initialize()
            def chamada(q, n, t, estado):
                if estado.output_underflow:
                    atrasos[0] += 1
                encher(q[:, 0])

            saida = sd.OutputStream(samplerate=taxa, channels=1, dtype="float32", latency=0.25, callback=chamada)
            saida.start()
            return saida

        def ao_chegar(p):
            try:
                if p is not None:
                    vistos.extend(volumes(p, taxa))
                if tocador.inicio and not tocador.cortado:
                    gravar_fala(int((tocador.inicio + tocador.saida.latency) * 1000 - 100), escala(vistos))
            except Exception as e:
                print("onda:", repr(e), flush=True)

        def fechar():
            # Para achar a causa se a voz picotar: som que faltou e atraso do aparelho.
            if tocador.buracos or atrasos[0]:
                nome = sd.query_devices(kind="output")["name"]
                print(time.strftime("%d/%m %H:%M:%S"), f"picotou: {tocador.buracos} buracos, {atrasos[0]} atrasos, {nome}", flush=True)

        tocador = TocadorAoVivo(pedacos, taxa, abrir, ao_chegar, FOLGA, previsto)
        tocador.ao_fechar = fechar
        return tocador

    def tocar(fala):
        subprocess.run(["killall", "say"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        espera = esperar_fone()
        if espera > 0.1:
            print(time.strftime("%d/%m %H:%M:%S"), f"fone: esperou {espera:.1f} s", flush=True)
        return (tocar_dora if isinstance(fala[0], np.ndarray) else tocar_clara)(*fala)

    apagar_fala()  # sobra de uma queda

    def aquecer_e_gerar(texto, pronto=[False]):
        # O aquecimento roda na thread da fila, a mesma das falas.
        if not pronto[0]:
            pronto[0] = True
            fala = gerar("Ok, vamos lá.")
            if fala and not isinstance(fala[0], np.ndarray):
                for _ in fala[0]:
                    pass
        return gerar(texto) if texto != AQUECER else None

    fila = Fila(aquecer_e_gerar, tocar, apagar_fala)
    fila.por(AQUECER)
    ThreadingHTTPServer(("127.0.0.1", PORTA), criar_pedido(fila)).serve_forever()


if __name__ == "__main__":
    main()
