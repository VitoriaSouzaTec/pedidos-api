---
status: aceito
date: 2026-11-15
decision-makers: Vitória
---

# ADR 0001 — Persistência de pedidos com Repository pattern e `pg` puro

## Contexto e problema

A `pedidos-api` é um serviço de domínio único (Pedidos), com um fluxo principal:
criar → consultar → pagar/cancelar. As regras de negócio (validação dos itens,
total em centavos, transições de status) precisam ser testáveis rapidamente e sem
banco, e a persistência precisa ser em Postgres 16.

Como organizar o acesso ao banco para manter o domínio isolado da infraestrutura,
com o mínimo de complexidade para um único agregado?

## Fatores de decisão

- Testar regras e a API HTTP sem subir Postgres (testes rápidos, CI simples).
- Respeitar SRP e DIP: domínio e casos de uso não conhecem SQL nem driver.
- Poucas dependências e pouca "mágica" para um único agregado (`Order`).
- SQL explícito e revisável (`ON CONFLICT`, `JSONB`, `CHECK`).
- Facilidade de explicar e manter.

## Opções consideradas

1. **Repository + driver `pg` com SQL puro**
2. **ORM Prisma**
3. **Acesso direto ao banco no controller** (queries dentro das rotas Express)

## Decisão

Opção escolhida: **Repository + `pg` com SQL puro**.

O domínio define a interface `OrderRepository`. A infraestrutura oferece um
repositório em PostgreSQL com SQL explícito e outro em memória para testes.

A transição de status verifica o estado esperado na própria escrita. A criação
idempotente usa uma restrição única sobre cliente e chave. A listagem usa índices
de cliente, status e ordenação. Os pedidos preservam o preço consultado no
catálogo na criação.

As migrações versionadas são aplicadas antes da abertura da porta HTTP. A suíte
de integração do CI usa PostgreSQL 16 para verificar criação, migrações,
concorrência e paginação. Os testes de domínio e os testes HTTP em memória
continuam disponíveis sem banco.

## Prós e contras das opções

### Repository + `pg` com SQL puro

- Bom: isolamento do domínio, testes sem banco, SQL explícito, poucas dependências.
- Ruim: mapeamento manual e manutenção das migrações SQL.

### ORM Prisma (alternativa descartada)

- Bom: tipos gerados a partir do schema, migrations prontas, menos SQL manual.
- Ruim: etapa de geração de código (`prisma generate`) no build e no CI, engine
  extra na imagem Docker, abstração maior do que o necessário para um único
  agregado; `JSONB` e upsert com regras específicas ficam menos diretos. Sem um
  repositório por cima, o domínio passaria a depender do client do Prisma; com um
  repositório por cima, o Prisma vira custo sem benefício proporcional.

### Acesso direto ao banco no controller

- Bom: o mais simples de escrever no início.
- Ruim: mistura HTTP, regra de negócio e SQL (viola SRP); impossível testar a API
  sem banco; regras de transição espalhadas pelas rotas.

## Mais informações

- Código: `src/domain/order-repository.ts`, `src/infra/pg-order-repository.ts`,
  `src/infra/in-memory-order-repository.ts`.
- Schema: `db/migrations/`.
- Reavaliar se surgirem novos agregados, consultas que justifiquem rever a persistência.
