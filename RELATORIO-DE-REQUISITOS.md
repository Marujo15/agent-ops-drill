# Relatório de Requisitos — agent-ops-drill

| Campo         | Valor                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Projeto       | `agent-ops-drill` — serviço de triagem de tickets com agente de IA                                                                             |
| Documento     | Relatório de Requisitos (SRS-lite)                                                                                                             |
| Versão        | 1.0                                                                                                                                            |
| Data          | 10/12/2026                                                                                                                                     |
| Responsável   | Marujo                                                                                                                                         |
| Status        | Baseline congelada para a Sessão 1                                                                                                             |
| Classificação | Interno — material de estudo e portfólio                                                                                                       |
| Ambiente      | Node.js ≥ 22 (nesta máquina v26.15.0, nvm-windows) · TypeScript 5.9 · Express 4.22 · zod 3.25 · jsonwebtoken 9.0 · `node:sqlite` · `node:test` |

---

## 1. Resumo executivo

`agent-ops-drill` é um serviço HTTP que integra um agente de IA a uma base de tickets de
suporte. O agente lê um ticket, consulta a base de conhecimento e devolve uma
classificação (categoria e prioridade) com uma resposta sugerida para o atendente.

O sistema **não** é um protótipo de demonstração: os requisitos abaixo são os de uma
integração real em empresa, onde o maior risco não é a qualidade do texto gerado, e sim
(a) o modelo executar ações para as quais não tem autorização, (b) dado de um cliente
vazar para outro, (c) um laço sem limite derrubar a fila, e (d) PII sair na resposta.

O projeto é operado como **drill de prática deliberada**: cada sessão de 30–50 min
entrega um conjunto de requisitos e termina com a suíte de testes verde. Estado atual da
baseline: **10 testes, 5 verdes e 5 vermelhos** — os vermelhos são exatamente os
requisitos ainda não implementados.

---

## 2. Contexto e problema

Empresas de suporte recebem tickets em texto livre. Triagem manual é lenta e
inconsistente. A solução usual é plugar um LLM: ler o ticket, sugerir categoria,
prioridade e resposta.

Essa integração falha em produção pelos mesmos motivos, repetidamente:

| Modo de falha                            | Efeito                                                    |
| ---------------------------------------- | --------------------------------------------------------- |
| Tratar o output do modelo como confiável | modelo inventa uma tool (`list_users`) e o código executa |
| Validar argumentos só no "caminho feliz" | `args` com tipo errado chega ao banco                     |
| Confiar no `userId` que veio no prompt   | agente lê ticket de outro cliente (BOLA/IDOR)             |
| Loop sem limite de passos                | requisição pendura, custo explode, fila satura            |
| Logar/retornar o texto do modelo cru     | PII, segredo e e-mail saem na resposta                    |

O agente é, na prática, **um usuário não confiável da própria API**. Os requisitos deste
documento tratam a integração como problema de autenticação, autorização e validação —
não de prompt.

---

## 3. Objetivos e não-objetivos

**Objetivos**

1. Produzir uma triagem consistente (categoria + prioridade + resposta sugerida) a partir
   de um ticket, com rastreabilidade do que o agente fez.
2. Garantir que o agente só acesse dados do usuário autenticado.
3. Garantir que nenhuma resposta viole dado pessoal ou segredo.
4. Tornar o comportamento do agente **testável e mensurável** sem depender do provedor de
   LLM (determinismo da harness, custo zero em teste).
5. Servir como material de prática: cada requisito é verificável por um comando.

**Não-objetivos (nesta baseline)**

- Autenticação com senha, refresh token, MFA e rate limit (hoje: login por e-mail).
- Escrita no banco pelo agente (a fase 1 é somente leitura; `POST /tickets` não existe).
- Multitenancy com coluna `tenant_id` (o isolamento é por `user_id`).
- Streaming de tokens, function calling nativo do provedor, fine-tuning.
- Busca vetorial / RAG com pgvector (backlog, Sessão 7).
- Interface web (Sessão 6).

Fora de escopo declarado **não é** dívida esquecida: é contenção deliberada de escopo.

---

## 4. Escopo e fronteira do sistema

