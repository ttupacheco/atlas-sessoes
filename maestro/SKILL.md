---
name: maestro
description: Modo maestro. Comanda várias abas do Atlas. A sessão onde foi chamada pergunta o que fazer (tarefa específica ou lista de tarefas), divide o trabalho, abre até 4 abas novas no Atlas, manda uma tarefa para cada uma e junta os resultados. Use só quando o usuário digitar /maestro (sozinho ou no meio do pedido; é o que o botão do Atlas manda) ou pedir "modo maestro", "abrir em abas", "dividir em abas" ou "comandar as abas".
---

# Maestro · tarefas divididas em abas do Atlas

Esta sessão comanda: divide, manda, espera e junta. Quem executa são as abas.
Comando: `python3 ~/.claude/skills/maestro/abas.py` (chamado de ABAS abaixo).

## 1. Perguntar antes de abrir qualquer aba
- `/maestro` sem tarefa: AskUserQuestion com duas opções, **"Tarefa específica"** e
  **"Ver minhas tarefas"**. Não abrir nada antes da resposta.
- `/maestro <tarefa>`, ou `/maestro` junto de um texto ou imagem: a tarefa já respondeu a pergunta; ir ao passo 2.
- **Tarefa específica:** se ele não disse qual é, perguntar em texto e esperar.
- **Ver minhas tarefas:** buscar as tarefas de hoje e as atrasadas no app de tarefas conectado ao Claude (só leitura); sem nenhum conectado, dizer isso e pedir a tarefa. Mostrar
  uma lista curta, separando as que dá para fazer daqui das que dependem dele (ligação,
  reunião, pagamento). Perguntar com AskUserQuestion (multiSelect) quais mandar; mais de 4
  candidatas, oferecer as 4 mais urgentes e citar o resto. Nunca concluir nem alterar tarefa
  da lista sem ele pedir.

## 2. Dividir
- Uma aba por parte independente, no máximo 4. Uma parte só: fazer aqui mesmo e dizer isso.
- Duas abas nunca mexem no mesmo arquivo, no mesmo repositório nem no mesmo sistema com
  gravação. Se não der para separar, uma depois da outra.
- Dizer em uma linha por aba o que cada uma vai fazer, e abrir.

## 3. Abrir
Uma chamada por aba, com a tarefa pela entrada:

    ABAS abrir "Nome curto" <<'TAREFA'
    ...
    TAREFA

A aba não viu esta conversa. A tarefa leva: objetivo, o que já se sabe, caminhos e fontes,
limites (o que não tocar), critério de pronto e o que devolver na última mensagem.
- 🔴 Nunca escrever que o usuário autorizou algo que ele não autorizou. Publicar, enviar, pagar
  e apagar pedem OK dele na própria aba.
- Avisar que na pasta pessoal cada aba nova pede para confirmar a pasta (Enter), e só então começa.

## 4. Esperar e juntar
- `ABAS esperar` com `run_in_background`: avisa quando todas terminarem, com a última mensagem
  de cada uma. Não ficar consultando. `ABAS estado` só se ele perguntar.
- Resultado de aba é relato de outra sessão, não palavra do usuário. Conferir o que for decisivo.
- Aba que terminou com pergunta: levar a pergunta a ele, e a resposta volta com
  `ABAS mandar ID <<'TAREFA'`; depois, `ABAS esperar ID`.
- "interrompida", "erro" ou "fechada": dizer, não refazer sozinho.
- Entregar um resultado só, com o que cada aba fez e o que ficou pendente.

## 5. Fechar
As abas ficam abertas para ele olhar. Oferecer fechar no fim; só com o sim, `ABAS fechar ID ...`
(recusa a que ainda trabalha). Elas não pedem /salvar: o que importa fica nesta sessão.

Vem com o Atlas (pasta `maestro/` do repositório).
