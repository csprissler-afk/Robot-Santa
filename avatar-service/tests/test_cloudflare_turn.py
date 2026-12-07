import asyncio
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import server  # noqa: E402

TOKEN = "turn-key-token-must-never-leak"
CF_RESPONSE = {
    "iceServers": [
        {"urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"]},
        {
            "urls": [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:53?transport=udp",
                "turns:turn.cloudflare.com:443?transport=tcp",
            ],
            "username": "short-lived-user",
            "credential": "short-lived-credential",
        },
    ]
}


class Response:
    def __init__(self, body, status=201):
        self.status = status
        self._body = json.dumps(body).encode() if not isinstance(body, bytes) else body

    def read(self, size=-1):
        return self._body if size < 0 else self._body[:size]

    def close(self):
        pass


class Opener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def __call__(self, request, timeout):
        self.requests.append(request)
        item = self.responses.pop(0) if self.responses else Response(CF_RESPONSE)
        if isinstance(item, Exception):
            raise item
        return item


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class EnvTests(unittest.TestCase):
    def test_both_or_neither(self):
        self.assertIsNone(server.cloudflare_turn_from_env({}))
        self.assertEqual(server.cloudflare_turn_from_env({"TURN_KEY_ID": "k", "TURN_KEY_API_TOKEN": "t"}), ("k", "t"))
        for partial in ({"TURN_KEY_ID": "k"}, {"TURN_KEY_API_TOKEN": "t"}):
            with self.assertRaises(SystemExit):
                server.cloudflare_turn_from_env(partial)

    def test_not_combined_with_static_turn(self):
        with self.assertRaises(SystemExit):
            server.cloudflare_turn_from_env({"TURN_KEY_ID": "k", "TURN_KEY_API_TOKEN": "t",
                                             "TURN_SERVER_URLS": "turn:x"})


class MinterTests(unittest.TestCase):
    def test_request_shape(self):
        opener = Opener()
        minter = server.CloudflareTurnMinter("key/id", TOKEN, opener=opener)
        minter.ice_servers()
        request = opener.requests[0]
        self.assertEqual(request.full_url,
                         "https://rtc.live.cloudflare.com/v1/turn/keys/key%2Fid/credentials/generate-ice-servers")
        self.assertEqual(request.get_header("Authorization"), f"Bearer {TOKEN}")
        # Default Python-urllib UA is blocked by Cloudflare (403, error 1010).
        self.assertNotIn("urllib", request.get_header("User-agent") or "")
        self.assertTrue(request.get_header("User-agent"))
        self.assertEqual(json.loads(request.data), {"ttl": server.TURN_TTL_SECONDS})
        self.assertLessEqual(server.TURN_TTL_SECONDS, 48 * 3600)
        self.assertGreater(server.TURN_TTL_SECONDS, 300 + server.TURN_REUSE_SECONDS)

    def test_drops_port_53_and_keeps_credentials(self):
        servers = server.CloudflareTurnMinter("k", TOKEN, opener=Opener()).ice_servers()
        urls = [u for s in servers for u in s["urls"]]
        self.assertNotIn("stun:stun.cloudflare.com:53", urls)
        self.assertNotIn("turn:turn.cloudflare.com:53?transport=udp", urls)
        self.assertIn("turns:turn.cloudflare.com:443?transport=tcp", urls)
        turn = [s for s in servers if "credential" in s][0]
        self.assertEqual(turn["username"], "short-lived-user")
        self.assertNotIn(TOKEN, json.dumps(servers))

    def test_reuses_then_refreshes(self):
        clock, opener = Clock(), Opener()
        minter = server.CloudflareTurnMinter("k", TOKEN, opener=opener, clock=clock)
        minter.ice_servers()
        clock.now += server.TURN_REUSE_SECONDS - 1
        minter.ice_servers()
        self.assertEqual(len(opener.requests), 1)
        clock.now += 2
        minter.ice_servers()
        self.assertEqual(len(opener.requests), 2)

    def test_failures_raise_without_secrets(self):
        for response in (Response({"error": "nope"}, status=401), Response({"iceServers": []}),
                         Response(b"x" * (server.MAX_TURN_RESPONSE + 10)), OSError("down")):
            minter = server.CloudflareTurnMinter("k", TOKEN, opener=Opener(response))
            with self.assertRaises(Exception) as ctx:
                minter.ice_servers()
            self.assertNotIn(TOKEN, str(ctx.exception))


class MiddlewareTests(unittest.TestCase):
    def run_app(self, middleware, path="/openavatarchat/initconfig", method="GET"):
        sent = []

        async def receive():
            return {"type": "http.request"}

        async def send(message):
            sent.append(message)

        asyncio.run(middleware({"type": "http", "path": path, "method": method, "headers": []}, receive, send))
        return sent

    def inner(self, body):
        calls = []

        async def app(scope, receive, send):
            calls.append(scope["path"])
            payload = json.dumps(body).encode()
            await send({"type": "http.response.start", "status": 200,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode())]})
            await send({"type": "http.response.body", "body": payload})

        return app, calls

    def test_injects_fresh_ice_servers_into_initconfig(self):
        app, _ = self.inner({"rtc_configuration": None, "track_constraints": {"audio": {"sampleRate": 16000}}})
        middleware = server.TurnInjectingMiddleware(app, server.CloudflareTurnMinter("k", TOKEN, opener=Opener()))
        sent = self.run_app(middleware)
        body = json.loads(sent[1]["body"])
        self.assertEqual(body["track_constraints"]["audio"]["sampleRate"], 16000)
        servers = body["rtc_configuration"]["iceServers"]
        self.assertTrue(any(s.get("credential") == "short-lived-credential" for s in servers))
        length = dict(sent[0]["headers"])[b"content-length"]
        self.assertEqual(int(length), len(sent[1]["body"]))
        self.assertNotIn(TOKEN, sent[1]["body"].decode())

    def test_mint_failure_passes_original_config_through(self):
        errors = []
        original = {"rtc_configuration": None, "track_constraints": {}}
        app, _ = self.inner(original)
        middleware = server.TurnInjectingMiddleware(
            app, server.CloudflareTurnMinter("k", TOKEN, opener=Opener(OSError("down"))), on_error=errors.append)
        sent = self.run_app(middleware)
        self.assertEqual(json.loads(sent[1]["body"]), original)
        self.assertEqual(errors, ["OSError"])

    def test_other_routes_untouched(self):
        app, calls = self.inner({"x": 1})
        opener = Opener()
        middleware = server.TurnInjectingMiddleware(app, server.CloudflareTurnMinter("k", TOKEN, opener=opener))
        sent = self.run_app(middleware, path="/webrtc/offer", method="POST")
        self.assertEqual(json.loads(sent[1]["body"]), {"x": 1})
        self.assertEqual(opener.requests, [])

    def test_auth_still_wraps_turn_injection(self):
        app, calls = self.inner({})
        protected = server.BearerAuthMiddleware(
            server.TurnInjectingMiddleware(app, server.CloudflareTurnMinter("k", TOKEN, opener=Opener())),
            "x" * 30)
        sent = self.run_app(protected)
        self.assertEqual(sent[0]["status"], 401)
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
