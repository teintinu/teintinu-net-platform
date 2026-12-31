# Isolamento de desenvolvimento

Os namespaces `*-dev` são a fronteira mínima. Em regra, cada serviço de
desenvolvimento usa:

- banco, cache, filas, volumes e ServiceAccounts próprios do namespace de dev;
- secrets de dev distintos dos de produção;
- integrações externas em modo fake/sandbox; nunca WhatsApp, SMTP, UC2B, SAIC,
  push ou LLM de produção;
- dados sintéticos/sanitizados; CVV sem PII real;
- `dev.*` no Cloudflare/Tunnel e rota de BFF separada, com token de serviço próprio.

**Exceção formal — Portal CVV:** por decisão do usuário em 30/12/2026, o dev do
Portal CVV passou a compartilhar o MongoDB (`portal`/`mongo.portal`), o Redis
(`redis.portal`) e as credenciais dos serviços externos de produção (Google,
SMTP, WhatsApp, Instagram, PostoSocial, UC2B, LLM etc.) com o legado. Para não
alterar dados ou schema de produção:

- o backend dev roda com `PORTAL_SKIP_MIGRATIONS=1`; migrations/seed continuam
  sendo responsabilidade da produção;
- o `portal-cvv-dev-external` é uma cópia do `portal-env` de produção sem
  `JWT_SECRET`, `VERIFY_SECRET` e `VITE_GOOGLE_CLIENT_ID`; o JWT e o segredo de
  verificação continuam próprios do dev;
- uma NetworkPolicy permite apenas DNS, intra-namespace, `portal:27017/6379`
(e `11434` para um eventual LLM local) e saída pública em 80/443/587/993/8082;
- a API/UI dev usa o login próprio do Portal (Google, PostoSocial ou UC2B); o
  Basic Auth do BFF foi removido em 31/12/2026. O domínio temporário do
  Hostinger só atende health/root e não acessa dados;
- foi feito backup do Mongo de produção antes da mudança; a cópia local e a do
  control plane são restritas. Rotacionar uma credencial externa exige atualizar
  produção e este Secret de dev juntos.

Essa exceção é específica do Portal CVV; os demais devs continuam proibidos de
compartilhar produção.

`routes.yaml` define os IngressRoutes dos hostnames de gateway/tempo real.
O backend de dev ativo precisa expor o Service com este nome e porta 8080:

- `portal-cvv-dev-api` em `portal-cvv-dev`.

Os IngressRoutes referenciam o `edge-chain` criado em `infra/k8s/base`. O
`portal-cvv-websocket` usa o ticket curto emitido pelo BFF.

O GarageStack **não tem mais ambiente dev**: o carro aceita uma única conexão
SAIC por vez e um segundo ambiente não pode ser validado sem disputar o veículo.
O namespace `garagestack-dev`, seus workloads, rotas de gateway, CNAMEs e
Access foram removidos em 30/12/2026. O namespace legado `garagestack` e o
hostname `fumaresia.teintinu.com` continuam ativos.

O Ecovila também **não tem mais ambiente dev**, por decisão do usuário em
30/12/2026: o site é simples e não precisa de um segundo ambiente. O namespace
`ecovila-dev`, seus workloads, rota de gateway e CNAMEs foram removidos; o
namespace legado `ecovila` e o hostname `ecovila.teintinu.com` continuam ativos.

Os manifests dos serviços de dev entram junto com o código de cada aplicação.
Nada nesta pasta altera os namespaces `ecovila`, `portal`, `garagestack` ou
`auth` existentes.
