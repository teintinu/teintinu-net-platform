# Isolamento de desenvolvimento

Os namespaces `*-dev` são a fronteira mínima. Cada serviço de desenvolvimento
precisa usar:

- banco, cache, filas, volumes e ServiceAccounts próprios do namespace de dev;
- secrets de dev distintos dos de produção;
- integrações externas em modo fake/sandbox; nunca WhatsApp, SMTP, UC2B, SAIC,
  push ou LLM de produção;
- dados sintéticos/sanitizados; CVV sem PII real e GarageStack em modo demonstração;
- `dev.*` no Cloudflare/Tunnel e rota de BFF separada, com token de serviço próprio.

`routes.yaml` define os IngressRoutes dos hostnames de gateway/tempo real.
Os backends precisam expor Services com estes nomes e porta 8080:

- `ecovila-dev-api` em `ecovila-dev`;
- `portal-cvv-dev-api` em `portal-cvv-dev`;
- `garagestack-dev-api` em `garagestack-dev`.

Os IngressRoutes referenciam o `edge-chain` criado em `infra/k8s/base`. O
hostname `ws.dev.garagestack.teintinu.com` usa Access owner-only no Cloudflare e
não passa pelo ForwardAuth de ticket; os demais usam o edge-chain.

Os manifests dos serviços de dev (ECV/API/BFF e bancos) entram junto com o código
de cada aplicação. Nada nesta pasta altera os namespaces `ecovila`, `portal`,
`garagestack` ou `auth` existentes.
