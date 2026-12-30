# Estado da implementação

**Data:** 30 de dezembro de 2026  
**Objetivo ativo:** governança → DNS-first → fundação → plugin/Actions → dev isolado, sem criar tags `v1.0.0` e sem tocar no legado.

## Implementado e verificado localmente

- estrutura independente em `hostinger-platform/`, sem vínculo de runtime com o gerenciador antigo;
- manifests dos sites Ecovila, Portal CVV e GarageStack, com ambientes dev/produção, páginas, serviços, rotas e caminhos de migrations;
- registro de 23 entradas de secrets por dono, ambiente, destino, escopo e procedimento, sem valores;
- inventário DNS legado de `hoda5.com` e `teintinu.com`, copiado em modo somente leitura do gerenciador local;
- parser BIND e planejador DNS-first determinístico: preserva registros legados, ignora SOA/NS do ápice, adiciona `dev.*` sem alterar alvos existentes, gera avisos e rejeita conflito;
- grafo muitos-para-muitos de páginas/BFFs/serviços, incluindo consumidores compartilhados;
- gate SemVer: PATCH com migration falha, MINOR com migration passa, primeiro release precisa ser `v1.0.0`, dev precisa estar verde na mesma SHA;
- gate de release consulta o GitHub Actions pela SHA exata e não aceita evidência informada pelo chamador;
- preflight com checks de árvore limpa, secrets por nome, plano Cloudflare, gate de dev e registro de secrets;
- cliente Cloudflare de leitura e escrita mínima para DNS, com confirmação de diff e rollback somente das mudanças aplicadas;
- reconciliador DNS declarativo: o `plan_id` amarra a execução ao diff revisado; plano desatualizado falha antes de escrever; rollback não apaga registro criado que foi alterado depois;
- reconciliador de túnel/Access: `scope=tunnel` deriva rotas de `infra/cloudflare/tunnel-state.json`, cria túnel remoto se ausente, normaliza ingress preservando rotas de terceiros, cria Access owner-only quando ausente e falha em conflito de tipo/nome; `plan_id` também vincula o e-mail permitido quando a aplicação será criada; o plano DNS de `dev` adiciona CNAMEs proxied das rotas para `<tunnel-id>.cfargotunnel.com` quando o túnel existe; o apply gera snapshot e o rollback restaura o ingress anterior e remove apenas o Access criado pelo apply;
- cliente Hostinger real e testado com fetch falso: gera URL TUS, envia arquivo em blocos, inicia build Node/Bun, consulta estado/logs e só considera sucesso com `completed`;
- empacotamento de deploy: o workflow monta em diretório temporário o checkout do app, o runtime do BFF, o `config.json` derivado do manifesto e o script `hostinger:build`; o checkout original não é alterado;
- BFF Bun sem estado: Allowlist derivada do manifesto, proxy somente das rotas declaradas, sessão HMAC, CSRF por `Origin`, remoção de cookie/headers de identidade do cliente, login sintético apenas em `dev`, SPA e health/ready;
- OIDC de produção: authorization code + PKCE, cookie de transação assinado, ID token RS256 verificado por JWKS, validação de `iss`/`aud`/`exp`/`nonce`, allowlist obrigatória de e-mail/domínio e recusa de iniciar sem OIDC quando há rota de sessão em produção;
- asserção de identidade curta assinada pelo BFF e validada pelo edge-auth, vinculada a consumidor, site, ambiente, método e rota;
- antes do build, o deploy consulta somente os nomes das variáveis Node/Bun no Hostinger e falha se faltar nome obrigatório do BFF/OIDC; valores mascarados nunca são lidos;
- contrato opcional `backend` no manifesto do site: imagem OCI sem tag, Dockerfile, Deployment/container, namespace e manifestos por ambiente; validação exige `backend.dev` com namespace terminando em `-dev`;
- CLI: `validate`, `graph`, `preflight`, `dns inventory`, `dns plan`, `release gate`, `hostinger deploy`, `backend spec`, `edge config`, `cloudflare plan|apply|rollback`, `cloudflare tunnel plan|apply`, `bff config`;
- edge-auth de referência em Bun: token de serviço, Allowlist por rota, ticket curto de uso único, expiração, asserção de identidade e headers de usuário; cada consumidor valida identidade com o próprio `identitySigningSecret` (fallback global opcional);
- `edge config --env <dev|production> --out <arquivo>` deriva consumidores e rotas dos manifests, exige `EDGE_TICKET_SECRET`, `BFF_GATEWAY_TOKEN_<SITE>` e `EDGE_IDENTITY_SECRET_<SITE>`, grava o JSON com permissão `0600` e imprime apenas o resumo, nunca tokens ou segredos;
- ticket de WebSocket do Portal CVV: o manifesto declara `/ws` com `auth: ticket`; o BFF expõe `POST /__session/ticket` (sessão válida + `Origin`), chama o edge-auth em `/__edge/tickets` e o frontend busca um ticket novo a cada conexão/reconexão de `wss://ws.*`, anexando `?ticket=`; a rota Traefik `edge-auth-tickets` encaminha somente `POST /__edge/tickets` no hostname do gateway;
- manifests Kubernetes-base para `cloudflared` e `edge-auth`, com `RollingUpdate`, probes, securityContext e versão de imagem fixa;
- middlewares Traefik para ForwardAuth, cópia dos headers de identidade, remoção do `X-BFF-Identity`, headers de segurança e IngressRoutes de dev para os hostnames `gw.*`/`ws.*`;
- isolamento de `dev`: namespaces, ServiceAccounts sem token montado, NetworkPolicies de negação padrão, DNS restrito, ingress somente dos pods do Traefik (inclusive o Traefik real em `kube-system`), tráfego intra-namespace controlado, ResourceQuota e LimitRange;
- BFF de dev acrescenta `X-Robots-Tag: noindex, nofollow` em todas as respostas; produção não recebe esse cabeçalho de dev;
- bundle DSH com as nove tools, metadados e testes de registro/dispose/init/verify;
- workflows GitHub Actions reutilizáveis de deploy e rollback, workflow Cloudflare com escopos DNS e túnel/Access, CI, typecheck e builds das imagens do gateway e do BFF;
- o workflow reutilizável de deploy ganhou o job `backend`, que roda depois do gate e antes do BFF: constrói e envia a imagem pela SHA para o GHCR, configura o kubeconfig, reconcilia o `ghcr-pull`, aplica os manifestos do app e só libera o Hostinger após o rollout do backend;
- templates chamadores atualizados com `packages: write` além de `actions: read`;
- Ecovila dev: manifesto em `temp-services/ecovila/deploy/dev/kubernetes.yaml` com Mongo próprio (UID 999), backend em `ecovila-dev-api` e LLM fake interna; Dockerfile do backend fixado em `oven/bun:1.3.11-alpine`.
- Portal CVV dev: `Dockerfile.dev` empacota backend + `fake-postosocial` + `fake-uc2b` sobre `oven/bun:1.3.11-alpine`; o manifesto cria Mongo próprio (UID 999), Redis efêmero, backend `portal-cvv-dev-api` e os fakes determinísticos no mesmo pod. O workflow cria `portal-cvv-dev-secrets` com `JWT_SECRET`/`VERIFY_SECRET` aleatórios somente se ainda não existir, sem imprimir valores.
- a imagem de dev do Portal CVV foi construída localmente (`bun install --frozen-lockfile`, 122 pacotes) e os fakes foram testados de dentro dela: login `951014/123456` redirecionou para o painel, o perfil respondeu `Login 188: 951014` e o `fake-uc2b` respondeu `200` em `/mock/state`.
- o backend do Portal CVV também passou em teste de integração local com Mongo, Redis, `fake-postosocial` e `fake-uc2b`: todas as migrations foram executadas, os cursos canônicos foram semeados e `/health` e `/ready` responderam `200` (`mongo: ok`, `redis: ok`). Os containers temporários de teste foram removidos.
- o Portal CVV repetiu o teste como UID 10001 e com filesystem raiz somente leitura: migrations, `/health` e `/ready` continuaram `200`.
- GarageStack dev: manifesto em `temp-services/garagestack/deploy/dev/kubernetes.yaml` usa o **modo demonstração oficial** da API (banco em memória, MQTT sintético, sem Postgres, Mosquitto, Worker, gateway SAIC, credenciais SAIC ou comandos a carro real). O container roda como UID 1654, sem o entrypoint root, com logs/chaves em volumes efêmeros. A imagem .NET foi construída localmente e a API respondeu `/health` `200`, `/api/health` `200` (`database: healthy`), login `demo/demo` `200` e `/api/vehicles` com o VIN sintético `DEMOVIN0000012345`.
- Dockerfiles do edge gateway, BFF, Portal CVV e Ecovila fixados em `oven/bun:1.3.11-alpine` e com `chmod -R a+rX` para funcionar com usuário não-root. A imagem do gateway foi construída e testada localmente: `/health`/`/ready` `200`, token válido `200`, método não permitido `403` e rota de sessão sem asserção `401`; o gerador produziu 3 consumidores e permissão `0600`.

