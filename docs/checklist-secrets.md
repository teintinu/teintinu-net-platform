# Checklist de secrets por ambiente

**Atualizado:** 30/12/2026  
**Escopo:** Ecovila, Portal CVV, GarageStack e a plataforma.  
**Regra:** este arquivo lista apenas nomes; valores ficam no hPanel, Kubernetes,
GitHub Environments ou cofre. `✅` presente, `❌` ausente, `⚪` presente mas sem uso.

## 1. Portal CVV dev (único dev ativo)

### Hostinger — site `superb-seagreen-woodpecker-65.hostingersite.com`

| Variável | Status | Observação |
| --- | --- | --- |
| `BFF_GATEWAY_TOKEN` | ✅ | Segredo do BFF de dev; distinto de produção |
| `BFF_SESSION_SECRET` | ✅ | Segredo HMAC do BFF de dev |
| `EDGE_IDENTITY_SECRET` | ✅ | Distinto de produção; também no `edge-auth-secrets` |
| `BACKEND_BASE_URL` | ✅ | `https://gw-portal-cvv-dev.teintinu.com`; não é segredo |
| `VITE_WS_URL` | ✅ | `wss://ws-portal-cvv-dev.teintinu.com/ws`; build-time |
| `VITE_GOOGLE_CLIENT_ID` | ✅ | Client ID público; build-time; adicionado nesta rodada |
| `BFF_BASIC_AUTH_USER` | ✅ | Usuário do gate Basic Auth dev; não é segredo |
| `BFF_BASIC_AUTH_PASSWORD` | ✅ | Novo segredo do gate Basic Auth; guardar no cofre |
| `BFF_DEV_LOGIN_TOKEN` | ⚪ | Ainda cadastrado, mas o BFF do Portal não tem rota `auth: session`; pode ser removido |

O OAuth Web Client do Google está autorizado para
`https://dev.portal-cvv.teintinu.com` e `https://portal-cvv.teintinu.com`
(confirmado pelo usuário). O backend valida o token via
`oauth2.googleapis.com/tokeninfo`; não usa `client_secret`.

### Kubernetes — `portal-cvv-dev`

| Secret | Chaves | Status |
| --- | --- | --- |
| `portal-cvv-dev-secrets` | `JWT_SECRET`, `VERIFY_SECRET` | ✅ próprios do dev |
| `portal-cvv-dev-external` | 35 chaves copiadas do `portal-env` de produção | ✅ criado manualmente; não é gerado pelo workflow |
| `ghcr-pull` | pull de imagens | ✅ |
| `edge-auth-secrets` (em `edge-system`) | `config.json`, `ticket-secret` | ✅ |
| `cloudflared-tunnel-token` (em `edge-system`) | `token` | ✅ |

`portal-cvv-dev-external` contém todas as chaves do `portal-env` de produção
**exceto** `JWT_SECRET`, `VERIFY_SECRET` e `VITE_GOOGLE_CLIENT_ID`: SMTP, Meta,
WhatsApp, Instagram, LLM/STT, GRCVV, identificação e configurações correlatas.
Se o namespace for recriado, esse Secret precisa ser restaurado do cofre.

O backend dev usa `mongo.portal`/`portal` e `redis.portal`, com
`PORTAL_SKIP_MIGRATIONS=1`. As credenciais externas compartilhadas devem ser
rotacionadas em produção e neste Secret ao mesmo tempo.

**Segurança:** `dev.portal-cvv` está com Basic Auth no BFF. Cloudflare Access
foi descartado para este hostname porque ele é de segundo nível e o Universal
SSL `*.teintinu.com` não cobre `dev.portal-cvv.teintinu.com`; torná-lo proxied
quebra o TLS. O domínio temporário do Hostinger só responde health/root e não
atende APIs/assets.

## 2. Portal CVV produção

### Legado atual (namespace `portal`) — funcionando

O Secret `portal-env` tem 38 chaves. O legado usa também `MONGO_URL`,
`MONGO_DB`, `REDIS_URL`, `PORTAL_URL` e `POSTOSOCIAL_URL` como variáveis do
Deployment. Não há ação pendente para o legado; o health, o schema e os dados
foram conferidos após o compartilhamento com o dev.

Chaves do `portal-env`:

