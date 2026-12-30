# Credenciais e variáveis pendentes

Este arquivo lista apenas nomes, destinos e procedimentos. Nenhum valor deve ser
escrito no repositório, no chat, em manifests ou em arquivos de configuração.

## 1. Token de deploy do Hostinger

**Nome:** `HOSTINGER_API_TOKEN`  
**Tipo:** secret  
**Onde cadastrar:** em cada repositório de app
(`teintinu/condominio`, `teintinu/cvv-mgp`, `teintinu/GarageStack`), em
**Settings → Environments → `dev` e `production` → Secrets**. Use valores
separados por ambiente quando possível. Ele é lido pelo workflow
`.github/workflows/deploy.yml`, job `deploy`, e nunca é disponibilizado ao BFF,
ao plugin nem ao checkout local.

**Como obter:** entre no hPanel, clique no avatar → **Account information** →
**API** (ou `https://hpanel.hostinger.com/api`), crie um token com nome
`hostinger-platform-<app>-<ambiente>` e expiração curta, copie e guarde no
gerenciador de senhas. O valor não aparece novamente.

Fonte: [Hostinger — como gerar o token de API](https://www.hostinger.com/tutorials/manage-hosting-with-api/).

## 2. Token de escrita DNS do Cloudflare

**Nome:** `CLOUDFLARE_API_TOKEN`  
**Tipo:** secret  
**Onde cadastrar:** no repositório
`teintinu/teintinu-net-platform` (público), em **Settings → Environments → `dev` e
`production` → Secrets**. Use um token separado para cada ambiente. O workflow
`.github/workflows/cloudflare-infra.yml` é o único consumidor.

**Como obter:** no dashboard Cloudflare, **My Profile → API Tokens → Create
Token → Create Custom Token**. Dê o nome `hostinger-platform-dns-<ambiente>`,
conceda **Zone → DNS → Edit** somente às zonas `teintinu.com` e `hoda5.com`, e
restrinja por IP se possível. Não use a Global API Key. No `scope=dns` o token
só precisa de DNS. Para `scope=tunnel`, o token do environment também precisa
de **Cloudflare Tunnel Write** (ou Cloudflare One Connectors Write) e
**Access: Apps and Policies Write**. Para menor privilégio, use um token
separado para túnel/Access e troque o secret apenas ao rodar esse escopo.

## 3. Token somente leitura do Cloudflare para o DSH

**Nome:** `CLOUDFLARE_READ_TOKEN`  
**Tipo:** variável de ambiente do processo do DSH, opcional  
**Onde colocar:** na configuração de ambiente do DSH (ex.: arquivo de
ambiente do perfil/serviço que inicia o DSH, fora do repositório Git). Não é
lido pelo site, pelo BFF nem pelos workflows. Sem ele, as tools de inspeção
Cloudflare retornam indisponibilidade; `verify` por DNS público continua
funcionando.

**Como obter:** crie um token separado no Cloudflare com **Zone → DNS → Read**
e **Zone → Zone → Read** para as mesmas zonas. Nunca reutilize o token de
escrita.

## 4. Variáveis (não são secrets)

Em cada repositório de app, **Settings → Environments → `dev`/`production` →
Variables**:

- `HOSTINGER_USERNAME`: usuário da conta Hostinger (ex.: `u123456789`);
- `HOSTINGER_DOMAIN`: domínio do site Hostinger daquele ambiente;

O build não usa mais `HOSTINGER_BUILD_CONFIG_JSON`: o layout de cada app está
no bloco `bff.build` do manifesto da plataforma. O workflow monta o artefato
com o BFF, o frontend e o script `hostinger:build`; o build gerenciado executa
esse script e inicia o BFF como aplicação Bun.

No repositório da plataforma, **Settings → Environments → `dev`/`production` →
Variables**:

- `CLOUDFLARE_DEV_CNAME_TARGET`: hostname de destino do CNAME `dev.*`
  (normalmente o hostname do túnel; sem ele, o plano DNS não cria `dev.*`);
- `CLOUDFLARE_DEV_CNAME_PROXIED`: `true`/`false`, conforme o destino;
- `CLOUDFLARE_ACCOUNT_ID`: obrigatório para `scope=tunnel`; opcional para DNS.
- `PLATFORM_OWNER_EMAIL`: e-mail do proprietário permitido em uma aplicação
  Access owner-only, quando o `tunnel-state.json` declarar alguma. Hoje não há
  rota Access ativa. É variável, não segredo; use um endereço pessoal.

## 5. Secrets que só entram depois, nos BFFs

Quando os BFFs de `dev` forem implantados, os nomes previstos são:

- `BFF_GATEWAY_TOKEN`: gere com `openssl rand -hex 32` e cadastre no hPanel, nas
  variáveis de ambiente do app Node/Bun. Guarde o valor bruto somente no
  gerenciador de senhas. O `edge-auth` recebe apenas o SHA-256 em
  `consumers[].tokenSha256` de `config.json`; calcule com
  `printf '%s' "$VALOR" | shasum -a 256` sem colar o valor no chat.
- `BFF_SESSION_SECRET`: gere com `openssl rand -hex 32`; fica somente no hPanel
  e no gerenciador de senhas.
- `EDGE_IDENTITY_SECRET_<SITE>`: gere com `openssl rand -hex 48`, um valor
  distinto por site e ambiente, e cadastre no hPanel do BFF correspondente.
  Para o edge-auth, defina no shell do operador `EDGE_TICKET_SECRET`,
  `BFF_GATEWAY_TOKEN_<SITE>` e `EDGE_IDENTITY_SECRET_<SITE>` e rode
  `bun run packages/cli/src/index.ts edge config --env dev --out <arquivo>`.
  O JSON sai com permissão `0600`, contém o hash SHA-256 dos tokens e o
  `identitySigningSecret` de cada consumidor, e deve ser cadastrado como
  `config.json` no Secret `edge-auth-secrets`. A chave `identity-secret` do
  Secret permanece apenas como fallback global opcional. Nunca use o mesmo valor
  de `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET` ou do segredo de ticket.
- `BFF_DEV_LOGIN_TOKEN`: gere com `openssl rand -hex 32` e cadastre apenas no
  hPanel de `dev` de sites com rota BFF `auth: session`. Hoje o único dev ativo
  é o Portal CVV, que autentica dentro do WebSocket e não exige esse login;
  Ecovila e GarageStack não têm dev. Produção não aceita esse login.
- `OIDC_ISSUER`, `OIDC_CLIENT_ID` e `OIDC_CLIENT_SECRET`: obrigatórios em
  produção para sites com rota BFF `auth: session`. O Portal CVV usa autenticação
  no WebSocket e rotas públicas do BFF; o Ecovila não tem rota de sessão. O
  GarageStack de produção usa `bff.appAuth: true`: o Google OIDC fica no backend
  (`OIDC_*` em `garagestack-secrets`/`garagestack-config`), não no BFF. O issuer é a
  URL do provedor (ex.: `https://auth.exemplo.com/realms/teintinu`), o client ID
  fica no app OIDC e o secret é gerado no provedor. `OIDC_REDIRECT_URI` é
  opcional e tem padrão `https://<hostname>/auth/callback`. É preciso configurar
  também `OIDC_ALLOWED_EMAILS` ou `OIDC_ALLOWED_DOMAINS` (lista separada por
  vírgula); sem allowlist o BFF recusa iniciar.
- `BACKEND_BASE_URL`: URL https do gateway/API do ambiente, cadastrada como
  variável no hPanel. Em dev deve apontar para o backend isolado, nunca para
  produção.
- `EDGE_TICKET_URL` (opcional): URL do endpoint de tickets do edge-auth; o
  padrão é `${BACKEND_BASE_URL}/__edge/tickets`. O BFF usa o token de serviço
  do gateway, nunca um segredo de ticket em claro.
- `VITE_WS_URL` (Portal CVV): URL `wss://.../ws` do WebSocket de dev, obrigatória
  no build do frontend. O valor de dev é
  `wss://ws-portal-cvv-dev.teintinu.com/ws`; o deploy valida apenas o nome.
- `VITE_GOOGLE_CLIENT_ID` (Portal CVV): Client ID público de um OAuth 2.0 Web
  Client do Google, obrigatório no build do frontend para o botão “Entrar com
  Google”. Não é segredo, mas precisa existir no hPanel **antes do build**,
  porque o Vite grava o valor no bundle. O cliente OAuth precisa ter
  `https://dev.portal-cvv.teintinu.com` (e, em produção,
  `https://portal-cvv.teintinu.com`) em “Origens JavaScript autorizadas”; sem
  isso o login falha com erro de origem mesmo com o client ID presente.
- `BFF_BASIC_AUTH_USER` e `BFF_BASIC_AUTH_PASSWORD` (Portal CVV dev): barreira
  Basic Auth do BFF, obrigatória em dev pelo manifesto. O usuário pode ser
  `cvv-dev`; a senha precisa de pelo menos 16 caracteres e fica somente no
  hPanel e no cofre. O domínio `dev.portal-cvv.teintinu.com` é de segundo nível
  e não é coberto pelo Universal SSL `*.teintinu.com`; por isso Cloudflare
  Access não é aplicável sem certificado avançado, e a proteção equivalente é
  feita no próprio BFF. O domínio temporário do Hostinger continua respondendo
  a `/health` para a sonda, mas não atende APIs/assets.

Todos os valores ficam no hPanel ou no Kubernetes Secret do namespace de dev —
nunca no Git, nunca nas tools do DSH. `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`
e `EDGE_IDENTITY_SECRET` precisam ser **distintos por site e por ambiente**.
Este agente só valida a presença dos nomes. O deploy lista os nomes das
variáveis do BFF no Hostinger antes do build e falha sem os nomes obrigatórios;
valores nunca são lidos pelo workflow. Produção com rota de sessão exige OIDC e
allowlist, e o BFF recusa iniciar se essa configuração estiver incompleta.

## 6. Deploy do backend em Kubernetes

O job `backend` do workflow reutilizável usa dois secrets próprios, cadastrados
nos environments `dev` e `production` de cada repositório de app:

- **`KUBE_CONFIG_B64`**: conteúdo do kubeconfig em base64, com permissão mínima
  para aplicar os manifestos, criar o Secret `ghcr-pull` e acompanhar rollouts
  nos namespaces de backend do ambiente. Emitir uma credencial de serviço para
  esse fim, guardar o valor somente no GitHub Environment e no cofre de
  recuperação e revogá-la ao trocar. Não usar o kubeconfig administrativo
  pessoal nem expô-lo ao BFF ou ao navegador.
- **`GHCR_PULL_TOKEN`**: token classic do GitHub com somente `read:packages`,
  usado para reconciliar o `imagePullSecret` chamado `ghcr-pull` no namespace
  do app. O token de push do build é o `GITHUB_TOKEN` de curta duração; não o
  grave como pull secret, porque ele expira. O `GHCR_PULL_TOKEN` fica no GitHub
  Environment, no Secret do namespace e no cofre de recuperação.

O backend também usa `KUBE_SSH_KEY_B64` e as variables `KUBE_SSH_HOST` e
`KUBE_SSH_KNOWN_HOSTS`. A chave privada abre um túnel SSH local para
`127.0.0.1:6443`; a chave pública correspondente fica em
`root@control-plane` com `restrict,port-forwarding,permitopen="127.0.0.1:6443"`.
O kubeconfig de `KUBE_CONFIG_B64` aponta para `https://127.0.0.1:6443` e usa o
token de curta/longa duração do ServiceAccount `dev-deployer`, com RoleBindings
`edit` apenas nos namespaces `*-dev` e leitura de namespaces.

O workflow aplica os manifestos declarados em `backend.environments.dev.manifests`
no repositório do app, depois fixa a imagem imutável `:sha-<commit>` no
Deployment declarado e aguarda o rollout. Os manifestos entram com
`imagePullSecrets: [{ name: ghcr-pull }]`; o namespace e as NetworkPolicies são
responsabilidade da plataforma. Se o contrato de backend não existir para o
ambiente, o job falha e o BFF não é publicado.

Quando o ambiente declara `backend.environments.dev.secretName` e `secretKeys`,
o workflow verifica se o Secret existe. Se não existir, cria o Secret genérico
com valores aleatórios (`openssl rand -hex 32`) para cada chave e nunca imprime
os valores; se já existir, preserva os valores atuais. O Portal CVV usa
`portal-cvv-dev-secrets` com `JWT_SECRET` e `VERIFY_SECRET`. Esses segredos são
somente de desenvolvimento, vivem apenas no namespace `portal-cvv-dev` e podem
ser rotacionados apagando o Secret e repetindo o deploy de dev.

O Portal CVV dev também usa o Secret `portal-cvv-dev-external`, criado
manualmente a partir do `portal-env` de produção com 35 chaves (todas exceto
`JWT_SECRET`, `VERIFY_SECRET` e `VITE_GOOGLE_CLIENT_ID`). Ele carrega as
credenciais reais de SMTP, WhatsApp, Instagram, LLM/STT, GRCVV e identificação e
**não é criado pelo workflow**. Se o namespace for recriado, o Secret precisa ser
restaurado do cofre; rotacionar uma credencial externa exige atualizar produção
e dev juntos. O Mongo (`portal` em `mongo.portal`) e o Redis
(`redis.portal`) também são os de produção; o boot dev fica com
`PORTAL_SKIP_MIGRATIONS=1` para não alterar schema nem semear dados. O backup
do Mongo de produção deve ser feito antes de qualquer manutenção nesse arranjo.

O GarageStack não tem mais ambiente dev: o carro aceita uma única conexão SAIC
por vez e um segundo ambiente não pode ser validado sem disputar o veículo.
Produção 1.0.0 em `https://fumaresia.teintinu.com` (Hostinger + BFF
`appAuth` → `gw-garagestack.teintinu.com`). A autenticação é do app: Google
OIDC, cookie de sessão, tokens de dispositivo/API e SignalR. O BFF encaminha
cookies/`Authorization`, redirecionamentos e WebSocket, e usa `X-Service-Token`
para que o gateway valide o BFF sem trocar o `Authorization` do usuário.
O legado `api`/`frontend` ficou em `0/0`, preservado para rollback.

O Ecovila teve o dev desativado por ser um site simples; produção 1.0.0 em
`https://ecovila.teintinu.com` (Tag v1.0.0, backend `ecovila-api`, legado
`ecovila` em `0/0`).

## 7. Token do conector do túnel

**Nome:** `token` no Kubernetes Secret `cloudflared-tunnel-token`
(namespace `edge-system`).  
**Como obter:** depois que `scope=tunnel` criar o túnel no Cloudflare, copie o
token do conector pelo dashboard **Zero Trust → Networks → Tunnels →
`hostinger-dev` → Configure → Install connector**. Não execute um comando que
imprima o token em log; cadastre-o diretamente no Secret do cluster pelo
procedimento de Kubernetes autorizado. O token não vai para o Git, para o BFF
nem para o workflow.

O reconciliador cria Access apenas quando a aplicação não existe. Aplicação
existente com o mesmo domínio/nome é preservada e não tem políticas alteradas;
mudança de proprietário deve ser revisada no dashboard ou por procedimento
explícito, nunca por overwrite silencioso.
