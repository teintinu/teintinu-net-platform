# Estado da implementação

**Data:** 30 de dezembro de 2026  
**Objetivo concluído desta rodada:** produção 1.0.0 de Ecovila e GarageStack, gate de release para apps sem dev, tag `v1.0.0` após validação e legado desativado sem exclusão.

## Entregas desta rodada

### Ecovila 1.0.0

- PR #1 mergeado e tag `v1.0.0` em `7b293839f9b06f752ba5b5696db6b3aa8e91c47e`.
- Backend novo `ecovila/ecovila-api` (imagem `ghcr.io/teintinu/ecovila-api:sha-7b29383…`) usando o Mongo de produção; legado `ecovila/ecovila` em `0/0`, preservado.
- Chat real via DeepSeek (chave copiada de `fred/dh-env` para `ecovila/ecovila-api-env`), validado com “PRODUCAO OK”; chats de teste removidos do Mongo.
- Gateway `gw-ecovila.teintinu.com` e BFF de produção no Hostinger (`treasured-powderblue-leopard-91.hostingersite.com`, alias `ecovila.teintinu.com`).
- DNS virou CNAME DNS-only para o Hostinger; certificado emitido; health, SPA, API e chat validados.

### GarageStack 1.0.0

- PR #1 mergeado e tag `v1.0.0` em `ee99ca2aff6d3787f48b9ca8932c3c44fea36830`.
- Backend novo `garagestack/garagestack-api` (imagem `…:sha-ee99ca2…`) convivendo com o legado no mesmo namespace, usando Postgres/Mosquitto/Worker/gateway SAIC existentes (uma única conexão SAIC).
- Worker atualizado para a imagem da tag `v1.0.0` (`ghcr.io/teintinu/garagestack-worker:sha-ee99ca2…`).
- Gateway `gw-garagestack.teintinu.com` (túnel + edge-auth). BFF de produção no Hostinger (`trusty-plum-lobster-46.hostingersite.com`, alias `fumaresia.teintinu.com`), DNS CNAME DNS-only, certificado e health validados.
- Autenticação nativa preservada: Google OIDC, cookie de sessão, token de dispositivo/API e SignalR WebSocket passam pelo BFF; o gateway valida o BFF por `X-Service-Token` para não sobrescrever o `Authorization` do app.
- Legado `garagestack/api` e `garagestack/frontend` em `0/0`, preservados com Ingress, Services, Secrets e PVCs.
- Validado em produção: `/health` 200, SPA 200, `/api/auth/config` 200, 401 sem credencial, token de dispositivo 200 em `/api/vehicles`, `/api/auth/me`, status do veículo e notificações, OIDC 302 para Google com `redirect_uri` público e cookies de correlação, `negotiate` 200 e handshake WebSocket SignalR (`{}`) pelo BFF.

### Gate de release para apps sem dev

- `ProductionGateInput.skipDevGate`: quando o manifesto declara `dev` desativado, o gate dispensa `devRun` na mesma SHA e emite aviso de que a promoção depende de backup/smoke de produção.
- CLI `release-gate` não consulta GitHub/dev nem exige `GITHUB_TOKEN` nesse caso.
- Coberto por teste; suíte com **76 testes** passando e typecheck sem erros.

### BFF para apps com autenticação própria

- Novo modo explícito `bff.appAuth: true` + rotas `auth: "app"` no manifesto.
- BFF encaminha cookies, `Authorization`, `Set-Cookie`, redirecionamentos e WebSocket (relay Bun) sem criar sessão própria; usa `X-Service-Token` para o gateway.
- Rotas continuam explícitas no manifesto (215 rotas do GarageStack: prefixos `/api/*` por método + `/hubs/*`), sem liberar `/api/*` genérico.
- Testes cobrem passthrough, preservação de cookies/auth, validação de rota ampla e edge-auth por `X-Service-Token`.

## Decisões de escopo dos ambientes

- **Portal CVV é o único dev ativo** em `dev.portal-cvv.teintinu.com`, `gw-portal-cvv-dev.teintinu.com` e `ws-portal-cvv-dev.teintinu.com`.
- **O Portal CVV dev compartilha produção por decisão explícita do usuário (30/12/2026):** Mongo `portal`, Redis `portal` e credenciais reais dos serviços externos; `PORTAL_SKIP_MIGRATIONS=1`; backup do Mongo feito antes. O login é o próprio do Portal (Google, PostoSocial ou UC2B); o Basic Auth do BFF foi removido em 31/12/2026 para não anteceder o login do app.
- **GarageStack e Ecovila não têm dev.** Foram desligados; o carro aceita uma única conexão SAIC por vez. Os manifests mantêm o bloco de demo apenas para referência, sem provisionamento.
- **Fora do escopo:** GPS, UPR Explicação e Fred não recebem alterações deste projeto.

## Estado externo aplicado (30/12/2026)

### Cloudflare e DNS

- Zonas `teintinu.com` e `hoda5.com`; DNSSEC ativo, DS novo ainda não cadastrado na Name.com.
- Túnel `hostinger-dev` (`f56dc313-…`) com rotas `gw-portal-cvv-dev`, `ws-portal-cvv-dev`, `gw-ecovila` e `gw-garagestack` → Traefik.
- `ecovila.teintinu.com` e `fumaresia.teintinu.com` são CNAME DNS-only para os sites Hostinger de produção; `dev.portal-cvv.teintinu.com` também é CNAME DNS-only.
- Rollback registrado em [producao-1.0.0.md](producao-1.0.0.md).

