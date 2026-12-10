# REST API (OAuth 2.0)

Any HTTP API that signs in with OAuth 2.0, for services Ternlux has no connector for.
You bring your own OAuth app and describe the endpoints you want to use.
See [OAuth connectors](README.md) for how these connectors work in general.

## Create your app

1. In the provider's developer settings, register an OAuth app (sometimes called a client or integration).
2. Set its redirect URI to `http://localhost:3000/oauth/callback`.
3. Note the app's client ID and secret, and find the provider's **authorization URL** and **token URL** in its OAuth docs.
4. Decide which scopes you need. Add the provider's offline scope (often `offline_access`) if it has one, so Ternlux gets a refresh token.

## Add the connection

| Field | What to enter |
| --- | --- |
| Client ID | From your OAuth app. |
| Client secret | From the same OAuth app. |
| Redirect URI | Add exactly this URL to the OAuth app's allowed redirect URLs. Optional. |
| Base URL | Where the API lives, such as `https://api.example.com/v1`. Every request starts here. |
| Authorization URL | The provider's sign-in page, such as `https://example.com/oauth/authorize`. |
| Token URL | Where codes are traded for tokens and tokens are refreshed. |
| Scopes | Separated by spaces or commas. |
| Test path | Optional. A GET endpoint such as `/me` that **Test connection** calls. |
| Endpoints | Optional, but worth filling in. One line per endpoint: path, what it returns, where the rows are, how paging works. |

Click **Authorize**: your browser opens the provider's sign-in, and Ternlux receives the tokens on `http://localhost:3000/oauth/callback`. Then **Test connection** and save.

Ternlux sends a PKCE challenge with the sign-in and the client ID and secret in the token request body, which is what most providers expect.

## Describing the endpoints

The assistant has no built-in reference for a custom API, so the **Endpoints** field is how it learns what to call. For example:

```
GET /orders — orders, newest first; rows in `data`; ?page=N, stop when `has_more` is false
GET /customers/{id} — one customer
POST /invoices — create an invoice; body { customer_id, amount, due_date }
```

The text is saved as written and is not encrypted, so keep keys and tokens out of it.

## Good to know

- The access token is refreshed before each run. If the API still refuses it, check the scopes on your OAuth app.
- An Output node or a Join can send rows here, using the write endpoints you describe.

## Troubleshooting

- **The sign-in page says the redirect URI doesn't match.** Add `http://localhost:3000/oauth/callback` to the OAuth app exactly, with no trailing slash.
- **"The provider returned no access token."** Check the token URL. Some providers need the client ID and secret sent differently; if so, use the [REST API](../rest-api.md) connector with a token you create yourself.
- **Test connection says HTTP 401 or 403.** The token was refused: add the scopes the endpoint needs, then Authorize again.
