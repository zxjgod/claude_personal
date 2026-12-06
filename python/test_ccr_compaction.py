"""Recover and retry interrupted or truncated real CLI summaries through the Python SDK."""
import asyncio
import json
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

from ccr_sdk import CCRClient


class CompactionTest(unittest.IsolatedAsyncioTestCase):
    async def test_interrupted_and_truncated_compaction_preserve_history_across_cli_processes(self):
        repo = Path(__file__).resolve().parents[1]
        cli = str(repo / "src" / "cli.ts")
        loader = (await asyncio.to_thread(
            subprocess.check_output,
            ["node", "-p", "require('node:url').pathToFileURL(require.resolve('tsx')).href"],
            cwd=repo, text=True,
        )).strip()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            evidence = root / "release.txt"
            token = "release-build-" + uuid4().hex
            constraint = "Keep the release channel " + uuid4().hex + " unchanged."
            cancelled_focus = "release decisions " + uuid4().hex
            truncated_focus = "deployment handoff " + uuid4().hex
            saved_focus = "release verification " + uuid4().hex
            saved_summary = "Release context: " + constraint + " Read confirmed " + token + "."
            truncated_summary = "The release checklist was reviewed and its deployment window was approved."
            replacement = "replacement-build-" + uuid4().hex
            evidence.write_text(token, encoding="utf-8")
            partial, late = "PARTIAL_SUMMARY_DISCARD", "LATE_SUMMARY_DISCARD"
            focus_seen, started, release, late_attempted = (threading.Event() for _ in range(4))
            requests = []
            summary_requests = []

            def is_summary(history):
                return "summarizes conversations" in history[0]["content"]

            class Gateway(BaseHTTPRequestHandler):
                def log_message(self, *_):
                    pass

                def chunk(self, delta, reason=None):
                    data = {"choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                    self.wfile.write(("data: " + json.dumps(data) + "\n\n").encode())
                    self.wfile.flush()

                def do_POST(self):
                    payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    history = payload["messages"]
                    requests.append(history)
                    serialized = json.dumps(history)
                    summarizing = is_summary(history)
                    if summarizing:
                        summary_requests.append(payload)
                    if cancelled_focus in serialized:
                        focus_seen.set()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    if summarizing and cancelled_focus in json.dumps(history[-1]["content"]):
                        try:
                            self.chunk({"content": partial})
                            started.set()
                            if release.wait(30):
                                self.chunk({"content": late})
                                self.chunk({}, "stop")
                        except OSError:
                            # The CLI may already have closed its transport on interrupt.
                            pass
                        finally:
                            late_attempted.set()
                        return
                    last_user = max(i for i, m in enumerate(history) if m["role"] == "user")
                    prompt = json.dumps(history[last_user]["content"])
                    if "Continue the queued task" in prompt:
                        late_attempted.wait(10)
                    reading = "READ_RELEASE" in prompt
                    if summarizing and truncated_focus in prompt:
                        self.chunk({"content": truncated_summary})
                        self.chunk({}, "length")
                    elif summarizing:
                        text = saved_summary if constraint in serialized and token in serialized else "Missing fixture history"
                        self.chunk({"content": text})
                        self.chunk({}, "stop")
                    elif reading and history[-1]["role"] != "tool":
                        self.chunk({"tool_calls": [{
                            "index": 0, "id": "read-" + uuid4().hex, "type": "function",
                            "function": {"name": "read", "arguments": json.dumps({"file_path": str(evidence)})},
                        }]})
                        self.chunk({}, "tool_calls")
                    else:
                        text = history[-1]["content"] if reading else "turn finished"
                        self.chunk({"content": text})
                        self.chunk({}, "stop")
                    self.wfile.write(b"data: [DONE]\n\n")

            gateway = ThreadingHTTPServer(("127.0.0.1", 0), Gateway)
            thread = threading.Thread(target=gateway.serve_forever, daemon=True)
            thread.start()
            env = {
                "NODE_OPTIONS": "--import=" + loader,
                "LLM_PROVIDER": "custom", "LLM_MODEL": "python-compact-fixture",
                "LLM_BASE_URL": "http://127.0.0.1:{}/v1".format(gateway.server_port),
                "LLM_API_KEY": "unused", "WORKSPACE_ROOT": str(root),
                "CCR_USER_CONFIG_DIR": str(root / "user"),
                "CCR_CONFIG_TRUST_STORE": str(root / "trust.json"),
                "CCR_AUTO_MEMORY_EXTRACT": "0",
                "CCR_FAST_MODEL": "",
            }
            options = dict(cwd=temporary, cli=cli, env=env, tools=["Read"])

            async def response(client):
                frames = [frame async for frame in client.receive_response()]
                self.assertEqual(frames[-1]["type"], "result", frames)
                return frames

            async def run():
                async with CCRClient(**options) as client:
                    await client.query("READ_RELEASE. " + constraint)
                    initial = (await response(client))[-1]
                    self.assertIn(token, initial["result"])
                    first_tool_id = next(m["tool_call_id"] for m in requests[-1]
                                         if m["role"] == "tool" and token in m["content"])
                    session_id = initial["session_id"]
                    # Move the constraint and first Read outside the 20-message compaction tail.
                    for i in range(11):
                        await client.query("Record checkpoint {}".format(i))
                        self.assertFalse((await response(client))[-1]["is_error"])
                    await client.query("/compact " + cancelled_focus)
                    self.assertTrue(
                        await asyncio.to_thread(focus_seen.wait, 8),
                        "No request contained the compaction focus",
                    )
                    self.assertEqual(
                        len(summary_requests), 1,
                        "The CLI routed /compact with a focus as a coding prompt",
                    )
                    self.assertIn(cancelled_focus, json.dumps(summary_requests[0]["messages"][-1]["content"]))
                    self.assertFalse(summary_requests[0].get("tools"), "The summarizer may not be offered coding tools")
                    self.assertTrue(await asyncio.to_thread(started.wait, 8), "No summary request")
                    await client.query("Continue the queued task")
                    await client.interrupt()
                    cancelled_frames = await asyncio.wait_for(response(client), 5)
                    cancelled = cancelled_frames[-1]
                    self.assertTrue(cancelled["is_error"], cancelled)
                    self.assertRegex(" ".join(cancelled.get("errors", [])), "(?i)abort|interrupt|cancel")
                    self.assertEqual(cancelled["session_id"], session_id)
                    self.assertFalse(any(f.get("subtype") == "compact_boundary" for f in cancelled_frames))
                    self.assertFalse(late_attempted.is_set())
                    release.set()
                    self.assertTrue(await asyncio.to_thread(late_attempted.wait, 5))
                    queued_frames = await response(client)
                    self.assertFalse(any(f.get("subtype") == "compact_boundary" for f in queued_frames))
                    queued = queued_frames[-1]
                    self.assertFalse(queued["is_error"], queued)
                    self.assertEqual(queued["result"], "turn finished")
                    self.assertEqual(queued["session_id"], session_id)
                    self.assertNotEqual(cancelled["input_id"], queued["input_id"])
                    await client.query("/compact " + truncated_focus)
                    length_frames = await response(client)
                    truncated = length_frames[-1]
                    self.assertTrue(truncated["is_error"], ("Accepted truncated summary", length_frames))
                    self.assertFalse(any(f.get("subtype") == "compact_boundary" for f in length_frames))
                    self.assertEqual(truncated["session_id"], session_id)
                evidence.write_text(replacement, encoding="utf-8")
                async with CCRClient(resume=session_id, **options) as resumed:
                    await resumed.query("READ_RELEASE again after reconnecting")
                    restored = (await response(resumed))[-1]
                    self.assertFalse(restored["is_error"], restored)
                    self.assertEqual(restored["session_id"], session_id)
                    self.assertIn(replacement, restored["result"])
                    restored_input = requests[-2]
                    self.assertTrue(any(m["role"] == "tool" and m.get("tool_call_id") == first_tool_id
                                        and token in m["content"] for m in restored_input))
                    self.assertNotIn(truncated_summary, json.dumps(restored_input))
                    await resumed.query("/compact " + saved_focus)
                    saved_frames = await response(resumed)
                    saved = saved_frames[-1]
                    self.assertFalse(saved["is_error"], saved)
                    self.assertEqual(saved["session_id"], session_id)
                    boundaries = [f for f in saved_frames[:-1] if f.get("subtype") == "compact_boundary"]
                    self.assertEqual(len(boundaries), 1, saved_frames)
                    self.assertEqual(boundaries[0]["input_id"], saved["input_id"])
                    self.assertEqual(boundaries[0]["session_id"], session_id)
                    self.assertIs(boundaries[0]["compact_metadata"]["persisted"], True)
                async with CCRClient(resume=session_id, **options) as compacted:
                    await compacted.query("Continue from the saved release summary")
                    continued = (await response(compacted))[-1]
                    self.assertFalse(continued["is_error"], continued)
                    self.assertEqual(continued["session_id"], session_id)
                inputs = (initial, cancelled, queued, truncated, restored, saved, continued)
                self.assertEqual(len({frame["input_id"] for frame in inputs}), len(inputs))
                return restored_input

            try:
                restored = await asyncio.wait_for(run(), 40)
                self.assertEqual(len(summary_requests), 3)
                summary, truncated_input, completed = (request["messages"] for request in summary_requests)
                self.assertIn(truncated_focus, json.dumps(truncated_input[-1]["content"]))
                self.assertIn(constraint, json.dumps(summary))
                self.assertIn(token, json.dumps(summary))
                self.assertIn(saved_focus, json.dumps(completed[-1]["content"]))
                self.assertTrue(all(not request.get("tools") for request in summary_requests))
                for history in requests:
                    if not is_summary(history):
                        self.assertNotIn(cancelled_focus, json.dumps(history))
                        self.assertNotIn(truncated_focus, json.dumps(history))
                        self.assertNotIn(saved_focus, json.dumps(history))
                # Inspect the actual new process's request before its second Read executes.
                self.assertIn("after reconnecting", json.dumps(restored[-1]["content"]))
                self.assertTrue(any(m["role"] == "user" and constraint in json.dumps(m["content"]) for m in restored))
                self.assertTrue(any(m["role"] == "tool" and token in m["content"] for m in restored))
                self.assertIn("Continue the queued task", json.dumps(restored))
                self.assertNotIn(partial, json.dumps(restored))
                self.assertNotIn(late, json.dumps(restored))
                self.assertNotIn(cancelled_focus, json.dumps(restored))
                latest = json.dumps(requests[-1])
                self.assertIn("Continue from the saved release summary", latest)
                self.assertIn(saved_summary, latest)
                self.assertNotIn(truncated_summary, latest)
                self.assertNotIn(saved_focus, latest)
                self.assertEqual(evidence.read_text(encoding="utf-8"), replacement)
            finally:
                release.set()
                await asyncio.to_thread(gateway.shutdown)
                gateway.server_close()
                thread.join()
