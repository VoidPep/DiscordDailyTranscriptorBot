# Daily Bot — Arquitetura

> Documento de arquitetura. Escopo mínimo em `MVP.md`, requisitos completos em `Projeto-Completo.md`.
> **Driver central: custo zero ou baixo.** Essa restrição prioriza as características abaixo e decide quase tudo sozinha.

---

## 1. Características de arquitetura (priorizadas)

A ordem importa mais que a lista. Priorizar significa dizer o que você **não** vai otimizar.

| Característica | Prioridade | Por quê |
|---|---|---|
| **Custo** | 🔴 Dominante | Restrição explícita. Derruba serverless-only, GPU, banco licenciado, multi-node. |
| **Feasibility** | 🔴 Alta | Sem receive funcionando (DAVE), não existe projeto. Ver `Projeto-Completo.md §2.1`. |
| **Maintainability** | 🟡 Alta | Dev solo. Simplicidade > sofisticação. |
| **Testability** | 🟡 Média | Pipeline com etapas isoláveis (transcrição, resumo, publicação). |
| **Resilience** | 🟢 Média-baixa | Se uma daily falhar, reprocessa ou perde. Não é sistema de pagamento. |
| **Scalability** | ⚪ **Não-objetivo** | É a daily de UM time. Otimizar pra escala aqui é pagar por problema que não existe. |
| **Elasticity / HA** | ⚪ **Não-objetivo** | Um box, um processo. Cinco noves é fantasia de custo. |

**A disciplina toda está nas duas últimas linhas.** Todo componente distribuído, fila externa, réplica ou auto-scaling que alguém sugerir: a resposta é não, porque scalability e HA não estão na lista.

---

## 2. Estilo arquitetural

**Monólito modular, deploy único, distribuição adiada.**

- Um processo Node com **fronteiras internas limpas** (módulos com contrato explícito), não um big ball of mud.
- Gateway e worker convivem no mesmo processo no começo. O trabalho pesado roda em worker thread / child process pra não travar o event loop, mas é o **mesmo deployable**.
- Distribuir (separar worker, trocar fila, replicar) é uma opção que fica *disponível* pelas fronteiras — só é exercida quando a dor aparecer (§7). Você não paga o custo da distribuição antecipado.

Isso é exatamente o "comece monólito, mantenha as costuras, extraia quando forçado". Aqui a força que justificaria extrair é *custo/escala* — e ela não vem tão cedo.

---

## 3. Topologia de deployment

Uma máquina always-on. O gateway do Discord é um WebSocket persistente — **serverless está descartado pro núcleo**. Essa é a decisão de custo mais importante do projeto.

```
┌──────────────────────────────────────────────┐
│  Host always-on (ver opções abaixo)          │
│                                              │
│  Docker Compose:                             │
│  ┌────────────────────────┐                  │
│  │  bot (Node 22 / TS)    │                  │
│  │  ├─ Gateway            │  WebSocket 24/7  │
│  │  ├─ VoiceCapture       │  UDP + DAVE      │
│  │  ├─ JobPoller          │  in-process      │
│  │  └─ Worker (thread)    │  burst           │
│  └───────────┬────────────┘                  │
│              │ HTTP local                     │
│  ┌───────────▼────────────┐                  │
│  │  whisper (Python)      │  modelo em RAM   │
│  │  faster-whisper int8   │  CPU             │
│  └────────────────────────┘                  │
│                                              │
│  Volume: SQLite (.db)  +  /audio (efêmero)   │
└──────────────────────────────────────────────┘
```

### 3.1 Onde rodar (custo real)

| Opção | Custo | Trade-off |
|---|---|---|
| **Hardware próprio** (Pi 5, notebook velho, mini-PC) | **R$0** (+ luz) | Precisa ficar ligado 24/7. Um Pi 5 puxa ~5-8W. Mais confiável que free tier de nuvem. **Melhor opção se você tem o hardware.** |
| **Oracle Cloud Always Free** (ARM Ampere A1: 4 cores, 24GB) | **R$0** | Roda tudo folgado, inclusive Whisper CPU. Caveat: disponibilidade de capacidade ARM às vezes é chata de provisionar, e instância ociosa pode ser reclamada. Leia a política. |
| **VPS baixo custo** (Hetzner, Contabo, etc.) | ~R$25-40/mês | Só se você quiser zero dor de cabeça de ops e não tiver hardware. Sai do "custo zero" mas entra no "baixo". |

**Recomendação:** hardware próprio se tiver; senão Oracle free tier; VPS só como conforto pago.

### 3.2 Por que Whisper na CPU resolve

Daily é **batch e offline** — ninguém espera transcript em tempo real. E o áudio útil é bem menor que o relógio: uma daily de 20 min tem talvez 8-10 min de fala real somando todos, quebrada em segmentos curtos que rodam **em paralelo** nos 4 cores. `faster-whisper` `small` com quantização int8 na CPU processa isso em **minutos**. GPU só faria diferença se fosse tempo real — e não é. Manter o modelo carregado em RAM (serviço persistente, não spawn por segmento) é a única otimização que importa aqui.

