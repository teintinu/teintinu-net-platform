# Estado da implementação

**Data:** 30 de dezembro de 2026  
**Objetivo:** governança → DNS-first → fundação → plugin/Actions → dev isolado, sem criar tags `v1.0.0` e sem derrubar o legado.

## Decisões de escopo dos ambientes

- **Portal CVV é o único dev ativo** em `dev.portal-cvv.teintinu.com`, `gw-portal-cvv-dev.teintinu.com` e `ws-portal-cvv-dev.teintinu.com`.
- **O Portal CVV dev compartilha produção por decisão explícita do usuário (30/12/2026):** usa o MongoDB `portal`/`mongo.portal`, o Redis `redis.portal` e as credenciais reais dos serviços externos (Google, SMTP, WhatsApp/Instagram, PostoSocial/UC2B, LLM/STT, GRCVV). Para conter o risco:
  - backup do Mongo de produção foi feito antes da mudança;
  - o backend dev roda com `PORTAL_SKIP_MIGRATIONS=1`; o log confirma que migrations/seed são pulados;
  - `JWT_SECRET` e `VERIFY_SECRET` continuam próprios do dev;
  - a rede dev tem egress mínimo: DNS, Mongo/Redis de `portal` e portas públicas 80/443/587/993/8082;
  - a API/UI dev exige Basic Auth; o domínio temporário do Hostinger só responde health/root e não atende APIs/assets;
  - webhooks Meta continuam chegando à produção; o dev compartilha as credenciais e o envio, mas não foi configurado como receptor de webhook.
- **GarageStack dev foi desligado** porque o carro aceita uma única conexão SAIC por vez. Foram removidos namespace, workloads, rotas, CNAMEs, Access e o site Hostinger temporário; o namespace legado `garagestack` e `fumaresia.teintinu.com` permanecem ativos.
- **Ecovila dev foi desligado** por ser um site simples. Foram removidos namespace, workloads, rota, CNAMEs e o site Hostinger temporário; o namespace legado `ecovila` e `ecovila.teintinu.com` permanecem ativos.
- **Nenhuma tag `v1.0.0` foi criada.** O usuário liberou a publicação “assim que houver segurança”, mas o gate de produção ainda não está satisfeito: não há deploy de produção no Hostinger, o OIDC real não foi exercitado e o GarageStack depende de janela controlada do veículo/SAIC.

## Implementado e verificado

- estrutura independente em `hostinger-platform/`; repositório `teintinu/teintinu-net-platform`, branch `main`;
- manifests dos sites com ambientes, páginas, serviços, rotas e migrations; `disabledEnvironments: ["dev"]` em Ecovila e GarageStack bloqueia preflight, deploy, DNS, `bff config`, `edge config` e geração de workflows;
- registro de **29 entradas** de secrets, sem valores, e checklist por ambiente em [checklist-secrets.md](checklist-secrets.md);
- inventário DNS legado, parser BIND, planejador DNS-first e reconciliador com `plan_id`/rollback;
- grafo de páginas/BFFs/serviços; gate SemVer; release gate por SHA exata do GitHub Actions; preflight e registro de secrets;
- cliente Hostinger (TUS, build, status/logs) e empacotamento de BFF + frontend + `hostinger:build` em diretório temporário;
- BFF Bun sem estado: Allowlist do manifesto, proxy das rotas declaradas, sessão HMAC, CSRF por `Origin`, asserção de identidade curta, ticket de WS, SPA e health/ready;
- ticket de WS sem sessão BFF no Portal dev (`allowAnonymousTicketInDev`), porque a autenticação do Portal ocorre no protocolo WebSocket; o frontend reconhece hostnames `ws-*`;
- **Basic Auth de dev** no BFF (`BFF_BASIC_AUTH_USER`/`BFF_BASIC_AUTH_PASSWORD`), obrigatório pelo manifesto `basicAuthInDev`; health/root continuam acessíveis para a sonda;
- **bloqueio de host**: o BFF só atende dados no `publicOrigin`; o domínio temporário do Hostinger não acessa APIs/assets;
- **trava de boot** no backend do Portal (`PORTAL_SKIP_MIGRATIONS=1`), testada em `startup-config.test.ts`;
- manifestos Kubernetes de `cloudflared`, `edge-auth`, middlewares Traefik, isolamento e as exceções de rede do Portal;
- workflows GitHub Actions de deploy/rollback, CI, imagens e Cloudflare;
- bundle DSH com as nove tools;
- **71 testes passando**, typecheck sem erros e `validate` com **3 sites, 29 secrets, 0 issues**.

