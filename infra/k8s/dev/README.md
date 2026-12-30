# Isolamento de desenvolvimento

Os namespaces `*-dev` são a fronteira mínima. Cada serviço de desenvolvimento
precisa usar:

- banco, cache, filas, volumes e ServiceAccounts próprios do namespace de dev;
- secrets de dev distintos dos de produção;
- integrações externas em modo fake/sandbox; nunca WhatsApp, SMTP, UC2B, SAIC,
  push ou LLM de produção;
- dados sintéticos/sanitizados; CVV sem PII real;
- `dev.*` no Cloudflare/Tunnel e rota de BFF separada, com token de serviço próprio.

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
