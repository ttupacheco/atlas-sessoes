#!/usr/bin/env python3
"""Abas do /maestro no Atlas. Roda dentro de uma sessão do Atlas (ATLAS_SESSAO_ID).

  abas.py abrir "Nome" < tarefa.txt     abre uma aba com a tarefa e mostra o id
  abas.py mandar ID < pedido.txt        manda outro pedido para uma aba parada
  abas.py esperar [ID ...]              espera terminarem e mostra o resultado de cada uma
  abas.py estado                        situação de cada aba, sem esperar
  abas.py fechar ID [ID ...]            fecha abas que já terminaram
"""
import glob
import json
import os
import re
import sys
import time
import uuid

ATLAS = os.environ.get('ATLAS_PASTA') or os.path.expanduser('~/.claude/atlas')
PROJETOS = os.environ.get('ATLAS_PROJETOS') or os.path.expanduser('~/.claude/projects')
LISTA = os.environ.get('ATLAS_LISTA') or os.path.expanduser('~/Library/Application Support/Atlas/sessoes.json')
MAE = os.environ.get('ATLAS_SESSAO_ID') or ''
PRAZO_RESPOSTA = 20
PRAZO_ESPERA = 3 * 3600
LIMITE_TELA = 12000
FIM = {'pronta', 'erro', 'interrompida', 'fechada'}


def sair(msg):
    print('ERRO: ' + msg, file=sys.stderr)
    sys.exit(1)


def gravar(caminho, dados):
    os.makedirs(os.path.dirname(caminho), mode=0o700, exist_ok=True)
    temp = caminho + '.tmp'
    with open(temp, 'w', encoding='utf-8') as f:
        json.dump(dados, f, ensure_ascii=False)
    os.replace(temp, caminho)


def registro():
    return os.path.join(ATLAS, 'maestro', MAE + '.json')


