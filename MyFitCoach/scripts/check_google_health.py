"""Verify a Fitbit step rollup locally with a Google OAuth client."""

import argparse
import base64
import hashlib
import hmac
import json
import secrets
import ssl
import subprocess
import time
import webbrowser
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo


SCOPE = "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly"
FITBIT_SCOPES = tuple("https://www.googleapis.com/auth/googlehealth." + suffix for suffix in (
    "health_metrics_and_measurements.readonly", "sleep.readonly", "irn.readonly",
    "settings.readonly", "nutrition.readonly",
))
NUTRITION_WRITE_SCOPE = "https://www.googleapis.com/auth/googlehealth.nutrition.writeonly"
TOKEN_URL = "https://oauth2.googleapis.com/token"
STEPS_URL = "https://health.googleapis.com/v4/users/me/dataTypes/steps/dataPoints:dailyRollUp"
WEB_CALLBACK_PORT = 8765
WEB_CALLBACK_URI = f"http://127.0.0.1:{WEB_CALLBACK_PORT}/"


def load_client(path):
    config = json.loads(path.read_text())
    if "web" in config:
        client = config["web"]
        if WEB_CALLBACK_URI not in client.get("redirect_uris", []):
            raise ValueError(f"The Web application must authorize {WEB_CALLBACK_URI}")
        callback_port = WEB_CALLBACK_PORT
    else:
        client = config["installed"]
        callback_port = 0

    return {"client_id": client["client_id"], "client_secret": client["client_secret"]}, callback_port


def authorize(client_id, callback_port, scopes):
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
    result = {}

    class Callback(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            params = parse_qs(url.query)
            if url.path != "/" or not hmac.compare_digest(
                params.get("state", [""])[0].encode(), state.encode()
            ):
                self.send_error(400, "Invalid OAuth callback")
                return
            result["code"] = params.get("code", [None])[0]
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(b"Return to the terminal to see the Google Health check.")

    with HTTPServer(("127.0.0.1", callback_port), Callback) as server:
        redirect_uri = f"http://127.0.0.1:{server.server_port}/"
        query = urlencode({
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": " ".join(scopes),
            "state": state,
            "code_challenge": challenge.rstrip(b"=").decode(),
            "code_challenge_method": "S256",
            "access_type": "offline",
            "prompt": "consent",
        })
        url = f"https://accounts.google.com/o/oauth2/v2/auth?{query}"
        print("Review the requested Google Health access in your browser.", flush=True)
        if not webbrowser.open(url):
            print(url, flush=True)
        deadline = time.monotonic() + 180
        while not result and time.monotonic() < deadline:
            server.timeout = 2
            server.handle_request()

    if not result.get("code"):
        raise ValueError("Google authorization was declined or timed out.")
    return {"code": result["code"], "redirect_uri": redirect_uri, "code_verifier": verifier}


def post_json(url, body, headers):
    request = Request(url, body, headers, method="POST")
    with urlopen(request, timeout=20) as response:
        return json.load(response)


def token_request(fields):
    return post_json(
        TOKEN_URL, urlencode(fields).encode(),
        {"Content-Type": "application/x-www-form-urlencoded"},
    )


def steps_request(access_token, day):
    def midnight(date):
        return {
            "date": {"year": date.year, "month": date.month, "day": date.day},
            "time": {"hours": 0, "minutes": 0, "seconds": 0},
        }

    payload = {
        "range": {"start": midnight(day), "end": midnight(day + timedelta(days=1))},
        "windowSizeDays": 1,
        "dataSourceFamily": "users/me/dataSourceFamilies/google-wearables",
    }
    response = post_json(STEPS_URL, json.dumps(payload).encode(), {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
    })
    points = response.get("rollupDataPoints", [])
    count = points[0].get("steps", {}).get("countSum") if points else None
    return int(count) if count is not None else None


def copy_secret(value):
    subprocess.run(["/usr/bin/pbcopy"], input=value, text=True, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("credentials", type=Path, help="Downloaded Google OAuth client JSON")
    parser.add_argument("--full-fitbit", action="store_true", help="Request read access for all supported Fitbit metrics")
    parser.add_argument("--nutrition-write", action="store_true", help="Also request write access for approved meal logs")
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--show-steps", action="store_true", help="Print the count locally")
    options.add_argument("--copy-hosted-secret", choices=("client_id", "client_secret", "refresh_token"),
                         help="Copy one hosted credential to the macOS clipboard without printing it")
    args = parser.parse_args()

    try:
        client, callback_port = load_client(args.credentials)
    except (OSError, KeyError, AttributeError, TypeError, ValueError):
        parser.exit(1, f"Provide a Google Desktop OAuth client JSON or a Web client with {WEB_CALLBACK_URI} registered.\n")

    try:
        if args.copy_hosted_secret:
            if callback_port != WEB_CALLBACK_PORT:
                parser.exit(1, "Use the Personal-mode Web client to configure hosted access.\n")
            if args.copy_hosted_secret != "refresh_token":
                copy_secret(client[args.copy_hosted_secret])
                print("Copied to the clipboard. Paste it directly into private Site secrets.")
                return
            print(
                "Hosted sync will read steps, distance, and total calories from Google Health. "
                "The private Site stores reconciled daily summaries and serves them to your ChatGPT account. "
                "Continue in Google only if you approve this use.",
                flush=True,
            )
        scopes = [SCOPE]
        if args.full_fitbit:
            scopes.extend(FITBIT_SCOPES)
            print("Expanded reads include workouts, sleep, vitals, recorded rhythm alerts, nutrition and device sync.")
        if args.nutrition_write:
            scopes.append(NUTRITION_WRITE_SCOPE)
            print("Meal writing allows an entry to be added after you confirm it on the private Site.")
        grant = authorize(client["client_id"], callback_port, scopes)
        tokens = token_request({**client, **grant, "grant_type": "authorization_code"})
        if not tokens.get("refresh_token"):
            parser.exit(1, "Google did not issue an offline refresh token.\n")
        renewed = token_request({
            **client, "grant_type": "refresh_token", "refresh_token": tokens["refresh_token"],
        })
        if args.copy_hosted_secret == "refresh_token":
            copy_secret(renewed.get("refresh_token") or tokens["refresh_token"])
            print("Copied to the clipboard. Paste it directly into private Site secrets.")
            return
        day = datetime.now(ZoneInfo("Asia/Kolkata")).date()
        count = steps_request(renewed["access_token"], day)
    except HTTPError as error:
        parser.exit(1, f"Google returned HTTP {error.code} during the OAuth or steps check.\n")
    except URLError as error:
        if isinstance(error.reason, ssl.SSLCertVerificationError):
            parser.exit(1, "Python could not verify Google's HTTPS certificate. See the README.\n")
        parser.exit(1, "The local OAuth or steps check could not reach Google.\n")
    except subprocess.CalledProcessError:
        parser.exit(1, "Could not copy the credential to the clipboard.\n")
    except (OSError, KeyError, ValueError) as error:
        message = str(error) if str(error) == "Google authorization was declined or timed out." else (
            "The local OAuth or steps check could not complete."
        )
        parser.exit(1, f"{message}\n")

    print("Google OAuth offline refresh succeeded.")
    if count is None:
        print(f"No wearable steps were returned for {day} (Asia/Kolkata).")
    elif args.show_steps:
        print(f"{day} (Asia/Kolkata): {count:,} wearable steps.")
    else:
        print(f"Wearable steps are available for {day} (Asia/Kolkata).")


if __name__ == "__main__":
    main()
