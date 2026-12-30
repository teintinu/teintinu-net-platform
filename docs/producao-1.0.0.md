# Produção 1.0.0 — Ecovila e GarageStack

**Data:** 30/12/2026  
**Escopo:** promover Ecovila e GarageStack para produção no Hostinger + Kubernetes,
com tag `v1.0.0` somente após validação, e desativar o legado sem excluir recursos.

## Ecovila

| Item | Valor |
| --- | --- |
| Tag | `v1.0.0` em `7b293839f9b06f752ba5b5696db6b3aa8e91c47e` (PR #1 mergeado) |
| Público | `https://ecovila.teintinu.com` → CNAME DNS-only para `treasured-powderblue-leopard-91.hostingersite.com` |
| BFF final | build `01a2c82d-14ad-7b53-b8f8-6c39e1e1e163` |
| Backend | Deployment `ecovila/ecovila-api`, imagem `ghcr.io/teintinu/ecovila-api:sha-7b29383…` |
| Banco | Mongo `mongo.ecovila`/`ecovila` de produção, compartilhado com o legado |
| Gateway | `https://gw-ecovila.teintinu.com` (túnel + edge-auth com o consumidor `ecovila-production-bff`) |
| Legado | `ecovila/ecovila` escalado para `0/0`, preservado (Namespace, Deployment, Service, Ingress, Mongo e backups) |

O chat usa DeepSeek com a chave copiada de `fred/dh-env/DEEPSEEK_API_KEY` para o
Secret `ecovila/ecovila-api-env` (decisão do usuário).

## GarageStack

| Item | Valor |
| --- | --- |
| Tag | `v1.0.0` em `ee99ca2aff6d3787f48b9ca8932c3c44fea36830` (PR #1 mergeado) |
| Público | `https://fumaresia.teintinu.com` → CNAME DNS-only para `trusty-plum-lobster-46.hostingersite.com` |
| BFF final | build `01a2c85b-31fb-7e8f-a8ae-b1d48ff31d28` |
| Backend | Deployment `garagestack/garagestack-api`, imagem `ghcr.io/teintinu/garagestack-api:sha-ee99ca2…` |
| Worker | Deployment `garagestack/worker`, imagem `ghcr.io/teintinu/garagestack-worker:sha-ee99ca2…` |
| Banco/telemetria | Postgres `postgres-0`, Mosquitto e `saic-mqtt-gateway` existentes (uma única conexão SAIC) |
| Gateway | `https://gw-garagestack.teintinu.com` (túnel + edge-auth com `garagestack-production-bff`) |
| Legado | `garagestack/api` e `garagestack/frontend` em `0/0`, preservados com Ingress e Secrets |

### Autenticação própria do app no BFF

O GarageStack autentica no próprio backend (Google OIDC, cookie de sessão,
tokens de dispositivo/API e SignalR). Por isso o BFF ganhou o modo explícito
`bff.appAuth: true` e rotas `auth: "app"`:

- o BFF não cria sessão nem OIDC; encaminha `Cookie`, `Authorization`,
  redirecionamentos OIDC, `Set-Cookie` e o upgrade WebSocket;
- ao gateway, o BFF se identifica com `X-Service-Token`; o `edge-auth` valida
  esse token e o `Authorization` do cliente segue intacto para o app;
- o manifesto lista os prefixos de API explicitamente (sem wildcard `/api/*`),
  preservando a guarda de rotas amplas da plataforma;
- o worker/edge-auth em produção usa a imagem atual e aceita as rotas explícitas
  declaradas no manifesto (a validação antiga de rota ampla continua valendo).

## Login Google (GarageStack)

Confirmado pelo proprietário em 30/12/2026: o login real com a conta Google funciona
no navegador. O redirecionamento e os cookies já haviam sido validados.

## Rollback

### Ecovila
1. Recriar o registro `A ecovila.teintinu.com → 187.124.248.88` (TTL 3600, DNS-only)
   no Cloudflare.
2. `kubectl -n ecovila scale deployment/ecovila --replicas=1`.
3. O Deployment `ecovila-api` pode permanecer; o legado usa o mesmo Mongo.

### GarageStack
1. Recriar os registros `A fumaresia.teintinu.com → 187.41.110.244` e
   `→ 187.124.248.88` (TTL 3600, DNS-only) e remover o CNAME para o Hostinger.
2. `kubectl -n garagestack scale deployment/api deployment/frontend --replicas=1`.
3. Opcional: voltar o Worker para `garagestack-worker:teintinu` e a API nova para
   a imagem anterior; o BFF/edge-auth podem ser mantidos, pois o tráfego volta ao
   Ingress legado por DNS.
4. Recursos legados nunca foram excluídos (Namespace, Deployments, Services,
   Ingress, Secrets, Postgres, Mosquitto e gateway SAIC).

## Observação operacional

A API nova ficou estável (0 restarts durante a validação). O Worker novo teve
um único exit 139 logo após iniciar (a imagem antiga reiniciava a cada ~90s).
Após o restart automático, o Worker novo ficou estável por mais de 5 minutos e
`/api/health` passou a reportar database, mqtt e worker saudáveis. Manter a
observação por 24h; o crash é anterior a esta migração.

## Backups pós-release (30/12/2026)

- GarageStack Postgres (`pg_dump -Fc`, gzip): `/root/backups/garagestack-prod-20261230T191710Z.dump.gz` no control plane e `/tmp/garagestack-prod-20261230T191710Z.dump.gz` local (~469 KB).
- Ecovila Mongo (`mongodump --db ecovila --archive --gzip`): `/root/backups/ecovila-mongo-20261230T191710Z.archive.gz` e cópia local. O banco contém as coleções de chat/sugestões; o conteúdo editorial do site não está nele.
- Nenhum schema/migration foi alterado nesta rodada; os dados do GarageStack são compartilhados com o legado preservado.
