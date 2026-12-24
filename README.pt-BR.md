# claude-session-sync

Leve suas conversas do Claude Code de uma máquina para outra.

Pare de trabalhar no desktop, abra o notebook, entre no mesmo repositório, rode `claude`,
digite `/resume`, e a conversa está lá. Nenhuma máquina precisa ficar ligada.

[English](README.md)

## O problema

O Claude Code guarda cada conversa num arquivo local:

```
~/.claude/projects/<pasta de trabalho, com separadores trocados por hífen>/<id da sessão>.jsonl
```

Duas coisas impedem esse arquivo de acompanhar você:

1. Ele é local. O Remote Control só repassa mensagens para o processo na máquina onde a
   sessão roda, então para quando ela é desligada.
2. O nome da pasta vem do caminho. `C:\Users\eu\Desktop\trabalho\api` e `/home/eu/src/api`
   viram pastas diferentes, então copiar o arquivo não basta: o `/resume` só procura na pasta
   que corresponde ao diretório atual.

## Como funciona

As conversas ficam guardadas sob uma chave tirada do **remote do git**, não do caminho:

```
sessions/github.com/dono/repo/<id da sessão>.json                 índice da sessão
sessions/github.com/dono/repo/.seg/<id da sessão>/<trecho>.gz     um pedaço por envio
```

Cada máquina traduz essa chave para a sua própria pasta local.

O envio é incremental. Uma conversa só cresce, então cada envio manda apenas as linhas novas
desde o último (poucos KB, seja qual for o tamanho da conversa) e atualiza o índice. O download
busca só os pedaços que faltam. Depois de 32 pedaços, o envio seguinte junta tudo em um.

Os hooks fazem o resto:

| Quando | O que acontece |
|---|---|
| Você abre o `claude` num repositório | As sessões mais novas ou que faltam aqui são baixadas antes de você digitar. O que só existe aqui sobe em segundo plano. |
| Logo depois | Todos os outros projetos do armazenamento descem em segundo plano, cada um na sua pasta, no máximo uma vez a cada 5 minutos. |
| O Claude termina um turno, ou a sessão acaba | A sessão atual sobe por um processo separado. O turno não atrasa, e o envio continua mesmo fechando o terminal. |
| Durante um turno longo | O que já foi escrito sobe no máximo uma vez por minuto, então desligar a máquina no meio do turno perde pouco. |
| Você retoma uma sessão que veio de outro lugar | O Claude é avisado de que a pasta de trabalho mudou e confere os caminhos em vez de confiar nos antigos. |

O armazenamento é qualquer serviço compatível com S3 (Cloudflare R2, AWS S3, Backblaze B2,
MinIO) ou uma pasta comum que outra ferramenta já sincroniza. Só precisa de Node 18+.

## Instalação

No Claude Code:

```
/plugin marketplace add eleotherium/claude-session-sync
/plugin install session-sync@claude-session-sync
```

Depois, uma vez em cada máquina, aponte para o seu armazenamento:

```sh
node ~/.claude/plugins/marketplaces/claude-session-sync/scripts/session-sync.mjs init \
  --endpoint https://<id da conta>.r2.cloudflarestorage.com \
  --bucket <bucket> \
  --access-key-id <id> \
  --secret-access-key <segredo>

node ~/.claude/plugins/marketplaces/claude-session-sync/scripts/session-sync.mjs doctor
```

O `doctor` grava, lista, lê e apaga um objeto de teste. Se responder "All good", está pronto:
a próxima sessão do `claude` já sincroniza. Enquanto o `init` não for rodado, os hooks não fazem nada.

Rode o `init` você mesmo em vez de colar o segredo no chat: o chat é justamente o que é enviado.

### Credenciais no Cloudflare R2

1. R2 > Create bucket. Deixe privado (é o padrão).
2. R2 > Manage API tokens > Create Account API token. Permissão: **Object Read & Write**.
   Escopo: **só esse bucket**.
3. A página mostra uma única vez o Access Key ID, o Secret Access Key e o endpoint. Use-os no `init`.

O plano gratuito do R2 (10 GB, 1 milhão de escritas por mês) sobra: as conversas são
compactadas, em geral para um décimo do tamanho.

## Uso

Não há o que fazer no dia a dia. Para os casos que os hooks não cobrem:

```sh
session-sync status   # chave desta pasta e estado de cada sessão
session-sync pull     # antes de `claude --resume` ou `claude --continue`
session-sync push
session-sync sync
```

### Todos os projetos de uma vez

```sh
session-sync find planilha orçamento   # em qual conversa foi, e como abrir
session-sync status --everywhere       # cada projeto do armazenamento e a pasta dele aqui
session-sync pull --everywhere         # o que o hook faz em segundo plano
session-sync pull --everything         # o mesmo, sem a janela de 30 dias
```

O `find` procura nos títulos e no que você e o Claude escreveram (não na saída de ferramentas),
sem diferenciar maiúsculas e acentos, em todos os projetos daqui e do armazenamento. Ele guarda
um índice local em `~/.claude/session-sync/index/`, então só a primeira busca é lenta.

A pasta de cada projeto é descoberta entre as que você já abriu no Claude Code nesta máquina.
Se o repositório tem várias, vale a raiz, e uma sessão que já está em uma delas continua lá.
Projeto sem pasta aqui fica no armazenamento até você clonar e abrir o `claude` nele. O download
em segundo plano para quando há menos de 3 GB livres no disco e deixa as sessões alteradas nas
duas máquinas para quando você abrir aquele projeto. Para desligar, use
`"hooks": { "pullEverywhere": false }` na configuração.

`claude --resume` e `claude --continue` escolhem a sessão antes de qualquer hook rodar. Abra o
`claude` normal e use `/resume`, ou rode `pull` antes.

## Se as duas máquinas mexeram na mesma sessão

As conversas só crescem, então quase sempre uma cópia é o começo da outra e a mais longa vence.

Se você continuou a mesma sessão em duas máquinas sem sincronizar no meio, nada é sobrescrito.
A máquina que percebe mantém a versão dela com o id original; a outra versão vira uma sessão
separada, com o título "diverged copy of ...". As duas aparecem no `/resume` das duas máquinas.

## O que ele não faz

- **Leva a conversa, não os arquivos.** Faça commit e push do código. Processos em segundo
  plano, arquivos temporários e mudanças sem commit ficam na máquina antiga.
- **Um escritor por vez.** A mesma sessão aberta em dois lugares ao mesmo tempo diverge (e é
  guardada como duas sessões).
- **Só a conversa principal é sincronizada.** As conversas de subagentes e os checkpoints de
  edição (usados pelo rewind) ficam locais.
- **Sessões com mais de 30 dias são ignoradas**, a menos que você passe `--all` ou mude `maxAgeDays`.
- **Mesma conta do Claude nas duas máquinas.**

## Segurança

Uma conversa contém tudo o que o Claude viu: conteúdo de arquivos, saída de comandos e
qualquer segredo que tenha aparecido no caminho. Trate o bucket como um backup da sua pasta pessoal.

- Mantenha o bucket privado e dê à chave acesso só a ele.
- As credenciais ficam em `~/.claude/session-sync/config.json`. Não faça commit desse arquivo.
  Se você sincroniza o `~/.claude` por git, confira que essa pasta está ignorada.
- Nada é enviado para outro lugar além do armazenamento que você configurou.
- Os objetos não são criptografados no cliente.

A referência completa de configuração está no [README em inglês](README.md#configuration).

Projeto independente, da comunidade. Depende de onde o Claude Code guarda as conversas hoje,
o que não é uma interface documentada e pode mudar.

## Licença

MIT
