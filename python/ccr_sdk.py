"""Async local CCR interface using its streaming CLI protocol (Python 3.10+)."""
import asyncio
import json
import os
import re
import signal
import sys
from collections import deque
from collections.abc import Iterable
from pathlib import Path
from typing import AsyncIterator, Awaitable, Callable, Optional, Dict, Any
from uuid import uuid4

STREAM_LINE_LIMIT = 16 * 1024 * 1024
CanUseTool = Callable[[str, Dict[str, Any], Dict[str, Any]], Awaitable[Dict[str, Any]]]
Prompt = str | list[dict[str, Any]]
_END = object()


def _pid_running(pid: int) -> bool:
    if os.name == "nt":
        # os.kill(pid, 0) is not a read-only Windows probe in Python.
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CloseHandle.restype = wintypes.BOOL
        handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return ctypes.get_last_error() not in (87, 1168)
        try:
            return kernel.WaitForSingleObject(handle, 0) != 0
        finally:
            kernel.CloseHandle(handle)
    if sys.platform == "linux":
        try:
            stat = Path("/proc", str(pid), "stat").read_bytes()
            # The process name can contain parentheses and arbitrary bytes.
            # Zombies still accept signal 0 while awaiting reaping.
            if stat.rpartition(b") ")[2][:2] in (b"Z ", b"X "):
                return False
        except OSError:
            pass  # Fall back to a read-only signal probe if procfs is unavailable.
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


async def _wait_for_processes_to_stop(pids: Iterable[int]) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + 1
    running = [pid for pid in pids if _pid_running(pid)]
    while running:
        remaining = deadline - loop.time()
        if remaining <= 0:
            return False
        await asyncio.sleep(min(.02, remaining))
        running = [pid for pid in running if _pid_running(pid)]
    return True


