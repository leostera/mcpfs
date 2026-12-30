# Google services: connect one account, grant one capability at a time

**Design spike, not launch approval.** Use a built-in `oauth_api` connector to read one Google service. For example, if you have a document ID and want its text, connect Docs; you don't also need Drive, Gmail, or permission to edit documents. Here *first-party* means mcpfs calls Google's published REST API directly as the signed-in user. It does not mean Google operates or has verified mcpfs. No Cloud project, credentials, account data or live tools were used to check this design.

## Choose the transport

Use the existing [connector templates](../packages/mcpfs-server/src/connectors/templates.ts), [tool registry](../packages/mcpfs-server/src/connectors/registry.ts) and [account OAuth apps](api/oauth-apps.md). mcpfs exposes only the preset's named tools, with fixed OAuth scopes and API hosts. Neither generic `request` nor custom tools are available on these presets. Google owns the API, consent and resource permissions. For a Docs read the chain is: tool input (document ID) → validated named GET on `docs.googleapis.com` with the connection's bearer token → document JSON returned to the caller. The OAuth **client** identifies the application; it isn't a user grant and doesn't give every connector a token.

Google also publishes [hosted Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers). For example, Gmail's MCP endpoint is `https://gmailmcp.googleapis.com/mcp/v1`, **not** the Gmail REST base below. Google's guide covers Gmail, Drive, Docs, Sheets, Slides, Calendar, Chat, Tasks and People; it lists Classroom separately as Developer Preview. That path uses provider-discovered tools, an AI-agent OAuth client and, on `/mcp/v1`, form elicitation for approvals. It would need its own client/consent and interoperability review. Do not invent a remote MCP URL from a REST hostname, install a third-party bridge, or silently fall back to remote MCP. [Maps](google-maps/README.md) is a separate hosted-MCP integration with separate launch gates.

## Read presets

These are the eight read presets in the proposed increment, not the scope sets of older installations. The linked **Google discovery documents** are public, machine-readable REST references. Endpoints below are representative GET requests, not commands to execute. Every scope suffix in this document expands to the exact string `https://www.googleapis.com/auth/` followed by the suffix. Scopes are per row, not a bundle.

