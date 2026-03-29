import hashlib
import hmac
import os
import re
import time

from dotenv import load_dotenv
from flask import Flask, request, jsonify

load_dotenv()

app = Flask(__name__)

SLACK_SIGNING_SECRET = os.environ.get("SLACK_SIGNING_SECRET", "")
CW_BASE_URL = os.environ.get("CW_BASE_URL", "") #this is a static url <- will need API lookup?
TICKET_RE = re.compile(r"^\d+$")

def verify_slack_request(req) -> bool:
    if not SLACK_SIGNING_SECRET:
        app.logger.warning("SLACK_SIGNING_SECRET not set") 
        return True #left open for testing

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


@app.route("/slack/cw", methods=["POST"])
def cw_command():
    if not verify_slack_request(request):
        return jsonify({"error": "invalid signature"}), 403

    text = request.form.get("text", "").strip()

    if not TICKET_RE.match(text):
        return jsonify({
            "response_type": "ephemeral",
            "text": "Usage: `/cw <ticket_number>`",
        })

    url = f"{CW_BASE_URL.rstrip('/')}/{text}"
    return jsonify({
        "response_type": "in_channel",
        "text": f"<{url}|{text}>",
    })


@app.route("/health")
def health():
    return "Ya we healthy", 200


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 3000))
    app.run(host="0.0.0.0", port=port)