## Comandos verificados

```text
bun test                                            # 66 testes passando
bun run validate                                    # 3 sites, 27 secrets, 0 issues
bun run build:plugin                                # bundle dist/index.js gerado
bun run packages/cli/src/index.ts dns inventory
bun run packages/cli/src/index.ts backend spec --site ecovila --env dev --sha abc1234
bun run packages/cli/src/index.ts cloudflare plan   # falha pedindo token real; não simula sucesso
bun run typecheck                                   # sem erros
bun run packages/cli/src/index.ts bff config --site portal-cvv --env dev
cd ../temp-services/ecovila && bun run --filter web build  # build real do frontend
```

O BFF foi executado localmente com o build real do frontend do Ecovila e um
backend falso: `/api/content/pages` foi encaminhado, `/o-lugar` serviu o
`index.html` da SPA, um asset recebeu cache imutável e uma rota fora da
Allowlist respondeu 404. Os três builds gerenciados reais de BFF + frontend
foram executados no Hostinger (Ecovila 56 MB, Portal CVV 8 MB, GarageStack
8,5 MB) e validados nos domínios temporários e em `dev.ecovila`/`dev.fumaresia`.

## Estado externo aplicado em 30/12/2026

- Cloudflare: zonas `teintinu.com` e `hoda5.com` ativas; os 24 e 5 registros A legados (19 nomes) foram conferidos contra o snapshot e batem com os IPs antigos nos nameservers da Cloudflare e em resolvedores públicos;
- Cloudflare: DNSSEC reativado nas zonas, aguardando os novos DS na Name.com; até lá a validação pública permanece insegura (sem DS);
- Cloudflare: túnel `hostinger-dev` criado e configurado com cinco rotas internas para o Traefik; os cinco CNAMEs de gateway (`gw.*` e `ws.dev.*`) estão criados;
- Cloudflare: organização Zero Trust criada no padrão gratuito e aplicação Access owner-only do WebSocket do GarageStack criada;
- Hostinger: três sites criados no plano Unlimited já ativo, ainda em domínios temporários `*.hostingersite.com` (Ecovila, Portal CVV e GarageStack), sem compra de domínio ou upgrade;
- Hostinger: os três aliases `dev.*` finais estão com TLS Let's Encrypt válido (`dev.ecovila`, `dev.portal-cvv`, `dev.fumaresia`). Os três respondem `/health` e `/ready` 200, servem a SPA com 200, rejeitam rota fora da Allowlist com 404 e renderizam os títulos dos respectivos apps;
- Hostinger: os três builds gerenciados reais de BFF + frontend foram concluídos nos domínios temporários. Os três BFFs respondem `/health` e `/ready` em 200, servem as SPAs e rejeitam rotas fora da Allowlist em 404; as APIs ainda dependem do gateway;
- o deploy real encontrou e corrigiu dois problemas que os testes locais não viam: o Hostinger inicia o entrypoint com `require()` (o BFF passou a ser CommonJS, `server.cjs`, sem top-level await) e o build do CVV exige `VITE_WS_URL`, agora declarado em `bff.build.env` e verificado antes do deploy;
- o mapeamento operacional completo, incluindo IDs de conta/zona/túnel e domínios temporários, fica no arquivo local ignorado `state/migration-state.json`, fora do repositório público.

