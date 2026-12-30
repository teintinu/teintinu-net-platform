# Edge-auth de referência

Serviço Bun que valida o token de serviço do BFF e emite/valida tickets curtos de
WebSocket. O Traefik continua sendo o proxy; ele chama `GET /validate` como
ForwardAuth e encaminha ao upstream somente respostas 200.

- `consumers[].tokenSha256`: SHA-256 hexadecimal do token do BFF, nunca o token em claro.
- `routes`: Allowlist HTTP do consumidor (a mesma do BFF, gerada do manifesto do site).
- `ticketRoutes`: rotas que aceitam ticket curto, emitido por `POST /tickets`.
- `ticketTtlSeconds`: 30–120 segundos em produção; tickets são de uso único.
- `identitySigningSecret`: segredo (32+ caracteres) usado para validar
  `X-BFF-Identity`. Pode ficar em cada consumidor
  (`consumers[].identitySigningSecret`) para que sites e ambientes tenham
  segredos distintos; o campo global continua como fallback. Rotas com
  `requiresUser: true` não aceitam token de serviço sem essa asserção. O
  segredo é separado do token do BFF e do segredo de ticket.

No Traefik, o ForwardAuth precisa encaminhar `X-BFF-Identity` ao edge-auth e
copiar `X-Edge-User-Id` e `X-Edge-User-Roles` da resposta de autenticação para o
upstream, sobrescrevendo qualquer valor enviado pelo cliente. O edge-auth devolve
esses headers vazios quando não há usuário; ainda assim, remova os headers
`X-Edge-*` e `X-BFF-*` enviados pelo cliente na borda. Nunca exponha o
edge-auth diretamente fora do Traefik interno.

O mapa de tickets consumidos é em memória. A v1 deve rodar uma réplica; para HA,
trocar por Redis ou outro store compartilhado. O serviço nunca é exposto fora do
cluster: o `cloudflared` aponta para o Traefik interno e o firewall não abre porta.
