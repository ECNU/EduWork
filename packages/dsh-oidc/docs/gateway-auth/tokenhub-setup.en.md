# TokenHub setup guide

[简体中文](tokenhub-setup.md) | **English**

Users sign in to TokenHub through the browser and use their authorized models in EduWork, without copying a long-lived API key.

[TokenHub](https://github.com/astaxie/TokenHub) provides the gateway. EduWork uses the standard OAuth 2.0 authorization code flow for native apps (RFC 8252, PKCE `S256`) and discovers the endpoints from RFC 8414 metadata. Model requests use a one-hour access token, and the refresh token rotates on every refresh. The server must include native client browser sign-in ([astaxie/TokenHub#451](https://github.com/astaxie/TokenHub/issues/451)).

## 1. Prepare TokenHub

Set `TOKENHUB_PUBLIC_BASE_URL` to the HTTPS address users reach; it is the OAuth issuer, and only loopback addresses may use HTTP. When the console runs on a sub-path or another origin, set **System Settings → General Settings → Console Public URL**. Multi-instance and Kubernetes deployments must route `/.well-known/oauth-authorization-server`; TokenHub's bundled Nginx config and Helm chart include it, and its deployment guide covers sub-paths.

Register EduWork under **System Settings → Native Clients**:

| Field | Value |
| --- | --- |
| ID | The `client_id`, for example `eduwork`. It must match `clientId` in the EduWork configuration. |
| Name | The client name on the consent page, for example `EduWork`. |
| Redirect URI | `http://127.0.0.1/oauth/callback`. Any port is accepted at sign-in. |

Without a registered client, TokenHub accepts no browser sign-in. Disabling the client refuses new sign-ins and refreshes.

Check the metadata from the users' network; no sign-in is needed:

```sh
curl --fail --silent --show-error https://tokenhub.example.org/.well-known/oauth-authorization-server
```

It should return JSON whose `issuer` is the public address, whose `authorization_endpoint`, `token_endpoint` and `revocation_endpoint` share the issuer's origin, and which declares the authorization code and refresh grants, PKCE `S256`, the `none` client authentication of a public client, and `authorization_response_iss_parameter_supported: true`. For an issuer with a path, the metadata URL inserts `/.well-known/oauth-authorization-server` before the path: issuer `https://example.org/tokenhub` uses `https://example.org/.well-known/oauth-authorization-server/tokenhub`.

## 2. Configure EduWork

In Settings, choose **Open configuration file** and add the organization object below to the `organizations` array of the active `eduwork.jsonc`; when using the plugin directly, put it in the Profile. A complete example is the [Enterprise Profile](../../examples/tokenhub.enterprise-profile.example.json).

```json
{
  "schemaVersion": 1,
  "organizations": [
    {
      "schemaVersion": "dsh-oidc/v1alpha1",
      "id": "example-tokenhub",
      "displayName": "Example TokenHub",
      "allowInsecureDevelopment": false,
      "auth": {
        "discoveryUrl": "https://tokenhub.example.org/.well-known/oauth-authorization-server",
        "clientId": "eduwork"
      },
      "provider": {
        "models": [{ "id": "example-chat", "type": "llm" }]
      }
    }
  ]
}
```

| Field | Value |
| --- | --- |
| `id` | A stable organization identifier, unique on this computer. |
| `displayName` | The organization name in the account menu. TokenHub does not return a user name to clients, so this name is also shown after sign-in. |
| `auth.discoveryUrl` | The full metadata URL, which must be the RFC 8414 location for the issuer. |
| `auth.clientId` | The client ID the administrator registered. Setting it, without `experimentalOidcLlm`, selects this integration. |
| `auth.expectedIssuer` | Optional; when set, it must equal the metadata `issuer` exactly. |
| `provider.models` | The model IDs to use in conversations, with `type` set to `llm`. |

TokenHub's `/v1/models` follows the Anthropic format and marks every model `"type": "model"`, which says that the entry is a model, not what it is for. EduWork therefore takes the purpose from the configured `type`; unlisted models stay out of conversations.

The model API address is the issuer followed by `/v1`; do not set `provider.baseURL`, and do not add `client_secret`, scopes or an API key. Use `allowInsecureDevelopment` only for local HTTP tests. After saving, quit EduWork completely from the tray or application menu and start it again.

## 3. Sign in and use models

1. In the EduWork account menu, choose the organization and start sign-in. Keep the client running.
2. The system browser opens TokenHub. If you are not signed in to the console, sign in first (password or single sign-on); you return to the consent page.
3. The consent page shows EduWork, your account, the project, the local port and the lifetimes. The `user` role uses its personal key project; other roles choose a project where they can create keys. Click **Allow**.
4. The browser returns to the local callback page and EduWork shows the organization as connected. Choose one of its models and send a message.

Sign-in follows the console's key creation rules: the account and project must be active and the role must be able to create keys in the project. When an `api_key_create` approval flow matches, the consent page explains this and refuses sign-in.

## 4. Lifetimes, revocation and sign-out

| Item | Behavior |
| --- | --- |
| Access token | Valid for one hour. EduWork refreshes it once less than half its lifetime remains. |
| Refresh token | Rotates on every refresh, expires after 30 days unused, and a sign-in lasts at most 90 days. Then the user signs in again. |
| Sign-in key | Each approval is backed by a key marked "Browser sign-in" in Key Management. Quotas, model access, usage and audit apply to that key. |
| Sign-out | EduWork clears the local session and revokes the grant at TokenHub, which ends the key. |
| Revocation by an administrator | Revoking or deleting the sign-in key in Key Management ends access at once; EduWork asks the user to sign in again at its next refresh. |
| Disabled client | New sign-ins and refreshes are refused; access tokens already issued expire within an hour. |

When a refresh token that was already used is presented again, TokenHub revokes the whole grant and EduWork then asks the user to sign in again.

## 5. Troubleshooting

| Symptom | What to check |
| --- | --- |
| The metadata location does not match the issuer | Compare `TOKENHUB_PUBLIC_BASE_URL` with `discoveryUrl`; an issuer with a path uses the path-inserted URL. |
| The browser reports an unregistered client or a redirect mismatch | Check the native client's ID, status and redirect URI `http://127.0.0.1/oauth/callback`. |
| The consent page refuses sign-in | Follow the reason it shows: an inactive account or project, a role that cannot create keys, or a matching approval flow. |
| Signed in, but no models | List the models in `provider.models` with `type: "llm"`, then check the project's model access. |
| The browser cannot connect to `127.0.0.1` | Make sure EduWork is still running on the same computer as the browser, and start a new sign-in from the account menu. |

For protocol fields and the client implementation, see the [gateway authentication reference](README_EN.md). Do not include authorization codes, tokens or full callback URLs in problem reports.
