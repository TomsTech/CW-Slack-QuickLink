import hashlib
import hmac
import logging
import os
import re
import time

import requests
from dotenv import load_dotenv
from flask import Flask, request, jsonify

load_dotenv()

app = Flask(__name__)

SLACK_SIGNING_SECRET = os.environ.get("SLACK_SIGNING_SECRET", "")
CW_BASE_URL = os.environ.get("CW_BASE_URL", "")

# Optional CW API credentials for ticket enrichment
CW_API_URL = os.environ.get("CW_API_URL", "")
CW_COMPANY_ID = os.environ.get("CW_COMPANY_ID", "")
CW_PUBLIC_KEY = os.environ.get("CW_PUBLIC_KEY", "")
CW_PRIVATE_KEY = os.environ.get("CW_PRIVATE_KEY", "")

TICKET_RE = re.compile(r"^(?:#|cw[-\s]?)?(\d+)$", re.IGNORECASE)

if not SLACK_SIGNING_SECRET:
    app.logger.warning("SLACK_SIGNING_SECRET not set - request verification disabled")


def verify_slack_request(req) -> bool:
    if not SLACK_SIGNING_SECRET:
        return True

    timestamp = req.headers.get("X-Slack-Request-Timestamp", "")
    slack_sig = req.headers.get("X-Slack-Signature", "")

    try:
        if abs(time.time() - int(timestamp)) > 300:
            return False
    except ValueError:
        return False

    basestring = f"v0:{timestamp}:{req.get_data(as_text=True)}"
    computed = "v0=" + hmac.new(
        SLACK_SIGNING_SECRET.encode(),
        basestring.encode(),
        hashlib.sha256,
    ).hexdigest()

    return hmac.compare_digest(computed, slack_sig)


def lookup_ticket(ticket_number: str) -> dict | None:
    """Fetch ticket summary from CW Manage API. Returns None on any failure."""
    if not all([CW_API_URL, CW_COMPANY_ID, CW_PUBLIC_KEY, CW_PRIVATE_KEY]):
        return None

    try:
        resp = requests.get(
            f"{CW_API_URL.rstrip('/')}/service/tickets/{ticket_number}",
            headers={
                "Authorization": f"Basic {_cw_auth_token()}",
                "clientId": CW_COMPANY_ID,
                "Content-Type": "application/json",
            },
            timeout=5,
        )
        if resp.status_code == 200:
            data = resp.json()
            return {
                "summary": data.get("summary", ""),
                "status": data.get("status", {}).get("name", ""),
                "company": data.get("company", {}).get("name", ""),
            }
    except Exception:
        app.logger.exception("CW API lookup failed for ticket %s", ticket_number)

    return None


def _cw_auth_token() -> str:
    import base64
    creds = f"{CW_COMPANY_ID}+{CW_PUBLIC_KEY}:{CW_PRIVATE_KEY}"
    return base64.b64encode(creds.encode()).decode()


def _format_response(ticket_number: str, url: str, ticket_info: dict | None) -> dict:
    if ticket_info and ticket_info.get("summary"):
        summary = ticket_info["summary"]
        status = ticket_info.get("status", "")
        company = ticket_info.get("company", "")

        parts = [f"<{url}|#{ticket_number}> — {summary}"]
        meta = []
        if status:
            meta.append(status)
        if company:
            meta.append(company)
        if meta:
            parts.append(f"_{' | '.join(meta)}_")

        return {
            "response_type": "in_channel",
            "text": "\n".join(parts),
        }

    return {
        "response_type": "in_channel",
        "text": f"<{url}|#{ticket_number}>",
    }


@app.route("/slack/cw", methods=["POST"])
def cw_command():
    if not verify_slack_request(request):
        return jsonify({"error": "invalid signature"}), 403

    text = request.form.get("text", "").strip()
    match = TICKET_RE.match(text)

    if not match:
        return jsonify({
            "response_type": "ephemeral",
            "text": "Usage: `/cw <ticket_number>`\nAccepts: `1234567`, `#1234567`, `CW1234567`, `cw-1234567`",
        })

    ticket_number = match.group(1)
    url = f"{CW_BASE_URL.rstrip('/')}/{ticket_number}"
    ticket_info = lookup_ticket(ticket_number)

    return jsonify(_format_response(ticket_number, url, ticket_info))


@app.route("/health")
def health():
    return "OK", 200


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 3000))
    app.run(host="0.0.0.0", port=port)
