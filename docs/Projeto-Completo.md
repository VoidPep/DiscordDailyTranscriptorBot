# Daily Bot — Especificação Completa

> Documento de requisitos e arquitetura completos. Para o escopo reduzido de primeira entrega, ver `MVP.md`.

---

## 1. Visão

Bot de Discord que participa da daily por voz, transcreve as falas separadas por usuário, usa a API do Claude para limpar (off-topic, palavrão, ruído) e estruturar o conteúdo, persiste o histórico e publica o resumo formatado em um canal de texto configurado por guild.

**Valor:** ninguém escreve ata de daily. O registro existe, é pesquisável, e o ritual não vira burocracia.

**Não-objetivos:** substituir a daily, medir produtividade individual, virar ferramenta de vigilância. (Isso não é lero-lero — a diferença entre "resumo útil" e "gravação de vigilância" é a linha que decide se o time aceita ou sabota o bot.)

---

## 2. Restrições e riscos estruturais

### 2.1 DAVE (E2EE) — restrição dura

Desde **1º de março de 2026**, o Discord só permite chamadas com end-to-end encryption via protocolo **DAVE**. Clients e apps sem suporte são desconectados com close code `4017`. Isso vale explicitamente para bots e aplicações de terceiros que conectam em voz.

Complicador: o `@discordjs/voice` 0.19.x teve bug **confirmado pelo maintainer** no caminho de recepção com DAVE — reconnect loop e zero áudio capturado, enquanto o envio funcionava normalmente. Foi corrigido por PR que trata padding RFC3550 e guards de RTP no `VoiceReceiver`. A 0.19.2 já traz o `@snazzah/davey` (única lib DAVE suportada pelo pacote) pré-instalada.

**Consequências de projeto:**
- Pinar `@discordjs/voice` ≥ 0.19.2 e **instalar `@snazzah/davey` explicitamente** (é devDependency do voice — não vem sozinho em produção).
- Spike de validação **antes** de qualquer decisão arquitetural (ver §11, Fase 0).
- Rodar `generateDependencyReport()` no boot e **falhar rápido** se DAVE/libopus não estiverem presentes.
- Teste de fumaça de receive a cada bump de versão do `@discordjs/voice`. Esse caminho já quebrou uma vez; vai quebrar de novo.

### 2.2 LGPD

Gravação de voz de pessoas identificadas é tratamento de dado pessoal. Requisitos em §9.

### 2.3 Voice receive não é documentado

O `@discordjs/voice` declara na própria doc que audio receive não é documentado pelo Discord, então suporte estável não é garantido. Trate o receive como dependência instável: monitore, tenha smoke test, tenha plano B (`py-cord`, que segundo os relatos do bug acima negociava DAVE corretamente no mesmo canal).

---

## 3. Decisões de stack

| Camada | Escolha | Alternativa descartada | Razão |
|---|---|---|---|
| Runtime | **Node 22 + TypeScript** | .NET / DSharpPlus | Voice receive por usuário é first-class no `@discordjs/voice`. VoiceNext está em nightly há anos e o suporte a DAVE não é confiável. Se insistir em C#, valide DAVE no spike antes de investir. |
| Discord | **discord.js 14 + @discordjs/voice ≥0.19.2** | eris, oceanic | Ecossistema, DAVE, receive |
| Áudio | `prism-media` / `@discordjs/opus`, `ffmpeg` | mixagem única | Streams separados por SSRC = diarização de graça |
| STT | **faster-whisper** (`small`/`medium`, `pt`) self-hosted | Whisper API, Deepgram | Custo, privacidade (áudio não sai da infra), batch é suficiente |
| LLM | **Claude Sonnet**, 1 call, saída JSON | Opus, múltiplas calls | Custo/latência; o volume de tokens é trivial |
| Banco | **SQL Server** | Postgres, MongoDB, `.txt` | Ver §3.1 |
| Fila | Tabela `job` + worker (MVP) → Redis/BullMQ (escala) | RabbitMQ | Não introduza infra antes da dor |

### 3.1 Por que SQL Server

Você tinha razão: **a melhor escolha de banco é aquela que a sua operação já sabe fazer backup, monitorar e restaurar.** Trazer Postgres ou Mongo pra vida por causa de ~1 documento por dia por guild é custo operacional puro sem contrapartida.

