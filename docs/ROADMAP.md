# kyubi-code — Roadmap

Guía paso a paso para construir un harness de código propio, al estilo de Claude Code, opencode o pi. **Cada paso trae el código completo**: siguiéndolos en orden, aunque copies el código tal cual, acabas con un harness funcional, y al ir paso a paso entiendes cómo funciona por dentro.

Cada paso:

- explica qué se construye y por qué;
- trae el código: los archivos nuevos completos y los cambios de los existentes (completos o como diff);
- termina con cómo comprobarlo (`bun test`, `bun check` y algo que puedes ejecutar);
- compila y pasa sus tests por sí solo. Al final hay 127 tests.

## Cómo usar esta guía

1. Haz los pasos en orden. Cada uno parte del estado en que dejó el anterior.
2. Instala lo que diga la sección **Instala** del paso.
3. Aplica la sección **Código**:
   - **archivo completo** o **nuevo**: crea el archivo o reemplaza el tuyo por ese contenido;
   - **cambios**: es un diff. Las líneas con `+` se añaden, las de `-` se quitan y el resto es contexto para que encuentres el sitio. Los `@@ -12,6 +12,9 @@` dicen la línea aproximada.
4. Ejecuta lo de **Comprueba**. Si `bun test` y `bun check` pasan, sigue.
5. Lee **Para entender**: ahí está lo que no es evidente leyendo el código.

Copiar sin entender también funciona, pero el objetivo es entender. Después de copiar un paso, intenta explicarte qué hace cada archivo, o reescribe una parte a tu manera sin que fallen los tests.

### Si te pierdes: el repo de referencia

`docs/roadmap/kyubi-referencia.bundle` es un repo git con un commit (y un tag) por paso, exactamente el código de esta guía:

```bash
git clone docs/roadmap/kyubi-referencia.bundle ../kyubi-referencia
cd ../kyubi-referencia
git checkout step8            # el código tal como queda al terminar el paso 8
git diff step7 step8          # qué cambia el paso 8
git diff step24 step24b       # los pasos 24b y 24c tienen sus propios tags
bun install && bun add zod@^4.6.7 && bun test   # (la referencia ya trae el resto de dependencias)
```

## Mapa mental

Un harness de código son cuatro piezas:

1. **Provider**: habla con un modelo. Le mandas mensajes y tools y te devuelve un *stream* de eventos.
2. **Agent loop**: llama al provider; si el modelo pide tools, las ejecuta y le devuelve los resultados. Repite hasta que el modelo deja de pedir tools.
3. **Tools**: funciones con un schema que el modelo puede invocar.
4. **UI**: pinta los eventos del loop (TUI, modo headless, tests...).

Todo lo demás (config, permisos, sesiones, hooks, skills, MCP, subagentes) se construye encima.

**Reglas de oro**

- `core/` no conoce la UI ni el formato de ningún provider. Solo habla el formato interno (`core/types.ts`).
- Todo lo que pasa dentro del agente sale como un evento (`core/events.ts`). La UI, el modo headless, las sesiones y los tests solo escuchan eventos.
- Todo lo que hace la TUI se puede hacer también en modo headless: ambos usan solo el `Harness`.
- Cada feature nueva pasa por el mismo camino: tool → hooks → permisos → ejecución → eventos (`core/tool-runner.ts`). Sin atajos.

### Sobre la suscripción

- **OpenAI (GPT y Codex)**: login OAuth igual que Codex CLI y la Responses API del backend de ChatGPT. Te da acceso directo a los modelos (también los de Codex) con tus tools, así que es el primer provider (paso 6). Codex también se puede usar como agente delegado a través del Codex SDK (paso 28, opcional). Revisa los términos vigentes de OpenAI.
- **GitHub Copilot**: device flow de GitHub y su API compatible con Chat Completions, con tu loop (paso 27). No es una API pública documentada; revisa los términos de Copilot.
- **Claude (Pro/Max)**: los términos de Anthropic no permiten usar el token OAuth de la suscripción desde harnesses de terceros. La vía legítima es el **Claude Agent SDK**, que lanza Claude Code por debajo y ejecuta su propio loop; se integra como un agente "delegado" (paso 25). Con API key, en cambio, Claude usa tu loop (paso 26).

### Sobre los SDKs

