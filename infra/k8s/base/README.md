# Fundação de borda (base)

Aplicar somente depois de criar os Secrets fora do Git:

- `edge-auth-secrets` em `edge-system`, com `config.json` (hashes SHA-256 dos tokens e `identitySigningSecret` por consumidor, nunca tokens em claro; gerado por `edge config`), `ticket-secret` (32+ caracteres aleatórios) e, opcionalmente, `identity-secret` como fallback global;
- `cloudflared-tunnel-token` em `edge-system`, com `token` do túnel gerenciado no Cloudflare.

O `cloudflared` só inicia conexões de saída. O Traefik deve ser interno; o
`cloudflared` aponta para o ingress interno. Para cada rota BFF → API, o Traefik
usa ForwardAuth em `http://edge-auth.edge-system.svc.cluster.local/validate`;
rotas WebSocket usam ticket curto; rotas públicas de API são validadas pelo token
de serviço do BFF. Rotas administrativas não são criadas.

`traefik-edge-auth.yaml` cria o `edge-chain` (ForwardAuth e remoção de
`X-BFF-Identity` depois da validação) e os headers de segurança. O
ForwardAuth precisa copiar `X-Edge-User-Id` e `X-Edge-User-Roles` para o
upstream; a resposta do edge-auth sobrescreve esses headers, inclusive com
vazio quando não há usuário. O middleware `strip-client-identity` também está
disponível para rotas que não passam pelo ForwardAuth e precisam remover
headers de identidade forjados. O `tunnel-state.json` atual não declara
nenhuma rota com Access; somente o gateway e o WebSocket do Portal CVV usam o
túnel de dev.

O edge-auth da v1 tem store de tickets em memória e roda com uma réplica. Antes de
escalar para HA, mover a marcação de tickets usados para Redis com TTL.

O workflow `build-gateway.yml` constrói e publica `ghcr.io/teintinu/edge-gateway:0.1.0`
e uma tag imutável por SHA quando a plataforma existir e houver push em `main`.
Até o primeiro build, o Deployment de edge-auth fica indisponível de propósito.