`GRCVV_ALTERNATIVA_URL`, `GRCVV_AVISO_VERSAO`, `GRCVV_CONTA_ID`,
`GRCVV_CORE_TOKEN`, `GRCVV_FLOW_ID`, `GRCVV_POLITICA_URL`,
`GRCVV_POLITICA_VERSAO`, `GRCVV_SERVICE_TOKEN`, `IDENTIFICACAO_HMAC_KEY`,
`IDENTIFICACAO_JWT_SECRET`, `IDENTIFICACAO_TOKEN`, `INSTAGRAM_ACCESS_TOKEN`,
`INSTAGRAM_API_BASE_URL`, `INSTAGRAM_APP_SECRET`, `INSTAGRAM_GRAPH_VERSION`,
`INSTAGRAM_IG_USER_ID`, `INSTAGRAM_VERIFY_TOKEN`, `JWT_SECRET`,
`LEGACY_JWT_CUTOFF`, `LLM_API_KEY`, `LLM_LOCAL_API_KEY`,
`LLM_LOCAL_BASE_URL`, `LLM_LOCAL_MODEL`, `META_APP_SECRET`, `SMTP_FROM`,
`SMTP_HOST`, `SMTP_PASS`, `SMTP_PORT`, `SMTP_USER`, `STT_API_KEY`,
`STT_BASE_URL`, `STT_MODEL`, `VERIFY_SECRET`, `VITE_GOOGLE_CLIENT_ID`,
`WHATSAPP_FLOW_SCREEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TOKEN`,
`WHATSAPP_VERIFY_TOKEN`.

### Futura produção no Hostinger (ainda não implantada)

No hPanel/BFF: `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`,
`EDGE_IDENTITY_SECRET`, `BACKEND_BASE_URL`, `VITE_WS_URL`
(`wss://portal-cvv.teintinu.com/ws`), `VITE_GOOGLE_CLIENT_ID` (origem de
produção autorizada). O OIDC do BFF não é exigido pelo contrato atual do Portal
(rotas `auth: session` foram removidas); `OIDC_CLIENT_SECRET` está no registro
por herança e não é necessário para o Portal atual.

No backend de produção, transportar as 38 chaves do `portal-env` (menos
`VITE_GOOGLE_CLIENT_ID`, que é build-time) para um Secret do namespace de
produção e manter `JWT_SECRET`/`VERIFY_SECRET` próprios de produção. Não definir
`PORTAL_SKIP_MIGRATIONS` em produção.

## 3. Plataforma, CI e borda

### GitHub nos apps

Presentes nos environments `dev` dos três apps: secrets `KUBE_CONFIG_B64`,
`KUBE_SSH_KEY_B64`, `GHCR_PULL_TOKEN`; variables `HOSTINGER_USERNAME`,
`HOSTINGER_DOMAIN`, `KUBE_SSH_HOST`, `KUBE_SSH_KNOWN_HOSTS`.

| Item | Status | Onde |
| --- | --- | --- |
| `HOSTINGER_API_TOKEN` | ❌ | environment `dev` de cada app (necessário sobretudo no Portal; produção futura também). Sem ele os workflows de deploy/rollback não autenticam no Hostinger. |
| secrets/variables de `production` | ❌ | environments `production` dos apps ainda não existem; criar quando a produção for promovida. |
| `HOSTINGER_DOMAIN` de Ecovila/GarageStack | ⚪ | aponta para sites Hostinger já excluídos; limpar ou ignorar enquanto esses devs estiverem desligados |

`HOSTINGER_API_TOKEN` e `CLOUDFLARE_API_TOKEN` não são deriváveis dos tokens
disponíveis nesta sessão; precisam ser emitidos pelo proprietário no Hostinger e
na Cloudflare, com escopo mínimo, e cadastrados no GitHub/cofre.

### GitHub na plataforma `teintinu/teintinu-net-platform`

| Item | Tipo | Status | Uso |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | ❌ | plano/apply/rollback Cloudflare via Actions |
| `CLOUDFLARE_ACCOUNT_ID` | variable | ❌ | reconciliação de túnel/DNS |
| `CLOUDFLARE_DEV_CNAME_TARGET` | variable | ❌ | CNAME `dev.*` |
| `CLOUDFLARE_DEV_CNAME_PROXIED` | variable | ❌ | CNAME `dev.*` |
| `PLATFORM_OWNER_EMAIL` | variable | ⚪ | só se houver Access owner-only; hoje não há |

O runner do GitHub Actions também está indisponível (jobs `queued`), o que não
é um secret, mas bloqueia a validação dos PRs e dos workflows.

## 4. Ecovila — produção 1.0.0