- **SDKs cliente** (`@anthropic-ai/sdk`, o `openai` si quisieras): bien, pero solo dentro de `providers/<nombre>/`. El de OpenAI se escribe con `fetch` y un parser SSE a mano para que veas cómo funciona el streaming por debajo.
- **SDKs de agente** (Claude Agent SDK, Codex SDK, OpenAI Agents SDK): no como núcleo, porque hacen justo lo que quieres aprender. La única excepción es Claude con suscripción, aislado en un adaptador.

## Los pasos

| Paso | Qué construyes | Tests |
|---|---|---|
| **Fase A — Núcleo** | | |
| [1. Tipos y reestructura](roadmap/01-tipos.md) | El vocabulario interno y la nueva estructura | — |
| [2. Provider](roadmap/02-provider.md) | El contrato con los modelos y un provider de pruebas | 3 |
| [3. Headless](roadmap/03-headless.md) | `kyubi -p "prompt"` | 3 |
| [4. Tools](roadmap/04-tools.md) | Qué es una tool y el `ToolRegistry` | 9 |
| [5. Agent loop ⭐](roadmap/05-agent-loop.md) | El corazón: loop, eventos y `Harness` | 18 |
| **Fase B — Modelo real** | | |
| [6. OpenAI](roadmap/06-openai.md) | OAuth con PKCE, SSE y la Responses API | 25 |
| [7. Tokens y caché](roadmap/07-usage.md) | Uso de contexto y caché de prompts | 28 |
| **Fase C — Agente útil** | | |
| [8. Tools reales](roadmap/08-tools-reales.md) | read, write, edit, glob, grep, bash | 38 |
| [9. Config](roadmap/09-config.md) | Configuración por capas, schema-first | 43 |
| [10. Permisos](roadmap/10-permisos.md) | allow / ask / deny, modos y diálogos | 51 |
| [11. Paralelo](roadmap/11-paralelo.md) | Tools en paralelo, cola de diálogos, mensajes en cola | 56 |
| [12. Contexto](roadmap/12-contexto.md) | System prompt, AGENTS.md / KYUBI.md, entorno | 58 |
| [13. Question y tasks](roadmap/13-question-tasks.md) | Preguntar al usuario y planificar tareas | 63 |
| [14. Web](roadmap/14-web.md) | webfetch y websearch | 67 |
| **Fase D — Interfaz** | | |
| [15. TUI](roadmap/15-tui.md) | La interfaz con OpenTUI + Solid | 76 |
| [16. Slash commands](roadmap/16-comandos.md) | Comandos integrados y comandos `.md` | 83 |
| **Fase E — Sesiones** | | |
| [17. Sesiones](roadmap/17-sesiones.md) | JSONL en árbol, `--continue`, `--resume` | 88 |
| [18. Gestión de sesiones](roadmap/18-gestion-sesiones.md) | Títulos, selector, fork, rewind, checkpoints, export | 94 |
| [19. Compaction](roadmap/19-compaction.md) | Resumir la conversación al llenarse el contexto | 98 |
| **Fase F — Extensibilidad** | | |
| [20. Hooks](roadmap/20-hooks.md) | Scripts antes y después de las tools | 104 |
| [21. Skills](roadmap/21-skills.md) | Instrucciones que se cargan bajo demanda | 107 |
| [22. MCP](roadmap/22-mcp.md) | Tools de servidores MCP | 110 |
| [23. Subagentes](roadmap/23-subagentes.md) | Delegar en agentes con contexto limpio | 112 |
| [24. Worktrees](roadmap/24-worktrees.md) | Tareas aisladas en git worktrees | 136 |
| [24b. Menú y modales](roadmap/24b-menu-modales.md) | Menú de `/`, `/model` y `/skills` | 142 |
| [24c. Agentes principales](roadmap/24c-agentes-principales.md) | Elegir agente, con sus tools, permisos y delegación | 173 |
| **Fase G — Más providers** | | |
| [25. Claude (Agent SDK)](roadmap/25-claude-sdk.md) | Claude con tu suscripción | 192 |
| [26. Claude (API)](roadmap/26-anthropic-api.md) | Claude con API key y tu propio loop | 207 |
| [27. GitHub Copilot](roadmap/27-copilot.md) | Device flow, Chat Completions y los modelos de tu plan | 218 |
| [28. Codex delegado](roadmap/28-codex-sdk.md) *(opcional)* | Codex SDK: otro enfoque para delegar el loop | 254 |

