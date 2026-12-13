import asyncio
import json
import os
import sys
import unittest

import yaml

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oac_stubs  # noqa: E402

oac_stubs.install()

import server  # noqa: E402

ROOT = oac_stubs.ROOT
SECRET = "server-test-secret-0123456789"


def load_config():
    with open(os.path.join(ROOT, "config", "santa_soulx_openavatar.yaml"), encoding="utf-8") as f:
        return yaml.safe_load(f)["default"]


class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config()
        self.handlers = self.config["chat_engine"]["handler_configs"]

    def test_video_fps_matches_flashhead(self):
        self.assertEqual(self.handlers["RtcClient"]["output_video_fps"], 25)
        self.assertEqual(self.handlers["FlashHead"]["fps"], 25)

    def test_flashhead_lite_with_santa_reference(self):
        flash = self.handlers["FlashHead"]
        self.assertEqual(flash["model_type"], "lite")
        self.assertEqual(flash["cond_image_path"], "assets/santa_reference.jpg")
        self.assertTrue(os.path.isfile(os.path.join(ROOT, flash["cond_image_path"])))
        self.assertEqual(flash["idle_noise_amplitude"], 0.005)

    def test_pipeline_handlers(self):
        self.assertEqual(self.handlers["SantaBridgeLLM"]["module"], "llm/santa_bridge/llm_handler_santa_bridge")
        self.assertEqual(self.handlers["ElevenLabsTTS"]["module"], "tts/elevenlabs_tts/tts_handler_elevenlabs")
        self.assertEqual(self.handlers["ElevenLabsTTS"]["sample_rate"], 24000)
        self.assertIn("InterruptHandler", self.handlers)
        # ~875 ms (16 kHz samples) so children pausing mid-thought are not cut off.
        self.assertEqual(self.handlers["SileroVad"]["end_delay"], 14000)
        self.assertEqual(self.handlers["RtcClient"]["connection_ttl"], 360)
        self.assertEqual(self.config["chat_engine"]["concurrent_limit"], 1)
        # No upstream direct-LLM or alternative TTS handler may be active.
        self.assertNotIn("LLMOpenAICompatible", self.handlers)
        self.assertNotIn("CosyVoice", self.handlers)

    def test_handler_modules_exist(self):
        for rel in ("handlers/llm/santa_bridge/llm_handler_santa_bridge.py",
                    "handlers/tts/elevenlabs_tts/tts_handler_elevenlabs.py"):
            self.assertTrue(os.path.isfile(os.path.join(ROOT, rel)), rel)

    def test_no_secrets_in_yaml(self):
        raw = open(os.path.join(ROOT, "config", "santa_soulx_openavatar.yaml"), encoding="utf-8").read()
        for word in ("api_key:", "secret:", "credential:", "password:"):
            self.assertNotIn(word, raw.lower())


class EnvTests(unittest.TestCase):
    def test_secret_required(self):
        for value in ({}, {"AVATAR_SERVICE_SECRET": ""}, {"AVATAR_SERVICE_SECRET": "short"}):
            with self.assertRaises(SystemExit):
                server.require_secret(value)
        self.assertEqual(server.require_secret({"AVATAR_SERVICE_SECRET": SECRET}), SECRET)

    def test_turn_config(self):
        self.assertIsNone(server.turn_config_from_env({}))
        config = server.turn_config_from_env({"TURN_SERVER_URLS": "turn:a:3478, turns:b:443",
                                              "TURN_USERNAME": "u", "TURN_CREDENTIAL": "c"})
        self.assertEqual(config, {"turn_provider": "turn_server", "urls": ["turn:a:3478", "turns:b:443"],
                                  "username": "u", "credential": "c"})
        with self.assertRaises(SystemExit):
            server.turn_config_from_env({"TURN_SERVER_URLS": "turn:a"})

    def test_ssl_optional(self):
        self.assertEqual(server.ssl_options_from_env({}), {})
        with self.assertRaises(SystemExit):
            server.ssl_options_from_env({"AVATAR_CERT_FILE": "/nope.crt", "AVATAR_KEY_FILE": "/nope.key"})


class LogFilterTests(unittest.TestCase):
    class Level:
        def __init__(self, no):
            self.no = no

    def record(self, name, level):
        return {"name": name, "level": self.Level(level)}

    def test_sensitive_modules_only_errors(self):
        for name in ("service.rtc_service.rtc_stream", "handlers.asr.sensevoice.asr_handler_sensevoice",
                     "handlers.llm.santa_bridge.llm_handler_santa_bridge",
                     "handlers.client.rtc_client.client_handler_rtc"):
            self.assertFalse(server.log_filter(self.record(name, 20)), name)
            self.assertFalse(server.log_filter(self.record(name, 30)), name)
            self.assertTrue(server.log_filter(self.record(name, 40)), name)

    def test_general_warning_threshold(self):
        self.assertFalse(server.log_filter(self.record("chat_engine.chat_engine", 20)))
        self.assertTrue(server.log_filter(self.record("chat_engine.chat_engine", 30)))


class AuthMiddlewareTests(unittest.TestCase):
    def setUp(self):
        self.calls = []

        async def app(scope, receive, send):
            self.calls.append(scope["path"])
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"inner"})

        self.middleware = server.BearerAuthMiddleware(app, SECRET)

    def run_request(self, path, auth=None, method="GET", kind="http"):
        sent = []
        headers = [(b"authorization", auth.encode())] if auth is not None else []
        scope = {"type": kind, "path": path, "method": method, "headers": headers}

        async def receive():
            return {"type": "http.request"}

        async def send(message):
            sent.append(message)

        asyncio.run(self.middleware(scope, receive, send))
        return sent

    def test_healthz_is_open_and_leaks_nothing(self):
        sent = self.run_request("/healthz")
        self.assertEqual(sent[0]["status"], 200)
        body = json.loads(sent[1]["body"])
        self.assertEqual(body, {"ok": True, "model": "soulx-flashhead-lite", "fps": 25})
        self.assertEqual(self.calls, [])

    def test_protected_routes_require_bearer(self):
        for path in ("/webrtc/offer", "/openavatarchat/initconfig", "/", "/gradio", "/ui/index.html"):
            for auth in (None, "Bearer wrong", f"Basic {SECRET}", f"Bearer {SECRET}x", SECRET):
                sent = self.run_request(path, auth, method="POST")
                self.assertEqual(sent[0]["status"], 401, (path, auth))
        self.assertEqual(self.calls, [])

    def test_valid_bearer_passes_through(self):
        sent = self.run_request("/webrtc/offer", f"Bearer {SECRET}", method="POST")
        self.assertEqual(sent[0]["status"], 200)
        self.assertEqual(self.calls, ["/webrtc/offer"])

    def test_healthz_post_is_not_open(self):
        self.assertEqual(self.run_request("/healthz", method="POST")[0]["status"], 401)

    def test_websocket_rejected_without_bearer(self):
        sent = self.run_request("/ws", kind="websocket")
        self.assertEqual(sent, [{"type": "websocket.close", "code": 1008}])

    def test_requires_secret_to_construct(self):
        with self.assertRaises(ValueError):
            server.BearerAuthMiddleware(lambda *a: None, "")


if __name__ == "__main__":
    unittest.main()
