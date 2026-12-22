# Modo Jarvis: conversa por voz

Com o modo ligado, o Claude responde curto e em voz alta, e comenta enquanto trabalha. Só fala a sessão aberta na frente do Atlas, e a voz se cala quando o microfone abre. Tudo roda no seu Mac, sem serviço pago.

O `atualizar.sh` **não** instala esta pasta. Ela é opcional e precisa de uns 3 GB de disco para as vozes. A Clara ocupa cerca de 2,4 GB de memória enquanto o serviço está no ar; a Dora é bem mais leve.

## Instalar

Precisa do [uv](https://docs.astral.sh/uv/). Na raiz do repositório:

```sh
J=~/.claude/jarvis
mkdir -p $J && cp -R jarvis/falar.py jarvis/servidor_voz.py jarvis/vozes $J/
uv venv --python 3.11 $J/.venv
uv pip install --python $J/.venv/bin/python 'mlx-audio[tts]==0.6.7' 'misaki[en]' num2words phonemizer-fork espeakng-loader sounddevice

# Baixa as vozes uma vez (depois o serviço sobe sem internet)
$J/.venv/bin/python -c "from huggingface_hub import snapshot_download as d; [d('mlx-community/' + m) for m in ('Kokoro-82M-bf16', 'Qwen3-TTS-12Hz-1.7B-Base-4bit')]"
echo Clara > $J/voz    # ou Dora

# Serviço de voz: sobe no login, só em 127.0.0.1
P=~/Library/LaunchAgents/com.atlas.jarvis-voz.plist
sed "s|__HOME__|$HOME|g" jarvis/com.atlas.jarvis-voz.plist > $P
launchctl bootstrap gui/$(id -u) $P
```

Guarde uma cópia do seu `~/.claude/settings.json` e acrescente aos `hooks` dele, sem tirar os que já existem:

```json
{
  "UserPromptSubmit": [{ "matcher": "", "hooks": [{ "type": "command", "timeout": 5, "command": "[ -f ~/.claude/jarvis/ligado ] && python3 ~/.claude/jarvis/falar.py 2>/dev/null || true" }] }],
  "MessageDisplay": [{ "hooks": [{ "type": "command", "timeout": 5, "command": "[ -f ~/.claude/jarvis/ligado ] && { d=$(cat); printf '%s' \"$d\" | python3 ~/.claude/jarvis/falar.py >/dev/null 2>&1 & } || true" }] }],
  "PreToolUse": [{ "matcher": "", "hooks": [{ "type": "command", "timeout": 10, "async": true, "command": "[ -f ~/.claude/jarvis/ligado ] && python3 ~/.claude/jarvis/falar.py 2>/dev/null || true" }] }],
  "Stop": [{ "matcher": "", "hooks": [{ "type": "command", "timeout": 10, "command": "[ -f ~/.claude/jarvis/ligado ] && python3 ~/.claude/jarvis/falar.py 2>/dev/null || true" }] }]
}
```

Ligue em Configurações › Modo Jarvis. Para falar, use o Caps Lock, o ⌘D ou o botão do microfone.

## Como funciona

- `falar.py`: no pedido, entrega ao Claude a instrução do jeito de falar; fala o primeiro parágrafo de cada mensagem assim que ele é escrito, sem esperar o resto; no fim, fala a pergunta final.
- `servidor_voz.py`: fila de falas na porta 47700. Clara (Qwen3-TTS imitando `vozes/clara.wav`) fala enquanto ainda gera; Dora (Kokoro) é a reserva. Com fone Bluetooth, espera o som voltar à qualidade normal depois que o microfone fecha. Sem o serviço, a resposta final sai pelo `say` do Mac.
- `vozes/clara.wav`: áudio artificial, gerado por modelo. Não é a voz de ninguém.
- `mic.swift`: mostra o microfone e a saída em uso, ou passa a entrada para o microfone do Mac (`swiftc mic.swift && ./mic macbook`).
- Arquivos em `~/.claude/jarvis`: `ligado` (modo ligado), `voz`, `frente` (sessão à vista), `gravando` (microfone aberto) e `fala.json` (volume da fala, para a onda do cabeçalho).

A voz é em português, e a instrução do jeito de falar está em `falar.py`. Testes: `~/.claude/jarvis/.venv/bin/python test_conversa.py`, dentro desta pasta.

## Remover

```sh
launchctl bootout gui/$(id -u)/com.atlas.jarvis-voz
rm ~/Library/LaunchAgents/com.atlas.jarvis-voz.plist
```

Depois apague `~/.claude/jarvis` e os quatro itens com `falar.py` do `settings.json`.