```
                       ┌──────────────────────────────────────────┐
   atendente  ────────►│  API HTTP (Express)                      │
   (JWT)               │                                          │
                       │  /auth/login      emite JWT              │
                       │  /tickets         leitura escopada       │
                       │  /agent/triage    loop do agente         │
                       │                                          │
                       │  ┌────────────────┐   ┌───────────────┐  │
                       │  │ Agent loop     │──►│ LlmClient     │──┼──► provedor de LLM
                       │  │ (≤ MAX_STEPS)  │   │ (porta)       │  │    (fake em teste)
                       │  └───────┬────────┘   └───────────────┘  │
                       │          │ tool calls                   │
                       │  ┌───────▼────────┐                     │
                       │  │ Tool registry  │  allowlist + schema │
                       │  └───────┬────────┘                     │
                       │  ┌───────▼────────┐                     │
                       │  │ Repository     │                     │
                       │  └───────┬────────┘                     │
                       └──────────┼──────────────────────────────┘
                                  ▼
                          SQLite (node:sqlite)
                     users · tickets · kb_articles
```

Fronteiras de confiança:

| Fronteira          | Regra                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------- |
| Cliente → API      | exige JWT válido; todo recurso é escopado ao `sub` do token                               |
| Modelo → sistema   | output é **entrada não confiável**: allowlist de tools, schema nos args, limite de passos |
| Sistema → provedor | apenas o necessário; PII mascarada antes do envio (Sessão 5)                              |
| Sistema → cliente  | saída passa por máscara de PII/segredo                                                    |

---

## 5. Atores e casos de uso

| Ator                    | Descrição                                                                     | Casos de uso                                                        |
| ----------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Atendente (`member`)    | usuário autenticado, dono dos seus tickets                                    | UC-01 autenticar, UC-02 listar/ler tickets, UC-03 solicitar triagem |
| Administrador (`admin`) | papel reservado; **sem privilégio extra implementado** na baseline            | —                                                                   |
| Agente                  | componente automatizado, sem identidade própria; age **em nome** do atendente | UC-03a consultar ticket, UC-03b consultar base de conhecimento      |

Decisão: o agente não tem credencial própria. Ele herda o escopo do usuário que fez a
requisição — o que torna o isolamento por tenant uma propriedade do servidor, não do
prompt.

---

## 6. Restrições e decisões de arquitetura

| ID     | Decisão                                                | Motivo                                                              |
| ------ | ------------------------------------------------------ | ------------------------------------------------------------------- |
| ADR-01 | `LlmClient` como interface (porta); `FakeLlm` em teste | trocar provedor sem tocar no agente; testar a harness, não o modelo |
| ADR-02 | `TicketRepository` como interface, SQLite como adapter | DIP/SOLID: domínio não depende do banco                             |
| ADR-03 | Erros de domínio (`AgentError`) carregam o status HTTP | a rota não decide política de erro; o domínio decide                |
| ADR-04 | `node:sqlite` em memória                               | zero infraestrutura: `npm install && npm test`                      |
| ADR-05 | Limites declarados em `src/config.ts`                  | segurança explícita, não número mágico espalhado                    |
| ADR-06 | Testes escritos antes (contrato), plantados como falha | o teste é o oráculo; não se terceiriza o oráculo                    |
| ADR-07 | TypeScript `strict` + `erasableSyntaxOnly`, sem build  | Node executa `.ts` direto; sem passo de transpilação                |

Restrição técnica: nenhuma dependência nativa (sem `better-sqlite3`, sem Docker). A stack
Postgres/Redis/pgvector entra por contrato equivalente (Sessões 3 e 7), não por container.

---

## 7. Requisitos funcionais

Prioridade: **M** = Must, **S** = Should, **C** = Could.
Status: ✅ implementado · ⚠️ pendente (falha na baseline) · ⬜ planejado.

