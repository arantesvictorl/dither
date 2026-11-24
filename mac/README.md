# Meet Whisper para Mac

O companheiro opcional da extensão. Ela continua gravando e transcrevendo
sozinha, como sempre; o app acrescenta o que o navegador não deixa fazer:

- **Acompanhar tudo num lugar só.** Se a extensão está conectada, o que está
  sendo gravado agora (com o tempo e quem está falando), o andamento da
  transcrição e todas as reuniões, com o texto.
- **Salvar em qualquer pasta.** A extensão só escreve dentro de Downloads. O app
  grava a transcrição (Markdown ou texto) e o áudio na pasta que você escolher,
  por exemplo o cofre do Obsidian ou uma pasta do iCloud Drive.
- **Google Agenda.** Mostra as próximas reuniões, dá às gravações o título do
  evento e inclui os convidados no arquivo. A extensão recebe a agenda de volta:
  o popup mostra as próximas reuniões, e uma reunião sem nome no Meet ganha o
  título do evento.

O app fica na barra de menus e tem uma janela com quatro seções: Visão geral,
Reuniões, Agenda e Ajustes.

## Instalar

Precisa de macOS 14 ou mais novo e das Command Line Tools
(`xcode-select --install`). O Xcode não é necessário.

```bash
cd mac
```

```bash
make install
```

```bash
open /Applications/MeetWhisper.app
```

O app não é assinado pela Apple. Na primeira vez o macOS se recusa a abrir: vá
em Ajustes do Sistema, Privacidade e Segurança, e clique em Abrir Mesmo Assim.

## Conectar a extensão

1. Abra o app.
2. Nas Configurações da extensão, em **App para Mac**, clique em **Conectar**.
3. O app mostra o pedido com um código de quatro dígitos. Confira que é o mesmo
   código que a extensão mostra e clique em **Aprovar**.

A partir daí a extensão envia cada reunião quando ela termina. Com o app
fechado, ela guarda tudo e envia quando ele abrir de novo. Para desfazer, clique
em Desconectar em qualquer um dos dois lados.

## Salvar numa pasta

Em **Ajustes**, escolha a pasta. Cada reunião transcrita vira um arquivo com a
data na frente, para a pasta ordenar sozinha:

```
2026-11-24 14h30 Planejamento.md
2026-11-24 14h30 Planejamento.webm
```

- Uma transcrição refeita substitui o arquivo da mesma reunião. Duas reuniões
  com o mesmo nome no mesmo minuto ficam em arquivos separados (`… (2).md`).
- O áudio só é enviado para reuniões gravadas depois de a extensão ser
  conectada. Conectar o app não dispara o envio de meses de gravações antigas;
  as transcrições antigas, que são pequenas, vêm todas.
- Dá para pedir uma subpasta por mês (`2026-11/`).

## Google Agenda

Na aba **Agenda**, clique em **Conectar com o Google**. O navegador abre a tela
do Google e volta sozinho para o app. O acesso é só de leitura
(`calendar.events.readonly`), e os tokens ficam nas Chaves do macOS. A agenda é
atualizada a cada dez minutos, de 30 dias atrás a 14 dias à frente.

### A credencial do app (uma vez, por quem monta o app)

O Google só mostra a tela de login para um app registrado. Esse registro é um
arquivo que entra no app na hora do build; quem usa o app nunca o vê.

