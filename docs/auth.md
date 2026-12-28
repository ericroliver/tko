# TKO Authentication (OIDC)

TKO supports two authentication modes. The default keeps every existing
deployment working unchanged; the hardened mode enforces Keycloak-issued
bearer tokens end to end.

## Modes

| Mode | Behaviour |
| --- | --- |
| `legacy-local` (default) | No authentication. Every caller is trusted; actor fields (`created_by`, `agent_name`, …) are caller-supplied. A prominent warning is logged at startup. |
| `required` | Every request must present `Authorization: Bearer <JWT>` issued by the configured OIDC issuer (Keycloak) for the `tko-api` audience. Identity, roles and the task actor come from the verified token — never from the request body. |

Fail-closed rule: `TKO_AUTH_MODE=required` without a usable issuer refuses to
start. The server never silently downgrades to unauthenticated.

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `TKO_AUTH_MODE` | `legacy-local` | `required` or `legacy-local`. |
| `TKO_OIDC_ISSUER` | — | Keycloak realm issuer URL, e.g. `https://keycloak.example/realms/enigma-lab`. Required in `required` mode. HTTPS enforced unless loopback or `TKO_OIDC_ALLOW_HTTP=true`. |
| `TKO_OIDC_AUDIENCE` | `tko-api` | Exact `aud` an access token must carry. Tokens for other audiences (e.g. `enigma`) are never accepted. |
| `TKO_OIDC_ALLOWED_CLIENTS` | *(unset = any)* | Comma-separated `azp` allowlist, e.g. `tko-cli,tko-shogun`. |
| `TKO_AGENT_ALIASES` | `{}` | Verified principal → task actor alias map (see below). JSON (`{"<sub>":"alias"}`) or CSV (`sub=alias,azp:clientId=alias`). |
| `TKO_PUBLIC_MCP_URL` | *(request host)* | Canonical externally reachable base URL used in RFC 9728 metadata and 401 challenges (set this behind a proxy). |
| `TKO_OIDC_ALLOW_HTTP` | `false` | Dev only: permit a non-HTTPS issuer. Loopback issuers are always allowed. |
| `TKO_OIDC_JWKS_URI` | *(discovered)* | Optional pinned JWKS URI. Must share the issuer origin. |

`TINYTASK_*` aliases are honoured for backwards compatibility; `TKO_*` wins.

## Token validation rules

- Signature verified against the issuer's published JWKS (discovery cached,
  JWKS cached with cooldown; keys rotate automatically).
- Algorithms pinned to `RS256` — token-declared algorithms never extend this.
- `iss` must match the configured issuer exactly; `aud` must be exactly
  `tko-api`; `exp` honoured with 60s clock tolerance.
- ID tokens (`typ=ID`) are rejected — access tokens only.
- Roles come from `resource_access["tko-api"].roles` (client roles). Realm
  roles are intentionally not imported.

## Role → permission model

| Role | Actions |
| --- | --- |
| `tko-reader` | `read` |
| `tko-worker` | `read`, `write` |
| `tko-manager` | `read`, `write`, `assign`, `manage` |
| `tko-admin` | `read`, `write`, `assign`, `manage`, `delete` |

Action mapping (applies to both REST routes and MCP tools):

- reads → `read`
- create/update/comments/links/queue placement/claim (`signup_for_task`) → `write`
- moving a task to a *different* agent, or updating a task currently assigned
  to someone else → `assign`
- `clear_queue`, `archive_task` → `manage`
- `delete_task` → `delete`

Unclassified operations are denied in `required` mode.

## Actor identity and alias mapping

Task attribution (`created_by`, `updated_by`, `agent_name`) is resolved
server-side from the verified token:

1. Look up `TKO_AGENT_ALIASES[<sub>]`, then `TKO_AGENT_ALIASES["azp:<clientId>"]`.
2. If no mapping exists, the principal **cannot act** — mutations fail with
   `403 actor_unmapped`. There is no auto-linking by display name.
3. If the caller *also* supplies an actor field that differs from the resolved
   alias, the request fails with `403 actor_mismatch` (spoof prevention).

Example:

```
TKO_AGENT_ALIASES='{"a1b2c3...":"alpha-agent","azp:tko-shogun":"shogun"}'
```

Humans are identified by their Keycloak `sub`; map each agent operator to the
TKO agent name they should act as. Assignment *targets* (`assigned_to`,
`new_agent`) remain free-form routing metadata — who may set them is decided by
the action policy above.

## HTTP surface additions

- `401` responses carry an RFC 6750 `WWW-Authenticate` challenge including the
  RFC 9728 `resource_metadata` URL.
- `GET /.well-known/oauth-protected-resource` returns the protected-resource
  metadata document (`resource`, `authorization_servers`).
- `GET /api/v1/me` returns the caller's verified identity (kind, subject,
  roles, resolved alias, allowed actions) — useful for smoke-testing a rollout.
- The OpenAPI spec (`/openapi.json`) declares the `bearerAuth` scheme and
  documents 401/403 on every operation.

## CLI (tko-cli)

```
tko auth login                 # browser Authorization Code + PKCE (S256)
tko auth login --device        # device flow for headless hosts
tko auth status                # shows active profile, expiry, bound origin
tko auth logout                # removes stored credentials
```

Tokens are stored in the OS credential vault (macOS Keychain, Windows
Credential Manager, GNOME Keyring/libsecret). `--memory-only` skips disk. A
stored token is bound to its issuer + client + server origin and is never sent
to a different origin. Access tokens may also be supplied via
`TKO_ACCESS_TOKEN` (highest precedence, for CI).

## Audit trail

Every mutation, policy denial and 401 is recorded in the append-only
`auth_audit` table with timestamp, outcome, action, resource, verified
identity (`issuer`, `subject`, `client_id`, `kind`), resolved actor alias,
target, correlation id and `auth_method` (`bearer-keycloak` or
`legacy-local`). Legacy rows are marked so pre-OIDC provenance stays
distinguishable.

## Known limitations (tracked in the plan)

- Audit writes happen immediately after a mutation in the same tick —
  near-atomic, not transactional.
- stdio transport cannot present bearer tokens; in `required` mode it runs
  with full local trust (dev workflows only) and logs a loud warning.
- stdio MCP runs without an auth context even in `required` mode.
- Assignment targets are not validated against the alias map (planned for the
  Enigma integration phase).