## Limites atuais

1. **O legado está com DNS na Cloudflare e os principais serviços foram recuperados.** Portal CVV, `auth` (Keycloak), `ecovila`, `gps`, `upr-explicacao` e `fred-coordinator` voltaram a ficar prontos e responder por HTTPS. **A migração inclui somente Ecovila, Portal CVV e GarageStack**; `gps`, `upr-explicacao` e `fred-coordinator` estão **fora do escopo por decisão do usuário** e não entram nos manifestos, túnel, DNS `dev`, workflows ou imagens deste projeto. Detalhes em `incidente-2026-12-30-kernel-7-legado.md`.
2. **O DNSSEC novo ainda não tem DS na Name.com.** As zonas estão ativas e resolvendo; falta cadastrar os novos DS (keyTag 2371) para fechar o DNSSEC. Não fazer isso antes de estabilizar o legado.
3. **O conector `cloudflared` e o `edge-auth` não estão implantados.** O túnel existe e está configurado, mas sem conector não há tráfego; o token do conector ainda precisa ir para o Secret do cluster. A imagem do gateway foi construída e testada localmente, mas ainda não foi enviada ao GHCR e o `edge-auth-secrets` (com o `config.json` gerado por `edge config`) ainda não foi criado no cluster.
4. **O repositório remoto `teintinu/teintinu-net-platform` (público) não existe.** Os workflows reutilizáveis estão escritos, mas não podem rodar até o repositório e os environments existirem.
5. **Os backends de dev dos três sites estão implementados localmente, mas ainda não foram implantados.** Os três manifestos passaram em testes, typecheck, validate, dry-run e build local das imagens; o Portal CVV e o GarageStack também passaram em testes de integração locais. Ainda faltam `KUBE_CONFIG_B64` e `GHCR_PULL_TOKEN` nos environments, o repositório remoto da plataforma e a publicação; nada foi enviado ao cluster nem ao GHCR. O GarageStack de dev usa a API em modo demonstração com login `demo/demo`; OIDC Google real, SignalR/Access, PWA/push e a adaptação de autenticação dos clientes continuam pendentes.
6. **Os BFFs publicados ainda são builds anteriores ao código atual e usam variáveis temporárias de teste.** Eles precisam ser republicados após a criação do repositório remoto para receber `X-Robots-Tag: noindex`, `POST /__session/ticket` e as demais correções; as variáveis temporárias devem ser rotacionadas antes do edge-auth.
7. **OIDC não foi testado contra um provedor real.** O fluxo foi validado com um provedor local falso; ainda faltam issuer/client/secret/allowlist reais no Hostinger e um login ponta a ponta em produção.
8. **As tags `v1.0.0` não foram criadas**, conforme pedido.