- **Dev desativado**; não há ambiente para preencher. O GitHub `dev` ainda tem
  `HOSTINGER_DOMAIN`/secrets antigos e pode ser limpo.
- **Hostinger de produção** `treasured-powderblue-leopard-91.hostingersite.com`
  (alias `ecovila.teintinu.com`): `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`,
  `EDGE_IDENTITY_SECRET`, `BACKEND_BASE_URL=https://gw-ecovila.teintinu.com`.
- **Kubernetes `ecovila`:**
  - Secret `ecovila-api-env` com `LLM_API_KEY` (cópia autorizada de
    `fred/dh-env/DEEPSEEK_API_KEY`, decisão do usuário de 30/12/2026);
  - `ghcr-pull` copiado para o namespace;
  - consumidor `ecovila-production-bff` no `edge-auth-secrets`.
- **Produção legada preservada para rollback:** Secret `ecovila-env`
  (`MONGO_URL`, `MONGO_DB`, `PUBLIC_SITE_URL`); o Deployment legado
  `ecovila/ecovila` está em `0/0` e usa o mesmo Mongo.
- Tag `v1.0.0` em `7b293839…`; imagem final
  `ghcr.io/teintinu/ecovila-api:sha-7b29383…`; BFF build `01a2c82d-…`.

## 5. GarageStack — produção 1.0.0

- **Dev desativado**; não há ambiente para preencher. O namespace, site, DNS e
  Access de dev foram removidos (mantido apenas o manifesto de referência).
- **Hostinger de produção** `trusty-plum-lobster-46.hostingersite.com`
  (alias `fumaresia.teintinu.com`):
  `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`, `EDGE_IDENTITY_SECRET`,
  `BACKEND_BASE_URL=https://gw-garagestack.teintinu.com`.
  O BFF usa `bff.appAuth: true` (sem OIDC/sessão próprios): o login Google,
  cookie, device/API tokens e SignalR são do backend.
- **Kubernetes `garagestack`:** reutiliza `garagestack-secrets` e
  `garagestack-config` já existentes (Postgres, MQTT, SAIC, OIDC Google, VAPID,
  ABRP, OpenChargeMap e `OIDC_AUTHORITY`/escopos); `ghcr-pull` criado no
  namespace para a imagem da tag.
  - `garagestack-api` é a API nova; `garagestack-api-keys` é o PVC próprio de
    DataProtection.
  - `worker` foi atualizado para a imagem da tag; `saic-mqtt-gateway`,
    `postgres-0` e `mosquitto` são os mesmos (uma única conexão SAIC).
  - Consumidor `garagestack-production-bff` no `edge-auth-secrets`.
- **Legado preservado para rollback:** Deployments `api` e `frontend` em `0/0`;
  Ingress, Services, Secrets e Postgres/Mosquitto/SAIC continuam.
- Tag `v1.0.0` em `ee99ca2a…`; imagens finais
  `ghcr.io/teintinu/garagestack-api:sha-ee99ca2…` e
  `ghcr.io/teintinu/garagestack-worker:sha-ee99ca2…`; BFF build `01a2c85b-…`.
- Pendência operacional: o Worker novo teve um exit 139 isolado no start e
  ficou estável nos 5+ min seguintes (a imagem antiga reiniciava a cada ~90s).
  Monitorar 24h e confirmar o login Google real do proprietário no navegador.

## Prioridade imediata

1. Guardar `BFF_BASIC_AUTH_PASSWORD` do Portal dev no cofre fora do Git; o valor
   atual está em arquivo local temporário com permissão restrita.
2. Login Google real do GarageStack confirmado pelo proprietário em 30/12/2026.
   Observar o Worker por 24h (exit 139 isolado no start; estável depois).
3. Validar o login Google real em `dev.portal-cvv` com uma conta Google.
4. Runners hospedados do GitHub já funcionam. Faltam `HOSTINGER_API_TOKEN`
   (hPanel) e `CLOUDFLARE_API_TOKEN` (painel Cloudflare), variables Cloudflare,
   `KUBE_*`/`GHCR_PULL_TOKEN` e workflows chamadores do deploy reutilizável nos
   apps; os MCPs não emitem esses tokens de conta.
5. Portal CVV produção 1.0.0: decisão pendente; não criar tag nem mexer no
   legado sem autorização.
6. Rotação de credenciais compartilhadas do Portal exige atualizar
   `portal-env` e `portal-cvv-dev-external` juntos.
