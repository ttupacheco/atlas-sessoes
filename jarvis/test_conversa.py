import contextlib, io, json, os, tempfile, threading, time, unittest
from unittest import mock
import numpy as np
import falar, servidor_voz


class Player:
    def __init__(self): self.fim = threading.Event(); self.cortado = False
    def poll(self): return 0 if self.fim.is_set() else None
    def terminate(self): self.cortado = True; self.fim.set()
    def wait(self): self.fim.wait(5)


def ate(cond):
    lim = time.monotonic() + 2
    while not cond() and time.monotonic() < lim: time.sleep(0.005)
    return cond()


class TestFila(unittest.TestCase):
    def setUp(self):
        self.tocadas, self.players = [], []
        def tocar(a):
            p = Player(); self.players.append(p); self.tocadas.append(a); return p
        self.f = servidor_voz.Fila(lambda t: t, tocar)

    def test_mesma_resposta_em_ordem_sem_cortar(self):
        self.f.por("a", "1", False); self.assertTrue(ate(lambda: self.tocadas == ["a"]))
        self.f.por("b", "1", True); time.sleep(0.05)
        self.assertEqual(self.tocadas, ["a"]); self.assertFalse(self.players[0].cortado)
        self.players[0].fim.set(); self.assertTrue(ate(lambda: self.tocadas == ["a", "b"]))

    def test_final_descarta_meio_que_nao_comecou(self):
        self.f.por("a", "1", False); ate(lambda: self.tocadas)
        self.f.por("b", "1", False); self.f.por("fim", "1", True)
        self.players[0].fim.set(); self.assertTrue(ate(lambda: self.tocadas == ["a", "fim"]))

    def test_troca_descarta_so_o_que_nao_comecou(self):
        self.f.por("a", "1", False); ate(lambda: self.tocadas)
        self.f.por("b", "1", False); self.f.por("c", "1", False, True); self.f.por("quer?", "1", False)
        self.assertFalse(self.players[0].cortado); self.players[0].fim.set()
        self.assertTrue(ate(lambda: self.tocadas == ["a", "c"])); self.players[1].fim.set()
        self.assertTrue(ate(lambda: self.tocadas == ["a", "c", "quer?"]))

    def test_turno_novo_corta(self):
        self.f.por("a", "1", True); ate(lambda: self.tocadas)
        self.f.por("b", "2", False)
        self.assertTrue(ate(lambda: self.tocadas == ["a", "b"])); self.assertTrue(self.players[0].cortado)

    def test_parar_enquanto_gera_nao_toca(self):
        gerando, solta, tocou = threading.Event(), threading.Event(), []
        def gerar(t): gerando.set(); solta.wait(2); return t
        f = servidor_voz.Fila(gerar, lambda a: tocou.append(a) or Player())
        f.por("a", "1", True); gerando.wait(2); f.parar(); solta.set(); time.sleep(0.05)
        self.assertEqual(tocou, [])

    def test_parar_enquanto_abre_o_som_nao_espera_e_corta(self):
        abrindo, solta, p = threading.Event(), threading.Event(), Player()
        def tocar(a): abrindo.set(); solta.wait(2); return p
        f = servidor_voz.Fila(lambda t: t, tocar)
        f.por("a", "1", True); abrindo.wait(2)
        t = time.monotonic(); f.parar(); self.assertLess(time.monotonic() - t, 0.2)
        solta.set(); self.assertTrue(ate(lambda: p.cortado))

    def test_erro_numa_fala_nao_derruba_a_fila(self):
        def gerar(t):
            if t == "ruim": raise RuntimeError("x")
            return t
        tocou = []
        f = servidor_voz.Fila(gerar, lambda a: tocou.append(a) or Player())
        with contextlib.redirect_stdout(io.StringIO()):
            f.por("ruim", "1", False); time.sleep(0.05); f.por("bom", "1", True)
            self.assertTrue(ate(lambda: tocou == ["bom"]))


    def test_ao_fim_quando_acaba_e_quando_corta(self):
        fins, ps = [], []
        f = servidor_voz.Fila(lambda t: t, lambda a: ps.append(Player()) or ps[-1], lambda: fins.append(1))
        f.por("a", "1", True); ate(lambda: ps); ps[0].fim.set(); self.assertTrue(ate(lambda: len(fins) == 1))
        f.por("b", "1", True); ate(lambda: len(ps) == 2); f.parar(); self.assertTrue(ate(lambda: len(fins) == 2))


