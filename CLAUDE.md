# Viveiro: guia para o Claude

Este repositório é a **base** do Viveiro, um painel local (Node, sem banco) para acompanhar um time de agentes do Claude Code: quem está trabalhando, rotinas agendadas, aprovações, conversa com os agentes, consumo de tokens, custos e pendências.

Ele veio **vazio de propósito**, só com dados de exemplo. Seu trabalho é ajudar o dono deste computador a ligar o Viveiro ao que **ele** tem (agentes, pastas, rotinas) e adaptar o painel ao jeito dele. Fale com ele de forma simples e pergunte antes de decidir coisas que são dele (nomes, projetos, o que aprovar).

## Como rodar

```bash
cd app
npm install
cp config.exemplo.json config.json   # depois edite
node server.mjs                       # abre em http://127.0.0.1:4321
```

Sem `config.json`, o servidor usa o `config.exemplo.json`, que aponta para a pasta `exemplo/`. Assim dá para ver o painel funcionando antes de configurar.

Requisitos: Node 18+. As **rotinas** (agendamentos) usam o `launchd` do macOS. No Linux ou no Windows o resto funciona, mas a parte de rotinas (`routines()`, `lembretes()`, `/api/rodar` em `app/server.mjs`) precisa ser trocada por cron ou pelo Agendador de Tarefas.

## Mapa dos arquivos

| Arquivo | O que é |
|---|---|
| `app/server.mjs` | Servidor. Só lê arquivos do computador e monta `/api/live`. Não gasta tokens (só o chat chama o Claude). |
| `app/config.json` | Tudo que é do dono: nome, pastas, prefixo das rotinas, canais. **Fora do Git.** |
| `app/public/index.html` | A página inteira (HTML, CSS e JS num arquivo só). O bloco marcado `PERSONALIZE AQUI` tem projetos, salas, agentes e canais de exemplo. |
| `app/dados/*.json` | Projetos (links), conquistas e custos. Editados à mão ou por um agente. |
| `app/data/` | Estado que o próprio Viveiro grava: aprovações, conversa, avisos, chaves do push. **Fora do Git.** |
| `app/statusline.py` | Barra de status opcional do Claude Code que grava o uso da semana para o Viveiro mostrar. |
| `exemplo/` | Pasta raiz de exemplo, com o formato de cada coisa que o Viveiro lê. |

## O que o Viveiro lê (e o formato de cada coisa)

Caminhos relativos partem da `raiz` do `config.json`; caminhos com `~/` partem da pasta pessoal.

1. **Agentes**: arquivos `.md` com frontmatter nas pastas de `pastasAgentes`. Campos: `name` (obrigatório, ex.: "Sálvia Redatora"), `title`, `icon`, `model_tier`, `skills: [a, b]`, e opcionais `id` (senão é a 1ª palavra do nome do arquivo) e `pasta` (onde o agente roda). Veja `exemplo/agentes/`.
2. **Sessões do Claude Code**: `~/.claude/projects/*/*.jsonl` (tokens, modelos, tempo). Uma sessão é de um agente se o começo do prompt tem "Você é o/a <Nome>"; senão conta como conversa do dono.
3. **Rotinas**: `~/Library/LaunchAgents/<prefixoRotinas><id>.plist`. A rotina pertence ao agente com o mesmo id (ou `<agente>-algo`); outros casos vão em `rotinas` no config (`{"noticias": "girassol"}`).
4. **Registros das rodadas**: `AAAA-MM-DD-<id-da-rotina>.log` nas pastas de `pastasLogs`. Cada rodada fica entre `== início <data>` e `== fim <data> (código N)`. O agente escreve `RESULTADO: ok` ou `RESULTADO: falhou: motivo`. Só os registros de hoje aparecem. Veja `exemplo/logs/`.
5. **Notícias**: o JSON mais novo de `pastaNoticias`, formato `{"noticias": [{"titulo","resumo","fonte","porque","link"}]}`.
6. **Pendências**: `PENDENCIAS.md`. Linhas `- #Tag: texto | desde dd/mm`. Seção `## Para depois` vira mural de ideias; `## Próximas tarefas` (ou tag `#Agendado`) vira lista com data.
7. **Agenda do dia**: `agenda.json`, lista `[{"dia":"AAAA-MM-DD","hora","titulo","onde"}]` (um agente pode gravar a partir do Google Agenda).
8. **Reuniões e resumos** (opcional): `pastaReunioes/AAAA-MM-DD/relatorio.html` e `pastaResumos/AAAA-MM-DD.md`, que viram mensagens do `coordenador` no canal #reunioes.
9. **Skills**: `<raiz>/.claude/skills`, `~/.claude/skills`, `pastasSkills` e plugins instalados.

