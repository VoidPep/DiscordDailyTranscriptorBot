# Daily Bot — MVP

> Documento de escopo mínimo. O objetivo aqui é **provar que o pipeline funciona ponta a ponta**, não construir o produto final. Requisitos completos estão em `Projeto-Completo.md`.

---

## 1. Objetivo do MVP

Um bot que entra na call da daily via slash command, grava e transcreve as falas por usuário, manda pro Claude tratar e formatar, e posta o resumo em um canal de texto configurado.

**Critério de sucesso:** rodar 5 dailies reais seguidas sem intervenção manual e o time considerar o resumo útil.

---

## 2. Escopo

### Dentro
- `/daily start` — bot entra na call de voz do usuário e começa a gravar
- `/daily stop` — bot sai, processa e posta o resumo
- `/daily config canal:#x` — define canal de saída (restrito ao cargo `bot-maintainer`)
- Transcrição por usuário (diarização via streams separados do Discord)
- Uma call ao Claude para limpeza + formatação
- Persistência em SQL Server
- Defer message durante o processamento do `/daily stop`

### Fora (fica pro completo)
- Auto-join por agenda
- Detecção automática de fim de call
- `/daily list` / histórico / export
- Retenção configurável por guild
- Múltiplas dailies simultâneas na mesma guild
- Dashboard, métricas, i18n

---

## 3. Fase 0 — Spike obrigatório (antes de tudo)

**Isso não é opcional. Faça antes de criar o repositório de verdade.**

Desde 1º de março de 2026, o Discord exige suporte ao protocolo **DAVE** (E2EE) para qualquer client ou app entrar em call. Sem DAVE, a conexão é rejeitada com close code `4017`. Além disso, o `@discordjs/voice` 0.19.x teve bug confirmado no caminho de **recepção** com DAVE (loop de reconexão, zero áudio capturado), corrigido por PR posterior — a 0.19.2 já traz o `@snazzah/davey` pré-instalado.

**Spike (2h, script solto, sem arquitetura):**

1. Bot entra numa call real com `joinVoiceChannel({ selfDeaf: false })`
2. `receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 100 } })`
3. Decodifica Opus → PCM → grava 30s em um `.wav` no disco
4. Abre o arquivo. Dá pra ouvir? **Vai.** Não dá? **Não vai** — reavalie a stack antes de gastar semanas.

**Checklist do spike:**
- [ ] `@discordjs/voice` ≥ 0.19.2 pinado
- [ ] `@snazzah/davey` instalado **explicitamente** (é devDependency do voice; não vem em produção sozinho)
- [ ] `selfDeaf: false` no join (com `true`, que é o default, você recebe silêncio e perde horas debugando)
- [ ] Intent `GuildVoiceStates` habilitada
- [ ] `generateDependencyReport()` mostrando DAVE + libopus + encryption OK

---

## 4. Stack

| Camada | Escolha | Por quê |
|---|---|---|
| Bot | **Node 22 + TypeScript**, discord.js 14 + `@discordjs/voice` ≥0.19.2 | Único ecossistema com voice receive por usuário maduro. DSharpPlus VoiceNext é nightly e suporte a DAVE não é confiável. |
| Áudio | `prism-media` / `@discordjs/opus` + `ffmpeg` | Opus → PCM 48k → WAV 16k mono |
| Transcrição | `faster-whisper` (`small`, `language=pt`) em container | Batch, não streaming. Daily é offline por natureza. |
| LLM | Claude Sonnet, **1 call**, saída JSON | Limpeza + formatação num prompt só. |
| Banco | **SQL Server** | Já é a infra da casa. Backup, monitoramento e conhecimento já existem. |
| Fila | Tabela `job` no próprio SQL Server + worker com polling | Zero infra nova no MVP. Redis/BullMQ só se doer. |

**Driver Node → SQL Server:** `mssql` (tedious). Se quiser tipagem, `kysely` com `MssqlDialect`.

---

## 5. Comandos

### `/daily start`
- Valida: usuário está numa call de voz? Já tem sessão ativa nessa guild? Canal de saída configurado?
- Join com `selfDeaf: false`, `subscribe` por usuário
- **Anuncia a gravação no canal de voz/texto** — obrigatório (LGPD)
- Responde em ~2s: `🔴 Gravando daily — 4 participantes`

### `/daily stop`
- **Aqui entra o `deferReply()`** — é o único ponto onde o defer faz sentido, porque é o único ponto onde há processamento longo
- Enfileira o job, sai da call
- Edita a resposta deferida quando terminar: `✅ Resumo postado em #dailies`

