# pedidos-api

[![CI](https://github.com/VitoriaSouzaTec/pedidos-api/actions/workflows/ci.yml/badge.svg)](https://github.com/VitoriaSouzaTec/pedidos-api/actions/workflows/ci.yml)

API REST para criar, listar, consultar, pagar e cancelar pedidos. O serviço usa Node, TypeScript, Express e PostgreSQL 16. Os valores monetários são inteiros em centavos.

**Nível escolhido:** projeto B, domínio único de Pedidos, com `POST /orders` como fluxo principal.

## Evolução da API

- **Concorrência.** Pagamento e cancelamento verificam o estado na própria escrita. Quando disputam o mesmo pedido pendente, uma operação retorna `200` e a outra retorna `409`.
- **Idempotência.** Repetir `POST /orders` com a mesma `Idempotency-Key` e os mesmos itens devolve o `201`, o `Location` e o corpo original. Usar a mesma chave com itens diferentes retorna `409`.
- **Persistência.** Migrações versionadas preservam os pedidos existentes. O CI executa a suíte de integração com PostgreSQL 16.
- **Listagem.** `GET /orders` oferece filtro por status e paginação por cursor.
- **Acesso e preços.** O token Bearer identifica o cliente e limita o acesso aos seus pedidos. Na criação, o cliente envia apenas produto e quantidade. O servidor consulta o preço no catálogo.

Na validação local, passaram 69 testes com PostgreSQL real, com 98,78% de cobertura de linhas. O build, o lint e a validação do OpenAPI passaram, e a imagem Docker incluiu as migrações. A rampa de dois minutos no k6 processou 13.542 requisições sem falhas, com p95 de 29,12 ms em `POST /orders`. [Cenários e resultados de desempenho](docs/desempenho.md)

## Como subir

Com Docker e Docker Compose, prepare um token local e suba a stack.

```bash
test -f .env || cp .env.example .env
export API_TOKEN="$(openssl rand -hex 32)"
TOKEN_HASH="$(printf '%s' "$API_TOKEN" | openssl dgst -sha256 -r | cut -d ' ' -f 1)"
export API_CREDENTIALS="[{\"tokenHash\":\"$TOKEN_HASH\",\"customerId\":\"cli-1\",\"canPay\":true}]"
docker compose up --build -d
```

A API aplica as migrações antes de abrir a porta HTTP. Quando `GET /health` responder em `http://localhost:3000`, cadastre os produtos de demonstração.

```bash
docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
INSERT INTO products (id, unit_price_cents)
VALUES ('p1', 1500), ('p2', 990)
ON CONFLICT (id) DO NOTHING;
SQL
```

Se a porta 3000 estiver ocupada, use `API_PORT=3001 docker compose up --build -d`. Para parar a stack, use `docker compose down`.

## Fluxo com curl

```bash
BASE_URL=http://localhost:3000
ORDER_KEY="$(openssl rand -hex 16)"

# Cria um pedido de R$ 30,00. Reutilize ORDER_KEY ao repetir a mesma requisição.
curl -si "$BASE_URL/orders" -X POST \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Idempotency-Key: $ORDER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"items":[{"productId":"p1","quantity":2}]}'

# Lista pedidos pendentes do cliente. Use nextCursor como cursor na próxima página.
curl -s "$BASE_URL/orders?status=PENDING&limit=20" -H "Authorization: Bearer $API_TOKEN"

# Substitua ID pelo UUID devolvido na criação.
ID='uuid-retornado-na-criacao'
curl -s "$BASE_URL/orders/$ID" -H "Authorization: Bearer $API_TOKEN"
curl -s "$BASE_URL/orders/$ID/pay" -X POST -H "Authorization: Bearer $API_TOKEN"
curl -s "$BASE_URL/orders/$ID/cancel" -X POST -H "Authorization: Bearer $API_TOKEN"
```

| Método | Rota | Comportamento |
|---|---|---|
| POST | `/orders` | Cria em `PENDING` com preço do catálogo. Retorna `201` e `Location`. |
| GET | `/orders` | Lista pedidos do cliente, com filtro opcional por status, cursor e limite de 1 a 100. |
| GET | `/orders/:id` | Consulta um pedido do cliente. |
| POST | `/orders/:id/pay` | Registra `PAID` com uma credencial que tenha `canPay: true`. |
| POST | `/orders/:id/cancel` | Registra `CANCELLED` para um pedido pendente. |
| GET | `/health` | Verifica que o processo HTTP está de pé. |
| GET | `/metrics` | Expõe as métricas no formato Prometheus. |

Só uma transição a partir de `PENDING` pode vencer. Uma disputa entre pagamento e cancelamento retorna um `200` e um `409`. Pedidos de outro cliente retornam `404` em operações por ID. O pagamento registra um estado interno. A confirmação financeira precisa vir de um serviço confiável que guarde a credencial de pagamento.

A credencial define `customerId`, e a tabela `products` define `unitPriceCents`. Envie apenas `productId` e `quantity` em cada item. O pedido guarda o preço utilizado na criação. O contrato inclui exemplos e códigos de erro. [OpenAPI](docs/openapi.yaml)

A chave de idempotência é opcional e tem escopo por cliente. Mesma chave e mesmos itens na mesma ordem devolvem o `201`, o `Location` e o corpo original, mesmo se o status ou o preço do catálogo tiver mudado. Uma chave usada com itens diferentes retorna `409`. A chave permanece associada ao pedido enquanto ele existir.

## Como testar

Com Node 22.12+ e npm, execute `npm ci && npm test`. Sem `TEST_DATABASE_URL`, os testes HTTP usam o repositório em memória e a suíte PostgreSQL fica pulada.

Para rodar também a suíte PostgreSQL com a stack local, publique o banco de testes em uma porta local. O usuário do banco precisa de permissão para criar schemas temporários.

```bash
docker run --rm --name pedidos-test-db -p 127.0.0.1:5433:5432 \
  -e POSTGRES_PASSWORD=pedidos_test -e POSTGRES_DB=pedidos_test postgres:16-alpine
# Em outro terminal, após o PostgreSQL ficar pronto
TEST_DATABASE_URL=postgres://postgres:pedidos_test@127.0.0.1:5433/pedidos_test npm test
```

O CI executa essa suíte contra PostgreSQL 16. Ela cobre migração de banco novo e legado, pagamento e cancelamento concorrentes, retry de criação e paginação. O limite mínimo de cobertura é 80% para linhas, funções, branches e statements.

| Comando | O que faz |
|---|---|
| `npm run lint` | Verifica o código com ESLint. |
| `npm run typecheck` | Verifica tipos com TypeScript. |
| `npm run lint:openapi` | Valida o contrato com Spectral. |
| `npm run build` | Compila em `dist/`. |
| `npm run dev` | Inicia o modo watch com um PostgreSQL acessível por `DATABASE_URL`. |
| `npm run smoke` | Executa o fluxo básico no k6. |
| `npm run load` | Executa a rampa de carga no k6. |

Os scripts k6 usam os produtos de demonstração e `API_TOKEN` com permissão de pagamento. Rode a carga num ambiente de teste, pois ela cria pedidos. [Cenários, SLO e resultados](docs/desempenho.md)

## Configuração

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `3000` | Porta do servidor HTTP. |
| `DATABASE_URL` | Obrigatória | Conexão PostgreSQL. |
| `API_CREDENTIALS` | `[]` | Array JSON de objetos com `tokenHash` SHA-256 em hexadecimal, `customerId` e `canPay` opcional. |
| `LOG_LEVEL` | `info` | Nível de log do Pino. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Ver `.env.example` | Configuração do serviço `db` no Compose. |

Para usar o serviço fora do ambiente local, entregue tokens aleatórios pelo canal de provisionamento, use HTTPS e restrinja o acesso a `/metrics` na rede. Separe credenciais de clientes das de pagamento. Para rotacionar uma credencial, atualize a configuração e reinicie a API. Mantenha os mesmos identificadores de cliente ao dar acesso a pedidos preexistentes.

As migrações em `db/migrations` rodam em ordem e são registradas no banco. A primeira adota o schema antigo e preserva o volume existente. Novas alterações devem entrar em arquivos numerados.

- [ADR de persistência](docs/adr/0001-decisao.md)
- [Uso de IA](docs/ia.md)
- [Contribuidores](CONTRIBUTORS.md)
