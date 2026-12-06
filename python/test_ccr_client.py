"""Persistent client contract tests; Node fixture, no model credentials needed."""
import asyncio
import json
import os
import signal
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ccr_sdk import CCRClient, _pid_running


FIXTURE = """import readline from 'node:readline';
let model='initial',mode='default',history=[],active=false;
const emit=(value)=>console.log(JSON.stringify(value));
const result=(value,extra={})=>{active=false;emit({type:'result',session_id:'persistent',result:value,...extra});};
for await(const line of readline.createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  if(msg.type==='user') {
    const text=msg.message.content;history.push(text);active=true;
    if(text==='hang') emit({type:'assistant',message:{content:'working'}});
    else if(text==='permission') emit({type:'control_request',request_id:'approval-'+history.length,request:{subtype:'can_use_tool',tool_name:'Write',input:{content:text},permission_suggestions:[]}});
    else if(text==='replayed-permission') {
      const approval=(id,content)=>emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Write',input:{content}}});
      approval('approval-1','stale');
      approval('approval-'+history.length,text);
    }
    else if(text==='cancel-one-permission') {
      for(const id of ['withdrawn','sibling']) emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Write',input:{id}}});
    }
    else if(text==='fail') result('task failed',{is_error:true});
    else if(text==='exit') process.exit(7);
    else if(text==='empty-exit') process.exit(0);
    else if(text==='stderr') {
      await new Promise(resolve=>process.stderr.write('x'.repeat(100000)+'tail-marker',resolve));
      process.exit(9);
    }
    else if(text==='abnormal') {result('partial');process.exit(8);}
    else if(text==='malformed') {
      console.log('banner');console.log('null');
      emit({type:'control_request',request_id:'bad',request:[]});
      emit({type:'control_response',response:'bad'});
      result('survived');
    } else result(JSON.stringify({text,model,mode,history,pid:process.pid}));
  } else if(msg.type==='control_request') {
    const req=msg.request;
    if(req.model==='never-reply') continue;
    const subtype=req.model==='invalid-reply'?'unexpected':'success';
    emit({type:'control_response',response:{subtype,request_id:msg.request_id,response:{}}});
    if(req.subtype==='set_model') model=req.model;
    if(req.model==='withdraw-fixture-approval') {
      for(const id of ['missing','withdrawn','withdrawn']) emit({type:'control_cancel_request',request_id:id});
    }
    if(req.subtype==='set_permission_mode') mode=req.mode;
    if(req.subtype==='interrupt'&&active) result('interrupted',{is_error:true});
  } else if(msg.type==='control_response'&&['withdrawn','sibling'].includes(msg.response.request_id)) {
    result(msg.response.request_id);
  } else if(msg.type==='control_response'&&msg.response.request_id.startsWith('approval-')) {
    if(active) result(JSON.stringify(msg.response));
    else emit({type:'system',subtype:'late_approval'});
  }
}
"""