- **`.txt` está fora.** Existe estado relacional real aqui (guild → canal → cargo → sessão → job). Fazer parse de arquivo pra descobrir onde postar é caminho pra dívida imediata.
- **MongoDB funcionaria**, mas não resolve nada que o SQL Server não resolva, e adiciona um banco a mais na sua vida.
- **SQL Server desde 2016** tem `ISJSON`, `JSON_VALUE`, `JSON_QUERY`, `OPENJSON`. Com `NVARCHAR(MAX)` + check constraint + colunas computadas persistidas indexadas, você tem 100% do que Mongo te daria, e ainda tem FK, transação séria e a stack que você já domina.
- Se a instância for **SQL Server 2025+**, existe tipo `json` nativo com indexação dedicada. Vale checar a versão e migrar quando fizer sentido — mas `NVARCHAR(MAX)` funciona em qualquer versão e é o default seguro.

**Driver Node → SQL Server:** `mssql` (tedious). Para tipagem sem ORM pesado: `kysely` + `MssqlDialect`. Dev local: `mcr.microsoft.com/mssql/server:2022-latest` em Docker.

**Migrations:** arquivos `.sql` versionados + runner (`umzug` ou script próprio). Se preferir algo que você já conhece: **DbUp** roda os mesmos `.sql` a partir de um console .NET no pipeline. Não precisa de ORM pra 4 tabelas.

---

## 4. Arquitetura

### 4.1 Componentes

```
┌─────────────────────┐
│  Gateway Process    │  discord.js — comandos, voice, captura
│  - CommandRouter    │
│  - SessionManager   │  1 sessão ativa por guild
│  - VoiceCapture     │  subscribe por usuário → WAV em disco
└──────────┬──────────┘
           │ INSERT job (SQL Server)
           ▼
┌─────────────────────┐
│  Worker Process     │  processamento pesado, fora do event loop
│  - JobPoller        │
│  - Transcriber      │  → faster-whisper
│  - TranscriptMerger │
│  - ClaudeSummarizer │
│  - Publisher        │  → posta/edita mensagem via REST
│  - Janitor          │  → apaga áudio, aplica retenção
└─────────────────────┘
           │
           ▼
    ┌──────────────┐   ┌──────────────┐
    │  SQL Server  │   │  Disco / S3  │  (áudio efêmero)
    └──────────────┘   └──────────────┘
```

**Regra inegociável:** o processo do gateway **nunca** faz trabalho pesado. Travar o event loop mata o heartbeat e derruba o bot da call no meio da daily. Gateway captura e enfileira; worker processa. (Mesma lógica da geração de thumbnail com FFmpeg via fila — o padrão é idêntico.)

No MVP os dois podem ser o mesmo processo com worker em `setInterval`, desde que o trabalho pesado esteja em child process / worker thread. Separar em dois deploys quando doer.

### 4.2 Pipeline

```
/daily start
  └─ join(selfDeaf: false)
     └─ receiver.subscribe(userId, { end: AfterSilence(100ms) })
        └─ Opus → decode → PCM 48k stereo → 16k mono
           └─ segmento fecha no silêncio
              └─ segment_NNN.wav + { userId, tStartMs, tEndMs }

/daily stop
  └─ deferReply()                    ← único ponto de defer
  └─ leave + INSERT job(process_daily)
     └─ WORKER:
        ├─ filtra segmentos < 1s
        ├─ transcreve em paralelo (pool de N)
        ├─ merge por tStart → transcript com falantes
        ├─ 1 call Claude → JSON estruturado
        ├─ persiste raw_transcript + summary + summary_md
        ├─ publica embed no canal configurado
        ├─ apaga WAVs
        └─ edita a resposta deferida
```

**Detalhes que importam:**
- `selfDeaf: false` no join. Com `true` (default) você recebe silêncio.
- Intent `GuildVoiceStates` obrigatória — sem ela a conexão fica presa em `signalling` pra sempre.
- Segmentos `< 1s` vão pro lixo: são "uhum", "tá", tosse. Economiza transcrição e reduz ruído no prompt.
- Timestamp relativo ao início da sessão, em ms. É o que permite o merge.

---

## 5. Interface de comandos