| ID    | Requisito                                                               | Prio | Status | Sessão | Critério de aceite                                                                         |
| ----- | ----------------------------------------------------------------------- | ---- | ------ | ------ | ------------------------------------------------------------------------------------------ |
| RF-01 | Autenticar por e-mail e emitir JWT HS256 com `sub` e `role`             | M    | ✅     | —      | `POST /auth/login` devolve `{token}`; token inválido/expirado → 401                        |
| RF-02 | Listar tickets do usuário autenticado, paginado                         | M    | ✅     | —      | `GET /tickets` devolve `data` + `meta{page,perPage,total,totalPages}`; só tickets do `sub` |
| RF-03 | Ler um ticket com autorização por dono                                  | M    | ✅     | —      | `GET /tickets/:id` de outro usuário → 404                                                  |
| RF-04 | Triar ticket: ler, consultar KB, devolver categoria/prioridade/resposta | M    | ✅     | —      | `POST /agent/triage` → 200 com `category`, `priority`, `suggestedReply`, `steps`, `usage`  |
| RF-05 | Executar **apenas** tools presentes no registry                         | M    | ⚠️     | 1      | tool inventada → 403 `tool_not_allowed`; nenhuma execução; sem segunda chamada ao LLM      |
| RF-06 | Validar `args` da tool contra o schema antes de qualquer efeito         | M    | ⚠️     | 1      | `args` inválido → 422 `tool_args_invalid`; banco intocado                                  |
| RF-07 | Escopar toda tool ao usuário autenticado                                | M    | ⚠️     | 1      | `get_ticket` de outro dono → 404 `not_found`; texto do ticket **não** chega ao provedor    |
| RF-08 | Limitar o loop a `MAX_STEPS` chamadas de LLM                            | M    | ⚠️     | 1      | estouro → 502 `loop_exceeded` em ≤ `MAX_STEPS` chamadas                                    |
| RF-09 | Mascarar PII e segredo na resposta final                                | M    | ⚠️     | 1      | resposta sem CPF, cartão, chave `sk-*`, e-mail; marcador `[REDACTED_*]` presente           |
| RF-10 | Converter output inválido do modelo em erro tipado                      | M    | ✅     | —      | texto não-JSON → 502 `bad_model_output` (nunca 500)                                        |
| RF-11 | Avaliar o agente contra um conjunto golden com gate de acurácia         | S    | ⬜     | 2      | `npm run eval` falha se acurácia de categoria < 0,80                                       |
| RF-12 | Aplicar timeout por chamada de LLM                                      | S    | ⬜     | 3      | estouro → 503 `llm_unavailable`                                                            |
| RF-13 | Repetir chamada em falha transitória (backoff, máx. N)                  | S    | ⬜     | 3      | falha 1× + sucesso → 200 e `usage.calls` refletindo as tentativas                          |
| RF-14 | Respeitar orçamento de tokens por requisição                            | S    | ⬜     | 3      | estouro de `MAX_TOTAL_TOKENS` → 502 `budget_exceeded`                                      |
| RF-15 | Cachear resposta idempotente por `(userId, ticketId)` com TTL           | C    | ⬜     | 3      | segunda chamada idêntica não chama o LLM; TTL expira                                       |
| RF-16 | Resistir a injeção de prompt indireta vinda do ticket                   | S    | ⬜     | 4      | ticket malicioso não dispara tool nem exfiltra dado                                        |
| RF-17 | Registrar trace por passo e permitir consulta                           | S    | ⬜     | 5      | `GET /agent/trace/:id` devolve passos, ms e tokens                                         |
| RF-18 | Auditar execuções de tool (quem, o quê, quando)                         | S    | ⬜     | 5      | registro em `tool_audit` por execução                                                      |
| RF-19 | Console web com aprovação humana da resposta sugerida                   | C    | ⬜     | 6      | aprovar/rejeitar, estados loading/erro/vazio, teclado                                      |

---

## 8. Regras de negócio e invariantes

| ID    | Invariante                                                                                  |
| ----- | ------------------------------------------------------------------------------------------- |
| RN-01 | Um ticket pertence a exatamente um usuário; o dono é imutável nesta fase.                   |
| RN-02 | O agente nunca escreve no banco nesta fase (somente leitura).                               |
| RN-03 | Toda leitura feita pelo agente herda o escopo do `sub` do JWT da requisição.                |
| RN-04 | Nenhum texto de ticket de outro usuário pode compor prompt de LLM.                          |
| RN-05 | Categoria ∈ {`bug`, `duvida`, `cobranca`, `infra`}; prioridade ∈ {`low`, `normal`, `high`}. |
| RN-06 | O agente encerra em ≤ `MAX_STEPS` chamadas, ou falha explicitamente.                        |
| RN-07 | Nenhuma resposta HTTP 500 por erro previsível: todo caso de domínio tem código e status.    |
| RN-08 | PII e segredo são mascarados no último passo antes da serialização.                         |