## Estado externo aplicado em 30/12/2026

### Cloudflare e DNS

- zonas `teintinu.com` e `hoda5.com` ativas; registros A legados preservados; DNSSEC ativo nas zonas, mas o novo DS ainda não foi cadastrado na Name.com;
- túnel `hostinger-dev` com duas rotas para o Traefik: `gw-portal-cvv-dev.teintinu.com` e `ws-portal-cvv-dev.teintinu.com`;
- `dev.portal-cvv.teintinu.com` é CNAME **DNS-only** para o Hostinger. Cloudflare Access não é aplicável: o hostname é de segundo nível e o Universal SSL `*.teintinu.com` não o cobre; proxy Cloudflare quebra o TLS. A proteção equivalente foi feita com Basic Auth no BFF;
- não há Access owner-only ativo;
- CNAMEs, rotas e Access de GarageStack/Ecovila dev foram removidos.

### Cluster Kubernetes

- `edge-system`: `edge-auth` **1/1** com 1 consumidor (Portal CVV), `cloudflared` **2/2** e `edge-auth-secrets` com o config filtrado;
- `portal-cvv-dev`: `portal-cvv-api` **3/3** com imagem `sha-85f673e` (API + fakes), usando Mongo/Redis de produção;
- Secret `portal-cvv-dev-secrets` (JWT/VERIFY próprios) e `portal-cvv-dev-external` (35 chaves externas copiadas do `portal-env`, sem JWT/VERIFY/Google ID);
- pods locais `mongo-0`, `redis` e os fakes continuam provisionados no namespace dev, mas o backend não os usa;
- `ecovila-dev` e `garagestack-dev` foram excluídos; namespaces legados não foram alterados;
- imagens importadas no containerd dos dois nós; o token `gh` não tem `write:packages`.

### Hostinger

- apenas o site do Portal CVV: `superb-seagreen-woodpecker-65.hostingersite.com`, alias `dev.portal-cvv.teintinu.com`;
- variáveis configuradas: `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`, `EDGE_IDENTITY_SECRET`, `BFF_DEV_LOGIN_TOKEN` (sem uso), `BACKEND_BASE_URL`, `VITE_WS_URL`, `VITE_GOOGLE_CLIENT_ID`, `BFF_BASIC_AUTH_USER`, `BFF_BASIC_AUTH_PASSWORD`;
- BFF com Basic Auth + bloqueio de host foi construído e publicado; o frontend embute o Google Client ID (origens dev/produção autorizadas no Google Cloud, confirmado pelo usuário).

### GitHub e CI

- branches `hostinger/dev-1.0.0` publicadas; PRs abertos: `teintinu/condominio#1`, `teintinu/cvv-mgp#52`, `teintinu/GarageStack#1`, não mergeados porque os checks estão sem runner;
- environments `dev` dos apps com `KUBE_CONFIG_B64`, `KUBE_SSH_KEY_B64`, `GHCR_PULL_TOKEN` e variables `HOSTINGER_USERNAME`, `HOSTINGER_DOMAIN`, `KUBE_SSH_HOST`, `KUBE_SSH_KNOWN_HOSTS`;
- falta `HOSTINGER_API_TOKEN` nos environments dos apps; `CLOUDFLARE_API_TOKEN`/variables da Cloudflare não estão cadastrados no repositório da plataforma; environments `production` ainda não existem.