1. No [Google Cloud Console](https://console.cloud.google.com/), crie um projeto.
2. Em **APIs e serviços, Biblioteca**, ative a **Google Calendar API**.
3. Em **Tela de consentimento OAuth**, escolha o tipo **Externo**, preencha o
   nome do app e o seu e-mail, e adicione o escopo
   `https://www.googleapis.com/auth/calendar.events.readonly`.
4. Na mesma tela, clique em **Publicar app** para passar a **Em produção**. Não
   é preciso pedir a verificação: sem ela, cada pessoa vê uma vez o aviso "O
   Google não verificou este app" (Avançado, Acessar), e o limite é de 100
   usuários. Em modo de teste o login teria de ser refeito a cada 7 dias.
5. Em **Credenciais**, crie um **ID do cliente OAuth** do tipo **App para
   computador** e clique em **Fazer o download do JSON**.
6. Salve o arquivo como `mac/Resources/google-oauth.json` e rode `make install`.

O arquivo está no `.gitignore` e não deve ir para o repositório. Para usar outro
caminho, aponte `MEETWHISPER_GOOGLE_OAUTH` para ele ao rodar o build. Sem o
arquivo o app é montado do mesmo jeito, só que o botão avisa que a credencial
está faltando.

Uma gravação é ligada a um evento quando os dois têm o mesmo código do Meet e a
gravação começou dentro do horário do evento, com meia hora de folga para cada
lado. Numa reunião recorrente, que repete o código toda semana, vale a ocorrência
de início mais próximo.

## Privacidade

- O app escuta só em `127.0.0.1`. Nada de fora do Mac chega nele.
- Sem aprovação na janela do app não existe token, e sem token todo pedido é
  recusado. Páginas da web são recusadas pela origem e pelo cabeçalho `Host`.
- As reuniões não saem do computador por causa do app. A única conexão que ele
  abre para fora é com o Google, para ler a agenda, e só se você conectar.
- A biblioteca do app fica em `~/Library/Application Support/MeetWhisper`. Ela é
  um espelho do que a extensão guarda: apagá-la não apaga gravação nenhuma.

## Desenvolver

```bash
make test
```

```bash
make run
```

O pacote tem dois alvos:

| Alvo | O que tem | Depende de |
|---|---|---|
| `MeetWhisperCore` | Protocolo, pareamento, biblioteca, escrita dos arquivos, regras do Google Agenda. Tudo o que tem teste. | Foundation |
| `MeetWhisper` | Janela, barra de menus, o socket, as Chaves e as chamadas de rede. | AppKit, SwiftUI, Network |

`scripts/smoke-test.sh` sobe o app já montado e conversa com ele por `curl`,
como a extensão faria.

O ícone (`Resources/AppIcon.png`) sai do mesmo desenho dos ícones da extensão:
rode `npm run icons` em `extension/` para refazer todos.

## Protocolo (v1)

HTTP em `127.0.0.1:47823` (a porta é configurável). Um pedido por conexão, corpo
com `Content-Length`. Os horários são em milissegundos, como no JavaScript.

| Pedido | Token | O que faz |
|---|---|---|
| `GET /v1/ping` | não | Diz que o app está aberto e qual a versão. |
| `POST /v1/pair` | não | Abre um pedido de pareamento. Devolve `requestId` e o `code` que aparece nos dois lados. |
| `GET /v1/pair/{id}` | não | `pending`, `approved` (com o `token`, uma única vez), `denied` ou `expired`. |
| `GET /v1/state` | sim | O que o app salva (`save`) e a agenda (`calendar`). |
| `PUT /v1/status` | sim | O que a extensão está fazendo agora. Responde com o mesmo corpo de `/v1/state`. |
| `PUT /v1/sessions/{id}` | sim | Cria ou atualiza o registro de uma reunião. |
| `PUT /v1/sessions/{id}/transcript` | sim | `{ session, transcript }`. Guarda e, se configurado, grava o arquivo. Devolve o `path`. |
| `PUT /v1/sessions/{id}/audio` | sim | O áudio cru no corpo. Grava na pasta, se configurado, e devolve o `path`. Sem `path` (ou com 507, se a pasta falhou) a extensão tenta de novo mais tarde. |
| `GET /oauth/google/callback` | não | Para onde o Google redireciona o navegador depois do consentimento. |

O token vai em `Authorization: Bearer <token>`. Pedidos com `Origin` que não
seja `chrome-extension://` ou `moz-extension://`, ou com `Host` que não seja o
loopback, recebem 403.

A extensão é a dona dos dados. Em vez de avisar o app a cada mudança, ela
compara o que tem com o que já enviou e manda a diferença (`planSync`, em
`extension/src/lib/companion.js`): depois de cada gravação e transcrição, e de
minuto em minuto enquanto estiver conectada.