### Kubernetes

- `edge-system`: `edge-auth` **1/1** com **3 consumidores** (`portal-cvv-dev-bff`, `ecovila-production-bff`, `garagestack-production-bff`), `cloudflared` **2/2**.
- `ecovila`: `ecovila-api` 1/1 (tag 1.0.0), `ecovila` legado 0/0, `mongo-0` 1/1.
- `garagestack`: `garagestack-api` 1/1 (tag 1.0.0), `worker` 1/1 (tag 1.0.0), `api` e `frontend` legados 0/0, `postgres-0`, `mosquitto` e `saic-mqtt-gateway` preservados.
- `portal-cvv-dev`: backend dev 3/3 com Mongo/Redis de produção; autenticação pelo login próprio do Portal.
- Imagens importadas diretamente no containerd dos dois nós; token `gh` sem `write:packages`.

### Hostinger

- Portal CVV dev: `superb-seagreen-woodpecker-65.hostingersite.com`.
- Ecovila produção: `treasured-powderblue-leopard-91.hostingersite.com` (build final `01a2c82d-…`).
- GarageStack produção: `trusty-plum-lobster-46.hostingersite.com` (build final `01a2c85b-…`).
- Segredos do BFF (tokens/sessão/identidade) ficam em arquivos locais `0600` e nos GitHub Environments/cofre; nunca no Git.

### GitHub e CI

- PRs: `teintinu/condominio#1` e `teintinu/GarageStack#1` mergeados; `teintinu/cvv-mgp#52` (Portal) permanece aberto, sem tag.
- Tags `v1.0.0` criadas apenas para Ecovila e GarageStack; **Portal CVV não tem tag**.
- Actions seguem sem runner (`queued`); `HOSTINGER_API_TOKEN` e `CLOUDFLARE_API_TOKEN` ausentes dos GitHub Environments. A validação desta rodada foi operacional, direta no cluster/Hostinger/Cloudflare.

## Validações de ponta a ponta

- **Ecovila:** `/health` 200 (`site: ecovila, environment: production`), SPA e `/api/content/pages` 200, chat real via BFF → `PRODUCAO OK`; health permaneceu 200 após desligar o legado; chats de smoke removidos.
- **GarageStack:** `/health` 200, SPA titular `GarageStack`, OIDC 302 para Google com `redirect_uri=https://fumaresia.teintinu.com/api/auth/oidc/callback` e `Set-Cookie` de nonce/correlação, 401 sem credencial, device token 200 em `/api/vehicles`, `/api/auth/me` e status, notificações 200 (`/api/settings` 403 é esperado para device token sem account key), `negotiate` 200 e WebSocket SignalR real com handshake `{}` pelo BFF.
- **Portal dev:** `/ready` com Mongo/Redis ok, domínio temporário bloqueando APIs e `/health` 200, ticket/WS abrindo; o app abre no login próprio (Google/PostoSocial/UC2B), sem Basic Auth do BFF.
- **Legado:** rollback documentado; recursos não excluídos.

## Pendências reais

1. **Login Google real do GarageStack:** confirmado pelo proprietário em 30/12/2026 (funciona no navegador com a conta real). Nada a fazer.
2. **Worker:** a imagem antiga reiniciava a cada ~90s por exit 139; o Worker novo teve um único exit 139 no start e ficou estável nos 5+ min seguintes, com `/api/health` saudável. Monitorar 24h e investigar o crash (kernels 7.0 / runtime) se reaparecer.
3. **CI:** os runners hospedados do GitHub voltaram a funcionar (`Platform checks`, `Publicar imagem do BFF` e `build-gateway` verdes em 30/12/2026). Faltam secrets/variables (0 no repositório da plataforma e nos apps) e chamadores dos workflows reutilizáveis de deploy/rollback nos repositórios dos apps. O MCP do Cloudflare não pode emitir tokens (`/user/tokens` e `/accounts/.../tokens` retornam 403); o MCP do Hostinger expõe apenas tokens de e-mail/IA Router. Para fechar o CI, criar `CLOUDFLARE_API_TOKEN` no painel Cloudflare e `HOSTINGER_API_TOKEN` no hPanel, além de `KUBE_*`, `GHCR_PULL_TOKEN` e variables; a operação direta via MCP/SSH continua sendo o caminho validado.
4. **Portal CVV produção 1.0.0:** continua no legado; PR #52 aguarda decisão. Não criar tag.
5. **Secrets/rotação:** rotacionar credenciais externas compartilhadas exige atualizar `portal-env` e `portal-cvv-dev-external` juntos.
6. **Limpeza opcional:** remover `BFF_DEV_LOGIN_TOKEN` sem uso e environments `dev` obsoletos de Ecovila/GarageStack.

## Comandos verificados

```text
bun test                         # 76 testes passando
bun run typecheck                # sem erros
bun run validate                 # 3 sites, secrets e 0 issues
bun run build:plugin             # bundle dist/index.js gerado
```

## Ordem para continuar

1. Confirmar o login Google real do GarageStack no navegador e observar o Worker por 24h.
2. Restabelecer runner/CI e cadastrar os tokens de API que faltam.
3. Avaliar o Portal CVV produção 1.0.0 (sem tag antes de decisão) e a rotação de credenciais compartilhadas.