## Estructura final

```
src/
  cli.ts            entrypoint: TUI, -p (headless), login, sessions...
  harness.ts        junta todas las piezas; lo usan la TUI y el headless
  headless.ts       modo -p
  core/             el núcleo: no conoce la UI ni los providers
    types.ts          Message, ContentBlock, Usage, ProviderData
    provider.ts       Provider, ProviderEvent, ModelInfo, ToolSpec, ProviderError
    tools.ts          Tool, ToolRegistry, ToolContext, FileChange
    events.ts         AgentEvent (todo lo que pasa sale como evento)
    agent.ts          el agent loop y la interfaz AgentRunner
    tool-runner.ts    hooks + permisos + ejecución de una tool
    channel.ts mutex.ts
    config.ts paths.ts auth-store.ts permissions.ts usage.ts context.ts
    questions.ts tasks.ts frontmatter.ts worktree.ts
    prompts/system.md
  providers/        mock, openai/, anthropic/, copilot/, claude-sdk.ts, codex-sdk.ts, sse.ts
  tools/            read, write, edit, glob, grep, bash, web, question, tasks, echo
  commands/         slash commands (integrados y .md)
  session/          store (JSONL), manager, checkpoints, compaction
  hooks/ skills/ mcp/ agents/
  ui/               TUI: app.tsx, store.ts (reduce), components/
```

## Tipos principales

| Archivo | Tipos | Paso |
|---|---|---|
| `core/types.ts` | `ContentBlock`, `Message`, `Usage`, `ProviderData` | 1 |
| `core/provider.ts` | `ModelInfo`, `ToolSpec`, `StopReason`, `StreamRequest`, `ProviderEvent`, `Provider`, `ProviderError` | 2 |
| `core/tools.ts` | `Tool`, `AnyTool`, `ToolContext`, `ToolResult`, `ToolRegistry`, `FileChange` | 4, 8, 13 |
| `core/events.ts` | `AgentEvent`, `AgentEventBody`, `SelectOption`, `SelectRequest` | 5 (crece casi en cada paso) |
| `core/agent.ts` | `Agent`, `AgentOptions`, `AgentRunner`, `Compacted` | 5, 19, 25 |
| `core/usage.ts` | `UsageTracker`, `ContextUsage` | 7 |
| `core/config.ts` | `ConfigSchema`, `Config` | 9 |
| `core/permissions.ts` | `PermissionMode`, `PermissionRule`, `PermissionAnswer`, `PermissionRequest`, `Permissions` | 10 |
| `core/context.ts` | `EnvInfo`, `InstructionFile` | 12 |
| `core/questions.ts` · `core/tasks.ts` | `Question`, `QuestionAnswer`, `QuestionRequest`, `Task`, `TaskStore` | 13 |
| `ui/store.ts` | `ChatItem`, `reduce` | 15 |
| `commands/types.ts` | `Command`, `CommandContext`, `CommandResult` | 16 |
| `session/types.ts` | `SessionHeader`, `SessionEntry` | 17 |
| `session/manager.ts` · `checkpoints.ts` · `compaction.ts` | `SessionMeta`, `Checkpoint`, `RewindMode`, `CompactionOptions` | 18, 19 |
| `hooks/types.ts` | `HookEventName`, `HookConfig`, `HookInput`, `HookResult` | 20 |
| `skills/index.ts` | `SkillMeta` | 21 |
| `mcp/types.ts` | `McpServerConfig`, `McpServerStatus` | 22 |
| `agents/types.ts` | `AgentDefinition`, `AgentToolInput` | 23, 24c |
| `core/tool-runner.ts` | `ToolRunner`, `ToolOutput` | 25 |

## Qué está verificado y qué no