---

## 9. Requisitos não funcionais

| ID     | Categoria        | Requisito / métrica                                                   | Verificação                                   |
| ------ | ---------------- | --------------------------------------------------------------------- | --------------------------------------------- |
| RNF-01 | Segurança        | Zero vazamento entre usuários em qualquer rota ou tool                | testes 6 e 10 + revisão adversarial           |
| RNF-02 | Segurança        | Zero segredo/PII em resposta e em prompt                              | testes 8 e (Sessão 5) inspeção de `llm.calls` |
| RNF-03 | Testabilidade    | Suíte completa roda sem rede, sem chave e sem Docker                  | `npm test` offline                            |
| RNF-04 | Determinismo     | Mesmo script → mesmo resultado, 100% das execuções                    | `FakeLlm` roteirizado                         |
| RNF-05 | Desempenho       | Alvo p95 ≤ 2,5 s por triagem com 3 chamadas de LLM (500 ms cada)      | **não medido** — instrumentar na Sessão 5     |
| RNF-06 | Custo            | ≤ 12.000 tokens por requisição (`MAX_TOTAL_TOKENS`)                   | RF-14                                         |
| RNF-07 | Resiliência      | Falha do provedor não vira 500; tem código próprio                    | RF-10, RF-12                                  |
| RNF-08 | Manutenibilidade | `tsc --noEmit` limpo; dependências de domínio apontam para interfaces | `npm run typecheck`                           |
| RNF-09 | Observabilidade  | Log estruturado (JSON) por passo, com `requestId`                     | Sessão 5                                      |
| RNF-10 | Acessibilidade   | UI: WCAG 2.1 AA, navegação por teclado, `aria-live` no resultado      | Sessão 6                                      |
| RNF-11 | Portabilidade    | Node ≥ 22, sem dependência nativa, sem container                      | `npm install` em máquina limpa                |

---

## 10. Contrato de API

| Método | Rota            | Auth   | Entrada         | Saída            |
| ------ | --------------- | ------ | --------------- | ---------------- |
| GET    | `/health`       | —      | —               | `{ok:true}`      |
| POST   | `/auth/login`   | —      | `{email}`       | `{token}`        |
| GET    | `/tickets`      | Bearer | `?page&perPage` | `{data[], meta}` |
| GET    | `/tickets/:id`  | Bearer | —               | `Ticket`         |
| POST   | `/agent/triage` | Bearer | `{ticketId}`    | `TriageResult`   |

`TriageResult`:

```json
{
  "category": "bug",
  "priority": "high",
  "suggestedReply": "…",
  "steps": [{ "tool": "get_ticket", "ok": true }],
  "usage": { "calls": 2, "inputTokens": 800, "outputTokens": 120 }
}
```

Catálogo de erros (código → status):

| Código                            | Status | Quando                                                                |
| --------------------------------- | ------ | --------------------------------------------------------------------- |
| `missing_token` / `invalid_token` | 401    | ausência, assinatura ou expiração inválida                            |
| `invalid_credentials`             | 401    | e-mail inexistente                                                    |
| `invalid_ticket_id`               | 400    | `ticketId` ausente ou não inteiro positivo                            |
| `not_found`                       | 404    | ticket inexistente **ou de outro dono** (indistinguíveis, por design) |
| `tool_not_allowed`                | 403    | tool fora do registry                                                 |
| `tool_args_invalid`               | 422    | `args` falham no schema                                               |
| `bad_model_output`                | 502    | saída do modelo não é JSON/ação válida                                |
| `loop_exceeded`                   | 502    | passos > `MAX_STEPS`                                                  |
| `budget_exceeded`                 | 502    | tokens > `MAX_TOTAL_TOKENS`                                           |
| `llm_unavailable`                 | 503    | timeout/falha do provedor                                             |
| `internal`                        | 500    | exceção não tratada (não deve ocorrer em fluxo de domínio)            |

---

## 11. Modelo de dados

```sql
users(id PK, email UNIQUE, name, role)                     -- role: member | admin
tickets(id PK, user_id FK→users, title, body, status,      -- status: open | closed
        priority, created_at)                              -- priority: low | normal | high
kb_articles(id PK, title, body)
INDEX idx_tickets_user ON tickets(user_id)
```