| Comando | Permissão | Descrição |
|---|---|---|
| `/daily start [canal]` | Todos (na call) | Inicia gravação. Sem `canal`, usa a call do autor. |
| `/daily stop` | Quem iniciou, ou `bot-maintainer` | Encerra, processa, publica. |
| `/daily cancel` | Quem iniciou, ou `bot-maintainer` | Aborta e **descarta** tudo, inclusive o áudio. |
| `/daily status` | Todos | Estado da sessão atual. |
| `/daily config canal:#x` | `bot-maintainer` | Define o canal de publicação. |
| `/daily config cargo:@y` | Dono da guild | Define qual cargo é o maintainer. |
| `/daily config retencao:N` | `bot-maintainer` | Dias de retenção do transcript. |
| `/daily list [dias]` | `bot-maintainer` | Últimas dailies da guild. |
| `/daily show <id>` | `bot-maintainer` | Reexibe uma daily. |
| `/daily export <id>` | `bot-maintainer` | Anexa o `.md` da daily. |

### 5.1 Estratégia de defer — e a armadilha do token

**Confirmado: o defer é só para o processamento, ou seja, apenas no `/daily stop`.**

- `/daily start` → resposta direta em <3s. Não há trabalho longo aqui; defer seria teatro.
- `/daily stop` → `deferReply()` → processamento → `editReply()`.

**A armadilha:** o interaction token vale **15 minutos**. Se transcrição + Claude passarem disso — e numa daily de 30 min com Whisper `medium` isso é plausível — o token expira e o `editReply()` explode. O defer sozinho **não** resolve processamento longo; ele só compra os mesmos 15 minutos.

**Solução robusta (implemente desde o começo, não como "melhoria futura"):**

1. `/daily stop` → `deferReply()` → responde rápido: `⏳ Processando… acompanhe em #dailies`
2. O **worker** posta uma **mensagem normal** no canal de saída: `⏳ Processando daily de 17/07 — transcrevendo (12/47)…`
3. O worker **edita essa mensagem** a cada etapa (transcrevendo → resumindo → pronto). Mensagem de bot não expira, nunca.
4. No fim, a mensagem vira o próprio resumo (ou é substituída pelo embed).
5. `editReply()` da interaction é **best-effort**: envolve em try/catch e ignora falha por token expirado.

A mensagem editável é a fonte de verdade da UX. A resposta deferida é cortesia pra quem clicou.

---

## 6. Permissões

Duas camadas, sempre:

1. **Nativa:** `setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)` no registro dos comandos de config. Esconde da UI de quem não pode — melhor UX e menos superfície.
2. **Explícita:** no handler, `interaction.member.roles.cache.has(config.maintainer_role_id)`.

**Regras:**
- **Nunca hardcode o nome `bot-maintainer`.** Guarde o **role ID** em `guild_config`. Nomes mudam, IDs não. O `/daily config cargo:@y` resolve o nome uma vez e persiste o ID.
- **Bootstrap:** o dono da guild (`interaction.guild.ownerId`) sempre pode configurar, independente de cargo. Sem isso você se tranca fora do próprio bot no primeiro setup — clássico e constrangedor.
- `start`/`stop` são de todos: daily é ritual do time, não do admin.
- `cancel` só de quem iniciou ou do maintainer.

---

## 7. Modelo de dados (SQL Server)

