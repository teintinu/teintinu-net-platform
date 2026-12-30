# Estado da implementação

**Data:** 30 de dezembro de 2026  
**Objetivo:** governança → DNS-first → fundação → plugin/Actions → dev isolado, sem criar tags `v1.0.0` e sem derrubar o legado.

## Decisão de escopo dos ambientes dev

- **Portal CVV é o único dev ativo** em `dev.portal-cvv.teintinu.com`, `gw-portal-cvv-dev.teintinu.com` e `ws-portal-cvv-dev.teintinu.com`.
- **GarageStack dev foi desligado** em 30/12/2026 porque o carro aceita uma única conexão SAIC por vez; um segundo ambiente permanente disputaria o veículo com o legado. Foram removidos o namespace `garagestack-dev`, workloads, rotas, CNAMEs, Access e o site Hostinger temporário. O namespace legado `garagestack` e `fumaresia.teintinu.com` permanecem ativos.
- **Ecovila dev foi desligado** em 30/12/2026 por decisão do usuário: o site é simples e não precisa de um segundo ambiente. Foram removidos o namespace `ecovila-dev`, workloads, rota, CNAMEs e o site Hostinger temporário. O namespace legado `ecovila` e `ecovila.teintinu.com` permanecem ativos.
- **Nenhuma tag `v1.0.0` foi criada.** O usuário liberou a publicação “assim que houver segurança”; o gate ainda não está satisfeito para produção: Ecovila e GarageStack não têm deploy de produção no Hostinger, o OIDC real não foi exercitado e o GarageStack ainda depende do gateway SAIC. As tags continuam para decisão posterior.

## Implementado e verificado localmente

- estrutura independente em `hostinger-platform/`, sem vínculo de runtime com o gerenciador antigo;
- manifests dos sites Ecovila, Portal CVV e GarageStack, com ambientes, páginas, serviços, rotas e caminhos de migrations; `disabledEnvironments: ["dev"]` em Ecovila e GarageStack é aplicado por preflight, deploy Hostinger, plano DNS, `bff config`, `edge config` e geração de workflows, então esses devs não podem ser recriados por engano;
- registro de **28 entradas** de secrets por dono, ambiente, destino, escopo e procedimento, sem valores;
- inventário DNS legado de `hoda5.com` e `teintinu.com`, copiado em modo somente leitura;
- parser BIND e planejador DNS-first determinístico: preserva registros legados, ignora SOA/NS do ápice, adiciona `dev.*` sem alterar alvos existentes, gera avisos e rejeita conflito;
- grafo muitos-para-muitos de páginas/BFFs/serviços, incluindo consumidores compartilhados;
- gate SemVer: PATCH com migration falha, MINOR com migration passa, primeiro release precisa ser `v1.0.0`, dev precisa estar verde na mesma SHA;
- gate de release consulta o GitHub Actions pela SHA exata e não aceita evidência informada pelo chamador;
- preflight com checks de árvore limpa, secrets por nome, plano Cloudflare, gate de dev e registro de secrets;
- reconciliador DNS declarativo com `plan_id` e rollback somente das mudanças aplicadas;
- reconciliador de túnel/Access com normalização de ingress, CNAME proxied, Access owner-only, snapshot e rollback;
- cliente Hostinger com upload TUS, build Node/Bun, status/logs e confirmação de `completed`;
- empacotamento de deploy que monta checkout do app, runtime do BFF, `config.json` e `hostinger:build` em diretório temporário;
- BFF Bun sem estado: Allowlist do manifesto, proxy das rotas declaradas, sessão HMAC, CSRF por `Origin`, remoção de cookie/headers de identidade do cliente, login sintético apenas em `dev`, asserção de identidade curta, SPA e health/ready;
- OIDC de produção implementado e testado com provedor falso, incluindo PKCE, JWKS, `iss`/`aud`/`exp`/`nonce` e allowlist;
- ticket de WebSocket: BFF expõe `POST /__session/ticket`; edge-auth valida token de serviço, emite ticket curto de uso único e o frontend o envia em `wss://.../ws?ticket=`;
- no Portal CVV dev, o ticket pode ser emitido sem sessão BFF (`allowAnonymousTicketInDev` no manifesto), porque a autenticação do portal acontece dentro do próprio protocolo WebSocket; produção continua exigindo sessão BFF/OIDC. O cliente do portal reconhece hostnames `ws-*` além de `ws.*`;
- edge-auth em Bun com token de serviço, Allowlist por rota, ticket, asserção de identidade e headers de usuário; `config.json` usa hashes SHA-256 e segredo de identidade por consumidor;
- manifests Kubernetes de `cloudflared`, `edge-auth`, middlewares Traefik e isolamento de dev;
- workflows GitHub Actions de deploy/rollback, CI, imagens do gateway e Cloudflare;
- bundle DSH com as nove tools e testes de registro/dispose/init/verify;
- **69 testes passando**, typecheck sem erros e `validate` com **3 sites, 28 secrets, 0 issues**.