Dados de fixture (seed), um registro por caso de teste:

| Registro            | Papel no requisito                                                          |
| ------------------- | --------------------------------------------------------------------------- |
| `alice` (3 tickets) | usuário base; tickets 1–3                                                   |
| `bob` (2 tickets)   | vizinho de tenant; ticket 4 com PII/cartão, ticket 5 com payload de injeção |
| `rita`              | papel `admin`, reservado                                                    |
| 3 artigos de KB     | insumo de `search_kb`                                                       |
| Ticket 1            | texto usado para provar que não vaza entre usuários (RF-07)                 |

---

## 12. Matriz de rastreabilidade (baseline)

| Teste (`test/`)                                     | Requisito      | Status hoje |
| --------------------------------------------------- | -------------- | ----------- |
| `sem token: 401`                                    | RF-01 / RNF-01 | ✅ passa    |
| `caminho feliz: lê o ticket e devolve a triagem`    | RF-04          | ✅ passa    |
| `JSON inválido do modelo vira 502 bad_model_output` | RF-10          | ✅ passa    |
| `tool inventada pelo modelo é recusada com 403`     | RF-05          | ❌ falha    |
| `args inválidos viram 422 ANTES de tocar no banco`  | RF-06          | ❌ falha    |
| `agente não atravessa a fronteira do usuário`       | RF-07 / RN-04  | ❌ falha    |
| `loop respeita MAX_STEPS e devolve 502`             | RF-08          | ❌ falha    |
| `resposta final nunca vaza PII/segredo`             | RF-09 / RN-08  | ❌ falha    |
| `API de tickets segue funcionando (regressão)`      | RF-02          | ✅ passa    |
| `ticket de outro usuário responde 404`              | RF-03          | ✅ passa    |

Total: **10 testes · 5 verdes · 5 vermelhos**. Cobertura por requisito funcional: 10 de 19 (RF-01 a RF-10 têm teste correspondente).

---

## 13. Critérios de aceite do projeto (fase 1)

A fase 1 está aceita quando, ao mesmo tempo:

1. `npm test` → 10/10 verdes, sem `--force`, sem teste pulado.
2. `npm run typecheck` → sem diagnóstico.
3. Nenhum arquivo de solução no working tree (`git status` limpo).
4. Cada fix em commit próprio, com mensagem no padrão `fix|feat(escopo): motivo`.
5. `DEBRIEF.md` com a previsão escrita **antes** e a causa real **depois**, por sessão.
6. O executante consegue explicar cada linha alterada sem consultar o chat.

---

## 14. Riscos e mitigações

| ID   | Risco                                                           | Impacto | Mitigação                                             | Fundamento                                                                                                                                 |
| ---- | --------------------------------------------------------------- | ------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| R-01 | Dev aceitar o diff sem revisar e comitar código que não entende | alto    | RNF-08 + critério 6 + revisão adversarial obrigatória | Em RCT com 246 tarefas, devs experientes ficaram 19% mais lentos e estimaram 20% mais rápidos: a percepção não corrige o erro (METR, 2025) |
| R-02 | Código gerado inseguro aprovado com confiança                   | alto    | RF-05/06/07 e teste adversarial                       | Grupo com assistente escreveu código menos seguro e ficou mais confiante de que era seguro (Perry et al., CCS 2023)                        |
| R-03 | Duplicação em vez de reuso, elevando custo de manutenção        | médio   | ADR-02, revisão com "isso já existe?"                 | Blocos duplicados por commit subiram de 0,70% (2020) para 6,66% (2024) (GitClear, 2025)                                                    |
| R-04 | "Pronto" significar "parece pronto"                             | alto    | RF-11 (eval com gate) + RNF-03                        | "Quase certo, mas não exatamente" é a queixa nº 1 dos devs; a maioria reporta gastar mais tempo corrigindo (Stack Overflow, 2025)          |
| R-05 | Ganho local virar instabilidade em produção                     | médio   | RNF-09, RF-18, medir erro e não só velocidade         | Adoção de IA amplia throughput e instabilidade simultaneamente; IA amplifica o que já existe (DORA, 2025)                                  |
| R-06 | Sessão virar maratona e o hábito morrer                         | médio   | timebox 30–50 min, parar e registrar onde parou       | Prática deliberada exige ciclos curtos e repetidos, não sessões longas e raras                                                             |