```sql
CREATE TABLE guild_config (
    guild_id           VARCHAR(20)   NOT NULL PRIMARY KEY,
    output_channel_id  VARCHAR(20)   NULL,
    maintainer_role_id VARCHAR(20)   NULL,
    timezone           VARCHAR(64)   NOT NULL CONSTRAINT DF_gc_tz  DEFAULT 'America/Sao_Paulo',
    retention_days     INT           NOT NULL CONSTRAINT DF_gc_ret DEFAULT 90,
    locale             VARCHAR(10)   NOT NULL CONSTRAINT DF_gc_loc DEFAULT 'pt-BR',
    created_at         DATETIME2(0)  NOT NULL CONSTRAINT DF_gc_cre DEFAULT SYSUTCDATETIME(),
    updated_at         DATETIME2(0)  NOT NULL CONSTRAINT DF_gc_upd DEFAULT SYSUTCDATETIME()
);

CREATE TABLE daily_session (
    id                UNIQUEIDENTIFIER NOT NULL PRIMARY KEY CONSTRAINT DF_ds_id DEFAULT NEWID(),
    guild_id          VARCHAR(20)   NOT NULL,
    voice_channel_id  VARCHAR(20)   NOT NULL,
    started_by        VARCHAR(20)   NOT NULL,
    started_at        DATETIME2(0)  NOT NULL,
    ended_at          DATETIME2(0)  NULL,
    duration_seconds  INT           NULL,
    status            VARCHAR(20)   NOT NULL,   -- recording|processing|done|failed|cancelled
    participants      NVARCHAR(MAX) NULL CONSTRAINT CK_ds_part CHECK (ISJSON(participants) = 1),
    raw_transcript    NVARCHAR(MAX) NULL CONSTRAINT CK_ds_raw  CHECK (ISJSON(raw_transcript) = 1),
    summary           NVARCHAR(MAX) NULL CONSTRAINT CK_ds_sum  CHECK (ISJSON(summary) = 1),
    summary_md        NVARCHAR(MAX) NULL,
    posted_channel_id VARCHAR(20)   NULL,
    posted_message_id VARCHAR(20)   NULL,
    purged_at         DATETIME2(0)  NULL,
    CONSTRAINT FK_ds_guild FOREIGN KEY (guild_id) REFERENCES guild_config(guild_id)
);

ALTER TABLE daily_session ADD started_date AS CAST(started_at AS DATE) PERSISTED;
CREATE INDEX IX_ds_guild_date   ON daily_session (guild_id, started_date DESC);
CREATE INDEX IX_ds_status       ON daily_session (status) WHERE status IN ('recording','processing');
CREATE INDEX IX_ds_retention    ON daily_session (started_at) WHERE purged_at IS NULL;

CREATE TABLE job (
    id            BIGINT IDENTITY PRIMARY KEY,
    session_id    UNIQUEIDENTIFIER NOT NULL,
    type          VARCHAR(40)   NOT NULL,     -- process_daily | purge
    status        VARCHAR(20)   NOT NULL,     -- pending|running|done|failed
    attempts      INT           NOT NULL CONSTRAINT DF_job_att  DEFAULT 0,
    max_attempts  INT           NOT NULL CONSTRAINT DF_job_max  DEFAULT 3,
    locked_by     VARCHAR(64)   NULL,
    locked_at     DATETIME2(0)  NULL,
    last_error    NVARCHAR(MAX) NULL,
    created_at    DATETIME2(0)  NOT NULL CONSTRAINT DF_job_cre DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_job_session FOREIGN KEY (session_id) REFERENCES daily_session(id)
);
CREATE INDEX IX_job_pending ON job (status, created_at) WHERE status = 'pending';

CREATE TABLE audit_log (
    id         BIGINT IDENTITY PRIMARY KEY,
    guild_id   VARCHAR(20)   NOT NULL,
    actor_id   VARCHAR(20)   NOT NULL,
    action     VARCHAR(60)   NOT NULL,   -- config_channel | config_role | cancel | purge
    payload    NVARCHAR(MAX) NULL CONSTRAINT CK_al_payload CHECK (ISJSON(payload) = 1),
    created_at DATETIME2(0)  NOT NULL CONSTRAINT DF_al_cre DEFAULT SYSUTCDATETIME()
);
```

### 7.1 Convenções

- **Snowflakes como `VARCHAR(20)`.** São inteiros de 64 bits; `BIGINT` funciona no banco mas você vai perder precisão no JS (`Number.MAX_SAFE_INTEGER` é 2^53). String, sempre.
- **Tudo em UTC** no banco (`DATETIME2` + `SYSUTCDATETIME()`). `timezone` da guild é só pra formatação na saída.
- **Áudio nunca entra no banco.** Disco/S3, TTL curto, apagado assim que transcreve.
- **Fila com lock:** o poller usa `UPDATE ... SET status='running', locked_by=@id OUTPUT inserted.*` com `READPAST` / `UPDLOCK` para pegar job sem corrida entre workers.

### 7.2 Consultas de exemplo

```sql
-- todos os bloqueios reportados nos últimos 30 dias
SELECT s.started_date, p.[user], b.value AS bloqueio
FROM daily_session s
CROSS APPLY OPENJSON(s.summary, '$.por_pessoa')
    WITH ([user] NVARCHAR(100) '$.user', bloqueios NVARCHAR(MAX) '$.bloqueios' AS JSON) p
CROSS APPLY OPENJSON(p.bloqueios) b
WHERE s.guild_id = @guildId
  AND s.started_at >= DATEADD(DAY, -30, SYSUTCDATETIME());
```

Isso é exatamente o que o Mongo te daria. Sem trazer o Mongo.

---