---

## 4. Componentes e responsabilidades

| Componente | Responsabilidade | Custo |
|---|---|---|
| **Gateway** | Slash commands, ciclo de vida da sessão, resposta rápida | $0 |
| **VoiceCapture** | `subscribe` por usuário → PCM → segmento WAV em disco | $0 |
| **JobPoller** | Lê tabela `job`, entrega ao worker | $0 |
| **Worker** | Orquestra: filtra → transcreve → merge → Claude → publica → limpa | $0 (compute local) |
| **Whisper svc** | STT batch, modelo em RAM, HTTP local | $0 (CPU self-host) |
| **Claude** | 1 call, limpeza + estruturação | **~centavos/daily** ← único custo marginal |
| **Persistência** | Config + histórico + fila | $0 (SQLite) |
| **Storage áudio** | WAV efêmero, apagado pós-transcrição | $0 (transiente) |
| **Publisher** | Posta/edita embed via REST | $0 |
| **Janitor** | Retenção, purge, limpeza de áudio | $0 |

---

## 5. Quadro de custos

| Item | Modelo | Custo mensal estimado |
|---|---|---|
| Compute (always-on) | Hardware próprio ou Oracle free | **R$0** |
| Transcrição | faster-whisper CPU self-host | **R$0** |
| **Claude API** | Sonnet, 1 call/daily, poucos K tokens | **centavos a poucos R$** |
| Banco | SQLite (solo) / SQL Server infra Atak (marginal) | **R$0** |
| Storage áudio | Efêmero, deletado pós-transcrição | **R$0** |
| **Total** | | **≈ preço de um cafezinho/mês** |

Se um dia quiser cortar até isso: Claude Haiku no lugar do Sonnet derruba o custo por daily ainda mais. **Não vale** — a qualidade do resumo é o produto inteiro, e o valor absoluto já é irrisório.

---

## 6. Decisões (ADR resumidos)

### ADR-001 — Monólito modular, não microserviços
**Contexto:** dev solo, um time, custo zero.
**Decisão:** um deployable com fronteiras internas.
**Consequência:** simples de operar e debugar; distribuir fica disponível mas não é pago antecipado. Rejeitado: microserviços (custo operacional e de infra sem escala que justifique).

### ADR-002 — Whisper self-hosted na CPU
**Contexto:** transcrição é o maior custo potencial; daily é batch.
**Decisão:** `faster-whisper` int8 em CPU, modelo residente.
**Consequência:** custo marginal zero; latência de minutos (aceitável offline). Rejeitado: GPU (caro, desnecessário) e Whisper API (custo por minuto + áudio sai da infra, pior pra LGPD).

### ADR-003 — SQLite no solo, SQL Server na infra corporativa
**Contexto:** custo zero solo vs. infra já existente na Atak.
**Decisão:** persistência atrás de um adapter. SQLite (arquivo, zero processo) no deploy pessoal; SQL Server quando rodar na infra da empresa (custo marginal zero lá).
**Consequência:** decisão de banco vira detalhe de configuração, não de arquitetura. Schema portável (JSON como TEXT no SQLite / NVARCHAR(MAX) no SQL Server). Custo zero nos dois cenários, por razões diferentes.

### ADR-004 — Fila na tabela do banco, não Redis/RabbitMQ
**Contexto:** volume trivial (poucos jobs/dia), um box.
**Decisão:** tabela `job` + poller in-process com lock.
**Consequência:** zero infra nova, sobrevive a restart. Rejeitado: broker externo (complexidade e/ou custo sem vazão que justifique). Escape hatch: trocar por BullMQ se um dia houver muitas guilds.

### ADR-005 — Uma máquina always-on, serverless descartado no núcleo
**Contexto:** gateway do Discord exige WebSocket persistente.
**Decisão:** um host sempre ligado; hardware próprio ou free tier.
**Consequência:** custo de compute zerado; sem cold start; sem conta de nuvem. O trabalho bursty do Whisper cabe folgado no tempo ocioso do mesmo box.

---

## 7. Gatilhos de evolução

As fronteiras existem pra que estas mudanças sejam baratas **se** um dia forem necessárias. Nenhuma é necessária agora.

| Gatilho | Ação | Custo que aparece |
|---|---|---|
| Muitas guilds usando ao mesmo tempo | Extrair Worker pra processo/box separado | Compute extra |
| Whisper CPU vira gargalo real (medido) | GPU dedicada ou Whisper API | GPU/API |
| Volume de dados relevante na Atak | Migrar adapter SQLite → SQL Server da infra | Marginal zero |
| Fila engargalando | Tabela `job` → BullMQ/Redis | Redis |
| Precisa de HA (improvável) | Réplica + orquestração | Multiplica tudo |

**Regra:** nenhum desses gatilhos é hipótese — é métrica. Só puxe o gatilho quando o número doer, nunca por "e se". Pagar antecipado por escala que não veio é o erro mais caro que dá pra cometer num projeto de custo zero.