## Como os agentes falam com o Viveiro (só de dentro do computador)

```bash
# aviso (aparece no painel e no celular, se o push estiver ligado)
curl -X POST http://127.0.0.1:4321/api/avisar -H 'Content-Type: application/json' \
  -d '{"agente":"salvia","titulo":"Legendas prontas","texto":"3 opções esperando você","link":"/#aprovacoes"}'

# cartão de aprovação (o dono aprova, pede ajuste ou deleta na tela)
curl -X POST http://127.0.0.1:4321/api/aprovacoes -H 'Content-Type: application/json' \
  -d '{"item":"Post no Instagram","projeto":"Conteúdo","agente":"salvia","texto":"Legenda...","data":"2027-01-10","rede":"Instagram"}'

# ler o que foi aprovado (para publicar) e marcar como agendado/concluído
curl 'http://127.0.0.1:4321/api/aprovacoes?status=aprovado&agente=pinho'
curl -X PATCH http://127.0.0.1:4321/api/aprovacoes/<id> -H 'Content-Type: application/json' -d '{"status":"agendado","quem":"pinho"}'

# festa no escritório (para comemorar uma conquista)
curl -X POST http://127.0.0.1:4321/api/festa -H 'Content-Type: application/json' -d '{"motivo":"Primeira venda!","agente":"carvalho"}'
```

Status de um cartão: `aguardando`, `revisao`, `aprovado`, `agendado`, `concluido`, `pausado`, `deletado`. Campos aceitos estão em `AP_CAMPOS` no `server.mjs` (`arquivo` mostra imagem ou vídeo de dentro da raiz).

**Chat**: quando o dono escreve para um agente (conversa direta ou `@Nome` num canal), o servidor roda `claude -p` na pasta do agente, com as ferramentas de `ferramentasChat`, e posta a resposta. Isso **gasta tokens** do plano dele.

## Roteiro para ligar o Viveiro (faça junto com o dono, um passo por vez)

1. Rodar com o exemplo e mostrar as telas.
2. Perguntar o nome dele, o nome da organização e onde ficam os projetos. Criar `app/config.json`.
3. Ver quais agentes ele já tem (subagentes em `.claude/agents`, squads, prompts de rotinas). Para cada um, criar ou apontar a ficha `.md` com frontmatter.
4. Ver como as rotinas rodam hoje. Se ele quiser rotinas no Mac: um `.plist` por rotina com o prefixo do config, chamando um script que grava o registro no formato do item 4 acima.
5. Trocar o bloco `PERSONALIZE AQUI` de `app/public/index.html`: `PROJ` (projetos), `ROOMS` (salas do escritório; o `id` escolhe a decoração: `cafe`, `robo`, `frutas`, `tech`, `cogumelo`, `gest`, `descanso`), `AG` (aparência dos agentes; agentes reais que não estiverem aqui aparecem sozinhos com aparência padrão), `DORME`, `CHANS`, `ROTINFO`, `PCOL`, `FPROJS`/`SHARE`/`GANHA` (financeiro), `CHEFE` (coordenador). Os textos de exemplo de `APR`, `MSG` e `NEWS` somem quando os dados reais chegam.
6. Preencher `app/dados/` (links dos projetos, custos, conquistas).
7. Opcional: avisos no celular (abrir o Viveiro no celular pela mesma rede ou pelo Tailscale, "Adicionar à Tela de Início" e "Ativar avisos"); barra de status (`app/statusline.py` no `statusLine` do `~/.claude/settings.json`); deixar o servidor sempre ligado com um `.plist` próprio.

## Cuidados

- O servidor só escuta em `127.0.0.1`. Criar cartões, mandar avisos e pedir rodadas só funciona de dentro do computador. Não abra a porta para a internet; para o celular, use uma VPN como o Tailscale.
- `/arquivo/` só abre arquivos dentro da `raiz` e nunca arquivos escondidos. Não guarde senhas dentro da raiz.
- `app/config.json` e `app/data/` ficam fora do Git: são dados pessoais.
- Mantenha o padrão do código (página única, sem framework, sem etapa de build) para continuar simples de mexer.