## Estado externo aplicado em 30/12/2026

### Governança e repositórios

- `hostinger-platform` é um repositório independente em `teintinu/teintinu-net-platform`, branch `main`.
- As branches `hostinger/dev-1.0.0` dos três apps foram publicadas e os PRs foram abertos: `teintinu/condominio#1`, `teintinu/cvv-mgp#52` e `teintinu/GarageStack#1`. Os três estão `MERGEABLE`, mas não foram mergeados porque os checks do GitHub Actions estão sem runner.
- GitHub Environments `dev` configurados com `KUBE_CONFIG_B64`, `KUBE_SSH_KEY_B64`, `GHCR_PULL_TOKEN`, `HOSTINGER_USERNAME`, `HOSTINGER_DOMAIN`, `KUBE_SSH_HOST` e `KUBE_SSH_KNOWN_HOSTS`.
- `HOSTINGER_API_TOKEN` não está disponível nessa conta e os jobs do GitHub Actions permaneceram `queued` sem runner durante a publicação. Por isso os builds/uploads foram feitos pelo MCP do Hostinger e as imagens foram importadas diretamente no containerd dos dois nós.

### Cloudflare e DNS

- zonas `teintinu.com` e `hoda5.com` ativas; registros A legados preservados;
- DNSSEC reativado nas zonas, mas o novo DS ainda não foi cadastrado na Name.com; a validação pública permanece sem cadeia completa;
- túnel `hostinger-dev` criado e configurado com **duas rotas** para o Traefik: `gw-portal-cvv-dev.teintinu.com` e `ws-portal-cvv-dev.teintinu.com`;
- **somente esses dois CNAMEs de gateway** e `dev.portal-cvv.teintinu.com` estão ativos no DNS de dev; não há Access owner-only ativo;
- CNAMEs, rotas de túnel e Access de GarageStack e Ecovila dev foram removidos.

### Cluster Kubernetes

- control plane `srv1550081.hstgr.cloud` e worker `srv1159895.hstgr.cloud`, ambos `x86_64`;
- `edge-system`: `edge-auth` **1/1** com **1 consumidor** (Portal CVV), `cloudflared` **2/2** e `edge-auth-secrets` com o `config.json` filtrado;
- `portal-cvv-dev`: `portal-cvv-api` **3/3** (API, fake-postosocial, fake-uc2b), Mongo próprio, Redis e Services `portal-cvv-dev-api`, `portal-cvv-fake-ps`, `portal-cvv-fake-uc2b`;
- `ecovila-dev` e `garagestack-dev` foram excluídos; os namespaces legados `ecovila`, `garagestack`, `portal`, `auth` e `kube-system` não foram alterados;
- imagens dos backends fixadas por SHA; `ghcr-pull` presente no namespace ativo. O token do `gh` não tem `write:packages`, então as imagens foram importadas nos dois nós em vez de enviadas ao GHCR.

### Hostinger

- apenas o site de dev do **Portal CVV** permanece ativo: `superb-seagreen-woodpecker-65.hostingersite.com`, com alias `dev.portal-cvv.teintinu.com`;
- BFF do Portal CVV republicado com o runtime atual e as variáveis de dev (`BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`, `EDGE_IDENTITY_SECRET`, `BFF_DEV_LOGIN_TOKEN`, `BACKEND_BASE_URL`, `VITE_WS_URL`);
- os sites de dev de Ecovila e GarageStack foram excluídos do Hostinger.

## Validações de ponta a ponta realizadas