## Validações de ponta a ponta

- **Backup de produção:** `mongodump --db portal --gzip` íntegro; cópia no control plane e outra local restrita. Antes/depois: `migrations=26`, `cursos=23`, `usuarios=14`, `plantonistas=15`; `portal-cvv.teintinu.com/health` 200. O dev não executou migrations/seed sobre o banco real.
- **Portal dev:** backend `/ready` respondeu `mongo: ok`, `redis: ok`; API acessível via BFF com Basic Auth; sem credencial, APIs/assets retornam `401`; no domínio temporário do Hostinger, APIs/assets retornam `404` e `/health` 200; ticket e WebSocket abriram com credencial.
- **Google:** bundle publicado contém o Client ID; tela de login em Chromium com Basic Auth mostra “Entrar com Google” e não exibe `missing_client_id` nem `unregistered_origin`; o backend alcança `oauth2.googleapis.com` (HTTP 400 sem token, como esperado). O login com uma conta Google real ainda precisa ser confirmado no navegador do usuário.
- **Rotas reais do Portal:** `POST /api/softphone/encerrar` 200, `GET /api/ajuda/download` 200, `POST /api/softphone/heartbeat` chegou ao backend (404 de plantonista inexistente no banco real para o login testado), `/api/session` fora da Allowlist 404.
- **Legado:** `ecovila.teintinu.com`, `fumaresia.teintinu.com` e `portal-cvv.teintinu.com` respondem 200; Traefik, edge-auth e cloudflared estão de pé.

## Pendências reais

1. **Validar login Google real** em `dev.portal-cvv` com a conta do proprietário; o client ID/origem e a saída do backend já estão prontos.
2. **Guardar/rotacionar o Basic Auth** (`BFF_BASIC_AUTH_PASSWORD`) no cofre. Cenário atual: credencial em arquivo local temporário `0600`; o BFF já bloqueia sem ela. A proteção Cloudflare Access não funciona nesse hostname de segundo nível sem certificado avançado.
3. **Secrets de CI:** emitir `HOSTINGER_API_TOKEN` e `CLOUDFLARE_API_TOKEN` e cadastrar variáveis Cloudflare; o runner do GitHub Actions precisa voltar para validar checks/workflows.
4. **Produção Hostinger e tags:** não implantadas; o Portal de produção continua no legado. Ecovila/GarageStack e OIDC real continuam pendentes para uma tag `v1.0.0` segura.
5. **Webhooks Meta:** o dev compartilha credenciais e envio, mas não recebe webhooks; produção continua sendo o único receptor. Testar webhook no dev exige outro app Meta ou troca temporária e coordenada da URL.
6. **Limpeza opcional:** remover `BFF_DEV_LOGIN_TOKEN` sem uso, pods locais de Mongo/Redis/fakes do dev e environments `dev` obsoletos de Ecovila/GarageStack.
7. **Rotação acoplada:** as credenciais externas do Portal dev e produção são as mesmas; rotacionar exige atualizar `portal-env`, `portal-cvv-dev-external` e os respectivos donos ao mesmo tempo.

## Comandos verificados

```text
bun test                         # 71 testes passando
bun run typecheck                # sem erros
bun run validate                 # 3 sites, 29 secrets, 0 issues
bun run build:plugin             # bundle dist/index.js gerado
```

## Ordem para continuar

1. Confirmar o login Google real no dev e armazenar a senha Basic Auth no cofre.
2. Resolver runner do GitHub Actions e cadastrar `HOSTINGER_API_TOKEN`/`CLOUDFLARE_API_TOKEN`; abrir e revisar os PRs.
3. Planejar produção com os secrets próprios de produção, backup, migrations controladas e OIDC real; só então avaliar as tags `v1.0.0`, que continuam sem criação.
