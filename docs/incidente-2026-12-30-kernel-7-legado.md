# Incidente 30/12/2026 — kernel 7.0 e runtimes legados

## Sintoma

Após o reboot dos nós em 30/12/2026 00:29 UTC, vários pods legados ficaram
`Running 0/1` ou em `CrashLoopBackOff`. O Traefik passou a responder
`503 no available server` para os Ingress correspondentes.

O DNS já estava delegado à Cloudflare e os 19 nomes legados (29 registros A)
respondiam com os mesmos IPs do snapshot; a indisponibilidade não foi causada
pelo corte de DNS.

## Causas confirmadas

1. **Kernel 7.0.0-48 + `gosu`:** os bancos `mongo:7`/`postgres` oficiais usam
   `gosu` para trocar de usuário. Em kernel Ubuntu 26.04 7.0.0-42+, o `gosu`
   entra em livelock (100% CPU) antes de executar o banco. O container fica
   `Running`, mas a porta 5432/27017 nunca abre e o endpoint fica vazio.
2. **Bun 1.3.12–1.3.14 no kernel ≥ 7.0:** o Portal crashava com
   `embedder failed to suspend thread ... for TLC`. A imagem flutuante
   `oven/bun:1.3-alpine` havia sido atualizada para uma versão afetada.

## Portal CVV — recuperação aplicada

- `StatefulSet portal/mongo`: patch de `securityContext` do pod para
  `runAsUser: 999` e `runAsGroup: 999` (UID do usuário `mongodb`), para o
  entrypoint não chamar `gosu`. O PVC já pertencia a 999:999.
- O pod `portal/mongo-0` foi recriado e ficou `1/1 Ready`, ouvindo em 27017.
- `Deployment portal/portal`: imagem alterada de `oven/bun:1.3-alpine` para
  `oven/bun:1.3.11-alpine`. O código da aplicação continua no mesmo arquivo
  `/opt/portal/portal-app.tgz`.
- O rollout terminou com o pod `portal` `1/1`; as migrations foram verificadas
  como já executadas e o backend iniciou em `:3001`.

Validação:

```text
portal/mongo-0     1/1 Running
portal/portal      1/1 Running
https://portal-cvv.teintinu.com/  200
https://portal.teintinu.com/      301 -> https://portal-cvv.teintinu.com/ 200
https://cvv.teintinu.com/         301 -> https://portal-cvv.teintinu.com/ 200
https://portal-cvv.teintinu.com/health  200 {"status":"ok"}
https://portal-cvv.teintinu.com/ready   200 {"status":"ready","deps":{"mongo":"ok","redis":"ok"}}
```

## Recuperações adicionais em 30/12/2026

- `auth/keycloak-db`: `postgres:16-alpine`, UID/GID 70, `runAsUser: 70` e
  `runAsGroup: 70` no StatefulSet; `keycloak-db-0` ficou `1/1` e o Keycloak
  subiu `1/1` conectado ao banco. `auth.hoda5.com` responde e o fluxo OIDC do
  `net.teintinu.com` voltou a redirecionar para o Keycloak.
- `ecovila/mongo`: `mongo:7`, UID/GID 999, `runAsUser: 999` e
  `runAsGroup: 999`; o Mongo ficou `1/1`. O app `ecovila/ecovila` foi fixado em
  `oven/bun:1.3.11-alpine` e passou a responder `200` em
  `https://ecovila.teintinu.com/`.
- `gps/postgres`: `postgres:16-alpine`, UID/GID 70. O banco e o `hazardd`
  voltaram a ficar `1/1` com o contorno de UID; **o GPS está fora da migração
  por decisão do usuário** e não deve receber novas alterações deste projeto
  nem entrar nos manifestos, túnel, DNS `dev` ou workflows.
- `upr-explicacao`: imagem `oven/bun:1.3-alpine` fixada em
  `oven/bun:1.3.11-alpine`; o pod ficou `1/1` e o HTTPS responde. Também está
  **fora da migração** e não deve receber novas alterações deste projeto.
- `fred/fred-coordinator`: usa imagem própria baseada em Bun 1.3.14
  (`bun build/server.js`). Foi aplicado um initContainer com `oven/bun:1.3.11`
  copiando o binário para um volume efêmero, e o pod ficou `1/1`. Está
  **fora da migração** e não deve receber novas alterações deste projeto.
- Escopo da migração: somente **Ecovila**, **Portal CVV** e **GarageStack**.
  GPS, UPR Explicação e Fred não entram em manifestos, túnel, DNS `dev`,
  workflows ou imagens de dev.

## Pendências e precauções

- Outros apps que usam Bun podem precisar de pin em `oven/bun:1.3.11-alpine`
  (ou versão corrigida) após a recuperação dos respectivos bancos.
- Não reiniciar pods em loop sem diagnosticar: no bug do `gosu` o restart não
  resolve.
- O DNSSEC novo da Cloudflare só deve ter os DS cadastrados na Name.com depois
  de os serviços legados estarem estáveis.