def ler_abas():
    try:
        with open(registro(), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def pedir(acao, **campos):
    """Escreve o pedido e espera a resposta do Atlas."""
    base = os.path.join(ATLAS, 'pedidos', uuid.uuid4().hex)
    gravar(base + '.json', dict(campos, acao=acao, mae=MAE))
    fim = time.time() + PRAZO_RESPOSTA
    while time.time() < fim:
        try:
            with open(base + '.resposta', encoding='utf-8') as f:
                r = json.load(f)
            os.remove(base + '.resposta')
        except (OSError, ValueError):
            time.sleep(0.1)
            continue
        if not r.get('ok'):
            sair(r.get('erro') or 'o Atlas recusou')
        return r
    try:
        os.remove(base + '.json')
    except OSError:
        sair('o Atlas pegou o pedido e não respondeu; confira as abas antes de repetir')
    sair('o Atlas não respondeu (fechado ou de antes do /maestro). Nada foi aberto')


def aberta(ident):
    try:
        with open(LISTA, encoding='utf-8') as f:
            return any(s.get('id') == ident for s in json.load(f))
    except (OSError, ValueError):
        return True  # na dúvida, segue esperando


def eventos(aba):
    """Eventos da conversa principal desde o último pedido; None = aba fechada."""
    try:
        with open(os.path.join(ATLAS, aba['id'] + '.jsonl'), encoding='utf-8') as f:
            linhas = f.read().splitlines()
    except OSError:
        return None
    lista = []
    for linha in linhas:
        try:
            ev = json.loads(linha)
        except ValueError:
            continue
        if isinstance(ev, dict) and ev.get('t', 0) >= aba['desde'] and not ev.get('agente'):
            lista.append(ev)
    # Vale a conversa do primeiro pedido: um `claude -p` rodado na aba grava no mesmo arquivo.
    inicio = next((i for i, e in enumerate(lista) if e.get('tipo') == 'prompt'), None)
    if inicio is None:
        return []
    sid = lista[inicio].get('session_id')
    return [e for e in lista[inicio:] if e.get('session_id') == sid]


def situacao(aba):
    evs = eventos(aba)
    if evs is None:
        # O arquivo nasce quando a pasta é confirmada e some quando a aba fecha. Sem ele, quem
        # sabe se a aba ainda existe é a lista do Atlas.
        return ('esperando começar (confirme a pasta na aba)' if aberta(aba['id']) else 'fechada'), None
    if not evs:
        return 'esperando começar (confirme a pasta na aba)', None
    sid = evs[0].get('session_id')
    ult = [e for e in evs if e.get('tipo') in ('prompt', 'pre_tool', 'post_tool', 'permissao', 'stop', 'falha_stop')
           or e.get('notificacao') == 'idle_prompt'][-1]
    if ult['tipo'] == 'stop':
        return ('trabalhando em segundo plano' if ult.get('fundo') else 'pronta'), sid
    if ult['tipo'] == 'falha_stop':
        return 'erro', sid
    if ult['tipo'] == 'notificacao':
        # idle_prompt depois de um stop normal: a vez já tinha acabado.
        antes = [e for e in evs if e.get('tipo') in ('stop', 'falha_stop', 'prompt')][-1]
        if antes['tipo'] == 'stop':
            return ('trabalhando em segundo plano' if antes.get('fundo') else 'pronta'), sid
        return 'interrompida', sid
    if ult['tipo'] == 'permissao':
        return 'esperando a aprovação do usuário', sid
    return 'trabalhando', sid


def texto_da(msg):
    c = msg.get('content')
    if isinstance(c, str):
        return c
    return '\n'.join(b.get('text', '') for b in c or [] if isinstance(b, dict) and b.get('type') == 'text')


def ultima_mensagem(sid):
    """Texto do claude depois da última ferramenta ou pedido da conversa."""
    if not sid or not re.fullmatch(r'[0-9a-fA-F-]{36}', sid):
        return ''
    achados = glob.glob(os.path.join(PROJETOS, '*', sid + '.jsonl'))
    if not achados:
        return ''
    partes = []
    with open(achados[0], encoding='utf-8', errors='replace') as f:
        for linha in f:
            try:
                d = json.loads(linha)
            except ValueError:
                continue
            if d.get('isSidechain') or d.get('isMeta'):
                continue
            if d.get('type') == 'user':
                partes = []
            elif d.get('type') == 'assistant':
                t = texto_da(d.get('message') or {}).strip()
                if t:
                    partes.append(t)
    return '\n\n'.join(partes)


def escolher(ids):
    abas = ler_abas()
    if not abas:
        sair('nenhuma aba aberta por esta sessão')
    faltam = [i for i in ids if i not in abas]
    if faltam:
        sair('aba desconhecida: ' + ', '.join(faltam))
    return abas, (ids or list(abas))


def abrir(nome):
    texto = sys.stdin.read()
    desde = int(time.time() * 1000)
    r = pedir('abrir', nome=nome, texto=texto)
    abas = ler_abas()
    abas[r['id']] = {'id': r['id'], 'nome': nome, 'desde': desde}
    gravar(registro(), abas)
    print(f"Aba aberta: {r['id']} · {nome}")


def mandar(ident):
    abas, _ = escolher([ident])
    texto = sys.stdin.read()
    desde = int(time.time() * 1000)
    pedir('mandar', id=ident, texto=texto)
    abas[ident]['desde'] = desde
    gravar(registro(), abas)
    print(f"Enviado para {ident} · {abas[ident]['nome']}")


def esperar(ids):
    abas, ids = escolher(ids)
    fim = time.time() + PRAZO_ESPERA
    while True:
        estados = {i: situacao(abas[i]) for i in ids}
        if all(e in FIM for e, _ in estados.values()) or time.time() > fim:
            break
        time.sleep(2)
    time.sleep(1)  # a última mensagem pode ser gravada logo depois do stop
    for i in ids:
        estado, sid = estados[i]
        print(f"\n===== {abas[i]['nome']} ({i}) · {estado} =====")
        texto = ultima_mensagem(sid)
        if not texto:
            print('(sem mensagem final)')
            continue
        if len(texto) > LIMITE_TELA:
            destino = os.path.join(ATLAS, 'maestro', f'{MAE}-{i}.md')
            with open(destino, 'w', encoding='utf-8') as f:
                f.write(texto)
            texto = texto[:LIMITE_TELA] + f'\n[cortado; completo em {destino}]'
        print(texto)


def estado():
    abas, ids = escolher([])
    for i in ids:
        print(f"{i} · {abas[i]['nome']} · {situacao(abas[i])[0]}")


def fechar(ids):
    abas, ids = escolher(ids)
    for i in ids:
        pedir('fechar', id=i)
        nome = abas.pop(i)['nome']
        gravar(registro(), abas)
        print(f'Fechada: {i} · {nome}')


def main(args):
    if not re.fullmatch(r'[a-z0-9]{1,64}', MAE):
        sair('esta sessão não está no Atlas; o /maestro só funciona nele')
    acao, resto = (args[0], args[1:]) if args else ('', [])
    if acao == 'abrir' and len(resto) == 1:
        abrir(resto[0])
    elif acao == 'mandar' and len(resto) == 1:
        mandar(resto[0])
    elif acao == 'esperar':
        esperar(resto)
    elif acao == 'estado' and not resto:
        estado()
    elif acao == 'fechar' and resto:
        fechar(resto)
    else:
        sair('uso:\n' + __doc__)


if __name__ == '__main__':
    main(sys.argv[1:])
