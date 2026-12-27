# TKO OIDC and Enigma identity integration
**Architecture review and implementation plan — 2026-12-26**

Status: proposed for approval; no repositories or live realm settings changed.

## Executive decision

Join the existing Keycloak `enigma-lab` realm as a **separate protected resource**, not as another Enigma API endpoint. Keycloak owns human and standalone service authentication. Enigma retains authority over delegated agent execution; TKO owns the task authorization policy and task data. Preserve the existing task database, agent routing names, CLI and MCP contract during migration. Do not create a password database, issue general-purpose TKO login JWTs, or duplicate Enigma's principal/delegation subsystem.

The minimum production release must secure REST, MCP, attribution, CLI and existing Enigma workflows together. A JWT-only middleware release is not sufficient.

## 1. Review baseline and findings

Reviewed GitHub main snapshots:
- [TKO d9fc3c52](https://github.com/ericroliver/tko/tree/d9fc3c52f872ec7c2727e1bc5dae0fcd5c7e877c), package 2.2.2, CLI 0.8.0.
- [Enigma f793473](https://github.com/ericroliver/enigma/tree/f793473ca96bc81be923beab95816859799784c1).

This is a source review, not a deployed realm inspection or a test run. Exact issuer hostname, production client IDs, Keycloak version, existing roles, pod topology and consumers need confirmation in phase zero.

| Priority | Finding | Evidence |
|---|---|---|
| P0 | Both HTTP transports expose task reads/writes without authentication. | TKO `src/server/streamable-http.ts`, `src/server/sse.ts`: mount REST and MCP directly; `src/server/http.ts` selects transport. |
| P0 | Identity is an argument, not a verified claim. Caller chooses `created_by`, `updated_by`, `agent_name`, `current_agent`. This affects workflow routing and history. | `src/server/rest.ts`, `src/tools/tool-definitions.ts`, `src/tools/task-tools.ts`, `src/services/task-service.ts`. |
| P0 | MCP resource reads are another access path; protecting tool calls alone is insufficient. | `src/resources/resource-handlers.ts`, `src/server/mcp-server.ts`. |
| P0 | SSE associates POST with a session ID, not a verified identity; streamable HTTP creates a new transport/server per request and records a session under a fallback 'unknown'. | `src/server/sse.ts`, `src/server/streamable-http.ts`. Explicitly select stateless or stateful design; session ID is never a credential. |
| P1 | CLI uses a bare StreamableHTTPClientTransport; profiles only have URL/agent. CLI history stamp recently improved but remains self-asserted. | `tko-cli/src/client/mcp-client.ts`, `connection.ts`, `config/schema.ts`, `config/loader.ts`, `commands/task/create.ts`. |
| P1 | Existing SQLite data contains names, not stable identity keys; task history is not a complete security audit. Its FK cascade means deletion can remove history. | `src/db/schema.sql`, `src/services/task-history.ts`; comment/link/queue services. |
| P1 | SignalR publisher uses .withUrl(hubUrl) without an access token factory. Data can cross an authorization boundary independently of REST/MCP. | `src/events/signalr-broadcaster.ts`, `src/index.ts`. |
| P1 | Default startup mode both and host 0.0.0.0; compose uses HTTP with published port. Wildcard CORS and verbose logging need review. | `src/index.ts`, `docker-compose.yml`, HTTP transports and tool handlers. |

## 2. Existing Enigma capabilities — reuse, do not redesign

- `src/Enigma.Api/Program.cs`: Keycloak JWT bearer validation using configured authority, Enigma-specific audience, authorized-party check, and client-specific roles.
- `src/Enigma.Api/Middleware/KeycloakUserProvisioningMiddleware.cs`: maps Keycloak subject to local Enigma principal. TKO should correlate via issuer + subject, not display name or email; Enigma GUIDs and Keycloak subjects are not interchangeable.
- `src/Enigma.Core/AgentEngine/AgentSessionManager.cs` and `AgentEnvMerger.cs`: already issue/inject `ENIGMA_EXECUTION_HANDLE` for managed agent sessions. `CloneHomeProvisioner.cs` deliberately preserves TKO_AGENT for clones.
- `src/Enigma.Core/Identity/Tokens/TokenIssuer.cs`: RS256 handle with sub (Enigma principal ID), act, del, exe, wsid, sid, scp, optional pex/tid. Defaults issuer and audience to 'enigma', 4h expiration. No per-target audience parameter today.
- `TokenValidator.cs` checks signature, issuer/audience, lifetime, delegation status and bindings; `DelegationService.cs` checks ancestor expiry/revocation. Existing `ExecutionContextBuilder.cs` defaults to task:read/task:write plus git/credential rights and workspace-path resources.
- `src/Enigma.Api/Endpoints/IdentityEndpoints.cs`: GET /api/identity/.well-known/jwks, POST /api/identity/tokens/introspect (delegation claims or Keycloak introspection), child delegation/revoke endpoints and Keycloak backchannel logout. Verify the actual route authorization and response in the deployment. Introspection does not by itself establish that a token is intended for TKO.
- Existing `KeycloakTokenExchangeService.cs` is not proof that Keycloak will accept an Enigma handle: PR #123 explicitly removed that incorrect exchange from the credential broker. Do not reintroduce it.
- Existing Enigma CLI password grant should not be copied for TKO; use authorization code + PKCE or device grant for humans. Keep common realm, not shared client credentials.

## 3. Target architecture and trust model

```mermaid
flowchart LR
    H[Human / TKO CLI / MCP host] -->|OIDC login| K[Keycloak enigma-lab]
    S[Independent automation] -->|Client credentials| K
    K -->|TKO-audience access token| H
    K -->|TKO-audience access token| S
    H -->|Bearer| T[TKO REST / MCP]
    S -->|Bearer| T
    E[Enigma execution broker] -->|Delegated TKO-bound credential| A[Managed agent]
    A -->|Managed credential| T
    T -->|Delegation validation / revocation| E
    T -->|JWKS / discovery| K
    T --> P[Shared application authorization]
    P --> D[(SQLite tasks + identity audit)]
    P --> B[Authorized event publisher]
```

Three identity classes:

| Caller | Credential | Principal / actor | Authorization |
|---|---|---|---|
| Human | Keycloak access token for TKO | iss + sub; human actor | TKO client roles + local workspace policy |
| Standalone noninteractive service (e.g. Shogun) | Keycloak client credentials token for TKO | iss + sub + verified service client | service-specific TKO roles and workspace binding |
| Enigma-managed agent | TKO-bound short-lived delegated token or proof (see below) | Enigma issuer instance + principal GUID + actor + delegation/execution IDs; link to Keycloak iss/sub where available | intersection of Enigma delegation scopes, TKO policy and authorized pod/queue mapping |

Do not use email, preferred_username, TKO_AGENT, or task assignment to authenticate a caller. Keep these as human-readable routing/display metadata.

### Recommended agent integration — explicit decision gate

Prefer a **TKO-targeted credential issued by Enigma's broker** based on its existing execution handle, while retaining Keycloak as the identity authority for people and independent services. This is a managed, first-party delegation extension, not generic MCP OAuth discovery. Do not simply accept the existing aud=enigma token at TKO. Phase zero must choose one of the following and document the client compatibility boundary:

A. Recommended for existing Enigma agents: add a broker operation taking the current Enigma execution handle and returning a short-lived, TKO-audience credential, signed using a pinned Enigma key/issuer. Require exact TKO resource/instance audience, restricted task scope and authorized workspace, bound actor/root/delegation/execution identity, expiration not beyond parent delegation, and active ancestor chain. Enigma must support introspecting this audience via a narrowly authorized server-to-server contract (current TokenValidator validates one configured audience). TKO verifies signature and claims, then live status via broker per mutation or bounded revocation cache for reads. Use the managed-client auth mode explicitly; generic MCP clients discover Keycloak. A dedicated internal managed route is an option if required by MCP interoperability. Never globally change Enigma's token audience or forward the original Enigma bearer to unrelated services.

B. If all HTTP MCP traffic must use tokens issued by Keycloak: use a TKO-audience Keycloak service token with a mandatory Enigma-signed TKO-scoped delegation proof for managed callers. Broker obtains the service token, and TKO verifies both credentials and their client/actor/workspace binding, with introspection. No standalone service-account role may bypass that proof. Alternatively implement standards-based Keycloak token exchange only after confirming support for the genuine subject credential and delegation claims. Do not assume Keycloak can exchange arbitrary Enigma JWTs.

Both approaches preserve the user's root identity and the executing agent identity, avoid per-agent passwords, and keep the broad Enigma handle inside the Enigma trust boundary. Enigma instances need unique pinned issuer/key identities; generic issuer 'enigma' alone is unsafe across multiple pods sharing an audience.

## 4. Realm configuration (proposed names, confirm against live realm)

| Client | Purpose | Configuration |
|---|---|---|
| tko-api | TKO resource/audience | No human login grants required; define client roles; issue audience mapper into permitted clients' access tokens. Configure introspection credentials only if required. |
| tko-cli | Human CLI | Public client; standard flow; PKCE S256; exact loopback redirect policy; optional device authorization for headless login; direct access grants off; no client secret. |
| tko-shogun (example) | REST automation | Confidential client, service accounts enabled, standard/direct grants disabled, minimum role and mapped TKO audience. One per independent trust boundary. |
| tko-enigma-<pod> (if needed) | Broker/pod service | Confidential service account, no human flows, minimum broker/introspection or proof-required TKO access; separate credentials per pod. |
| tko-event-publisher (if needed) | SignalR sender | Confidential client, target hub audience and publisher-only authority. Do not reuse TKO inbound token at hub. |

Existing Enigma client(s) remain unchanged. Shared realm login means the same users, groups, MFA, federation and browser SSO; does not mean Enigma-audience tokens are TKO tokens. Configure permitted clients with an explicit audience mapper for tko-api (or agreed canonical resource URI); use exact resource mapping for MCP RFC 8707 requests. Check actual emitted aud, azp, iss and resource_access.tko-api.roles. Allowlist authorized-party client IDs independently of audience. No account audience fallback, no wildcard redirects, no broad realm admin role import. Use Keycloak groups to manage assignments of TKO client roles, not application-password storage.

Proposed roles (no realm-wide privilege inference):
- tko-reader: read tasks/comments/links/history/resources within allowed workspace.
- tko-worker: reader + create/comment/update/claim/transfer own agent's work under policy.
- tko-manager: cross-agent assignment, queue management and archive within workspace.
- tko-admin: destructive operations and local identity/alias mappings. Explicit assignment.
- service roles should be limited to their purpose; no automatic administrator entitlement.

Map existing Enigma task:read and task:write to worker-level permissions, not manager/admin. Where destructive or cross-agent operations are required, add explicit delegated permissions rather than widening task:write. Preserve normal task assignment on creation by worker if current workflow needs it, with permitted target validation. Decide exact ownership and transfer rules with existing process manual.

## 5. TKO implementation tasks

### Phase 0 — contract and staging (0.5–1 engineering day)
1. Confirm issuer URL and realm discovery/JWKS reachability from Linux/Windows containers; exact TKO public HTTPS URL, reverse proxy and hub origin. Obtain sanitized realm/config snapshot.
2. Inventory all TKO consumers: CLI, direct Goose MCP URL, REST/Shogun tests, event/Afterburner consumers, cron, stdio, legacy SSE, pods. Identify queue/workspace boundaries and same-name agents.
3. Choose agent credential A or B; agree token claims, introspection auth and revocation latency, client IDs, exact permissions and minimum MCP protocol version. Test actual Keycloak support for MCP resource discovery, resource parameter, PKCE and pre-registered clients before declaring standards compatibility. No dynamic registration assumption.
4. Backup SQLite, establish baseline integration/E2E tests for current agent trio and queue workflows; create isolated staging realm clients and TKO instance. No modification of Enigma client in production.

### Phase 1 — secure shared HTTP boundary (1.5–2 days)
- Add `src/auth/config.ts`, `types.ts`, `keycloak-validator.ts`, `middleware.ts` (proposed paths). Use maintained JOSE library, constrained algorithms, issuer, exact audience, expiration/nbf, required subject, token type (access vs ID), allowed authorized party and bounded discovery/JWKS cache with key rotation. Pin discovery origin, prevent untrusted URL/issuer fetches, use HTTPS. Deny on untrusted key/expired token; no silent auth-off fallback. Separate token validation from policy.
- Add config to `src/index.ts` and inject into `src/server/http.ts`, both transport startup paths. Protect every verb on /api/v1 and /mcp, including resource discovery/read, SSE GET+POST, and future routes. Public only minimal /health and necessary OAuth metadata; decide whether /openapi.json is public (spec only). Add body size limits, origin/host validation, explicit CORS origins, Authorization/MCP-Protocol-Version/session headers and exposed challenge headers as needed. CORS preflight can be public without exposing data. No raw token logging.
- REST 401 + WWW-Authenticate Bearer for missing/invalid credentials; 403 for valid identity lacking permissions. MCP HTTP transport-level 401/403 with standards-compatible challenge (resource metadata URL and applicable scope); tool-level denied operations use consistent errors after transport succeeds.
- Implement MCP OAuth Protected Resource Metadata (RFC 9728) for canonical MCP URL, authorization_servers with exact Keycloak issuer, supported scopes. Honor applicable MCP SDK/spec revision and discovery paths. Use authorization-server metadata and pre-registered OAuth clients initially; validate resource parameter/audience end to end. Upgrade SDK separately if required; existing dependency ^1.25.2.
- Streamable HTTP: current code constructs a server/transport per request; make it explicitly stateless if compatible, with no stale session map and guaranteed close; if stateful is actually required, cryptographically secure session IDs bound to caller/issuer/workspace, expiry/cleanup, per-message auth and no token reuse across sessions. Legacy SSE: bind GET and POST to same identity, authenticate all requests, disconnect at expiry/revocation as practical. Authorized streaming and reconnection must not extend token lifetime.
- Configure OpenAPI bearer security scheme/operation responses in `src/server/openapi.ts`. Add /api/v1/me (proposed) to expose only caller's safe effective identity, permissions and routing alias.
- For explicit local stdio mode use OS/process trust and DB permissions, never pretend HTTP OIDC applies to stdio. In protected shared deployments disallow unauthenticated stdio/both mode or require trusted credential-backed context; avoid direct filesystem access to shared DB by unauthorized agents.

### Phase 2 — authoritative actor and policy (2–3 days)
- Add transport-neutral `AuthContext` and `authorize(action, resource, context)`. Pass explicitly through REST router, MCP server factory, tool/resource handlers and service methods. No mutable global current user. Deny unclassified operations by default; test coverage for route/tool/resource catalog. Access checks before lookup results leak and before mutation; avoid check/write race in SQLite transaction.
- Update `src/services/task-service.ts`, comment/link/queue services, and `src/services/task-history.ts` to use server-resolved actor, not request body. Cover create/update/subtasks, claim/signup, transfer, queue add/remove/clear, archive/delete, comment move/edit/delete, links, reads and events. Preserve assignment target as a separate field, enforce target aliases and policy. Validate legacy supplied actor fields against authorized alias or reject mismatch; make optional in OIDC mode, with deprecation. Auto-promotions use system actor plus causative identity where possible.
- Identity mapping: local stable principal reference (issuer + subject), agent alias mapping keyed by trusted Enigma instance/pod/actor, service mapping and allowed workspace/queue association. Preserve current aliases and task IDs. Never automatically link old rows by display name; administrator reviews authoritative mapping. Unmapped agents denied until registered. Clones can retain parent routing alias only through explicit trusted mapping while preserving distinct execution identity.
- Existing schema is one shared task store with queue_name but no tenant column. MVP recommend one TKO instance/DB per trusted workspace or team, collaborative read access within that boundary. If physical DB shared across distinct security domains, require explicit workspace IDs/FKs/filters on every task, comment, link, history and resource query, migration and cross-workspace ID tests before multi-tenant rollout. Queue names by themselves are not tenant security.
- Add idempotent SQLite migration via `src/db/init.ts` / schema conventions. Keep created_by, assigned_to, previous_assigned_to, changed_by intact for workflows/UI. Add verified principal and actor references to new audit history or a separate append-only audit table (no cascading delete), including root identity, actor, delegation ID, execution ID, action, resource, outcome, correlation ID, timestamp and auth method. Historical rows marked legacy/unverified; no fabricated provenance. Successful mutation and audit entry atomic. Denied access security logs separate. Do not log bearer/refresh credentials or sensitive request bodies.
- Add strict server-side audit records for destructive operations and for system updates, even where existing history is absent. Document retention/access.

### Phase 3 — CLI and MCP clients (1.5–2.5 days)
- Add `tko auth login/status/logout` and profile-aware issuer/client config to `tko-cli/src/cli.ts`, config schema/loader, new auth modules. Browser authorization code+PKCE S256 and state/nonce as appropriate; headless device authorization flow if configured, handle expiry/slow_down/cancel. No password grant. Login never prompts for credentials inside TKO. SSO via Keycloak browser session.
- Use native secret storage (macOS Keychain, Windows Credential Manager, Linux Secret Service or explicitly approved protected backend). No tokens in profile JSON; headless hosts use externally injected short-lived tokens or managed broker. If secure storage unavailable, fail clearly or explicitly select memory-only login; don't fall back to plaintext. Validate packaging for existing Node SEA binaries (Windows/macOS/Linux).
- Pass tokens at central `tko-cli/src/client/connection.ts` and `mcp-client.ts` (SDK auth provider/HTTP fetch wrapper), covering initialize, notification, POST/GET/DELETE/reconnect. Refresh before expiry, single-flight refresh per credential store, account for rotation; no blind retry of non-idempotent task mutation. Clear local credentials on logout; revoke refresh/session according to documented semantics. Distinguish local logout vs realm-wide SSO logout.
- Per-profile resource/issuer/client/origin binding: never send saved tokens to arbitrary --url, redirect targets or another pod. CLI may accept explicitly provided TKO_ACCESS_TOKEN for automation via secure delivery; avoid literal token CLI arguments and command history. Restricted precedence: managed TKO context in managed process, otherwise explicitly supplied TKO-bound automation token, then profile credential; do not silently fall through on rejected credential. TKO_AGENT remains routing hint, not authority. Existing CLI JSON/table success output unchanged; auth failure exit nonzero with concise remediation, no secrets.
- Standard remote MCP host: validate discovery and consent using pre-registered client; check exact Goose version(s), SDK compatibility and ability to attach/refresh credentials. If Goose cannot support OAuth/proof, use controlled local wrapper or Enigma-provisioned authenticated transport, not an anonymous endpoint. Deprecate old unauthenticated MCP configs only after migration.

### Phase 4 — Enigma bridge and events (2–3 days)
- Enigma small PR: extend TokenIssuer/TokenValidator or add broker service and protected exchange/introspection contract for TKO resource audience, unique issuer, explicit delegated scopes (consider existing task:read/write), workspace mapping, same-root subject, bounded TTL and live revocation. Do not widen existing Enigma API accepts or replace legacy handle global audience. Assert introspection token type=delegation, exact intended audience, binding to pod/actor/delegation/expiry. Narrow service permissions; avoid accepting arbitrary token introspection callers. Default existing behavior unaffected.
- Update `AgentSessionManager.cs`, `AgentEnvMerger.cs` or agent credential helper to deliver target-bound credential without embedding Keycloak secrets in agent config or prompts. For long-lived Goose sessions, obtain fresh TKO token via broker on demand with still-active delegation, not by extending revoked handle. Ensure failed spawn/terminate/log out revokes dependent authority; monitor refresh failures and return explicit denial instead of anonymous fallback. Check clones and per-pod alias mapping.
- TKO `src/auth/enigma-validator.ts` or proof validator: pinned source instance, TKO target audience, verified claims, live status, scope/resource intersection. Cache active introspection only up to expiry and configured revocation SLA; default no positive cache for mutation during pilot, suggested max 30s read cache. Fail closed on broker outage; return retryable dependency failure without executing business operations. Validate Keycloak tokens directly with JWKS; choose short lifetime and optional introspection/backchannel strategy if immediate offboarding required. Document distinction between human JWT expiry and delegation revocation.
- Update `src/events/signalr-broadcaster.ts` to use accessTokenFactory from service credential provider if hub supports OAuth. Verify group authorization and send/reconnect with renewed token; scope audience to actual hub. Keep existing retry/rate limits, no raw bearer forwarding. Disable publisher in protected mode until secured if hub cannot authenticate; coordinate event-driven stimuli use before pilot. Do not break event routing name or event schema; add verified attribution fields versioned if needed.
- Update Shogun REST tests, direct MCP configs, docs/skills and deployment templates with secure client profiles and service credentials. No client secret committed, logged or put into agent prompts.

### Phase 5 — pilot, migration, release (1–2 days)
- Introduce explicit auth mode (e.g. TKO_AUTH_MODE=required | legacy-local). New network-facing deployments secure by default; legacy only explicit isolated loopback/private no untrusted callers, prominent warning and removal date. Never optional auth on protected network endpoints. Support TINYTASK env aliases where applicable, but prioritize TKO keys without unsafe fallback.
- Example configuration (proposal only):
```dotenv
TKO_MODE=http
TKO_AUTH_MODE=required
TKO_OIDC_ISSUER=https://<existing-keycloak>/realms/enigma-lab
TKO_OIDC_AUDIENCE=tko-api
TKO_OIDC_ALLOWED_CLIENTS=tko-cli,tko-shogun
TKO_PUBLIC_MCP_URL=https://<tko-host>/mcp
TKO_ENIGMA_DELEGATION_MODE=broker
TKO_ENIGMA_ISSUER=<approved-instance-issuer>
TKO_ENIGMA_BROKER_URL=https://<enigma-instance>
```
  Use secret mounts/vault for service credentials. Keep TLS termination and internal origin configuration consistent; ensure reverse proxy forwards Authorization and correct canonical host, not caller-supplied identity headers.
- Backup DB and validate migration on a copy. Stage TKO separately, map pilot agent identities and test CLI + Goose + Shogun + SignalR end-to-end. Upgrade consumers before enforcing production access. Drain existing anonymous sessions, rotate/restart, then cut traffic over. Monitor 401/403, invalid audience, refresh failure, broker latency, rejected mappings, audit records, task signup/scheduling and event delivery.
- Rollback: restore known-good version and DB backup where schema compatibility requires; maintain authenticated gateway/network isolation during rollback. Never restore publicly reachable anonymous API as an incident workaround. Plan for preservation or replay of writes made after backup; prefer backward-compatible additive migrations and rollback without data loss.

## 6. Acceptance matrix (must pass before launch)

| Test | Expected |
|---|---|
| Missing token, malformed token, wrong signature, alg:none, wrong issuer/realm, aud=account or enigma-api only, expired/not-yet-valid, ID token | All protected REST and MCP methods denied, no data or mutation. |
| Same realm but unrelated client or role (realm-management/admin) | Denied; only explicitly authorized TKO roles/clients matter. |
| Correct authorized Keycloak human, valid TKO audience | User can read/write exactly as assigned role permits; /me shows stable identity. |
| Valid service token | Only service-authorized operations and workspace; cannot self-assert human/agent identity. |
| Managed agent handle aud=enigma without target-bound credential | Denied; no generic bearer fallback. |
| TKO-targeted delegated credential; expired/revoked/parent revoked/foreign pod or workspace | Valid scoped workflow works; invalid is denied within specified revocation SLA. |
| Spoofed created_by, updated_by, agent_name, current_agent, X-user or arbitrary alias | No impersonation; reject mismatch; audit contains verified actor, not forged author. |
| Clone uses parent routing alias | Allowed only if explicitly mapped; distinct execution identity in audit. |
| Direct URL resource reads, history, comments/links and queue clear | Same policy as tools; no auth or IDOR bypass. |
| Another principal uses SSE/MCP session ID, token expires while open | Denied or connection closed; no cross-caller reuse. |
| JWKS rotates, unknown kid, Keycloak unreachable, broker unavailable | Correct bounded key cache and fail-closed behavior; no unknown-key acceptance. |
| CLI no browser, refresh rotation, two profiles, changed --url, logout, concurrent launches | Usable device flow if enabled; correct refresh; no cross-origin token disclosure; no plaintext fallback. |
| MCP OAuth discovery/PKCE/resource and actual current Goose/client SDK | Standards path interoperable for tested clients; REST integration uses bearer correctly. |
| Existing task signup/transfer/auto-promote/subtasks/comments/queue/history/JSON workflows | No behavioral regressions except intentional authorization denials. |
| Migration/rollback on production-like DB copy | Row counts/IDs/history preserved; old attribution marked unverified; access boundary intact. |
| Hub auth token refresh, group denial and reconnect | Delivery only to authorized group; no inbound token passthrough. |
| Security logging inspection and load test | No credentials; acceptable latency and resource cleanup; audit correlates root/actor/execution. |

Add unit tests for validation, authorization and alias/migration rules; integration tests for both transports plus REST and MCP resources; Keycloak staging interoperability tests with real issuer; Enigma handled-agent E2E; current CLI SEA build matrix and Shogun regression. Existing tests include `tests/integration/streamable-http.test.ts`, transport-configuration, MCP protocol, history-rest, event-broadcasting, workflow, subtask/queue suites and CLI client/config tests. No real Keycloak or TKO test suite was run in this review.

## 7. Delivery decomposition

| PR | Scope | Gate |
|---|---|---|
| TKO 1 | Auth configuration, validator, transport middleware, metadata + tests | Closed by default in staging, no unprotected alternate transport |
| TKO 2 | AuthContext, policy, alias mappings, additive audit migration | No caller identity spoofing or read/mutation bypass |
| TKO 3 | CLI OAuth/secure token storage, client auth | Cross-platform binaries and no cross-origin leak |
| Enigma 1 | Targeted delegation/broker contract and lifecycle tests | Existing Enigma auth unchanged; active/revoked delegated behavior tested |
| TKO 4 | Managed-agent validator, SignalR auth, consumer updates | Agent trio + Shogun + events work end-to-end |
| TKO 5 | Deployment/docs, pilot, rollback and removal of legacy mode | Approved production checklist |

Estimate: **8.5–13.5 engineering days** across these phases, excluding enterprise tenant isolation, undocumented clients, or Keycloak interoperability blockers. This is planning judgment, not measured effort. Phase 2 can overlap CLI work after the auth contract is fixed. Do not enforce production until all required consumer paths are ready.

## 8. Decisions for EO

1. Confirm same realm, separate TKO application audience (recommended).
2. Approve broker-targeted managed-agent credential A, or require Keycloak bearer on literally every remote MCP request (B). Recommend A for first-party agents, standard Keycloak discovery for generic clients; do not label the internal managed extension standard OAuth.
3. Confirm one TKO DB per pod/team as MVP or mandate row-level multitenancy. Recommend per-instance isolation first if consistent with actual topology.
4. Decide worker/manager permissions and which users/agents maintain alias mapping. Existing workflow names should remain stable.
5. Confirm exact Keycloak issuer, TKO deployment URLs, whether legacy SSE/stdio and SignalR are required. Human CLI browser PKCE/device rather than password grant.
6. Agree revocation service-level target, pilot pod, rollout window and rollback strategy.

## References

Repository links above pin the reviewed commits. Relevant standards and platform documentation:
- [OAuth security best current practice, RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html) — audience restriction and elimination of password grant.
- [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) — protected resource metadata and discovery; confirm supported protocol revision before implementing.
- [MCP 2025-06-18 authorization](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization) — target-resource audience and no token passthrough.
- [Keycloak OIDC layers](https://www.keycloak.org/securing-apps/oidc-layers) — supported client credentials and device grant concepts, actual realm configuration must be verified.
- [RFC 9728 Protected Resource Metadata](https://www.rfc-editor.org/rfc/rfc9728.html), [RFC 8707 Resource Indicators](https://www.rfc-editor.org/rfc/rfc8707.html), [RFC 7662 Token Introspection](https://www.rfc-editor.org/rfc/rfc7662.html).