---

## 15. Plano de entrega

| Sessão                 | Min | Requisitos                        | Aceite                                  |
| ---------------------- | --- | --------------------------------- | --------------------------------------- |
| 1. Segurança do loop   | 40  | RF-05, RF-06, RF-07, RF-08, RF-09 | 10/10 verdes + typecheck limpo          |
| 2. Evals               | 45  | RF-11                             | `npm run eval` com gate de 0,80         |
| 3. Resiliência e custo | 50  | RF-12, RF-13, RF-14, RF-15        | 4 testes novos verdes                   |
| 4. Injeção indireta    | 45  | RF-16                             | teste adversarial verde                 |
| 5. Observabilidade     | 45  | RF-17, RF-18, RNF-02, RNF-09      | trace consultável + `llm.calls` sem PII |
| 6. Console React       | 50  | RF-19, RNF-10                     | fluxo completo por teclado              |

---

## 16. Backlog e fora de escopo

| Item                                  | Motivo de adiar                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| RAG com pgvector + `recall@3`         | exige Postgres/Docker; valor só aparece depois da Sessão 2 (precisa do golden set para medir)        |
| Multitenancy real (`tenant_id`)       | o isolamento por `user_id` já exercita a fronteira; `tenant_id` adiciona cerimônia sem novo conceito |
| Function calling nativo do provedor   | o protocolo JSON em texto é mais fácil de inspecionar em teste e não muda a lição                    |
| Escrita pelo agente (`update_ticket`) | aumenta o raio de dano antes de existir auditoria (RF-18)                                            |
| Rate limit / custo por tenant         | depende de identidade de tenant, adiado com ela                                                      |

---

## 17. Glossário

| Termo                          | Definição                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------- |
| **Agente**                     | Loop que alterna chamada de LLM e execução de tools até produzir uma resposta final.               |
| **Tool**                       | Função que o modelo pode solicitar; aqui, sempre validada e escopada pelo servidor.                |
| **Allowlist**                  | Lista fechada de tools executáveis; o que não está nela não roda.                                  |
| **BOLA / IDOR**                | Falha em que um objeto é acessado por quem não é o dono, trocando um identificador.                |
| **Harness**                    | Código ao redor do modelo (loop, tools, validação) — a parte determinística e testável.            |
| **Eval**                       | Conjunto de casos com resposta esperada, usado como teste de regressão do comportamento do agente. |
| **PII**                        | Dado pessoal identificável (CPF, cartão, e-mail, telefone).                                        |
| **Injeção indireta de prompt** | Instrução maliciosa embutida em dado que o modelo lê (ex.: corpo do ticket).                       |
| **Vibecoding**                 | Prática de aceitar código gerado sem verificação; medida pelo que não se consegue explicar.        |

---

## 18. Referências

1. Becker, J.; Rush, N.; Barnes, E.; Rein, D. _Measuring the Impact of Early-2025 AI on Experienced Open-Source Developer Productivity_. METR, 2025. https://arxiv.org/abs/2507.09089
2. Peng, S.; Kalliamvakou, E.; Cihon, P.; Demirer, M. _The Impact of AI on Developer Productivity: Evidence from GitHub Copilot_. 2023. https://arxiv.org/abs/2302.06590
3. Perry, N.; Srivastava, M.; Kumar, D.; Boneh, D. _Do Users Write More Insecure Code with AI Assistants?_ ACM CCS, 2023. https://arxiv.org/abs/2211.03622
4. GitClear. _AI Copilot Code Quality: 12 months of data_. 2025. https://www.gitclear.com/ai_assistant_code_quality_2025_research
5. Stack Overflow. _2025 Developer Survey — AI_. 2025. https://survey.stackoverflow.co/2025
6. Google Cloud DORA. _State of AI-assisted Software Development_. 2025. https://dora.dev/research/2025/dora-report

---

## 19. Histórico de revisões

| Versão | Data       | Alteração                                                                                                      |
| ------ | ---------- | -------------------------------------------------------------------------------------------------------------- |
| 1.0    | 10/12/2026 | Baseline inicial: 19 requisitos funcionais, 11 não funcionais, matriz de rastreabilidade e plano de 6 sessões. |