## Checkouts e backups

Checkouts de trabalho em `temp-services/` (branch `hostinger/dev-1.0.0`):

| Repo | Branch de backup local | SHA legado |
| --- | --- | --- |
| ecovila | `backup/legacy-2026-12-30` | `a0b9943795a7eb4cda3404468ff23a65b790624e` |
| portal-cvv | `backup/legacy-2026-12-30` | `bfeb6d87d9a3726df0a674900bb19745d7b3e802` |
| garagestack | `backup/legacy-2026-12-30` | `0e0552c3d88accd8dd833e295a4ef305d1d5ca41` |

As branches de backup também estão nos checkouts originais, sem push.

## Ordem para continuar

1. manter os serviços legados dos três sites migrados funcionando e só então cadastrar os novos DS na Name.com;
2. criar `teintinu/teintinu-net-platform` público, configurar environments/secrets (`HOSTINGER_API_TOKEN`, `CLOUDFLARE_API_TOKEN`, `KUBE_CONFIG_B64`, `GHCR_PULL_TOKEN` e os secrets do BFF) e publicar os workflows;
3. republicar os três BFFs pelos domínios finais para receber o código atual e validar `noindex`/fluxo de sessão;
4. publicar os três backends em dev e validar o gateway/túnel, login, chat com LLM fake, PostoSocial/UC2B fake, WebSocket e API demo do GarageStack;
5. concluir as pendências específicas dos apps: OIDC Google real, SignalR/Access e PWA/push do GarageStack; adaptação das rotas do CVV que ainda confiam em headers de identidade do cliente;
6. só quando tudo estiver verde, você cria manualmente as tags `v1.0.0`.
