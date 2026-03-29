# CW-Slack-QuickLink

Slack slash command that turns a ConnectWise ticket number into a clickable in-channel link.

```
/cw 1234567  →  CW Ticket: 1234567
```

---

## How it works

Slack slash commands makes an HTTP POST to a URL you control. When someone types `/cw 1234567`, Slack sends a form-encoded request to your server containing the command text. The server validates the input, builds the ConnectWise URL, and returns a JSON response telling Slack what to post.

The full request flow:

```
User types /cw 1234567
  → Slack POSTs to https://server-url/slack/cw
    → app verifies the request came from Slack
    → app validates the ticket number
    → app returns JSON with the formatted link
      → Slack posts the message in-channel
```



### Request verification

Slack signs every request with your app's signing secret. The app recomputes the signature from the raw request body and timestamp, then compares it against the `X-Slack-Signature` header using a constant-time comparison to prevent timing attacks. Requests older than 5 minutes are rejected outright to prevent replay attacks.

### URL construction

There's no ConnectWise API involved at the moment. The app just appends the ticket number to `CW_BASE_URL`:

```
CW_BASE_URL = https://na.myconnectwise.net/v4_6_release/connectwise.aspx?routeTo=ServiceFV&recid=
ticket      = 1234567
result      = https://na.myconnectwise.net/v4_6_release/connectwise.aspx?routeTo=ServiceFV&recid=1234567
```

The link is formatted using Slack's mrkdwn syntax: `<url|label>`.



---

## Config

| Variable | Description |
|---|---|
| `SLACK_SIGNING_SECRET` | From Slack → Basic Information → App Credentials |
| `CW_BASE_URL` | ConnectWise ticket URL with trailing `=` or `/` before the ticket number |
| `PORT` | HTTP port (default `3000`) |

---


