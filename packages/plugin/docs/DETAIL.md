# Hostinger migration platform

Esta extensão expõe nove tools para operar a migração Hostinger/Cloudflare sem transformar o agente em um executor de API genérico.

- **Leitura:** `hostinger_graph`, `hostinger_preflight`, `hostinger_status`, `cloudflare_inspect`.
- **Escrita:** `hostinger_init`, `hostinger_deploy`, `hostinger_rollback`, `cloudflare_apply`, `cloudflare_rollback`.

`cloudflare_inspect` usa `CLOUDFLARE_READ_TOKEN` (somente leitura) e, opcionalmente, `CLOUDFLARE_ACCOUNT_ID`. `cloudflare_apply` e `cloudflare_rollback` apenas disparam workflows GitHub; o token de escrita nunca entra no DSH.

`cloudflare_apply` e `cloudflare_rollback` aceitam `scope=dns` (padrão) ou `scope=tunnel`. Cada apply gera um snapshot; o rollback DNS desfaz somente registros do diff e o rollback de túnel restaura o ingress anterior e remove apenas o Access criado pelo apply, sem apagar o túnel. `plan_id` e `snapshot_id` são obrigatórios conforme o workflow.

O deploy de produção exige uma tag SemVer já existente e `dev` verde na mesma SHA. A tool não cria tags, não altera DNS diretamente e não faz commit/push. Toda saída é um resumo JSON; logs extensos só aparecem com `detail: "failures"` e são redigidos/truncados.
