# Google Cloud: inspect a project, then explicitly enable an API

mcpfs has three curated Google Cloud REST presets. They reuse the existing Google OAuth Apps flow, appear automatically in the connector catalog and OAuth app connection list, and expose only named tools. **No deployment or live Google resource mutation is part of this implementation.** It is not a general-purpose cloud shell or a replacement for Google Auth Platform's console.

## What ships

Scope suffixes below expand to `https://www.googleapis.com/auth/`. Each preset requests exactly one scope, even when the same Google OAuth app backs several connections.

| Preset | Access / scope | Fixed origin | Named tools |
| --- | --- | --- | --- |
| `google-cloud-projects` | read / `cloud-platform.read-only` | `https://cloudresourcemanager.googleapis.com` | `get_project`, `get_project_iam_policy` |
| `google-cloud-services` | read / `cloud-platform.read-only` | `https://serviceusage.googleapis.com` | `list_services`, `get_service` |
| `google-cloud-services-write` | **opt-in write** / `service.management` | `https://serviceusage.googleapis.com` | `enable_service`, `get_operation` |

The two readers are eligible for **Connect All** alongside the existing Google readers. This adds Cloud read consent to a new Connect All flow; it does not silently broaden a stored grant or reauthorize an existing connection. Select individual targets if Cloud access is not wanted. The enable preset is excluded from Connect All and requires explicit selection and separate consent. Enabling a service does not grant its data scopes to any connector.

### Inputs and API contracts

All schemas reject additional properties. `projectNumber` is a string of 1–32 decimal digits beginning with 1–9, **not** a project ID, display name, URL or wildcard. Find it in the owner's Cloud console. `serviceName` is a single lower-case Google API name such as `docs.googleapis.com` (one label before `.googleapis.com`), not a URL or private/custom service name.

| Tool | Inputs | Official request relative to its fixed origin |
| --- | --- | --- |
| `get_project` | `projectNumber` | `GET /v3/projects/{projectNumber}` |
| `get_project_iam_policy` | `projectNumber` | `POST /v3/projects/{projectNumber}:getIamPolicy`, body `{"options":{"requestedPolicyVersion":3}}` |
| `list_services` | `projectNumber`; optional `state`: `ENABLED` (default), `DISABLED`, `ALL`; `pageSize`: 1–200 (default 50); `pageToken` | `GET /v1/projects/{projectNumber}/services`; fixed state filter, omitted for `ALL` |
| `get_service` | `projectNumber`, `serviceName` | `GET /v1/projects/{projectNumber}/services/{serviceName}` |
| `enable_service` | `projectNumber`, `serviceName`, **`confirm: true`** | `POST /v1/projects/{projectNumber}/services/{serviceName}:enable`, body `{}` |
| `get_operation` | `operationId`: only the segment after `operations/` returned by `enable_service` | `GET /v1/operations/{operationId}` |

A project overview is `get_project` plus `list_services`, not an invented aggregate endpoint. IAM policy is a read despite using POST. Requesting policy version 3 preserves conditional bindings; the result is the project's **direct** policy, not inherited/effective access, service-account inventory, or an IAM security audit. Provider JSON, conditions, pagination tokens and operation errors are returned intact. Following pages and polling are explicit, not automatic resource sweeps. `get_operation` lives on the opt-in preset because its published OAuth scopes do not include `cloud-platform.read-only`.

API enablement can affect billing, service agents and security posture. Preview the exact project/API and obtain owner approval first. `confirm: true` is a caller assertion, **not** a trusted human-approval channel. The existing write-preset selection/consent boundary remains necessary. Do not automatically retry `enable_service` after an ambiguous result. Inspect status and the returned operation instead. `done: true` with `error` is failure, not success. This slice does **not** disable services, set IAM policies, create keys/service accounts, access secret values, or deploy workloads.