- **Verificado**: los pasos, uno a uno desde un clon limpio, con `bun check` y `bun test`. También que aplicar esta guía da exactamente el código del repo de referencia. Los pasos 24 a 28 se rehicieron después y se comprobaron igual partiendo del paso 23; en macOS fallan 2 tests de la referencia (rutas `/private/var`). Las tools, los permisos, las sesiones, la TUI (con el renderer de pruebas de OpenTUI), los hooks (con scripts reales), MCP (con un servidor real por stdio), los subagentes y los worktrees (con repos git reales), el provider de Anthropic (contra un servidor que simula la API), Copilot (contra un GitHub simulado) y la traducción de Codex (con un cliente falso).
- **No probado contra el servicio real**: el login y el backend de ChatGPT (paso 6), Brave Search (paso 14), el Claude Agent SDK (paso 25), GitHub Copilot (paso 27) y Codex (paso 28), porque necesitan tus cuentas. Cada paso explica cómo depurarlo si algo no encaja.

## Cómo extender kyubi

La arquitectura está pensada para que lo nuevo sea casi siempre un archivo nuevo más una línea de registro:

- **Una tool nueva**: un archivo en `src/tools/` con `defineTool({ name, description, schema, readOnly, permissionTarget, execute })` y añadirla en `builtinTools()` (`tools/index.ts`). Permisos, hooks, eventos, la TUI y las sesiones la tratan igual que a las demás sin tocar nada más.
- **Un provider nuevo** (Gemini, Ollama, OpenRouter...): una carpeta en `src/providers/` con una clase que implemente `Provider` (`models()` y `stream()`) y su traductor de mensajes, más un `case` en `createProvider()`. `models()` devuelve una lista fija como respaldo; con un `fetchModels()` opcional se piden al servicio y se guardan en `~/.kyubi/models/` al abrir la TUI, al hacer login y al abrir `/model` (`core/model-cache.ts`; `KYUBI_MODELS_REFRESH=off` desactiva lo primero y lo último). Si el servicio es compatible con Chat Completions (Ollama, OpenRouter, Groq...), `providers/copilot/` es casi una plantilla: cambia el login y la URL. Si no, copia la estructura de `providers/anthropic/` y empieza por un test con un servidor simulado, como `anthropic.test.ts`.
- **Un comando nuevo**: un objeto más en `builtinCommands()` (`commands/builtin.ts`), o sin tocar código, un `.md` en `.kyubi/commands/`.
- **Un evento nuevo**: añádelo a `AgentEventBody` (`core/events.ts`) y TypeScript te señalará los `switch` que pueden manejarlo (`ui/store.ts`, `headless.ts`, `harness.ts → record`).
- **Un diálogo nuevo con el usuario**: el patrón de `permission_request` / `question_request` / `select_request`: un evento con una función `respond`, una promesa que el loop espera, y un componente en `ui/components/` que la llama.
- **Otra interfaz** (web, VS Code, Slack...): consume `harness.submit()` igual que `headless.ts` o `ui/app.tsx`. El núcleo no cambia.
- **Ideas para seguir**: coste en dinero con API key (`pricing` en `ModelInfo`), más tools (LSP, tests, git), imágenes en los mensajes, un provider local con Ollama, sandbox para `bash`, sesiones compartidas entre máquinas, o un modo servidor con `Bun.serve` y WebSockets.

## Recursos para leer código ajeno

- **opencode** (TypeScript + Bun): estructura, TUI, providers y sesiones.
- **pi / pi-mono** (TypeScript, minimalista): el loop más limpio y sesiones en árbol con JSONL.
- **openai/codex** (Rust): el OAuth de ChatGPT y el formato del backend de Codex.
- **Especificación MCP**: modelcontextprotocol.io.
- Docs de la **Responses API** (OpenAI), la **Messages API** y el **Agent SDK** (Anthropic).

## Checklist

- [ ] 1 Tipos · [ ] 2 Provider · [ ] 3 Headless · [ ] 4 Tools · [ ] 5 Agent loop ⭐
- [ ] 6 OpenAI · [ ] 7 Tokens y caché
- [ ] 8 Tools reales · [ ] 9 Config · [ ] 10 Permisos · [ ] 11 Paralelo · [ ] 12 Contexto · [ ] 13 Question y tasks · [ ] 14 Web
- [ ] 15 TUI · [ ] 16 Slash commands
- [ ] 17 Sesiones · [ ] 18 Gestión de sesiones · [ ] 19 Compaction
- [ ] 20 Hooks · [ ] 21 Skills · [ ] 22 MCP · [ ] 23 Subagentes · [ ] 24 Worktrees
- [ ] 25 Claude (Agent SDK) · [ ] 26 Claude (API) · [ ] 27 Copilot · [ ] 28 Codex delegado (opcional)