| Preset ID | Consent scope(s) | Representative GET (HTTPS) and official method source |
| --- | --- | --- |
| `gmail` | `gmail.readonly` | [`gmail.googleapis.com/gmail/v1/users/me/messages`](https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest) — list message IDs; get a message separately for its contents. |
| `google-calendar` | `calendar.readonly` | [`www.googleapis.com/calendar/v3/calendars/{calendarId}/events`](https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest) — list events, not create them. |
| `google-drive` | `drive.metadata.readonly` | [`www.googleapis.com/drive/v3/files`](https://www.googleapis.com/discovery/v1/apis/drive/v3/rest) — names and metadata, not downloads or export. |
| `google-docs` | `documents.readonly` | [`docs.googleapis.com/v1/documents/{documentId}`](https://www.googleapis.com/discovery/v1/apis/docs/v1/rest) — read a known document. |
| `google-sheets` | `spreadsheets.readonly` | [`sheets.googleapis.com/v4/spreadsheets/{spreadsheetId}/values/{range}`](https://www.googleapis.com/discovery/v1/apis/sheets/v4/rest) — read a range in a known spreadsheet. |
| `google-people` | `contacts.readonly` | [`people.googleapis.com/v1/people/me/connections`](https://www.googleapis.com/discovery/v1/apis/people/v1/rest) — personal contacts, not the Workspace domain directory. |
| `google-tasks` | `tasks.readonly` | [`tasks.googleapis.com/tasks/v1/users/@me/lists`](https://www.googleapis.com/discovery/v1/apis/tasks/v1/rest) — list the user's task lists. |
| `youtube` | `youtube.readonly` | [`youtube.googleapis.com/youtube/v3/playlists`](https://www.googleapis.com/discovery/v1/apis/youtube/v3/rest) — list the user's playlists (`mine=true`), not video downloads or YouTube Analytics. |

### Who may write?

The previous `gmail`, `google-calendar` and `google-drive` templates (`522f0f6`) requested broader scopes under the same IDs. For example, `gmail` requested `gmail.modify` and exposed `send_message`. In this design `gmail` reads; `gmail-send` sends. Existing stored tokens are **not** narrowed at Google by a code update. Don't delete or rewrite old grants automatically. Owners who need to withdraw earlier access should review the impact on other connections for the app before revoking at Google and reconnecting with the read preset. Deleting the mcpfs OAuth app alone is not revocation.

Each write preset requires an explicit selection and its own consent flow. **Connect All** excludes these opt-in write presets. It is not a bulk rollout or an upgrade of existing grants. The method sources in the read table also enumerate these write operations; each path below is relative to the corresponding service's HTTPS origin.

| Write preset ID | Scope | Named tool → HTTP method and path |
| --- | --- | --- |
| `gmail-send` | `gmail.send` | `send_message` → `POST /gmail/v1/users/me/messages/send` |
| `google-calendar-write` | `calendar.events` | `create_event` → `POST /calendar/v3/calendars/{calendarId}/events` |
| `google-drive-write` | `drive.file` | `create_folder` → `POST /drive/v3/files` |
| `google-docs-write` | `drive.file` | `create_document` → `POST /v1/documents` |
| `google-sheets-write` | `drive.file` | `create_spreadsheet` → `POST /v4/spreadsheets`; `append_values` → `POST /v4/spreadsheets/{spreadsheetId}/values/{range}:append`; `update_values` → `PUT /v4/spreadsheets/{spreadsheetId}/values/{range}` |
| `google-people-write` | `contacts` | `create_contact` → `POST /v1/people:createContact` |
| `google-tasks-write` | `tasks` | `create_task` → `POST /tasks/v1/lists/{tasklist}/tasks` |

- **Sheets:** Append or update values only in spreadsheets created by the app or specifically selected for it. Knowing a spreadsheet ID does not grant access. Use `valueInputOption: "RAW"` for literal values so Sheets doesn't interpret strings as formulas. Append adds rows after the table found in the range; update replaces values in the specified cells.
- **Calendar:** For an all-day event, pass dates in both `startIso` and `endIso`. The end is exclusive: July 4 alone is `2027-07-04` to `2027-07-05`. For a timed event, use two RFC 3339 timestamps with seconds and a time zone offset.
- **Gmail:** Use `gmail-send` for standalone messages. It does not expose inbox reads, drafts, or a dedicated reply tool.

There is **no YouTube write preset**. `drive.file` is per-file authority, not full Drive access. Other scopes (e.g. `contacts`) can authorize more than the one named tool; the tool boundary matters even with valid OAuth. Preview recipients, invitees and content and obtain user approval before an externally visible write. Don't retry a mutation after an ambiguous response. Don't add a broader scope or a generic request tool to a read preset.

## Setup for an authorized owner

1. Choose a service, read task and audience first. In a Google Cloud **test project**, enable just the corresponding REST API (e.g. People API for Contacts, YouTube Data API v3 for YouTube). A Workspace user may also need an administrator to allow the app. Project creation, API enablement, quotas/billing changes and external verification are owner actions, not effects of installing a preset.
2. In Google Auth Platform configure **Branding**, **Audience** and **Data Access** following [Google's consent guide](https://developers.google.com/workspace/guides/configure-oauth-consent). Add only the needed scopes; if External/Testing, explicitly name test users. Internal is for the organization's users, not a way to publish to everyone. Use a dedicated client for the agent and review Google's [AI client designation](https://support.google.com/cloud/answer/15549257).
3. Create a **Web application** OAuth client. In mcpfs get `redirectUris.connector` from `GET /api/oauth-apps/providers`; register that exact origin and `/api/auth/connector/callback` path in Google, not the remote MCP `/auth/mcp/callback`. Scheme, hostname, port, path and trailing slash must match. Keep development and production registrations separate.
4. Save the client in the account's **OAuth Apps** settings with provider **Google**; bind the desired connection to that app explicitly if multiple apps match. Never put a client secret, access/refresh token or authorization code in a ticket, shell command, URL you share, example file or prompt. See the [account app reference](api/oauth-apps.md) for credential resolution and encrypted storage. Select just the read target you need; even read-only access can expose personal data.
5. Sign in as the intended user, inspect the actual consent screen, and decline any unexpected service or write scope. Google's [authorization metadata](https://accounts.google.com/.well-known/openid-configuration) identifies `https://accounts.google.com/o/oauth2/v2/auth` and `https://oauth2.googleapis.com/token`. For the [web-server flow](https://developers.google.com/identity/protocols/oauth2/web-server), the connector exchanges the code server-side; offline access requests a refresh token but does not guarantee an indefinite grant. Handle denial, partial consent, revoked access and expiry without silently escalating permissions. External/Testing [authorizations can expire after seven days](https://support.google.com/cloud/answer/15549945).
6. After a separately approved test connection, inspect its named tools and try **one** authorized read against a disposable fixture. A 403 can mean missing scope, disabled API, resource ACL, admin policy or quota; fix the identified cause rather than retrying with broader permission. Do not sweep an inbox, enumerate a directory or run quota-consuming searches as a default test.

## Google Cloud project administration

[Google Cloud presets](google-cloud.md) are a separate Cloud capability set: read project metadata/direct IAM policy and API status with `cloud-platform.read-only`, plus an explicitly selected API-enable preset using `service.management`. The two Cloud readers join new Google **Connect All** flows; the enable preset does not. Existing stored grants are not silently broadened. General OAuth consent/client/redirect configuration remains a console action, not an invented REST tool. See that page for verified public API limits, deferred service-account/deployment capabilities and official hosted/local Google Cloud MCP options.

## Future services — candidates, not presets

Each row identifies a narrow first task and a separate decision before expansion. Routing or preview availability is not a verified integration. The links specify the REST method paths and scopes, not MCP tool names.

| Service | First read: HTTPS GET and scope | Separate decision |
| --- | --- | --- |
| Slides | [`slides.googleapis.com/v1/presentations/{presentationId}`](https://www.googleapis.com/discovery/v1/apis/slides/v1/rest) · `presentations.readonly` | Read by ID. For `presentations.batchUpdate`, evaluate separate per-file `drive.file` authority rather than requesting `presentations` on the reader. |
| Chat | [`chat.googleapis.com/v1/spaces`](https://www.googleapis.com/discovery/v1/apis/chat/v1/rest) · `chat.spaces.readonly` | Listing spaces does not read their messages. A message reader needs `chat.messages.readonly`; posting needs separate consent such as `chat.messages.create`. Do not substitute bot identity for user OAuth. |
| Meet | [`meet.googleapis.com/v2/conferenceRecords`](https://meet.googleapis.com/$discovery/rest?version=v2) · `meetings.space.readonly` | Records aren't recording bytes or transcript content. Creating a meeting space uses `meetings.space.created`; don't request Drive scopes to list conferences. |
| Forms | [`forms.googleapis.com/v1/forms/{formId}`](https://forms.googleapis.com/$discovery/rest?version=v1) · `forms.body.readonly` | Questions/structure are distinct from respondent data. `forms.responses.readonly` grants access to responses; it doesn't belong on the reader of questions. For editing, evaluate `drive.file` or `forms.body` separately. |
| Classroom | [`classroom.googleapis.com/v1/courses`](https://www.googleapis.com/discovery/v1/apis/classroom/v1/rest) · `classroom.courses.readonly` | No assignments, submissions, grades or roster export. Creating a course would need `classroom.courses` and an eligible role. Review school policies and age/education requirements first. |
| Admin SDK Directory | [`admin.googleapis.com/admin/directory/v1/users`](https://www.googleapis.com/discovery/v1/apis/admin/directory_v1/rest) · `admin.directory.user.readonly` | Specify the authorized customer or domain. OAuth consent does not confer a Workspace admin role. Require the appropriate admin privilege. User creation would require `admin.directory.user`; no provisioning, impersonation or domain-wide delegation by default. |

## Verification and release gates

| Gate | Evidence needed before proceeding |
| --- | --- |
| **Implementation (offline)** | Compare preset IDs, exact scopes, allowed hosts and named tool paths to the tables and Discovery sources. With synthetic fetch/token responses, verify selection defaults omit write access; read connections cannot dispatch a write through named tools, `request` or configuration overrides. Check OAuth URL, callback/state, refresh, denial, and that errors/logs contain no secrets or personal response bodies. Preserve pre-existing named connections and test write opt-in separately. This document is not evidence those tests passed. |
| **Controlled test (owner approval)** | An authorized test project/user, exact callback, enabled API, intended account/tenant, and adequate quota. Inspect scopes actually granted, verify a single read and reconnect/revoke behavior. Use no production inboxes, student records, directories or real recipients. YouTube calls consume [quota](https://developers.google.com/youtube/v3/getting-started); no automatic probes. |
| **Public launch (external decision)** | Review each scope's current Google classification, user-facing purpose, eligible app type and audience. If the general-purpose agent or downstream data use doesn't qualify, don't ship that scope. [Gmail read](https://developers.google.com/workspace/gmail/api/auth/scopes) and [Drive metadata read](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) are **restricted**, despite not allowing writes. Complete applicable sensitive/restricted [OAuth verification and security assessment](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) for server-side transmission/storage; don't assume a testing or internal exception applies to a public service. Prepare verified domains, privacy policy and consent/demo evidence. |
| **Data handling and distribution** | Inventory actual recipients (Worker, model, agents and logs), storage/backup retention and deletion/revocation. Obtain informed consent and review [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), [Workspace Limited Use](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) and [YouTube developer policies](https://developers.google.com/youtube/terms/developer-policies). No general model training from Workspace data. A passing offline suite is not provider verification, deployment permission or legal clearance. |

Public discovery and policy references reviewed 2026-12-30. Recheck them when changing a route, scope, transport or audience. No authenticated Google requests or mutations are part of this spike.