> ⚠️ **Cuidado com o limite de 15 min do interaction token.** Se transcrição + Claude passarem disso, o token morre e o defer não resolve nada. Mitigação no MVP: o worker posta uma mensagem normal no canal (`⏳ Processando daily de 17/07…`) e **edita** essa mensagem com o progresso. Mensagem de bot não expira. A resposta deferida é cortesia pra quem clicou; a mensagem editável é a fonte de verdade.

### `/daily config canal:#x`
- `setDefaultMemberPermissions(ManageGuild)` no registro do comando (esconde da UI)
- **+** checagem explícita: `interaction.member.roles.cache.has(config.maintainer_role_id)`
- Fallback: dono da guild sempre pode (senão você trava fora do próprio bot no primeiro setup)

---

## 6. Pipeline

```
/daily start
  └─ join (selfDeaf:false)
     └─ receiver.subscribe(userId) → stream Opus por usuário
        └─ decode → PCM 48k → downsample 16k mono
           └─ AfterSilence(100ms) fecha o segmento
              └─ grava segment_NNN.wav + { userId, tStart, tEnd }

/daily stop
  └─ deferReply()
  └─ INSERT job → worker pega
     ├─ descarta segmentos < 1s (uhum, tosse, "tá")
     ├─ transcreve cada segmento (paralelo, N workers)
     ├─ merge por tStart → transcript com falantes
     ├─ 1 call Claude → JSON estruturado
     ├─ persiste raw_transcript + summary
     ├─ posta embed no canal configurado
     ├─ DELETA os .wav
     └─ edita a resposta deferida
```

**Regra de ouro:** nada de processamento no thread do gateway. Job na fila, worker separado. Se você travar o event loop transcrevendo, o heartbeat morre e o bot cai da call.

---

## 7. Modelo de dados (MVP)

```sql
CREATE TABLE guild_config (
    guild_id           VARCHAR(20)   NOT NULL PRIMARY KEY,
    output_channel_id  VARCHAR(20)   NULL,
    maintainer_role_id VARCHAR(20)   NULL,
    created_at         DATETIME2(0)  NOT NULL CONSTRAINT DF_gc_created DEFAULT SYSUTCDATETIME(),
    updated_at         DATETIME2(0)  NOT NULL CONSTRAINT DF_gc_updated DEFAULT SYSUTCDATETIME()
);

CREATE TABLE daily_session (
    id               UNIQUEIDENTIFIER NOT NULL PRIMARY KEY CONSTRAINT DF_ds_id DEFAULT NEWID(),
    guild_id         VARCHAR(20)   NOT NULL,
    voice_channel_id VARCHAR(20)   NOT NULL,
    started_by       VARCHAR(20)   NOT NULL,
    started_at       DATETIME2(0)  NOT NULL,
    ended_at         DATETIME2(0)  NULL,
    status           VARCHAR(20)   NOT NULL,  -- recording | processing | done | failed
    raw_transcript   NVARCHAR(MAX) NULL CONSTRAINT CK_ds_raw   CHECK (ISJSON(raw_transcript) = 1),
    summary          NVARCHAR(MAX) NULL CONSTRAINT CK_ds_sum   CHECK (ISJSON(summary) = 1),
    summary_md       NVARCHAR(MAX) NULL,
    posted_message_id VARCHAR(20)  NULL,
    CONSTRAINT FK_ds_guild FOREIGN KEY (guild_id) REFERENCES guild_config(guild_id)
);

-- coluna computada persistida = dá pra indexar
ALTER TABLE daily_session
    ADD started_date AS CAST(started_at AS DATE) PERSISTED;

CREATE INDEX IX_ds_guild_date ON daily_session (guild_id, started_date DESC);

CREATE TABLE job (
    id           BIGINT IDENTITY PRIMARY KEY,
    session_id   UNIQUEIDENTIFIER NOT NULL,
    type         VARCHAR(40)   NOT NULL,   -- process_daily
    status       VARCHAR(20)   NOT NULL,   -- pending | running | done | failed
    attempts     INT           NOT NULL CONSTRAINT DF_job_att DEFAULT 0,
    last_error   NVARCHAR(MAX) NULL,
    created_at   DATETIME2(0)  NOT NULL CONSTRAINT DF_job_created DEFAULT SYSUTCDATETIME(),
    CONSTRAINT FK_job_session FOREIGN KEY (session_id) REFERENCES daily_session(id)
);
```

