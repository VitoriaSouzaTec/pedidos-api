# Desempenho e SLO

A meta para `POST /orders` em 28 dias é p95 abaixo de 300 ms e menos de 1% de respostas 5xx. Esse orçamento de erro é calculado sobre as respostas do endpoint principal. O k6 também verifica falhas HTTP e as respostas esperadas no ciclo completo.

A API expõe `http_request_duration_seconds{method, route, status}` em `GET /metrics`. O label `route` usa o padrão da rota do Express e mantém a cardinalidade baixa. Requisições sem rota correspondente ficam com `route="unmatched"`.

p95 de `POST /orders` em 5 minutos.

```promql
histogram_quantile(0.95, sum(rate(http_request_duration_seconds_bucket{route="/orders",method="POST"}[5m])) by (le))
```

Taxa de respostas 5xx de `POST /orders` em 5 minutos.

```promql
sum(rate(http_request_duration_seconds_count{route="/orders",method="POST",status=~"5.."}[5m]))
/
sum(rate(http_request_duration_seconds_count{route="/orders",method="POST"}[5m]))
```

Para consultar a janela de 28 dias, use `[28d]` nas expressões.

## Como reproduzir

Suba um ambiente de teste com os produtos de demonstração (`p1` a 1500 centavos e `p2` a 990 centavos) e exporte `API_TOKEN` com permissão de pagamento. [Configuração local](../README.md)

```bash
export BASE_URL=http://localhost:3000
npm run smoke
npm run load
```

Para executar o cenário de carga via Docker no Linux.

```bash
docker run --rm --network host -e API_TOKEN -e BASE_URL \
  -v "$PWD/k6:/scripts:ro" grafana/k6 run /scripts/load.js
```

- O smoke roda com 2 VUs por 30 s.
- O cenário de carga sobe de 1 para 50 ciclos por segundo em 30 s, mantém a taxa por 1 minuto e desacelera em 30 s. Cada ciclo cria, consulta e paga um pedido.
- Ajuste os patamares com `TARGET_ORDERS_PER_SECOND` e `STEADY_DURATION`. Passe essas variáveis também para o container se usar Docker.
- Os dois cenários exigem p95 de criação abaixo de 300 ms, menos de 1% de falhas HTTP e mais de 99% de checks bem-sucedidos. O cenário de carga também exige zero iterações descartadas.

## Resultado medido

Execução local em 2026-12-02 com a API compilada, PostgreSQL 16 em Docker e k6 v2.4.0. Os dois cenários passaram os thresholds.

| Cenário | Requisições | p95 de `POST /orders` | Falhas HTTP | Checks aprovados |
|---|---:|---:|---:|---:|
| Smoke de 30 s | 180 | 17,09 ms | 0 | 100% |
| Rampa de 2 min, patamar de 50 ciclos/s | 13.542 | 29,12 ms | 0 | 100% |

A rampa completou 4.514 ciclos, com média de 112,85 requisições por segundo e zero iterações descartadas. A medição valida a meta local para essa carga. O ponto de saturação e o desempenho do ambiente de implantação ainda precisam de medição própria.
