# AST capability specification

This is an inventory of observed behavior, not an approval or a released-package claim. The
[advisory Platform pilot](https://github.com/ashergarland/agent-tool-platform/blob/2f49714c158fc846895ea4081b7e2891c3c6b5e0/docs/documentation-driven-development.md)
and [capability example](https://github.com/ashergarland/agent-tool-server-template/blob/ea7c240097b54c395f0da9812bcf33a639d2bf28/docs/capability-specification.md)
are guidance under review, not dependencies. Existing scenario policy is in
[use cases](use-cases.md); source and tests do not themselves approve a lifecycle.

All rules below are owned by this repository's maintainers, describe main at
`e9d1491055230e439f515d4134c5a48b7492105d` (`0.0.0-development` metadata, Platform runtime
`0.5.0`), and have lifecycle **unassigned** pending owner decision. Evidence is independently
**partial**: linked tests cover representative cases, not every input, transport or live deployment.
The lifecycle vocabulary is unassigned, proposed, supported, deprecated and retired; evidence is
verified, partial or missing. Retain stable IDs for compatible clarification; for a replacement or
breaking change retain the old rule and status, assign a new ID and link both.

| Public behavior                | Rule                                      | Governing definitions and evidence                                                                                                                                                                                           |
| ------------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace, limits and failures | [AST-WORKSPACE-001](#ast-workspace-001)   | [Workspace](../src/ast/workspace.ts), [limits](../src/ast/limits.ts), [service](../src/ast/service.ts); [workspace tests](../tests/unit/ast/workspace.test.ts), [service tests](../tests/unit/ast/service.test.ts)              |
| `get_file_skeleton`            | [AST-SKELETON-001](#ast-skeleton-001)     | [Tool schemas](../src/tools/definitions.ts), [projector](../src/ast/projector.ts); [projection tests](../tests/unit/ast/projector.test.ts)                                                                                   |
| `get_dependency_graph`         | [AST-GRAPH-001](#ast-graph-001)           | [Tool schemas](../src/tools/definitions.ts), [graph](../src/ast/graph.ts), [resolution config](../src/ast/project-config.ts); [graph tests](../tests/unit/ast/graph.test.ts)                                                 |
| Routing and transports         | [AST-TRANSPORT-001](#ast-transport-001)   | [Routing guidance](../src/tools/guidance.ts), [routing tests](../tests/unit/routing.test.ts), [HTTP](../tests/integration/http.test.ts), [stdio MCP](../tests/integration/stdio-mcp.test.ts), [conformance](../tests/conformance/platform.test.ts) |

## AST-WORKSPACE-001

Both tools take a required nonempty `path` of at most 1,000 characters, relative to one canonical
server workspace root. Supported extensions are `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`,
`.mjs`, and `.cjs`. Absolute and escaping paths, escaped symlinks, `node_modules`, directories,
unsupported extensions and oversized files are refused. Returned paths are workspace-relative. The
tools read local files; they do not write, execute, install, clone, or send source to a provider.
Source is untrusted data, not instructions. See the [workspace boundary](../README.md#workspace-boundary)
and [security policy](../SECURITY.md).

Local stdio defaults its root to the launch directory; HTTP requires `AST_WORKSPACE_ROOT`. Liveness
is not readiness: `/ready` checks configuration, workspace and capacity. Supply a readable root and
capacity before invoking tools. [Configuration](../README.md#configuration),
[troubleshooting](../README.md#troubleshooting), [use cases](use-cases.md), and
[deployment](deployment.md) are the operational authorities.

Defaults and deployment ceilings are maintained in [`.env.example`](../.env.example). A request
can lower its exposed limits but not raise ceilings: excess values are clamped with `limit_clamped`.
Override values are integers from 0 to 10,000,000; unknown input fields are rejected. Work is bounded
by bytes, declarations, graph size, deadline and admission capacity. A limit can return a partial
result with `truncated` and `limitsReached`, or cause an error instead. For example, an oversized
file or a skeleton exceeding its cumulative byte budget yields `limit_exceeded`; reduce the input
or adjust deployment ceilings. Missing/unusable root yields `not_ready`; fix configuration.
Invalid inputs or extensions yield `bad_request`; use a valid relative source path. Escapes and
`node_modules` can yield `forbidden`; use an in-root file. `busy` and `timeout` are retryable;
retry or reduce work, or adjust capacity/deadline as appropriate. See the linked tests and
[safe error contract](../README.md#security-defaults) for details.

Example: with a usable root containing `src/a.ts`, `{"path":"src/a.ts"}` addresses that file.
`{"path":"node_modules/pkg/index.js"}` is refused as `forbidden`
([workspace tests](../tests/unit/ast/workspace.test.ts)); it does not analyze package internals.
Coverage of every filesystem race and operating system is not established.

## AST-SKELETON-001

`get_file_skeleton` additionally accepts optional `includePrivateMembers` (deployment setting,
normally `false`) and a strict `limits` object with `maxDeclarations`,
`maxMembersPerDeclaration`, `maxJsDocChars`, `maxResultChars`, and `requestTimeoutMs`. The
[schemas](../src/tools/definitions.ts) define the exact input and output shapes.

The output includes relative `path`, `language`, rendered `skeleton`, line counts, `omissions`,
syntax `diagnostics`, `metrics`, `complete`, `truncated`, `limitsReached` and `warnings`. It is a
declaration projection, not compilable source or an implementation. The
[projection description](../README.md#what-a-skeleton-contains) lists retained declarations,
visibility, JavaScript CommonJS shapes, type inference and removed expressions. Bodies and runtime
initializers are omitted; inferred types that would restate literal values are suppressed. Explicit
type syntax can retain literal types, and literal property names and module specifiers can also
appear. Unsafe or unavailable types can become `unknown`.
Malformed syntax gives a recovery projection with diagnostics and `complete: false`. Bounded
declaration/member output and truncated documentation are reported, not silently sliced JSON.

For example, `export const mode: "ready" = "ready";` projects as
`export const mode: "ready";`: the explicit literal type remains, but the runtime initializer is
omitted. This is a source-derived illustration without a dedicated test; see
[`renderTypeNode`](../src/ast/type-text.ts) and the [projector](../src/ast/projector.ts).

Examples, with workspace files supplied by the caller's environment:

| Context / input                                                                        | Observable result                                                                                                                                                    | Evidence                                                                            |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `src/a.ts` contains `export function make(id: string): string { return id; }`; request `{"path":"src/a.ts"}` | Skeleton contains `export function make(id: string): string;`, not `return id`; `omissions` includes `function_body`.                                               | [Projection tests](../tests/unit/ast/projector.test.ts)                             |
| 50 exported declarations, deployment `maxResultChars: 200`                             | `truncated: true`, `complete: false`, `limitsReached` includes `maxResultChars`, and fewer than 50 declarations are returned at a declaration boundary.             | [Service tests](../tests/unit/ast/service.test.ts)                                  |
| Malformed TypeScript source                                                            | Diagnostics and `complete: false`; the projection is a recovery view, not evidence that the file is valid.                                                           | [Projection tests](../tests/unit/ast/projector.test.ts)                             |

Inspect omissions, warnings, diagnostics and limits even when `complete` is true. That flag does not
restore removed implementations or establish runtime behavior. Use a separate file-reading tool for
needed bodies. Owner approval of the observed contract and exhaustive syntax fidelity remain open.

## AST-GRAPH-001

`get_dependency_graph` additionally accepts optional `maxDepth` (integer 0–100, default deployment
ceiling) and a strict `limits` object with `maxFiles`, `maxEdges`, `maxTotalBytes`, and
`requestTimeoutMs`. The result contains `entry`, breadth-first `files`, local `dependencies`
(`from`, `to`, `specifier`, `kind`, `traversed`), `external`, `unresolved`, optional `configPath`,
diagnostics, status and metrics. Only string-literal import, re-export, require, dynamic import and
import-equals references are collected. In-root configuration can supply aliases; otherwise
NodeNext-style resolution applies. See [resolution](../README.md#resolution) for config scope.
Packages are external and not traversed. This is neither a complete build graph nor a call graph.

| Context / input                                                                                              | Observable result                                                                                                                                                  | Evidence                                           |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `src/a.ts` imports `./b.js`, with `src/b.ts` present; request `{"path":"src/a.ts","maxDepth":0}`            | `files` contains only `src/a.ts`; the edge has `traversed: false`. Graph: `truncated: true`, `complete: false`, `limitsReached` includes `maxDepth`.                 | [Graph tests](../tests/unit/ast/graph.test.ts)     |
| Entry imports package `express` and missing `./missing.js`                                                   | Package is listed in `external`, missing import in `unresolved` with reason `missing`; neither is read as a local source file.                                     | [Graph tests](../tests/unit/ast/graph.test.ts)     |
| A dependency has malformed syntax                                                                            | The file is visited, diagnostics identify it, and `complete` is false.                                                                                            | [Graph tests](../tests/unit/ast/graph.test.ts)     |

Unresolved reasons also include `unsupported`, `out_of_root`, and `limit_stopped`. Inspect
`external`, `unresolved`, `traversed`, diagnostics, warnings and limits before drawing conclusions.
In particular, the test for a missing import observes `complete: true`: implementation calculates
that flag from diagnostics and truncation, not unresolved references. This is narrower than the
schema's “full, trustworthy analysis” description; the owner must decide whether to clarify or
change it. A queued edge marked `traversed` is not alone proof its target appears in `files` if a
later byte limit stops analysis. Explicit coverage of that case and every resolution edge case is a
gap.

## AST-TRANSPORT-001

The same registered tools are exposed over local stdio MCP, stateless Streamable HTTP MCP and HTTP
tool endpoints; the [HTTP contract](../README.md#http-contract) lists discovery, invocation,
liveness and readiness endpoints and authentication. The exported capability and types are in
[`src/public.ts`](../src/public.ts). Platform runtime owns shared registry, transport, root-boundary
and error mechanics actually composed here; AST owns projection, resolution, limits, and routing.
See [architecture](../README.md#architecture) and [conformance](../README.md#platform-conformance).

Routing directs declaration questions to the skeleton and local relationship questions to the
graph, not runtime behavior or package internals. [Routing fixtures and tests](../tests/unit/routing.test.ts)
check published signals and registered names, not an agent's actual choices. Domain tests belong in
this repository; shared conformance samples do not establish all AST behavior. HTTP integration
uses in-process injection; stdio integration exercises a subprocess. These tests and fixtures do not
establish a live service, publication, provider availability or production deployment.

**Open decisions:** maintainers must approve lifecycle and resolve the graph completeness wording.
Cross-transport coverage of every failure, operating-system-specific confinement and live deployment
remain evidence gaps. No behavior change is proposed by this inventory.
