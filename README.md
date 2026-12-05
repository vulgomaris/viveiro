# Viveiro

Painel local para acompanhar um time de agentes do Claude Code: escritório com os agentes trabalhando, rotinas agendadas, aprovações, conversa com os agentes, consumo de tokens, custos e pendências. Roda no seu computador e só lê arquivos dele.

Vem com **dados de exemplo**. A ideia é você adaptar ao seu jeito, com a ajuda do Claude Code.

## Começar

```bash
cd app
npm install
node server.mjs
```

Abra http://127.0.0.1:4321.

## Ligar aos seus agentes

Abra esta pasta no Claude Code e peça:

> Leia o CLAUDE.md e me ajude a ligar o Viveiro aos meus agentes, um passo por vez.

O `CLAUDE.md` explica para o Claude o que o Viveiro lê, o formato de cada arquivo e o roteiro de configuração.

## Requisitos

- Node 18 ou mais novo
- Claude Code instalado (para o chat com os agentes e para os dados de consumo)
- macOS para as rotinas agendadas (launchd). Em outros sistemas o resto funciona.
