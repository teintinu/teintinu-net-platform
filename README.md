# Hostinger platform

Projeto independente para operar a migração descrita em `../docs/plano-migracao-hostinger.md`.
Ele não é carregado pelo gerenciador legado nem altera os serviços atuais por si só.

## Escopo desta implementação

- governança: manifests de sites, grafo de páginas/serviços e registro de secrets sem valores;
- DNS-first: inventário das zonas legadas, parse e plano determinístico sem alterar alvos de produção;
- fundação: configuração e código de referência para gateway/túnel e isolamento de dev;
- entrega: bundle DSH com nove tools, workflows GitHub Actions e CLI de validação;
- backend: contrato no manifesto do site, build por SHA e deploy em Kubernetes antes do BFF;
- dev separado: manifestos e contratos por ambiente, sem criar tags `v1.0.0` e
  sem tocar no legado; o Portal CVV dev é a exceção formal que compartilha
  Mongo/Redis e integrações externas com a produção, com trava de migrations.

### Escopo da migração

Entram na migração somente **Ecovila**, **Portal CVV** e **GarageStack**. Ficam
fora do escopo, por decisão do usuário, **GPS**, **UPR Explicação** e **Fred**:
eles não entram nos manifestos, no túnel, no DNS `dev`, nos workflows nem nas
imagens deste projeto. Intervenções já feitas nesses serviços foram apenas
manutenção do legado e não os tornam parte da migração.

## Estado

Núcleo, plugin, clientes e workflows estão implementados e testados. A plataforma
foi publicada em `teintinu/teintinu-net-platform`, o cluster de dev está ativo e
o **Portal CVV é o único ambiente dev provisionado**. Os devs de **Ecovila** e
**GarageStack** foram desligados em 30/12/2026: o Ecovila é simples demais para
justificar um segundo ambiente, e o carro do GarageStack aceita uma única conexão
SAIC por vez, então um dev permanente disputaria o veículo com o legado. Os
domínios legados `ecovila.teintinu.com` e `fumaresia.teintinu.com` continuam
ativos. As tags `v1.0.0` não foram criadas.

O Portal CVV dev compartilha o Mongo `portal`, o Redis `redis.portal` e as
credenciais externas de produção (SMTP, WhatsApp/Instagram, LLM/STT, GRCVV,
PostoSocial/UC2B) por decisão explícita do usuário em 30/12/2026. O backend
roda com `PORTAL_SKIP_MIGRATIONS=1` e o JWT/VERIFY continuam próprios do dev; a
autenticação da UI/API é o login próprio do Portal (Google, PostoSocial ou UC2B),
sem Basic Auth do BFF. O domínio temporário do Hostinger não acessa APIs/assets.
O backup do Mongo de produção foi feito antes da mudança. Detalhes
e o checklist de secrets estão em [docs/implementation-status.md](docs/implementation-status.md)
e [docs/checklist-secrets.md](docs/checklist-secrets.md).

O que falta, em ordem, está em [docs/implementation-status.md](docs/implementation-status.md);
os nomes e destinos das credenciais estão em [docs/credenciais.md](docs/credenciais.md).

```bash
bun test
bun run validate
bun run preflight -- --site portal-cvv --env dev
bun run build:plugin
```

## Fluxo de entrega

- `.github/workflows/deploy.yml`: reutilizável; chamado pelos apps em `dev` (branch
  `main`) e em `production` (tag SemVer existente). Em produção consulta o
  GitHub Actions e exige `deploy-dev.yml` verde na mesma SHA, além do gate de
  migrations.
- `.github/workflows/rollback.yml`: reutilizável; republica no Hostinger uma tag
  SemVer estável já existente. Não reverte migrations nem backend.
- `.github/workflows/cloudflare-infra.yml`: `plan` gera um `plan_id`; `apply`
  exige esse id e só aplica o diff correspondente; `rollback` exige o `run_id`
  de um apply anterior e desfaz apenas os registros DNS alterados por ele.
  `scope=tunnel` planeja/aplica túnel remoto e Access owner-only; o rollback
  restaura o ingress anterior e remove somente o Access criado pelo apply,
  mantendo o túnel.
- `.github/workflows/build-gateway.yml`: publica a imagem do edge gateway no
  GHCR quando a plataforma for publicada.
- `.github/workflows/build-bff.yml`: publica a imagem genérica do BFF no GHCR.

O deploy Hostinger monta um artefato temporário com o commit do app, o runtime
do BFF, a configuração derivada do manifesto e o script `hostinger:build`; envia
por TUS, inicia o build Bun, aguarda `completed` e só então faz o smoke HTTPS. O
repositório remoto da plataforma já existe. Os jobs do GitHub Actions ficaram
enfileirados sem runner atribuído durante a janela de publicação; os builds e
uploads foram feitos pelo MCP do Hostinger e as imagens foram importadas
diretamente no containerd dos dois nós. Os workflows permanecem prontos para
serem validados quando houver runner.

O BFF está em `packages/bff/`. Ele deriva a Allowlist do mesmo manifesto do site,
exige sessão nas rotas marcadas como `session`, aplica CSRF em mutações e envia
ao gateway uma asserção HMAC curta além do token de serviço. O login sintético
existe apenas em `dev` e exige `BFF_DEV_LOGIN_TOKEN`. Em produção, rotas de
sessão usam OIDC authorization code + PKCE com verificação RS256/JWKS, cookie de
transação assinado e allowlist de e-mail/domínio; o runtime não inicia sem essa
configuração.