**Notas:**
- SQL Server resolve JSON desde 2016 com `NVARCHAR(MAX)` + `ISJSON`, `JSON_VALUE`, `OPENJSON`. Nada de nova infra.
- Se a sua instância for SQL Server 2025+, existe o tipo `json` nativo com indexação própria — vale checar a versão e migrar depois. `NVARCHAR(MAX)` funciona em qualquer versão e é o default seguro pro MVP.
- **Áudio não entra no banco.** WAV vai pra disco/volume, com TTL curto, apagado assim que transcreve.
- IDs do Discord são snowflakes de 64 bits — guarde como **string** (`VARCHAR(20)`). `BIGINT` funciona, mas você vai sofrer com serialização em JS.
- Migrations: arquivos `.sql` versionados + runner simples. Não precisa de ORM pesado aqui.

---

## 8. Formato do transcript

```json
{
  "segments": [
    { "user_id": "123", "display_name": "Pedro", "t_start": 12.4, "t_end": 19.8,
      "text": "ontem eu terminei o refactor do serviço de nfse" }
  ]
}
```

Merge é ordenação por `t_start`. Simples assim — o Discord já te deu a diarização de graça.

---

## 9. Call do Claude

**Uma call. Não três.** "Remover off-topic", "limpar palavrão" e "formatar" não são etapas de pipeline, são um prompt.

- Modelo: **Sonnet**. Daily de 20 min ≈ poucos milhares de tokens. Opus aqui é queimar dinheiro sem ganho.
- Input: transcript com nome do falante + timestamp.
- Output: **JSON**, não markdown. Você monta o embed no código.

```json
{
  "participantes": ["Pedro", "Ana"],
  "por_pessoa": [
    { "user": "Pedro", "ontem": ["..."], "hoje": ["..."], "bloqueios": ["..."] }
  ],
  "bloqueios_gerais": ["..."],
  "decisoes": ["..."],
  "acoes": [{ "quem": "Ana", "o_que": "..." }],
  "descartado_off_topic": 3
}
```

**Instrução anti-fabricação é obrigatória no prompt.** Whisper alucina em trechos de silêncio e ruído; o Claude, sendo prestativo, transforma a alucinação num item de daily bem formatado. Deixe explícito: campo sem informação no transcript → array vazio, nunca inventar.

**Guarde sempre o `raw_transcript`.** Quando alguém disser "eu não falei isso", você precisa da fita.

---

## 10. LGPD — mínimo inegociável no MVP

Você vai gravar voz de pessoas identificadas. Isso é dado pessoal, ponto final.

- [ ] Bot **anuncia** ao entrar: `🔴 Esta daily está sendo gravada e transcrita.`
- [ ] Áudio bruto deletado assim que o transcript sai. Sem "guardar por precaução".
- [ ] Se for uso na empresa: **avise o time e alinhe com quem precisa alinhar antes de subir.**

---

## 11. Cronograma

| Fase | Duração | Entrega | Critério de aceite |
|---|---|---|---|
| **0** | 1 dia | Spike DAVE/receive | 30s de áudio de um usuário salvos e audíveis |
| **1** | ~1 semana | MVP burro | `/start` e `/stop` gravam WAVs por usuário; bot posta "gravei N segmentos" |
| **2** | ~1 semana | Transcrição | Transcript cru com falantes postado no canal |
| **3** | 3-4 dias | Claude + SQL Server | Resumo estruturado persistido e postado |
| **4** | 2-3 dias | Config + permissão | `/daily config` com role check, mensagem de progresso editável |

**A Fase 2 é onde o projeto morre de verdade** — não pelo código, mas porque o microfone do seu colega é uma lata. Chegue nela rápido pra descobrir cedo.

---

## 12. Riscos

| Risco | Prob. | Impacto | Mitigação |
|---|---|---|---|
| DAVE quebra o receive | Média | **Fatal** | Fase 0. Pin ≥0.19.2. Plano B: py-cord. |
| Qualidade do áudio ruim | **Alta** | Alto | Modelo Whisper maior; descartar segmentos curtos; transcript cru sempre disponível |
| Processamento > 15 min | Média | Médio | Mensagem editável no canal, não depender do interaction token |
| Whisper alucina | **Alta** | Médio | Prompt anti-fabricação; VAD; descartar <1s |
| Alguém não quer ser gravado | Média | Alto | Anúncio + conversa com o time **antes** |