class CCRClient:
    """One persistent local CLI session. Use ``async with`` to own its lifetime.

    ``query`` queues a turn; ``receive_response`` reads through its result.
    A background reader services approvals and RPCs independently of consumers.
    A can_use_tool callback receives the CLI approval's request_id in its context.
    Only one message iterator may be active at a time. After ``finish`` no new
    prompts are accepted; stdin closes once every queued turn has a result.
    A disconnected client is terminal: create another client to reconnect.
    cli_executable selects a stream-json executable directly. Otherwise cli
    selects a JavaScript module to launch with Node.
    """

    def __init__(self, *, cwd: Optional[str] = None,
                 env: Optional[Dict[str, str]] = None, model: Optional[str] = None,
                 max_turns: int = 8, resume: Optional[str] = None,
                 agents: Optional[dict[str, dict[str, Any]]] = None,
                 can_use_tool: Optional[CanUseTool] = None,
                 tools: Optional[list[str]] = None,
                 additional_directories: Optional[list[str]] = None,
                 cli: Optional[str] = None, cli_executable: Optional[str] = None,
                 control_timeout: float = 60):
        if control_timeout <= 0:
            raise ValueError("control_timeout must be positive")
        self._cwd, self._env, self._model = cwd, env, model
        self._max_turns, self._resume = max_turns, resume
        self._agents_json = None if agents is None else json.dumps(agents, separators=(",", ":"))
        self._tools = None if tools is None else ",".join(tools)
        self._additional_directories = tuple(additional_directories or ())
        self._can_use_tool, self._cli = can_use_tool, cli
        self._cli_executable = cli_executable
        self._control_timeout = control_timeout
        self._process = None
        self._reader_task = None
        self._stderr_task = None
        self._stop_task = None
        self._stderr = b""
        self._messages = asyncio.Queue()
        self._pending = {}
        self._permissions = {}
        self._cancelled_permissions = set()
        self._seen_control_requests = set()
        self._sequence = 0
        self._sent = 0
        self._results = 0
        self._pending_inputs = deque()
        self._finished_input = False
        self._closing = False
        self._closed = False
        self._reader_done = False
        self._output_closed = False
        self._session_failed = False
        self._receiving = False
        self._failure = None

    async def __aenter__(self):
        await self.connect()
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        await self.disconnect()

    async def connect(self) -> None:
        if self._process is not None or self._closed:
            raise RuntimeError("CCR client already connected or closed")
        if self._cli_executable is not None:
            args = [self._cli_executable, "--print", "--verbose"]
        else:
            cli_path = Path(self._cli) if self._cli else Path(__file__).resolve().parent.parent / "dist" / "cli.js"
            args = ["node", str(cli_path), "--print"]
        args.extend(["--input-format", "stream-json", "--output-format", "stream-json",
                     "--max-turns", str(self._max_turns)])
        if self._resume is not None:
            if not self._resume or self._resume.startswith("-"):
                args.append(f"--resume={self._resume}")
            else:
                args.extend(["--resume", self._resume])
        if self._cli_executable is not None and self._model:
            args.extend(["--model", self._model])
        if self._agents_json is not None:
            args.extend(["--agents", self._agents_json])
        if self._tools is not None:
            args.extend(["--tools", self._tools])
        for directory in self._additional_directories:
            args.extend(["--add-dir", directory])
        if self._can_use_tool is not None:
            args.extend(["--permission-prompt-tool", "stdio"])
        config = dict(os.environ)
        config.update(self._env or {})
        if self._model:
            config["LLM_MODEL"] = self._model
        kwargs = {"creationflags": 0x08000000} if os.name == "nt" else {}
        self._process = await asyncio.create_subprocess_exec(
            *args, cwd=self._cwd, env=config, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            limit=STREAM_LINE_LIMIT, **kwargs)
        self._stderr_task = asyncio.create_task(self._read_stderr())
        self._reader_task = asyncio.create_task(self._read())

    def _require_open(self) -> None:
        if self._session_failed:
            raise RuntimeError("CLI session failed")
        if self._output_closed:
            raise RuntimeError("CLI output is closed")
        if self._process is None or self._closing or self._closed or self._reader_done:
            raise RuntimeError("CCR client is not connected or is closed")

    def _send_frame(self, frame):
        self._require_open()
        stream = self._process.stdin
        if stream.is_closing():
            raise RuntimeError("CLI stdin is closed")
        try:
            stream.write((json.dumps(frame) + "\n").encode("utf-8"))
        except (ConnectionError, OSError) as error:
            raise RuntimeError("CLI stdin is closed") from error
        return stream

    async def _drain(self, stream) -> None:
        try:
            await stream.drain()
        except (ConnectionError, OSError) as error:
            raise RuntimeError("CLI stdin is closed") from error

    async def _write(self, frame) -> None:
        await self._drain(self._send_frame(frame))

    async def query(self, prompt: Prompt) -> None:
        self._require_open()
        if self._finished_input:
            raise RuntimeError("CCR input is already finished")
        if not isinstance(prompt, (str, list)):
            raise TypeError("prompt must be a string or a list of content blocks")
        input_id = str(uuid4())
        stream = self._send_frame({"type": "user", "input_id": input_id,
                                   "message": {"role": "user", "content": prompt}})
        # Once write() accepts the frame, cancelling drain() cannot unsend it.
        self._pending_inputs.append(input_id)
        self._sent += 1
        await self._drain(stream)

    async def finish(self) -> None:
        """Declare input exhausted; keep control/approval writes alive until results."""
        if self._session_failed:
            return
        self._require_open()
        self._finished_input = True
        self._maybe_close_input()

    def _maybe_close_input(self) -> None:
        if self._finished_input and self._results >= self._sent:
            self._process.stdin.close()

    async def _control(self, request) -> None:
        self._require_open()
        self._sequence += 1
        request_id = "python-{}".format(self._sequence)
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        drain_task = None

        async def watch_drain(stream):
            try:
                await self._drain(stream)
            except Exception as error:
                if not future.done():
                    future.set_exception(error)

        try:
            stream = self._send_frame({"type": "control_request", "request_id": request_id, "request": request})
            # A response can arrive while unrelated writes still keep stdin backed up.
            drain_task = asyncio.create_task(watch_drain(stream))
            try:
                await asyncio.wait_for(future, timeout=self._control_timeout)
            except asyncio.TimeoutError as error:
                raise TimeoutError("Control request {} timed out".format(request["subtype"])) from error
        finally:
            self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()
            elif not future.cancelled():
                future.exception()
            if drain_task is not None and not drain_task.done():
                drain_task.cancel()
                await asyncio.gather(drain_task, return_exceptions=True)

    async def interrupt(self) -> None:
        """Interrupt the active turn; its result remains in the message stream."""
        self._require_open()
        # A legacy CLI may acknowledge the interrupt before withdrawing approvals
        # or publishing the result. Suppress decisions for the requests active now.
        self._cancel_permissions()
        await self._control({"subtype": "interrupt"})

    async def set_model(self, model: str) -> None:
        await self._control({"subtype": "set_model", "model": model})

    async def set_permission_mode(self, mode: str) -> None:
        await self._control({"subtype": "set_permission_mode", "mode": mode})

    async def receive_messages(self) -> AsyncIterator[Dict[str, Any]]:
        """Read messages until CLI exit; errors propagate after queued messages."""
        if self._process is None:
            raise RuntimeError("CCR client is not connected")
        if self._receiving:
            raise RuntimeError("Only one message consumer may be active")
        self._receiving = True
        try:
            while True:
                message = await self._messages.get()
                if message is _END:
                    self._messages.put_nowait(_END)
                    if self._failure:
                        raise self._failure
                    return
                yield message
        finally:
            self._receiving = False

    async def receive_response(self) -> AsyncIterator[Dict[str, Any]]:
        """Read one response through its result; fully consume or close the iterator."""
        stream = self.receive_messages()
        try:
            async for message in stream:
                yield message
                if message["type"] == "result":
                    return
        finally:
            await stream.aclose()

    async def _read_stderr(self) -> None:
        while True:
            chunk = await self._process.stderr.read(8192)
            if not chunk:
                return
            self._stderr = (self._stderr + chunk)[-8000:]

    def _diagnostic(self, subtype, text) -> None:
        self._messages.put_nowait({"type": "system", "subtype": subtype,
                                   "is_error": True, "message": text[:2000]})

    def _cancel_permission(self, request_id) -> None:
        task = self._permissions.get(request_id)
        if task is not None and not task.done() and request_id not in self._cancelled_permissions:
            self._cancelled_permissions.add(request_id)
            task.cancel()

    def _cancel_permissions(self) -> None:
        for request_id in self._permissions:
            self._cancel_permission(request_id)

    def _forget_permission(self, request_id) -> None:
        self._permissions.pop(request_id, None)
        self._cancelled_permissions.discard(request_id)

    async def _answer_permission(self, request_id, request) -> None:
        try:
            decision = await self._can_use_tool(
                request.get("tool_name", ""), request.get("input") or {},
                {"request_id": request_id, "suggestions": request.get("permission_suggestions") or []})
            response = {"subtype": "success", "request_id": request_id, "response": decision}
        except Exception as error:
            response = {"subtype": "error", "request_id": request_id, "error": str(error)}
        # A callback can catch CancelledError and still return a decision.
        if request_id not in self._cancelled_permissions and not self._closing:
            try:
                await self._write({"type": "control_response", "response": response})
            except RuntimeError:
                pass  # EOF denies parked asks on the CLI side.

    async def _handle_control(self, message, text) -> None:
        if message["type"] == "control_cancel_request":
            request_id = message.get("request_id")
            if not isinstance(request_id, str) or not request_id:
                self._diagnostic("invalid_protocol_message", text)
            else:
                self._cancel_permission(request_id)
            return
        if message["type"] == "control_response":
            response = message.get("response")
            if not isinstance(response, dict) or not isinstance(response.get("request_id"), str):
                self._diagnostic("invalid_protocol_message", text)
                return
            future = self._pending.get(response["request_id"])
            if future is not None and not future.done():
                subtype = response.get("subtype")
                if subtype == "success":
                    future.set_result(response.get("response"))
                elif subtype == "error":
                    future.set_exception(RuntimeError(str(response.get("error", "Control request failed"))))
                else:
                    future.set_exception(RuntimeError("Invalid control response subtype: {}".format(subtype)))
            return
        if self._closing:
            return
        if self._session_failed:
            self._diagnostic("invalid_protocol_message", "Control request after CLI session failure")
            return
        request, request_id = message.get("request"), message.get("request_id")
        if not isinstance(request, dict) or not isinstance(request_id, str) or not request_id:
            self._diagnostic("invalid_protocol_message", text)
            return
        # Request identity belongs to the process, across turn boundaries.
        if request_id in self._seen_control_requests:
            self._diagnostic("invalid_protocol_message", "Duplicate control request: " + request_id)
            return
        self._seen_control_requests.add(request_id)
        if request.get("subtype") == "can_use_tool" and self._can_use_tool is not None:
            task = asyncio.create_task(self._answer_permission(request_id, request))
            self._permissions[request_id] = task
            task.add_done_callback(lambda _: self._forget_permission(request_id))
        else:
            await self._write({"type": "control_response", "response": {
                "subtype": "error", "request_id": request_id,
                "error": "Unsupported control request: {}".format(request.get("subtype"))}})

    def _reject_pending(self, reason="CLI closed before control response") -> None:
        for future in self._pending.values():
            if not future.done():
                future.set_exception(RuntimeError(reason))

    async def _read(self) -> None:
        expects_input_ids = False
        legacy_result_uuids = set()
        try:
            async for line in self._process.stdout:
                text = line.decode("utf-8", "replace")
                if not text.strip():
                    continue
                try:
                    message = json.loads(text)
                except json.JSONDecodeError:
                    self._diagnostic("non_json_stdout", text)
                    continue
                if not isinstance(message, dict) or not isinstance(message.get("type"), str) or not message["type"]:
                    self._diagnostic("invalid_protocol_message", text)
                    continue
                kind = message["type"]
                if kind in ("control_request", "control_response", "control_cancel_request"):
                    await self._handle_control(message, text)
                    continue
                capabilities = message.get("capabilities")
                if (kind == "system" and message.get("subtype") == "init" and
                        isinstance(capabilities, dict) and capabilities.get("result_input_id") is True):
                    expects_input_ids = True
                if kind == "result":
                    tagged = "input_id" in message
                    if (not self._session_failed and not tagged and message.get("error_scope") == "session"
                            and message.get("is_error") is True):
                        self._session_failed = True
                        self._pending_inputs.clear()
                        self._cancel_permissions()
                        self._reject_pending("CLI session failed before the control response arrived")
                        self._messages.put_nowait(message)
                        self._start_stopping_process(cancel_work=True)
                        continue
                    legacy_uuid = message.get("uuid") if not tagged else None
                    if (self._session_failed or message.get("error_scope") == "session" or not self._pending_inputs or
                            ((tagged or expects_input_ids) and message.get("input_id") != self._pending_inputs[0]) or
                            (isinstance(legacy_uuid, str) and legacy_uuid in legacy_result_uuids)):
                        self._diagnostic("invalid_protocol_message", "Unexpected result: " + text)
                        continue
                    if tagged:
                        expects_input_ids = True
                    if isinstance(legacy_uuid, str) and legacy_uuid:
                        legacy_result_uuids.add(legacy_uuid)
                    self._pending_inputs.popleft()
                    self._results += 1
                    self._cancel_permissions()
                    self._maybe_close_input()
                self._messages.put_nowait(message)
            # No future approval, RPC reply, or result can arrive over stdout.
            # Close protocol work even if the child ignores EOF on its output.
            self._output_closed = True
            self._cancel_permissions()
            self._reject_pending("CLI output closed before the control response arrived")
            missing_results = not self._session_failed and self._results < self._sent
            forced_stop = await asyncio.shield(self._start_stopping_process(
                cancel_work=self._session_failed or missing_results))
            code = await self._process.wait()
            await self._stderr_task
            errors = self._stderr.decode("utf-8", "replace")
            if code != 0:
                if self._results == 0 and not self._session_failed and not forced_stop:
                    raise RuntimeError("CCR exited {}: {}".format(code, errors))
                boundary = "after the result frame" if self._results or self._session_failed else "after stdout closed"
                self._diagnostic("abnormal_exit", "CCR exited {} {}: {}".format(code, boundary, errors[-500:]))
            if missing_results:
                raise RuntimeError("CLI closed before all query results ({}/{})".format(self._results, self._sent))
        except asyncio.CancelledError:
            if not self._closing:
                self._failure = RuntimeError("CLI reader cancelled")
            raise
        except Exception as error:
            if not self._closing:
                self._failure = error
        finally:
            self._reader_done = True
            self._cancel_permissions()
            self._reject_pending()
            self._messages.put_nowait(_END)

    async def _terminate_owned_process(self) -> None:
        process = self._process
        if process.returncode is not None:
            return
        try:
            if os.name == "nt":
                binary = Path(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "taskkill.exe")
                killer = await asyncio.create_subprocess_exec(
                    str(binary), "/PID", str(process.pid), "/T", "/F",
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                    creationflags=0x08000000)
                try:
                    output, diagnostic = await asyncio.wait_for(killer.communicate(), timeout=5)
                except asyncio.TimeoutError:
                    killer.kill()
                    await killer.wait()
                    raise
                if killer.returncode:
                    targets = []
                    for line in (output + b"\n" + diagnostic).splitlines():
                        match = re.search(rb"\bPID\s+(\d+)", line, re.IGNORECASE)
                        if match:
                            targets.append(int(match.group(1)))
                    if not targets and ('"{}"'.format(process.pid)).encode() in diagnostic:
                        targets.append(process.pid)
                    if not targets or not await _wait_for_processes_to_stop(targets):
                        raise RuntimeError(diagnostic.decode("utf-8", errors="replace")[-500:])
            else:
                listing = await asyncio.create_subprocess_exec(
                    "/bin/ps", "-eo", "pid=,ppid=", stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE)
                try:
                    output, _ = await asyncio.wait_for(listing.communicate(), timeout=5)
                except asyncio.TimeoutError:
                    listing.kill()
                    await listing.wait()
                    raise
                if listing.returncode:
                    raise RuntimeError("Cannot enumerate the owned CLI process tree")
                rows = [tuple(map(int, line.split())) for line in output.decode().splitlines()]
                owned, order = {process.pid}, [process.pid]
                for parent in order:
                    for pid, ppid in rows:
                        if ppid == parent and pid > 0 and pid != os.getpid() and pid not in owned:
                            owned.add(pid)
                            order.append(pid)
                for pid in reversed(order):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                if not await _wait_for_processes_to_stop(owned):
                    raise RuntimeError("Signalled processes did not stop before the termination deadline")
        except Exception as error:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            raise RuntimeError("Failed to terminate the owned CLI process tree") from error

    def _start_stopping_process(self, *, cancel_work: bool) -> asyncio.Task:
        if self._stop_task is None:
            self._stop_task = asyncio.create_task(self._stop_process(cancel_work=cancel_work))
        return self._stop_task

    async def _stop_process(self, *, cancel_work: bool) -> bool:
        process = self._process
        if process.returncode is not None:
            return False
        # EOF drains queued turns. For unfinished or failed sessions, request
        # cancellation instead and bound the grace period even if stdin is full.
        if not cancel_work:
            process.stdin.close()
        elif not process.stdin.is_closing():
            try:
                process.stdin.write((json.dumps({"type": "control_request",
                    "request_id": "python-shutdown", "request": {"subtype": "shutdown"}}) + "\n").encode())
            except (ConnectionError, OSError):
                pass
        try:
            await asyncio.wait_for(process.wait(), timeout=.25 if cancel_work else 1)
        except asyncio.TimeoutError:
            await self._terminate_owned_process()
            try:
                await asyncio.wait_for(process.wait(), timeout=1)
            except asyncio.TimeoutError:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                await asyncio.wait_for(process.wait(), timeout=1)
            return True
        return False

    async def disconnect(self) -> None:
        """Cancel owned work and wait for the owned CLI process to exit."""
        if self._closed:
            return
        self._closing = True
        self._cancel_permissions()
        self._reject_pending()
        try:
            if self._process is not None:
                await asyncio.shield(self._start_stopping_process(
                    cancel_work=self._session_failed or self._results < self._sent))
        finally:
            tasks = [task for task in (self._reader_task, self._stderr_task) if task is not None]
            tasks.extend(self._permissions.values())
            for task in tasks:
                if not task.done():
                    task.cancel()
            if tasks:
                await asyncio.wait(tasks, timeout=3)
            self._closed = True
            if not self._reader_done:
                self._messages.put_nowait(_END)


async def query(prompt: Prompt, *, cwd: Optional[str] = None,
                env: Optional[Dict[str, str]] = None, model: Optional[str] = None,
                max_turns: int = 8, resume: Optional[str] = None,
                agents: Optional[dict[str, dict[str, Any]]] = None,
                can_use_tool: Optional[CanUseTool] = None,
                tools: Optional[list[str]] = None,
                additional_directories: Optional[list[str]] = None,
                cli: Optional[str] = None, cli_executable: Optional[str] = None) -> AsyncIterator[Dict[str, Any]]:
    """One-shot query. Consume the stream to include post-result exit diagnostics."""
    async with CCRClient(cwd=cwd, env=env, model=model, max_turns=max_turns,
                         resume=resume, agents=agents, can_use_tool=can_use_tool, tools=tools,
                         additional_directories=additional_directories, cli=cli,
                         cli_executable=cli_executable) as client:
        await client.query(prompt)
        await client.finish()
        async for message in client.receive_messages():
            yield message