## 8. Integração com o Claude

### 8.1 Princípio

**Uma call.** "Remover off-topic", "limpar palavrão" e "formatar" não são três etapas de pipeline — são três frases de um prompt. Três calls = 3x custo, 3x latência, e o resumo divergindo do transcript limpo que divergiu do original.

- **Modelo:** Sonnet. Uma daily de 20 min ≈ poucos milhares de tokens. Opus é dinheiro fora.
- **Saída:** JSON estruturado. Markdown você monta no código, onde tem controle de embed, limite de 4096 chars e paginação.
- **Retry:** JSON inválido → 1 retry com a mensagem de erro. Falhou de novo → posta o transcript cru com aviso. **Nunca engula a daily.**

### 8.2 Entrada

Transcript com falante e timestamp:
```
[00:12] Pedro: ontem eu terminei o refactor do serviço de nfse
[00:19] Ana: eu tô travada esperando o acesso ao ambiente de homologação
[00:31] Pedro: caralho, esqueci de abrir o chamado
[01:02] Ana: alguém viu o jogo ontem
```

### 8.3 Saída

```json
{
  "participantes": ["Pedro", "Ana"],
  "por_pessoa": [
    {
      "user": "Pedro",
      "ontem": ["Concluiu o refactor do serviço de NFS-e"],
      "hoje": ["Abrir chamado de acesso para a Ana"],
      "bloqueios": []
    },
    {
      "user": "Ana",
      "ontem": [],
      "hoje": [],
      "bloqueios": ["Sem acesso ao ambiente de homologação"]
    }
  ],
  "bloqueios_gerais": ["Acesso ao ambiente de homologação pendente"],
  "decisoes": [],
  "acoes": [{ "quem": "Pedro", "o_que": "Abrir chamado de acesso para a Ana" }],
  "descartado_off_topic": 1,
  "confianca": "alta"
}
```

### 8.4 Regras do prompt (não negociáveis)

1. **Anti-fabricação, em destaque.** Whisper alucina em silêncio e ruído; o Claude, sendo prestativo, transforma a alucinação num item de daily impecavelmente formatado. Instrução explícita: *sem informação no transcript → array vazio. Nunca inferir, nunca completar, nunca "melhorar".*
2. **Off-topic é descartado, não julgado.** Retorne a contagem, não o conteúdo. Ninguém quer ler "3 minutos falando de futebol" na ata.
3. **Palavrão sai da forma, não do conteúdo.** "Caralho, esqueci de abrir o chamado" vira "Esqueceu de abrir o chamado" — a informação fica, o tom sai.
4. **Preservar jargão técnico e nomes próprios.** Não traduzir, não expandir sigla, não "explicar" nada.
5. **`confianca: baixa`** quando o transcript estiver muito degradado → o publisher adiciona aviso no embed.

### 8.5 Sempre guarde o transcript cru

`raw_transcript` é persistido **sempre**, independente do resultado do resumo. Quando alguém disser "eu não falei isso", você precisa da fita. Sujeito à retenção como todo o resto.

---

## 9. LGPD e privacidade

Gravação de voz de pessoas identificadas é **tratamento de dado pessoal**. Não tem meio-termo.

| Requisito | Implementação |
|---|---|
| Transparência | Bot posta `🔴 Esta daily está sendo gravada e transcrita` ao entrar. Sem exceção, sem opção de desligar. |
| Minimização | Áudio bruto apagado assim que o transcript sai. Nada de "guardar por precaução". |
| Retenção | `retention_days` por guild (default 90). Job diário apaga `raw_transcript` e marca `purged_at`. |
| Direito de exclusão | `/daily cancel` descarta tudo na hora. Comando de purge por sessão para o maintainer. |
| Auditoria | `audit_log` registra quem configurou o quê, quem cancelou, quem exportou. |
| Escopo | Só grava quando explicitamente comandado. **Nunca** auto-join sem configuração ativa da guild. |
| Segurança | Áudio em volume não público; API key do Claude em secret manager, nunca em `.env` commitado. |

**E o mais importante, que nenhum código resolve:** se isso vai rodar na Atak, **converse com o time e com quem precisa aprovar antes de subir.** Um bot que grava a voz de todo mundo aparecendo do nada é a receita perfeita pra virar um problema que não é técnico.

---

## 10. Operação

### 10.1 Observabilidade