class ClientProtocolTest(unittest.IsolatedAsyncioTestCase):
    async def test_pid_probe_is_read_only_and_recognizes_process_exit(self):
        for exit_code in (0, 259):
            process = await asyncio.create_subprocess_exec(
                "node", "-e", "console.log('ready');process.stdin.on('data',()=>process.exit(Number(process.argv[1])))", str(exit_code),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            try:
                await asyncio.wait_for(process.stdout.readline(), timeout=5)
                self.assertTrue(_pid_running(process.pid))
                await asyncio.sleep(.05)
                self.assertIsNone(process.returncode)
                self.assertTrue(_pid_running(process.pid))
                process.stdin.write(b"exit\n")
                await process.stdin.drain()
                process.stdin.close()
                await process.wait()
                self.assertFalse(_pid_running(process.pid))
            finally:
                if process.returncode is None:
                    process.kill()
                    await process.wait()

    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = self.directory.name
        self.fixture = Path(self.root, "fixture.mjs")
        self.fixture.write_text(FIXTURE, encoding="utf-8")

    async def asyncTearDown(self):
        self.directory.cleanup()

    def client(self, **kwargs):
        return CCRClient(cli=str(self.fixture), cwd=self.root, **kwargs)

    async def response(self, client):
        return await asyncio.wait_for(self.collect(client.receive_response()), timeout=10)

    async def collect(self, stream):
        return [message async for message in stream]

    async def test_same_process_continues_after_task_failure_and_setting_changes(self):
        async with self.client() as client:
            await client.query("first")
            first = json.loads((await self.response(client))[-1]["result"])
            await client.query("fail")
            self.assertTrue((await self.response(client))[-1]["is_error"])
            await client.set_model("third-party-model")
            await client.set_permission_mode("plan")
            await client.query("next")
            last = json.loads((await self.response(client))[-1]["result"])
            self.assertEqual(first["pid"], last["pid"])
            self.assertEqual(last["history"], ["first", "fail", "next"])
            self.assertEqual((last["model"], last["mode"]), ("third-party-model", "plan"))

    async def test_interrupt_rpc_works_while_response_consumer_is_paused(self):
        async with self.client() as client:
            await client.query("hang")
            stream = client.receive_response()
            try:
                self.assertEqual((await anext(stream))["type"], "assistant")
                await asyncio.wait_for(client.interrupt(), timeout=2)
                remaining = await self.collect(stream)
                self.assertEqual(remaining[-1]["result"], "interrupted")
            finally:
                await stream.aclose()
            await client.query("after-interrupt")
            self.assertIn("after-interrupt", (await self.response(client))[-1]["result"])

    async def test_approval_callback_runs_without_consuming_messages(self):
        seen = []

        async def allow(name, payload, context):
            seen.append((name, payload, context))
            return {"behavior": "allow", "updatedInput": {"content": "approved"}}

        async with self.client(can_use_tool=allow) as client:
            await client.query("permission")
            # Control replies are serviced by the reader while the caller awaits RPC.
            await client.set_model("next-model")
            messages = await self.response(client)
            frame = json.loads(messages[-1]["result"])
            self.assertEqual(frame["response"]["updatedInput"], {"content": "approved"})
            self.assertEqual(seen[0][0], "Write")
            self.assertEqual(len(seen), 1)
            self.assertFalse(any(message["type"].startswith("control_") for message in messages))

    async def test_replayed_approval_id_cannot_claim_the_next_turn(self):
        seen = []

        async def decide(name, payload, context):
            seen.append(payload["content"])
            return {"behavior": "deny", "message": payload["content"]}

        async with self.client(can_use_tool=decide) as client:
            await client.query("permission")
            await self.response(client)
            await client.query("replayed-permission")
            messages = await self.response(client)
            self.assertEqual(seen, ["permission", "replayed-permission"])
            self.assertEqual(json.loads(messages[-1]["result"])["request_id"], "approval-2")
            self.assertEqual([message["message"] for message in messages
                              if message.get("subtype") == "invalid_protocol_message"],
                             ["Duplicate control request: approval-1"])

    async def test_cancels_one_approval_before_the_result_and_ignores_its_late_decision(self):
        started, cancelled = asyncio.Event(), asyncio.Event()

        async def approve(name, payload, context):
            if payload["id"] == "withdrawn":
                started.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    cancelled.set()
            else:
                await cancelled.wait()
            return {"behavior": "allow"}

        async with self.client(can_use_tool=approve) as client:
            await client.query("cancel-one-permission")
            await asyncio.wait_for(started.wait(), 3.5)
            await client.set_model("withdraw-fixture-approval")
            messages = await asyncio.wait_for(self.response(client), 3.5)
            self.assertEqual(messages[-1]["result"], "sibling")
            self.assertFalse(any(message["type"].startswith("control_") or message.get("is_error")
                                 for message in messages))

    async def test_interrupted_approval_is_cancelled_and_next_approval_works(self):
        started, cancelled = asyncio.Event(), asyncio.Event()
        calls = 0

        async def approve(name, payload, context):
            nonlocal calls
            calls += 1
            if calls == 1:
                started.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    cancelled.set()
                    # A callback swallowing cancellation must not send stale approval.
                    return {"behavior": "allow"}
            return {"behavior": "deny", "message": "second turn"}

        async with self.client(can_use_tool=approve) as client:
            await client.query("permission")
            await asyncio.wait_for(started.wait(), timeout=5)
            await client.interrupt()
            self.assertEqual((await self.response(client))[-1]["result"], "interrupted")
            await asyncio.wait_for(cancelled.wait(), timeout=2)
            await client.query("permission")
            messages = await self.response(client)
            self.assertFalse(any(message.get("subtype") == "late_approval" for message in messages))
            self.assertEqual(json.loads(messages[-1]["result"])["response"]["behavior"], "deny")

    async def test_interrupt_ack_suppresses_old_approval_before_legacy_result(self):
        self.fixture.write_text("""import readline from 'node:readline';
const emit = frame => console.log(JSON.stringify(frame));
const approve = id => emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Write',input:{id}}});
const decisions = [];
for await (const line of readline.createInterface({input:process.stdin})) {
  const message = JSON.parse(line);
  if (message.type==='user') approve('pre-interrupt');
  if (message.request?.subtype==='interrupt') {
    emit({type:'control_response',response:{subtype:'success',request_id:message.request_id,response:{}}});
    approve('post-interrupt');
  }
  if (message.type==='control_response') {
    decisions.push(message.response.request_id);
    if (message.response.request_id==='post-interrupt') {
      emit({type:'result',subtype:'error_during_execution',is_error:true,result:JSON.stringify(decisions)});
    }
  }
}
""", encoding="utf-8")
        started, cancelled, release, decided = (asyncio.Event() for _ in range(4))

        async def approve(name, payload, context):
            if payload["id"] == "pre-interrupt":
                started.set()
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    cancelled.set()
                    await release.wait()
                decided.set()
            else:
                await decided.wait()
            return {"behavior": "allow"}

        async with self.client(can_use_tool=approve) as client:
            await client.query("wait for interrupted approval")
            await asyncio.wait_for(started.wait(), timeout=5)
            await client.interrupt()
            release.set()
            messages = await self.response(client)
            self.assertTrue(messages[-1]["is_error"])
            self.assertEqual(json.loads(messages[-1]["result"]), ["post-interrupt"])
            self.assertTrue(cancelled.is_set())

    async def test_rpc_timeout_and_invalid_reply_leave_session_usable(self):
        # Also runs alongside real CLI tests: leave startup/scheduling headroom
        # while still requiring an unresponsive RPC to time out and recover.
        async with self.client(control_timeout=2) as client:
            with self.assertRaisesRegex(TimeoutError, "set_model"):
                await client.set_model("never-reply")
            with self.assertRaisesRegex(RuntimeError, "subtype"):
                await client.set_model("invalid-reply")
            await client.set_model("recovered")
            await client.query("ready")
            self.assertEqual(json.loads((await self.response(client))[-1]["result"])["model"], "recovered")

    async def test_rpc_timeout_includes_stdin_backpressure_and_ignores_late_reply(self):
        release = Path(self.root, "release-stdin")
        self.fixture.write_text("""import { existsSync } from 'node:fs';
import readline from 'node:readline';

const emit = (frame) => console.log(JSON.stringify(frame));
emit({type:'system',subtype:'stdin-paused'});
while (!existsSync('release-stdin')) await new Promise(resolve => setTimeout(resolve, 10));

let interruptId;
let model = 'initial';
for await (const line of readline.createInterface({input:process.stdin})) {
  const frame = JSON.parse(line);
  if (frame.type === 'user') {
    const result = frame.message.content === 'next' ? model : 'buffered prompt';
    emit({type:'result',input_id:frame.input_id,result});
  } else if (frame.request.subtype === 'interrupt') {
    interruptId = frame.request_id;
  } else if (frame.request.subtype === 'set_model') {
    if (!interruptId) throw new Error('Expected the buffered interrupt frame');
    emit({type:'control_response',response:{subtype:'error',request_id:interruptId,error:'late reply'}});
    model = frame.request.model;
    emit({type:'control_response',response:{subtype:'success',request_id:frame.request_id}});
  }
}
""", encoding="utf-8")
        async with self.client(control_timeout=.5) as client:
            frames = client.receive_messages()
            try:
                ready = await asyncio.wait_for(anext(frames), timeout=5)
                self.assertEqual(ready["subtype"], "stdin-paused")
            finally:
                await frames.aclose()

            sending = asyncio.create_task(client.query("x" * (8 * 1024 * 1024)))
            try:
                await asyncio.sleep(0)  # Enqueue more than the pipe can buffer.
                self.assertFalse(sending.done())
                with self.assertRaisesRegex(TimeoutError, "Control request interrupt timed out"):
                    await asyncio.wait_for(client.interrupt(), timeout=3)
                self.assertFalse(sending.done())
            finally:
                release.touch()
                await asyncio.wait_for(sending, timeout=5)

            self.assertEqual((await self.response(client))[-1]["result"], "buffered prompt")
            await client.set_model("recovered")
            await client.query("next")
            self.assertEqual((await self.response(client))[-1]["result"], "recovered")

    async def test_malformed_nested_frames_are_diagnostics_and_reading_continues(self):
        async with self.client() as client:
            await client.query("malformed")
            messages = await self.response(client)
            self.assertEqual(messages[-1]["result"], "survived")
            self.assertEqual(sum(message.get("subtype") == "invalid_protocol_message" for message in messages), 3)
            json.dumps(messages)

    async def test_disconnect_rejects_pending_rpc_and_waits_for_process_exit(self):
        client = self.client()
        await client.connect()
        process = client._process
        request = asyncio.create_task(client.set_model("never-reply"))
        await asyncio.sleep(0)
        await client.disconnect()
        with self.assertRaisesRegex(RuntimeError, "closed"):
            await request
        self.assertIsNotNone(process.returncode)
        await client.disconnect()
        with self.assertRaisesRegex(RuntimeError, "connect|closed"):
            await client.query("late")

    async def test_stdout_eof_releases_approval_and_rpc_while_consumer_is_paused(self):
        fixture = Path(self.root, "half-close.py")
        fixture.write_text("""import json, os, sys, threading
from pathlib import Path

def emit(frame):
    print(json.dumps(frame), flush=True)

for line in sys.stdin:
    msg = json.loads(line)
    if msg["type"] == "user":
        emit({"type": "control_request", "request_id": "approval", "request": {
            "subtype": "can_use_tool", "tool_name": "Edit", "input": {}}})
        emit({"type": "assistant", "message": {"content": "waiting for approval"}})
    elif msg.get("request", {}).get("subtype") == "set_model":
        print("legacy diagnostic before stdout closed", flush=True)
        os.close(1)
    elif msg["type"] == "control_response":
        Path("late-approval").write_text("approval outlived stdout")
threading.Event().wait()
""", encoding="utf-8")
        spawn = asyncio.create_subprocess_exec

        async def spawn_fixture(executable, *args, **kwargs):
            if executable == "node" and args[0] == str(self.fixture):
                # CPython's os.close delivers real EOF on the inherited pipe
                # on Windows, where Node's stdout wrapper retains a handle.
                return await spawn(sys.executable, str(fixture), *args[1:], **kwargs)
            return await spawn(executable, *args, **kwargs)

        started, cancelled = asyncio.Event(), asyncio.Event()

        async def approve(_name, _payload, _context):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
            return {"behavior": "allow"}

        with patch.object(asyncio, "create_subprocess_exec", new=spawn_fixture):
            async with self.client(can_use_tool=approve) as client:
                await client.query("pending")
                messages = client.receive_messages()
                try:
                    first = await asyncio.wait_for(anext(messages), timeout=5)
                    self.assertEqual(first["type"], "assistant")
                    await asyncio.wait_for(started.wait(), timeout=2)
                    # The peer closes stdout while processing this RPC and
                    # keeps running even after receiving shutdown or EOF.
                    with self.assertRaisesRegex(RuntimeError, "closed before.*control response"):
                        await asyncio.wait_for(client.set_model("close-output"), timeout=2)
                    await asyncio.wait_for(cancelled.wait(), timeout=2)
                    with self.assertRaisesRegex(RuntimeError, "output is closed"):
                        await client.query("late")
                    await asyncio.wait_for(client._process.wait(), timeout=8)
                    self.assertFalse(Path(self.root, "late-approval").exists())
                    diagnostic = await anext(messages)
                    self.assertEqual(diagnostic["subtype"], "non_json_stdout")
                    self.assertIn("legacy diagnostic", diagnostic["message"])
                    self.assertEqual((await anext(messages))["subtype"], "abnormal_exit")
                    with self.assertRaisesRegex(RuntimeError, r"before all query results \(0/1\)"):
                        await asyncio.wait_for(anext(messages), timeout=2)
                finally:
                    await messages.aclose()

    async def test_disconnect_allows_cli_eof_cleanup_before_termination(self):
        self.fixture.write_text(FIXTURE + """
await new Promise(resolve=>setTimeout(resolve,50));
const fs=await import('node:fs');
fs.writeFileSync('graceful-exit','finished');
""", encoding="utf-8")
        async with self.client() as client:
            await client.query("done")
            await self.response(client)
        self.assertEqual(Path(self.root, "graceful-exit").read_text(), "finished")

    async def test_disconnect_escalates_when_cli_ignores_eof_and_sigterm(self):
        self.fixture.write_text("process.on('SIGTERM',()=>{});setInterval(()=>{},1000);\n" + FIXTURE, encoding="utf-8")
        async with self.client() as client:
            await client.query("done")
            await self.response(client)
            process = client._process
        self.assertIsNotNone(process.returncode)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux procfs")
    async def test_disconnect_waits_for_signalled_leaf_after_cli_exit(self):
        self.fixture.write_text("""import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import readline from 'node:readline';
const leaf=spawn(process.env.LEAF_PYTHON,['leaf.py'],{stdio:'ignore'});
for await(const line of readline.createInterface({input:process.stdin})) {
  if(JSON.parse(line).type!=='user') continue;
  while(!existsSync('leaf.beat')) await new Promise(resolve=>setTimeout(resolve,10));
  console.log(JSON.stringify({type:'system',subtype:'leaf_ready',pid:leaf.pid}));
}
""", encoding="utf-8")
        heartbeat = Path(self.root, "leaf.beat")
        Path(self.root, "leaf.py").write_text("""
import ctypes, time
from pathlib import Path
assert ctypes.CDLL(None).prctl(15, b"leaf) \\xfftest", 0, 0, 0) == 0
while True:
    with Path("leaf.beat").open("ab") as beat:
        beat.write(b".")
    time.sleep(.02)
""", encoding="utf-8")
        client = self.client(env={"LEAF_PYTHON": sys.executable})
        await client.connect()
        leaf_pid = None
        delivery = None
        kill = os.kill

        def leaf_running():
            try:
                stat = Path(f"/proc/{leaf_pid}/stat").read_bytes()
            except FileNotFoundError:
                return False
            return stat.rsplit(b") ", 1)[1][:1] not in (b"Z", b"X")

        async def deliver_after_cli_exit():
            await asyncio.wait_for(client._process.wait(), timeout=3)
            await asyncio.sleep(.2)
            kill(leaf_pid, signal.SIGKILL)

        def delay_leaf_signal(pid, sig):
            nonlocal delivery
            if pid == leaf_pid and sig == signal.SIGKILL and delivery is None:
                delivery = asyncio.create_task(deliver_after_cli_exit())
            else:
                kill(pid, sig)

        try:
            await client.query("start")
            messages = client.receive_messages()
            try:
                ready = await asyncio.wait_for(anext(messages), timeout=5)
            finally:
                await messages.aclose()
            self.assertEqual(ready["subtype"], "leaf_ready")
            leaf_pid = ready["pid"]
            self.assertIn(b"(leaf) \xfftest) ", Path(f"/proc/{leaf_pid}/stat").read_bytes())
            with patch("ccr_sdk.os.kill", side_effect=delay_leaf_signal):
                await client.disconnect()
            self.assertIsNotNone(delivery, "native cleanup did not signal the owned leaf")
            self.assertTrue(delivery.done(), "disconnect returned while the owned leaf was still running")
            await delivery
            self.assertFalse(leaf_running())
            before = heartbeat.read_bytes()
            await asyncio.sleep(.1)
            self.assertEqual(heartbeat.read_bytes(), before)
        finally:
            if delivery is not None:
                delivery.cancel()
                await asyncio.gather(delivery, return_exceptions=True)
            if leaf_pid is not None and leaf_running():
                try:
                    kill(leaf_pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            await client.disconnect()

    async def test_disconnect_does_not_drain_queued_work_when_results_are_pending(self):
        self.fixture.write_text("""import fs from 'node:fs';import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  const frame=JSON.parse(line);
  if(frame.type==='user'&&frame.message.content==='queued')
    console.log(JSON.stringify({type:'system',subtype:'queued_received',pid:process.pid}));
}
await new Promise(resolve=>setTimeout(resolve,100));
fs.writeFileSync('queued-effect','executed after cancellation');
""", encoding="utf-8")
        async with self.client() as client:
            await client.query("first")
            await client.query("queued")
            messages = client.receive_messages()
            try:
                queued = await asyncio.wait_for(anext(messages), timeout=5)
                self.assertEqual(queued["subtype"], "queued_received")
                pid = queued["pid"]
            finally:
                await messages.aclose()
        self.assertFalse(_pid_running(pid))
        await asyncio.sleep(.15)
        self.assertFalse(Path(self.root, "queued-effect").exists())

    async def test_disconnect_does_not_invoke_approval_received_after_shutdown(self):
        release = Path(self.root, "finish-shutdown")
        self.fixture.write_text("""import { existsSync } from 'node:fs';
import readline from 'node:readline';

const emit = (frame) => console.log(JSON.stringify(frame));
for await (const line of readline.createInterface({input:process.stdin})) {
  const frame = JSON.parse(line);
  if (frame.type === 'user') emit({type:'system',subtype:'query-pending'});
  else if (frame.type === 'control_request' && frame.request.subtype === 'shutdown') {
    emit({type:'control_request',request_id:'late-approval',request:{subtype:'can_use_tool',tool_name:'Write'}});
    emit({type:'system',subtype:'late-approval-sent'});
    while (!existsSync('finish-shutdown')) await new Promise(resolve => setTimeout(resolve, 10));
    process.stdin.destroy();
    break;
  }
}
""", encoding="utf-8")
        approvals = []

        async def approve(name, _payload, _context):
            approvals.append(name)
            return {"behavior": "allow"}

        async with self.client(can_use_tool=approve) as client:
            await client.query("pending")
            frames = client.receive_messages()
            try:
                ready = await asyncio.wait_for(anext(frames), timeout=5)
                self.assertEqual(ready["subtype"], "query-pending")
                closing = asyncio.create_task(client.disconnect())
                try:
                    late = await asyncio.wait_for(anext(frames), timeout=5)
                    self.assertEqual(late["subtype"], "late-approval-sent")
                finally:
                    release.touch()
                    await asyncio.wait_for(closing, timeout=5)
            finally:
                await frames.aclose()
            self.assertEqual(approvals, [])

    async def test_multiple_queued_queries_finish_input_after_all_results(self):
        async with self.client() as client:
            await client.query("one")
            await client.query("two")
            await client.finish()
            messages = await asyncio.wait_for(self.collect(client.receive_messages()), timeout=10)
            results = [json.loads(message["result"])["text"] for message in messages if message["type"] == "result"]
            self.assertEqual(results, ["one", "two"])

    async def test_duplicate_and_late_results_do_not_complete_the_next_query(self):
        fixture = """import readline from 'node:readline';
const emit=frame=>console.log(JSON.stringify(frame));
const tagged=MODE;
if(tagged) emit({type:'system',subtype:'init',capabilities:{result_input_id:true}});
const inputs=[];
for await(const line of readline.createInterface({input:process.stdin})) {
  inputs.push(JSON.parse(line));
  if(inputs.length!==2) continue;
  const first={type:'result',uuid:'first-frame',result:'first',...(tagged&&{input_id:inputs[0].input_id})};
  if(tagged) emit({type:'result',input_id:inputs[1].input_id,result:'out of order'});
  emit(first);
  emit({...first,uuid:tagged?'duplicate-with-new-uuid':first.uuid});
  if(tagged) emit({type:'result',error_scope:'session',is_error:true,input_id:inputs[1].input_id,result:'contradictory session error'});
  if(tagged) emit({type:'result',result:'untagged'});
  process.stdin.destroy();
  break;
}
"""
        for mode in ("true", "false"):
            with self.subTest(correlated=mode):
                self.fixture.write_text(fixture.replace("MODE", mode), encoding="utf-8")
                async with self.client() as client:
                    await client.query("first")
                    await client.query("second")
                    await client.finish()
                    messages = []
                    async def collect():
                        async for message in client.receive_messages():
                            messages.append(message)
                    with self.assertRaisesRegex(RuntimeError, "before all query results \\(1/2\\)"):
                        await asyncio.wait_for(collect(), timeout=5)
                    self.assertEqual([m["result"] for m in messages if m["type"] == "result"], ["first"])
                    self.assertEqual(sum(m.get("subtype") == "invalid_protocol_message" for m in messages),
                                     4 if mode == "true" else 1)

    async def test_session_failure_rejects_new_input_and_late_approval(self):
        self.fixture.write_text("""import readline from 'node:readline';
const emit=frame=>console.log(JSON.stringify(frame));
for await(const line of readline.createInterface({input:process.stdin})) {
  const frame=JSON.parse(line);
  if(frame.request?.subtype==='shutdown') process.exit(0);
  if(frame.type==='user') emit({type:'system',subtype:'ready'});
  if(frame.request?.subtype!=='set_permission_mode') continue;
  emit({type:'result',error_scope:'session',is_error:true,result:'session failed'});
  emit({type:'control_request',request_id:'late',request:{subtype:'can_use_tool',tool_name:'Read'}});
  emit({type:'system',subtype:'after_failure'});
}
""", encoding="utf-8")
        approvals = []

        async def approve(name, _input, _context):
            approvals.append(name)
            return {"behavior": "deny", "message": "test"}

        async with self.client(can_use_tool=approve) as client:
            await client.query("first")
            messages = client.receive_messages()
            try:
                self.assertEqual((await asyncio.wait_for(anext(messages), timeout=5))["subtype"], "ready")
                with self.assertRaisesRegex(RuntimeError, "CLI session failed before the control response arrived"):
                    await asyncio.wait_for(client.set_permission_mode("default"), timeout=5)
                self.assertEqual((await asyncio.wait_for(anext(messages), timeout=5))["error_scope"], "session")
                diagnostic = await asyncio.wait_for(anext(messages), timeout=5)
                self.assertEqual(diagnostic["subtype"], "invalid_protocol_message")
                self.assertEqual((await asyncio.wait_for(anext(messages), timeout=5))["subtype"], "after_failure")
                with self.assertRaises(StopAsyncIteration):
                    await asyncio.wait_for(anext(messages), timeout=3)
            finally:
                await messages.aclose()
            self.assertEqual(approvals, [])
            await client.finish()
            with self.assertRaisesRegex(RuntimeError, "CLI session failed"):
                await client.query("late")
            with self.assertRaisesRegex(RuntimeError, "CLI session failed"):
                await client.set_model("another-model")

    async def test_session_failure_reaps_the_cli_while_the_consumer_is_paused(self):
        self.fixture.write_text("""import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  if(JSON.parse(line).type==='user')
    console.log(JSON.stringify({type:'result',error_scope:'session',is_error:true,result:'fatal'}));
}
""", encoding="utf-8")
        async with self.client() as client:
            await client.query("start")
            result = (await self.response(client))[-1]
            self.assertEqual(result["error_scope"], "session")
            await asyncio.wait_for(client._process.wait(), timeout=5)
            tail = await asyncio.wait_for(self.collect(client.receive_messages()), timeout=5)
            self.assertEqual([message["subtype"] for message in tail], ["abnormal_exit"])

    async def test_cancelling_send_after_write_keeps_result_ownership(self):
        async with self.client() as client:
            written = asyncio.Event()
            original_drain = client._drain
            async def park_drain(_stream):
                written.set()
                await asyncio.Event().wait()
            client._drain = park_drain
            sending = asyncio.create_task(client.query("sent"))
            await asyncio.wait_for(written.wait(), timeout=5)
            sending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await sending
            client._drain = original_drain
            first = (await self.response(client))[-1]
            self.assertEqual(json.loads(first["result"])["text"], "sent")
            await client.query("next")
            second = (await self.response(client))[-1]
            self.assertEqual(json.loads(second["result"])["history"], ["sent", "next"])

    async def test_process_failure_reaches_consumer_and_pending_controls(self):
        async with self.client() as client:
            pending = asyncio.create_task(client.set_model("never-reply"))
            await asyncio.sleep(0)
            await client.query("exit")
            with self.assertRaisesRegex(RuntimeError, "exited 7"):
                await self.response(client)
            with self.assertRaisesRegex(RuntimeError, "closed"):
                await pending

    async def test_success_result_followed_by_bad_exit_emits_diagnostic(self):
        async with self.client() as client:
            await client.query("abnormal")
            messages = await asyncio.wait_for(self.collect(client.receive_messages()), timeout=10)
            self.assertEqual(messages[0]["result"], "partial")
            self.assertEqual(messages[-1]["subtype"], "abnormal_exit")

    async def test_clean_exit_with_missing_result_is_not_silent_success(self):
        async with self.client() as client:
            await client.query("empty-exit")
            with self.assertRaisesRegex(RuntimeError, "before all query results"):
                await self.response(client)

    async def test_stderr_is_drained_but_only_tail_is_retained(self):
        # Force an asynchronous pipe write on every platform. An immediate
        # process.exit() must not let this fixture pretend the tail was sent.
        self.fixture.write_text("""const writeStderr=process.stderr.write.bind(process.stderr);
process.stderr.write=(chunk,callback)=>{
  setTimeout(()=>writeStderr(chunk,callback),20);
  return false;
};
""" + FIXTURE, encoding="utf-8")
        async with self.client() as client:
            await client.query("stderr")
            with self.assertRaisesRegex(RuntimeError, "tail-marker") as caught:
                await self.response(client)
            self.assertTrue(str(caught.exception).endswith("tail-marker"))
            self.assertEqual(len(str(caught.exception)), len("CCR exited 9: ") + 8000)

    async def test_competing_consumer_is_rejected_without_stealing_the_response(self):
        async with self.client() as client:
            await client.query("hang")
            first = client.receive_response()
            try:
                self.assertEqual((await anext(first))["type"], "assistant")
                other = client.receive_response()
                with self.assertRaisesRegex(RuntimeError, "one message consumer"):
                    await anext(other)
                await client.interrupt()
                self.assertEqual((await self.collect(first))[-1]["result"], "interrupted")
            finally:
                await first.aclose()


if __name__ == "__main__":
    unittest.main()