- **Portal CVV BFF**: `/health` e `/ready` responderam `200`, SPA e `/softphone` `200`, `X-Robots-Tag: noindex, nofollow` em todas as respostas; rota fora da Allowlist `404`.
- **Portal CVV login sintético**: `POST /__dev/login` com `BFF_DEV_LOGIN_TOKEN` e `Origin` correto respondeu `200`.
- **Portal CVV ticket e HTTP**: `POST /__session/ticket` respondeu `200` com ticket; o WebSocket em `wss://ws-portal-cvv-dev.teintinu.com/ws?ticket=...` abriu e fechou normalmente. No dev, o ticket é emitido **sem cookie de sessão BFF** quando há `Origin` correto; sem `Origin` ou com origem diferente responde `403`. O frontend foi corrigido para pedir ticket em hostnames `ws-*` (além de `ws.*`); produção continua exigindo sessão BFF/OIDC. As rotas reais do app também foram validadas pela borda: `POST /api/softphone/heartbeat` alcançou o backend (404 de plantonista ausente no estado fake), `POST /api/softphone/encerrar` respondeu `200`, `GET /api/ajuda/download` respondeu `200` e `/api/session` (fora da Allowlist) respondeu `404`.
- **Gateway**: sem token de serviço `401`; com token do BFF, rota permitida chega ao backend e rota proibida responde `403`; o endpoint de tickets em `gw-portal-cvv-dev.teintinu.com/__edge/tickets` respondeu `401` sem token e `200` com o token do Portal CVV.
- **Ecovila** (antes de o dev ser desligado): BFF `/health`, `/ready`, SPA e `/api/content/pages` responderam `200` e o gateway autenticou/encaminhou conteúdo real; o build e o deploy foram então removidos por decisão de escopo.
- **GarageStack** (antes de o dev ser desligado): a API em `DEMO_MODE` passou em `/health`, `/api/health`, login `demo/demo` e veículo sintético; o ambiente foi removido porque não faz sentido manter dev concorrente com a conexão única do carro.
- **Legado**: `ecovila.teintinu.com`, `fumaresia.teintinu.com`, `portal-cvv.teintinu.com` e os demais serviços fora do escopo continuam atendidos pelos namespaces legados; a verificação de saúde final está registrada no fechamento desta rodada.

## Pendências reais

1. **Autenticação HTTP do Portal CVV ainda depende de headers do cliente**: o manifesto agora reflete as rotas reais do frontend (`/api/softphone/heartbeat`, `/api/softphone/encerrar`, `/api/ajuda/download`) e o BFF não exige sessão própria nelas; o backend ainda confia em `x-login-188` e `x-user-id` para autorizar. Antes de produção é preciso validar esses headers no servidor (ou substituí-los por sessão/asserção assinada); é uma pendência de segurança do app, não do contrato BFF.
2. **Produção no Hostinger não foi implantada** para Ecovila nem para GarageStack. O OIDC real (issuer/client/secret/allowlist) não foi testado contra um provedor real; o GarageStack depende de sinalização/SAIC e da conexão única do carro para uma eventual janela controlada. É isso que impede uma tag `v1.0.0` segura.
3. **GitHub Actions**: é preciso um runner disponível para validar os checks dos PRs e `HOSTINGER_API_TOKEN` para os workflows de deploy. Os PRs já estão abertos e aguardam a execução dos checks antes do merge.
4. **DNSSEC**: cadastrar os novos DS na Name.com quando o legado estiver estabilizado.
5. **Tags `v1.0.0`**: não criadas, conforme decisão do usuário e pendência de produção.

## Comandos verificados

```text
bun test                         # 69 testes passando
bun run typecheck                # sem erros
bun run validate                 # 3 sites, 28 secrets, 0 issues
bun run build:plugin             # bundle dist/index.js gerado
```

## Ordem para continuar

1. Implementar o mapeamento de rotas do Portal CVV (`/api/health` → `/health`, `/api/session`, `/api/login`, `/api/softphone/*`) e repetir login/ticket/WebSocket.
2. Resolver runner do GitHub Actions e `HOSTINGER_API_TOKEN`; abrir e revisar PRs dos três apps; manter o Portal CVV dev verde.
3. Planejar o deploy de produção do Ecovila e do GarageStack somente com OIDC real, imagem imutável, migrations e backup; para o GarageStack, usar uma janela controlada com o veículo.
4. Só então avaliar as tags `v1.0.0`, que continuam sem criação.