class TestFone(unittest.TestCase):
    def test_espera_a_qualidade_voltar(self):
        v = iter([24000, 24000, 48000])
        servidor_voz.esperar_fone(lambda: next(v), 2, 0.001); self.assertEqual(list(v), [])

    def test_sem_bluetooth_ou_microfone_preso(self):
        self.assertLess(servidor_voz.esperar_fone(lambda: None), 0.05)
        self.assertLess(servidor_voz.esperar_fone(lambda: 24000, 0.05, 0.001), 0.3)


class TestFalar(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.ditos = []
        self.tr = os.path.join(self.d, "t.jsonl"); open(self.tr, "w").close()
        open(os.path.join(self.d, "ligado"), "w").close()
        for p in (mock.patch.object(falar, "BASE", self.d), mock.patch.object(falar, "calar", lambda: None),
                  mock.patch.object(falar, "dizer", lambda t, turno, final, troca=False: self.ditos.append((t, final))),
                  mock.patch.dict(os.environ)):
            p.start(); self.addCleanup(p.stop)
        for v in ("ATLAS_SESSAO_ID", "CLAUDE_CODE_ENTRYPOINT", "JARVIS_TESTE"): os.environ.pop(v, None)

    def ev(self, nome, **k):
        with mock.patch("sys.stdin", io.StringIO(json.dumps(
                {"hook_event_name": nome, "session_id": "s1", "transcript_path": self.tr, **k}))):
            s = io.StringIO()
            with contextlib.redirect_stdout(s): falar.main()
            return s.getvalue()

    def escreve(self, *blocos, lado=False):
        with open(self.tr, "a") as f:
            for b in blocos:
                c = {"type": "tool_use", "id": b[1:]} if b.startswith("@") else {"type": "text", "text": b}
                f.write(json.dumps({"type": "assistant", "isSidechain": lado, "message": {"content": [c]}}) + "\n")

    def test_conversa_completa(self):
        self.escreve("De ontem.", "@t0")
        saida = json.loads(self.ev("UserPromptSubmit", prompt="oi"))
        self.assertEqual(saida["hookSpecificOutput"]["hookEventName"], "UserPromptSubmit")
        self.escreve("Deixa eu ver.", "@t1", "@t2")
        self.ev("PreToolUse", tool_use_id="t1"); self.ev("PreToolUse", tool_use_id="t2")
        self.ev("Stop", last_assistant_message="Vendeu bem.\n\n| a | b |\n\nTá na tela. Quer por canal?")
        self.assertEqual(self.ditos, [("Deixa eu ver.", False), ("Vendeu bem. Quer por canal?", True)])

    def test_espera_o_texto_chegar_na_transcricao(self):
        self.ev("UserPromptSubmit")
        threading.Timer(0.3, lambda: self.escreve("Vou olhar.", "@t1")).start()
        self.ev("PreToolUse", tool_use_id="t1")
        self.assertEqual(self.ditos, [("Vou olhar.", False)])

    def test_frase_do_meio_atrasada_nao_fala_depois_do_fim(self):
        self.ev("UserPromptSubmit"); self.escreve("Vou olhar.", "@t1")
        self.ev("Stop", last_assistant_message="Pronto."); self.ev("PreToolUse", tool_use_id="t1")
        self.assertEqual(self.ditos, [("Pronto.", True)])

    def test_final_igual_ao_meio_nao_repete(self):
        self.ev("UserPromptSubmit"); self.escreve("Feito.", "@t1"); self.ev("PreToolUse", tool_use_id="t1")
        self.ev("Stop", last_assistant_message="Feito.")
        self.assertEqual(self.ditos, [("Feito.", False)])

    def test_subagente_calado(self):
        self.ev("UserPromptSubmit"); self.escreve("Do agente.", lado=True); self.escreve("@t1")
        self.ev("PreToolUse", tool_use_id="t1"); self.ev("PreToolUse", tool_use_id="t1", agent_id="a")
        self.assertEqual(self.ditos, [])

    def test_so_a_sessao_da_frente(self):
        os.environ["ATLAS_SESSAO_ID"] = "x"
        with open(os.path.join(self.d, "frente"), "w") as f: f.write("y")
        self.assertEqual(self.ev("UserPromptSubmit"), ""); self.ev("Stop", last_assistant_message="Oi.")
        self.assertEqual(self.ditos, [])
        with open(os.path.join(self.d, "frente"), "w") as f: f.write("x")
        self.ev("Stop", last_assistant_message="Oi.")
        self.assertEqual(self.ditos, [("Oi.", True)])

    def test_desligado_nao_instrui_nem_fala(self):
        os.remove(os.path.join(self.d, "ligado"))
        self.assertEqual(self.ev("UserPromptSubmit"), ""); self.ev("Stop", last_assistant_message="Oi.")
        self.assertEqual(self.ditos, [])

    def test_claude_de_script_calado(self):
        os.environ["CLAUDE_CODE_ENTRYPOINT"] = "sdk-cli"
        self.assertEqual(self.ev("UserPromptSubmit"), ""); self.ev("Stop", last_assistant_message="Oi.")
        self.assertEqual(self.ditos, [])

    def ao_vivo(self, msg, *partes):
        for i, p in enumerate(partes):
            self.ev("MessageDisplay", message_id=msg, index=i, final=i == len(partes) - 1, delta=p)

    def test_fala_enquanto_escreve_e_nao_repete_no_fim(self):
        self.ev("UserPromptSubmit"); self.escreve("Vou olhar.", "@t1")
        self.ao_vivo("m1", "Vou olhar."); self.ev("PreToolUse", tool_use_id="t1")
        self.ev("MessageDisplay", message_id="m2", index=0, final=False, delta="Vendeu bem.\n")
        self.assertEqual(len(self.ditos), 1)
        self.ev("MessageDisplay", message_id="m2", index=1, final=False, delta="\nDetalhe um.\n\n")
        self.assertEqual(self.ditos, [("Vou olhar.", False), ("Vendeu bem.", False)])
        self.ev("MessageDisplay", message_id="m2", index=2, final=True, delta="Quer por canal?")
        self.ev("Stop", last_assistant_message="Vendeu bem.\n\nDetalhe um.\n\nQuer por canal?")
        self.assertEqual(self.ditos[2:], [("Quer por canal?", False)])

    def test_pedacos_fora_de_ordem_e_atrasados(self):
        self.ev("UserPromptSubmit")
        self.ev("MessageDisplay", message_id="m", index=1, final=True, delta="Resto.")
        self.assertEqual(self.ditos, [])
        self.ev("MessageDisplay", message_id="m", index=0, final=False, delta="Oi.\n\n")
        self.assertEqual(self.ditos, [("Oi.", False)])
        self.ev("Stop", last_assistant_message="Oi.\n\nResto.")
        self.ao_vivo("outra", "Atrasada."); self.assertEqual(self.ditos, [("Oi.", False)])

    def test_sem_o_gatilho_ao_vivo_o_fim_fala_tudo(self):
        self.ev("UserPromptSubmit"); self.ev("Stop", last_assistant_message="Oi.\n\nQuer?")
        self.assertEqual(self.ditos, [("Oi. Quer?", True)])
        self.ev("Stop", last_assistant_message="Oi.")  # tarefa em segundo plano acabou
        self.assertEqual(len(self.ditos), 2)

    def test_codigo_no_comeco_nao_e_falado(self):
        self.ev("UserPromptSubmit")
        self.ev("MessageDisplay", message_id="m", index=0, final=False, delta="```\nx\n\ny\n\n")
        self.ev("MessageDisplay", message_id="m", index=1, final=False, delta="```\n\nPronto.\n\n")
        self.assertEqual(self.ditos, [("Pronto.", False)])

    def test_limpeza(self):
        self.assertEqual(falar.fala_final("## T\n\n**Deu** [certo](http://x) ✅ em `a`."), ("Deu certo em a.", ""))
        self.assertEqual(falar.fala_final("```\ncodigo\n\nmais\n```"), ("", ""))
        self.assertLessEqual(len(falar.fala_final("palavra " * 200)[0]), falar.MAX_FINAL + 4)


class Audio(list):
    # o minimo do numpy que niveis() usa
    def __getitem__(self, i): return Audio(list.__getitem__(self, i)) if isinstance(i, slice) else list.__getitem__(self, i)
    def __pow__(self, n): return Audio(x ** n for x in self)
    def mean(self): return sum(self) / len(self)


class TestNiveis(unittest.TestCase):
    def test_pico_isolado_nao_achata_e_silencio_fica_zero(self):
        a = Audio([0.0] * 50 + [0.2] * 950 + [1.0] * 50)  # taxa 1000: 50 amostras por passo
        n = servidor_voz.niveis(a, 1000)
        self.assertEqual(n, [0.0] + [1.0] * 20)
        self.assertEqual(servidor_voz.niveis(Audio([0.0] * 100), 1000), [0.0, 0.0])


class Saida:
    latency = 0
    def __init__(self): self.fechada = False
    def abort(self): pass
    def close(self): self.fechada = True


class TestAoVivo(unittest.TestCase):
    def criar(self, pedacos):
        def abrir(encher):
            self.encher, self.saida = encher, Saida(); return self.saida
        return servidor_voz.TocadorAoVivo(pedacos, 1000, abrir)

    def ler(self, n):
        q = np.full(n, 9.0); self.encher(q); return q.tolist()

    def test_toca_em_ordem_e_termina(self):
        t = self.criar(iter([np.array([1.0, 2.0, 3.0]), np.array([4.0])]))
        th = threading.Thread(target=t.wait); th.start()
        ate(lambda: t.acabou_de_gerar)
        self.assertEqual(self.ler(2) + self.ler(4), [1, 2, 3, 4, 0, 0]); self.assertIsNone(t.poll())
        self.ler(2); th.join(2); self.assertEqual(t.poll(), 0); self.assertTrue(self.saida.fechada)

    def test_buraco_na_geracao_vira_silencio_sem_encerrar(self):
        solta = threading.Event()
        def g(): yield np.array([1.0]); solta.wait(2); yield np.array([2.0])
        t = self.criar(g()); th = threading.Thread(target=t.wait); th.start()
        ate(lambda: t.blocos); self.assertEqual(self.ler(3), [1, 0, 0]); self.ler(3); self.assertIsNone(t.poll())
        solta.set(); ate(lambda: t.acabou_de_gerar); self.assertEqual(self.ler(1), [2]); self.ler(1); th.join(2)
        self.assertFalse(th.is_alive())

    def test_folga_junta_antes_de_tocar_e_de_novo_se_faltar(self):
        passos = [threading.Event() for _ in range(4)]
        def g():
            for e in passos: e.wait(2); yield np.ones(2)
        t = self.criar(g()); t.folga = 0.003  # 3 amostras
        th = threading.Thread(target=t.wait); th.start()
        passos[0].set(); ate(lambda: t.blocos); self.assertEqual(self.ler(2), [0, 0])
        passos[1].set(); self.assertTrue(ate(lambda: not t.juntando)); self.assertEqual(self.ler(3), [1, 1, 1])
        self.assertEqual(t.buracos, 0); self.assertEqual(self.ler(2), [1, 0]); self.assertEqual(t.buracos, 1)
        passos[2].set(); ate(lambda: t.blocos); self.assertEqual(self.ler(1), [0])
        passos[3].set(); ate(lambda: t.acabou_de_gerar); self.assertEqual(self.ler(5), [1, 1, 1, 1, 0])
        self.ler(1); th.join(2); self.assertFalse(th.is_alive())

    def test_mac_lento_guarda_mais(self):
        t = self.criar(iter(())); t.folga, t.previsto = 1.1, 8.0
        self.assertEqual(t._minimo(1.2, None), 1.1); self.assertEqual(t._minimo(1.2, 1.4), 1.1)
        self.assertGreater(t._minimo(1.2, 0.7), 3.0); self.assertLessEqual(t._minimo(1.2, 0.1), 8.0)

    def test_cortar_para_de_gerar_e_cala(self):
        feitos = []
        def g():
            for i in range(1000): feitos.append(i); time.sleep(0.005); yield np.array([1.0])
        t = self.criar(g()); th = threading.Thread(target=t.wait); th.start()
        ate(lambda: len(feitos) > 3); t.terminate(); th.join(2)
        self.assertFalse(th.is_alive()); self.assertLess(len(feitos), 100); self.assertEqual(self.ler(2), [0, 0])


class TestReserva(unittest.TestCase):
    def test_gravando_nao_fala_e_aviso_velho_nao_vale(self):
        d = tempfile.mkdtemp(); g = os.path.join(d, "gravando"); open(g, "w").close()
        with open(os.path.join(d, "voz"), "w") as f: f.write("Clara")
        with mock.patch.object(falar, "BASE", d), mock.patch.object(falar, "pedir", return_value=True) as p:
            falar.dizer("oi", "1", True); p.assert_not_called()
            os.utime(g, (time.time() - 120,) * 2); falar.dizer("oi", "1", True); p.assert_called_once()

    def test_servico_lento_nao_fala_duas_vezes(self):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "voz"), "w") as f: f.write("Clara")
        for erro in (TimeoutError(), falar.urllib.error.URLError(TimeoutError())):
            with mock.patch.object(falar, "BASE", d), mock.patch.object(falar, "pedir", side_effect=erro), \
                 mock.patch.object(falar.subprocess, "Popen") as p:
                falar.dizer("fim", "1", True); p.assert_not_called()

    def test_servico_fora_do_ar(self):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, "voz"), "w") as f: f.write("Dora")
        with mock.patch.object(falar, "BASE", d), mock.patch.object(falar, "PORTA", 1), \
             mock.patch.object(falar.subprocess, "run"), mock.patch.object(falar.subprocess, "Popen") as p:
            falar.dizer("meio", "1", False); p.assert_not_called()
            falar.dizer("fim", "1", True); self.assertIn("Luciana", p.call_args[0][0])


if __name__ == "__main__":
    unittest.main()
