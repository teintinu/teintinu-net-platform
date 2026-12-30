# BFF Hostinger

Runtime Bun sem estado para os BFFs dos três sites. Ele não é um proxy genérico:
só encaminha rotas declaradas no manifesto do site, separa rotas públicas das
que exigem sessão, aplica CSRF em mutações autenticadas e nunca encaminha o
cookie de sessão nem cabeçalhos de identidade enviados pelo cliente.

## Variáveis

- `BFF_CONFIG_FILE`: JSON não secreto com `site`, `environment`, `publicOrigin`,
  `routes`, `allowDevLogin` e `staticRoot`; o padrão é
  `hostinger-bff/config.json` relativo ao diretório de execução;
- `BACKEND_BASE_URL`: origem do gateway/API do ambiente;
- `BFF_GATEWAY_TOKEN`, `BFF_SESSION_SECRET`, `EDGE_IDENTITY_SECRET`: secrets do
  site no Hostinger; o último é compartilhado com o edge-auth;
- `BFF_DEV_LOGIN_TOKEN`: obrigatório apenas se `allowDevLogin` for `true` em
  `dev`. Produção nunca ativa esse login;
- `BFF_STATIC_ROOT`: sobrescreve o diretório do frontend compilado, com fallback
  para `index.html`; no artefato de deploy o caminho já vem do manifesto.

O BFF envia `Authorization: Bearer <token>` e, para rotas de sessão, uma
asserção HMAC curta em `X-BFF-Identity`. O edge-auth valida token, asserção,
consumidor, ambiente, método e rota antes de encaminhar headers de identidade
ao serviço. Rotas de sessão exigem `Origin` igual a `publicOrigin` em mutações.

O login `POST /__dev/login` existe somente em `dev`, exige o cabeçalho
`X-BFF-Dev-Login` e serve para dados sintéticos. Em produção, rotas de sessão
exigem OIDC authorization code + PKCE (`/auth/login` e `/auth/callback`), ID
token RS256 verificado pelo JWKS do emissor, `state`/`nonce` assinados em cookie
curto e allowlist explícita de e-mail ou domínio. Sem OIDC, o runtime recusa
iniciar quando há rota de sessão em produção.