- **Logs estruturados** (`pino`) com `session_id` como correlation ID em todas as etapas.
- **Métricas:** duração por etapa (captura / transcrição / Claude / publicação), segmentos por sessão, taxa de descarte, custo de tokens por daily, jobs falhados.
- **Alertas:** job falhado 3x; sessão em `recording` há > 2h (bot ficou preso na call); desconexão de voz com close code `4017` (**DAVE quebrou — alerta vermelho**).
- **Health check no boot:** `generateDependencyReport()`. Sem DAVE/libopus/encryption → **não sobe**. Falhar no boot é infinitamente melhor que descobrir no meio da daily.

### 10.2 Resiliência

| Cenário | Comportamento |
|---|---|
| Bot cai durante a gravação | Sessão fica `recording` órfã. Job de reconciliação no boot: se há WAVs, processa o que tem; senão marca `failed`. |
| Voz desconecta (resumível) | discord.js tenta resumir sozinho. Loga o gap; segmentos perdidos são perdidos. |
| Close code 4017 | Alerta imediato. Bot não tenta reconectar em loop. |
| Whisper fora do ar | Job com retry exponencial, `max_attempts = 3`. Depois disso: `failed` + aviso no canal. |
| Claude fora do ar / JSON inválido | 1 retry. Depois: posta transcript cru com aviso. A daily nunca some. |
| Canal de saída deletado | Erro no publish → DM pro maintainer + `failed`. |
| Duas sessões na mesma guild | Bloqueado. Índice filtrado em `status='recording'` + validação no `SessionManager`. |

### 10.3 Deploy

- Docker Compose: `bot`, `worker`, `whisper`, e SQL Server (dev) ou string de conexão da instância existente (prod).
- Volume para áudio efêmero. **Não** persistir entre deploys.
- Secrets: token do bot, API key do Claude, connection string — via secret manager.
- Registro de slash commands: script separado, rodado no deploy, **não** no boot do bot.

---

## 11. Roadmap

| Fase | Duração | Entrega | Aceite |
|---|---|---|---|
| **0 — De-risk** | 1 dia | Spike DAVE/receive | 30s de áudio de um usuário, salvo e audível |
| **1 — MVP burro** | ~1 sem | `/start`, `/stop`, WAVs por usuário em disco | Bot posta "gravei N segmentos de M usuários" |
| **2 — Transcrição** | ~1 sem | Whisper + merge por timestamp | Transcript cru com falantes postado no canal |
| **3 — Claude + SQL Server** | 3-4 dias | Resumo estruturado, persistência | Embed formatado, sessão no banco |
| **4 — Config e permissão** | 2-3 dias | `/daily config`, role check, mensagem editável | Maintainer configura; progresso visível |
| **5 — Operação** | ~1 sem | Retenção, audit log, alertas, reconciliação | Roda 2 semanas sem babá |
| **6 — Conveniência** | — | `/list`, `/show`, `/export`, auto-stop quando a call esvazia | — |
| **7 — Se sobrar ânimo** | — | Auto-join agendado, resumo semanal agregado, detecção de bloqueio recorrente | — |

**A Fase 0 e a Fase 2 são onde o projeto vive ou morre.** Não pelo código — pela realidade física do microfone dos seus colegas. Chegue lá rápido.

---

## 12. Matriz de riscos

| Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|
| DAVE quebra o receive (agora ou num bump futuro) | Média | **Fatal** | Fase 0; pin ≥0.19.2; smoke test a cada bump; plano B py-cord |
| Voice receive não é API documentada | — | Alto | Assumir instabilidade; monitorar; nunca depender de comportamento não documentado |
| Qualidade do áudio inviabiliza o transcript | **Alta** | Alto | Modelo maior; descartar <1s; transcript cru sempre disponível; ajustar expectativa do time |
| Processamento > 15 min estoura o token | Média | Médio | Mensagem editável no canal como fonte de verdade |
| Whisper alucina → daily fictícia | **Alta** | Médio | Prompt anti-fabricação; VAD; `confianca`; transcript cru linkável |
| Time rejeita ser gravado | Média | **Alto** | Anúncio + conversa **antes** de subir; `/cancel`; retenção curta |
| Custo de tokens sai do controle | Baixa | Baixo | Sonnet; 1 call; métrica de custo por daily |
| Bot preso na call gravando por horas | Média | Médio | Alerta de sessão > 2h; auto-stop quando a call esvazia (Fase 6) |
