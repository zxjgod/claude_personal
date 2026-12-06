"""Self-contained protocol tests for ccr_sdk (run: python python/test_ccr_sdk.py).

Uses a Node fixture CLI speaking the stream-json control protocol, so no
model provider or built dist is required. Node must be on PATH.
"""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ccr_sdk import CCRClient, query

PERMISSION_FIXTURE = """import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    console.log(JSON.stringify({type:'control_request',request_id:'perm-1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'ls'},permission_suggestions:[]}}));
  } else if (msg.type === 'control_response') {
    console.log(JSON.stringify({type:'result',session_id:'fixture',result:JSON.stringify(msg.response.response ?? msg.response)}));
  }
}
"""

PLAIN_FIXTURE = """import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    console.log(JSON.stringify({type:'result',session_id:'fixture',result:msg.message.content,argv:process.argv.slice(2),model:process.env.LLM_MODEL}));
  }
}
"""


class SdkProtocolTest(unittest.IsolatedAsyncioTestCase):
    async def test_permission_roundtrip(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Path(root) / "fixture.mjs"
            fixture.write_text(PERMISSION_FIXTURE, encoding="utf-8")
            seen = []

            async def allow(tool_name, tool_input, context):
                seen.append((tool_name, tool_input, context.get("request_id")))
                return {"behavior": "allow", "updatedInput": {"command": "pwd"}}

            messages = [m async for m in query(
                "go", cwd=root, cli=str(fixture), can_use_tool=allow)]
            self.assertEqual(seen, [("Bash", {"command": "ls"}, "perm-1")])
            self.assertFalse(any(m.get("type") in ("control_request", "control_response")
                                 for m in messages))
            result = next(m for m in messages if m.get("type") == "result")
            self.assertEqual(json.loads(result["result"]),
                             {"behavior": "allow", "updatedInput": {"command": "pwd"}})

    async def test_callback_error_fails_closed(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Path(root) / "fixture.mjs"
            fixture.write_text(PERMISSION_FIXTURE, encoding="utf-8")

            async def explode(tool_name, tool_input, context):
                raise RuntimeError("callback exploded")

            messages = [m async for m in query(
                "go", cwd=root, cli=str(fixture), can_use_tool=explode)]
            result = next(m for m in messages if m.get("type") == "result")
            frame = json.loads(result["result"])
            self.assertEqual(frame["subtype"], "error")
            self.assertIn("callback exploded", frame["error"])

    async def test_query_and_client_forward_directory_and_inline_agent_arguments(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Path(root) / "fixture.mjs"
            fixture.write_text(PLAIN_FIXTURE, encoding="utf-8")
            directories = [str(Path(root, "secondary checkout")), "other, checkout"]
            agents = {
                "reviewer": {"description": "审阅", "prompt": 'Check "a b".\nReport findings.', "tools": ["Read"]},
                "helper": {"description": "Another agent", "systemPrompt": r"Keep this path: C:\work"},
            }
            base_args = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--max-turns", "8"]
            for extra in ({}, {"additional_directories": []}, {"additional_directories": directories},
                          {"agents": agents}, {"resume": "prior-session", "agents": agents, "additional_directories": directories},
                          {"resume": "prior-session"}, {"agents": {}}):
                options = dict(cwd=root, cli=str(fixture), model="module-model", **extra)
                one_shot = [message async for message in query("hello", **options)]
                async with CCRClient(**options) as client:
                    await client.query("hello")
                    persistent = [message async for message in client.receive_response()]
                expected = base_args.copy()
                if "resume" in extra:
                    expected.extend(["--resume", extra["resume"]])
                if "agents" in extra:
                    expected.extend(["--agents", extra["agents"]])
                expected.extend(arg for directory in extra.get("additional_directories", ())
                                for arg in ("--add-dir", directory))
                for messages in (one_shot, persistent):
                    result = next(message for message in messages if message.get("type") == "result")
                    self.assertEqual(result["result"], "hello")
                    self.assertEqual(result["model"], "module-model")
                    argv = result["argv"]
                    if "--agents" in argv:
                        index = argv.index("--agents") + 1
                        argv[index] = json.loads(argv[index])
                    self.assertEqual(argv, expected)

    async def test_native_executable_receives_stream_json_flags_and_model(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Path(root, "reference cli.mjs")
            fixture.write_text("#!/usr/bin/env node\n" + PLAIN_FIXTURE, encoding="utf-8")
            fixture.chmod(0o755)
            target = str(fixture)
            launch = asyncio.create_subprocess_exec
            async def fixture_launch(program, *args, **kwargs):
                self.assertEqual(program, target)
                # Windows does not dispatch shebang fixtures. Run the same protocol
                # peer there after checking the executable passed to the OS API.
                if os.name == "nt":
                    return await launch("node", program, *args, **kwargs)
                return await launch(program, *args, **kwargs)

            options = dict(cwd=root, cli="unused module.js", cli_executable=target,
                           model="review model", max_turns=3, resume="saved-session", tools=["Read"],
                           additional_directories=["secondary checkout"])
            with patch("ccr_sdk.asyncio.create_subprocess_exec", side_effect=fixture_launch):
                one_shot = [m async for m in query("hello", **options)]
                async with CCRClient(**options) as client:
                    await client.query("hello")
                    persistent = [m async for m in client.receive_response()]
            expected = ["--print", "--verbose", "--input-format", "stream-json",
                        "--output-format", "stream-json", "--max-turns", "3", "--resume",
                        "saved-session", "--model", "review model", "--tools", "Read",
                        "--add-dir", "secondary checkout"]
            for messages in (one_shot, persistent):
                result = next(m for m in messages if m["type"] == "result")
                self.assertEqual(result["result"], "hello")
                self.assertEqual(result["argv"], expected)
                self.assertEqual(result["model"], "review model")

    async def test_noise_and_invalid_envelopes_are_serializable_diagnostics(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Path(root) / "fixture.mjs"
            fixture.write_text("""import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  if (JSON.parse(line).type==='user') {
    console.log('diagnostic');
    for(const value of [null,[],"banner",{foo:"bar"}]) console.log(JSON.stringify(value));
    console.log(JSON.stringify({type:'result',result:'survived'}));
  }
}
""", encoding="utf-8")
            messages = [message async for message in query("go", cwd=root, cli=str(fixture))]
            json.dumps(messages)
            noise = next(message for message in messages if message.get("subtype") == "non_json_stdout")
            self.assertIsInstance(noise["message"], str)
            self.assertEqual(sum(message.get("subtype") == "invalid_protocol_message" for message in messages), 4)
            self.assertEqual(messages[-1]["result"], "survived")

    async def test_result_cancels_a_pending_permission_before_consumer_resumes(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = Path(root) / "fixture.mjs"
            fixture.write_text("""import fs from 'node:fs';
import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  if (msg.type==='user') {
    console.log(JSON.stringify({type:'control_request',request_id:'p',request:{subtype:'can_use_tool',tool_name:'Write',input:{}}}));
    const poll=setInterval(()=>{if(fs.existsSync('callback-started')) {
      clearInterval(poll); console.log(JSON.stringify({type:'result',result:'ended'}));
    }},5);
  }
}
""", encoding="utf-8")
            cancelled = asyncio.Event()

            async def pending(tool_name, tool_input, context):
                Path(root, "callback-started").write_text("ready", encoding="utf-8")
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()

            stream = query("go", cwd=root, cli=str(fixture), can_use_tool=pending)
            try:
                message = await asyncio.wait_for(anext(stream), timeout=10)
                self.assertEqual(message["type"], "result")
                # Let task cancellation run while the query generator stays
                # paused at yield, before aclose performs final cleanup.
                await asyncio.sleep(0)
                self.assertTrue(cancelled.is_set())
            finally:
                await stream.aclose()


if __name__ == "__main__":
    unittest.main()