[Resource Manager v3 Discovery](https://cloudresourcemanager.googleapis.com/$discovery/rest?version=v3) and [Service Usage v1 Discovery](https://serviceusage.googleapis.com/$discovery/rest?version=v1) define these exact paths, methods and scopes. The offline [method fixture](../packages/mcpfs-server/test/fixtures/google-cloud-discovery-methods.json) captures the implemented subset; tests check every tool against it without network or credentials.

## Connect an authorized owner's project

1. Use the existing [Google OAuth app setup](google-first-party.md#setup-for-an-authorized-owner). Configure a Web application client and register exactly `redirectUris.connector` from `GET /api/oauth-apps/providers` (the `/api/auth/connector/callback` path). Do not use the hosted MCP callback. Store client credentials only through mcpfs's encrypted OAuth Apps flow, never in source, examples or prompts.
2. Choose the read preset(s) and review the actual consent screen. The user must separately have `resourcemanager.projects.get`, `resourcemanager.projects.getIamPolicy`, `serviceusage.services.list` or `serviceusage.services.get` as appropriate. Use a minimal custom role or suitable existing role, not an automatic Owner grant. OAuth consent does not grant IAM permissions. The backing Resource Manager/Service Usage APIs must already be available; setup cannot bootstrap itself through a disabled API.
3. For a separately approved API enable, explicitly select `google-cloud-services-write`. `service.management` is narrower than the also-supported `cloud-platform`, but still authorizes more than this named tool. The principal also needs `serviceusage.services.enable` (for example through a suitably scoped role). No IAM role changes occur automatically.
4. Test one known project using a disposable/test environment after owner approval. A 403 may mean missing IAM permission, scope, API enablement, organization policy or quota; don't respond by silently escalating scope. Successful OAuth readiness proves the exact grant exists, **not** that every project/API is accessible.

Fixed presets ignore endpoint/scope/custom-tool overrides, never expose a raw `request` tool, and require a resolved grant containing the exact preset scope. Static bearer headers, requested scopes and even a broader but different scope do not qualify as readiness. Upstream failures are sanitized by the existing fixed-preset transport; successful IAM/configuration results may still be sensitive, and must not be copied into logs or public artifacts.

## Can this configure the Google OAuth app itself?

**Partially:** it can inspect the containing project and its direct IAM policy, inspect enabled APIs, and (with separate owner approval) enable an API. **Not** the consent screen, standard OAuth client or redirect URIs.

- Google's [standard client setup](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid) and [web-server OAuth guide](https://developers.google.com/identity/protocols/oauth2/web-server) direct owners to Google Auth Platform / APIs & Services in the console. No supported public general-purpose API for standard app branding, audience/test users, verification, clients or redirects was verified. These remain console owner actions; don't call undocumented console endpoints or pretend project metadata contains the configuration.
- The former [IAP OAuth Admin API](https://docs.cloud.google.com/iap/docs/programmatic-oauth-clients) **shut down March 19, 2026**. It was IAP-specific, did not operate on console-created clients, and did not support arbitrary redirect updates. Stale REST references, Terraform resources or `gcloud alpha iap oauth-clients` documentation are not evidence it can manage this app. See Google's [migration notice](https://docs.cloud.google.com/iap/docs/deprecations/migrate-oauth-client).
- IAM's [`projects.locations.oauthClients`](https://docs.cloud.google.com/iam/docs/workforce-manage-oauth-app) is **Workforce Identity Federation** integration (IAP/Looker), explicitly not standard Google OAuth client IDs. It is not a workaround.
- mcpfs's OAuth Apps list/detail provides read-only visibility into **locally saved** client metadata, registered connection targets and callback requirements. It is not an authoritative remote inventory of Google clients or registered redirects. No new remote OAuth configuration/read tool is fabricated here.

## Verified expansion options (not implemented)

| Public API | Possible slice / OAuth scope(s) | Boundary before shipping |
| --- | --- | --- |
| [Service Usage v1](https://serviceusage.googleapis.com/$discovery/rest?version=v1) | list/get: `cloud-platform.read-only`; enable/**disable**: `service.management` or `cloud-platform` | Disable may break dependent services. No disable tool in this slice. |
| [Resource Manager v3](https://cloudresourcemanager.googleapis.com/$discovery/rest?version=v3) | project get / getIamPolicy: `cloud-platform.read-only`; setIamPolicy: `cloud-platform` | Preserve version/etag/conditions; require a separate IAM-write capability and approval. |
| [IAM v1](https://iam.googleapis.com/$discovery/rest?version=v1) | service accounts list/get/create and project custom-role list: published methods require `cloud-platform` | Even the metadata reads require a write-authorizing OAuth scope. Deliberately deferred rather than adding that scope to read Connect All. A future opt-in, read-tool-only capability needs explicit default-selection policy and narrow IAM permissions. No key issuance or impersonation by default. |
| [Cloud Run v2](https://run.googleapis.com/$discovery/rest?version=v2) | service get/list: `run.readonly`; create/patch/delete: `run` (or broader `cloud-platform`) | Separate region/project-bound metadata and deployment capabilities; service metadata can contain literal environment values. Never expose them through readiness/logs. |
| [Cloud Functions v2](https://cloudfunctions.googleapis.com/$discovery/rest?version=v2) | function get/list/create/patch/delete: `cloud-platform` | Broad scope even for reads; metadata can contain sensitive environment configuration. Not a read-only default. |
| [Secret Manager v1](https://secretmanager.googleapis.com/$discovery/rest?version=v1) | secret metadata and version access use `cloud-platform`, with distinct IAM permissions | `secrets.get/list` is metadata; `versions.access` returns payload bytes. No secret-value tool or readiness probe here. |

OAuth scope is only one boundary: use IAM/resource constraints as well. Cloud read-only is still cross-service authority if used outside these pinned tools. Read-only does not mean public or harmless.

## Official Google Cloud MCP: upstream option, not verified mcpfs interoperability

Google maintains a [server index](https://github.com/Google/mcp), [supported hosted products](https://docs.cloud.google.com/mcp/supported-products), and [local gcloud MCP](https://github.com/googleapis/gcloud-mcp). These are different transports and capability sets:

| Official option | Endpoint / transport | Coverage, scope and status observed |
| --- | --- | --- |
| [Resource Manager MCP](https://docs.cloud.google.com/resource-manager/docs/use-resourcemanager-mcp) | `https://cloudresourcemanager.googleapis.com/mcp`; Streamable HTTP; `/mcp/projects`, `/mcp/folders`, `/mcp/organizations` toolsets | Guide lists `cloud-platform`. Default toolset searches projects; additional toolsets get/set IAM policies. Guide marks hierarchy IAM functionality Preview. Do not assume the default endpoint lists every administrative tool. |
| [IAM MCP](https://docs.cloud.google.com/iam/docs/use-iam-mcp) | `https://iam.googleapis.com/mcp`; Streamable HTTP | Custom roles and deny policies, **not** generic service-account or OAuth-client management. Guide lists `cloud-platform` / `iam` scopes; check method/tool requirements. Not labeled Preview in the fetched guide. |
| [Cloud Run MCP](https://docs.cloud.google.com/run/docs/use-cloud-run-mcp) | `https://run.googleapis.com/mcp`; Streamable HTTP | Cloud Run administration/deployment; `run.readonly`, `run`, `cloud-platform` according to operation. Global endpoint GA per Google index; regional endpoints Preview. [MCP Registry entry](https://registry.modelcontextprotocol.io/?q=com.googleapis.run%2Fmcp) `com.googleapis.run/mcp` also declares the exact global Streamable HTTP URL. |
| [Cloud CLI MCP](https://docs.cloud.google.com/sdk/use-gcloud-mcp) | `https://cloudcli.googleapis.com/mcp`; Streamable HTTP | **Preview**, Cloud CLI Execution API. `cloud-platform`; `run_gcloud_command` and `run_bq_command` can mutate/delete resources. Not a safe default read connector. |
| Local `@google-cloud/gcloud-mcp` | stdio, launched as `npx -y @google-cloud/gcloud-mcp` in a local MCP client | Node 20+ and installed/authenticated gcloud CLI. `run_gcloud_command`, local gcloud credentials/permissions, not hosted Google OAuth/DCR. The repo also hosts observability/storage/backupdr servers. No blanket GA/alpha guarantee for every command; gcloud alpha/beta commands remain pre-GA. Do not silently run this as a hosted Worker bridge. |

The authoritative hosted list also includes BigQuery, Storage and others. No Service Usage or general Google Auth Platform management MCP endpoint was listed in the reviewed supported-products page. Never manufacture one from a REST hostname.

### Hosted setup requirements and remaining client gate

Google's [authentication guide](https://docs.cloud.google.com/mcp/set-up-authentication-mcp-servers) supports ADC, pre-registered OAuth client ID/secret and OAuth bearer headers. **No Dynamic Client Registration or OAuth Client ID Metadata Documents.** The project needs the product API enabled, `mcp.tools.call` (usually `roles/mcp.toolUser`) plus resource permissions. Review the server's exact scopes and toolset before consent. Use the actual remote MCP callback from mcpfs's provider response if evaluating this path, not the REST connector callback.

A suitably compatible custom client can use the exact endpoint, encrypted `Authorization` header and `x-goog-user-project` quota-project header. Bearer tokens expire and require explicit refresh ownership; do not put them in commands, docs, logs or catalog fixtures. Standard API keys only work for products that do not require a principal; **they are not a substitute for IAM/Run/Cloud CLI authorization**. mcpfs's hosted HTTP transport is a candidate, not an acceptance result.

Current Google guides describe **MCP 2026-07-28 stateless requests**, required routing/protocol headers, `x-mcp-header` projection and multi-round-trip requests. mcpfs currently initiates the **2025-03-26** handshake in `src/mcp-client.ts`. Backward compatibility was not tested or assumed. Before adding a ready hosted catalog entry: fixture-test current wire semantics, registered-client/no-DCR behavior, durable refresh/reconnect and denial, toolset/write restrictions, header projection, pagination/errors, then obtain owner approval for one controlled read. No authenticated upstream probe or automatic connection is included here. REST presets are the useful, pinned implementation now, not a fallback that hides a failed MCP connection.

## Verification and launch gates

Offline tests cover exact method fixtures, schemas, policy version/conditions, pagination, operation errors, named-tool isolation, denied/missing/different scopes, canonical consent/endpoints, readiness and no-fetch write-confirmation failures. Existing account Connect All tests exercise the new read targets and prove all write presets remain opt-in. Run `pnpm typecheck`, package tests, `pnpm semguard:check` and `pnpm acceptance:offline` after explicitly provisioning dependencies/types. Offline passing does not prove IAM access, API availability or Google approval.

For public launch, review the **current Console classification of both new scopes**, eligible app purpose/audience, verified domains, branding/privacy and Google's [OAuth verification requirements](https://developers.google.com/identity/protocols/oauth2/scopes). The public scope list does not by itself establish a sensitive/restricted classification; don't claim a verification exemption. Sensitive-scope verification and restricted-scope verification/security assessments apply when Google's classifications and the actual server-side data flows require them. Existing Gmail/Drive restricted-scope gates remain separate and unchanged. Encrypted storage is not permission to transmit IAM data to every agent/model/log destination. Review recipients, retention/deletion, revocation, organization policies and [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy).

Public references reviewed **2026-12-30**. These are implementation/design facts, not permission to change `axo-leostera-dev` or any live project. General OAuth configuration, broader IAM/service-account/deployment tools, hosted protocol interoperability and public OAuth launch remain explicit follow-ups.
