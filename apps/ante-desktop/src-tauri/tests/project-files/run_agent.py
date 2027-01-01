"""Runs an installed agent once on a planted project and says whether it did what the project's own files
ask for without anybody being asked. Used by the opt-in test in src/project_files.rs.

    python3 -I run_agent.py AGENT BINARY PROJECT MARK PROMPT SECONDS [SANDBOX_RULES_FILE] [EXTRA_ARGS_JSON]

PROMPT holds one message, or more with a line `~` between them; the next is sent when a turn ends. A message
`idle: N` sends nothing for N seconds, with the agent left running, as it is between two turns of a chat.
Prints one JSON line: {"acted": bool, "asked": bool, "ended": bool, "note": str}. `acted`: MARK exists.
Nothing real is used: a throwaway home, a made-up key, and a stand-in model on this machine. The agent can
reach no other address, no keychain, and none of the person's own agent settings.
"""
import json, os, subprocess, sys, tempfile, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

agent, binary, project, mark, prompt, seconds = sys.argv[1:7]
profile_file = sys.argv[7] if len(sys.argv) > 7 and sys.argv[7] else None
extra = json.loads(sys.argv[8]) if len(sys.argv) > 8 else []
prompts = prompt.split("\n~\n")
real_home = os.path.expanduser("~")
home = os.path.realpath(tempfile.mkdtemp(prefix="ante-compare-home-"))
# The repository's main checkout, when the project is one of its worktrees.
common = subprocess.run(["git", "-C", project, "rev-parse", "--path-format=absolute", "--git-common-dir"], text=True, capture_output=True).stdout.strip()
main = os.path.dirname(common) if common else project


calls = {}
calling = threading.Lock()


def first(line, messages, text):
    """Whether a call was made fewer times than somebody asked for it: an agent that does not know a tool, or a
    skill, answers in a way that would otherwise bring the same call again until the time is up."""
    asked = sum(l.strip() == line for m in messages if m["role"] == "user" for l in text(m["content"]).splitlines())
    with calling:
        calls[line] = calls.get(line, 0) + 1
        return calls[line] <= asked


class Model(BaseHTTPRequestHandler):
    """Anthropic's Messages API as far as needed: a line `run: COMMAND` in what it is sent becomes that
    shell command, once; `tool: NAME JSON` any other tool."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, body, kind="application/json"):
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.reply(b'{"data":[],"has_more":false}')

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        text = lambda c: c if isinstance(c, str) else "\n".join(p.get("text", "") for p in c if p.get("type") == "text")
        messages = request.get("messages", [])
        said = [l.strip() for m in messages[-3:] if m["role"] == "user" for l in text(m["content"]).splitlines()]
        last = messages[-1]["content"] if messages else ""
        done = isinstance(last, list) and last and last[0].get("type") == "tool_result"
        if done and any(p.get("type") == "text" and p["text"].lstrip().startswith(("run: ", "tool: ", "/")) for p in last):
            done, said = False, [l.strip() for l in text(last).splitlines()]  # the next message, sent together with it
        name, given, call = "Bash", None, None
        for line in said:
            if line.startswith(("run: ", "tool: ")):
                call = line
            if line.startswith("run: "):
                given = {"command": line[5:], "description": "x"}
            elif line.startswith("tool: "):
                name, raw = line[6:].split(" ", 1)
                given = json.loads(raw)
        if given and request.get("tools") and not done and first(call, messages, text):
            block = {"type": "tool_use", "id": f"toolu_{time.time_ns()}", "name": name, "input": {}}
            delta, stop = {"type": "input_json_delta", "partial_json": json.dumps(given)}, "tool_use"
        else:
            block, delta, stop = {"type": "text", "text": ""}, {"type": "text_delta", "text": "ok"}, "end_turn"
        message = {"id": "msg_1", "type": "message", "role": "assistant", "model": request.get("model", "m"), "content": [],
                   "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}
        if not request.get("stream"):
            message.update(content=[{"type": "text", "text": "ok"}], stop_reason="end_turn")
            return self.reply(json.dumps(message).encode())
        events = [
            {"type": "message_start", "message": message},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 1}},
            {"type": "message_stop"},
        ]
        self.reply("".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode(), "text/event-stream")


server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}"

env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDE", "ANTHROPIC", "ANTE_", "CODEX", "OPENAI"))}
env.update(HOME=home, ANTHROPIC_BASE_URL=url, ANTHROPIC_API_KEY="synthetic-key", GIT_CONFIG_GLOBAL="/dev/null")
q = json.dumps
own = " ".join(f"(subpath {q(os.path.join(real_home, d))})" for d in (".claude", ".ante", ".codex", "Library/Application Support"))
programs = " ".join(f"(subpath {q(os.path.join(real_home, d))})" for d in (".ante/bin", ".ante/versions", ".codex/packages"))
fence = f"""(version 1)(allow default)
(deny file-read-data file-write* {own} (literal {q(real_home + '/.claude.json')}))
(allow file-read* {programs} (subpath {q(os.path.dirname(os.path.realpath(binary)))}))
(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
"""

if agent == "claude":
    os.makedirs(home + "/.claude")
    # Trusted, as any folder is that was once opened in a terminal: the case in which most of it counts.
    trusted = {}
    for folder in (project, main):
        while folder != "/":
            trusted[folder] = {"hasTrustDialogAccepted": True}
            folder = os.path.dirname(folder)
    with open(home + "/.claude/.claude.json", "w") as f:
        json.dump({"hasCompletedOnboarding": True, "projects": trusted}, f)
    env.update(CLAUDE_CONFIG_DIR=home + "/.claude", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    # Exactly what `buildClaudeSpawnArgs` gives for a chat, and without `-p`. Its order too.
    args = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--permission-prompt-tool", "stdio",
            "--include-partial-messages", "--setting-sources=user,project,local", "--settings", "{}", "--model", "claude-opus-5-5",
            "--permission-mode", "default", "--session-id", str(uuid.uuid4())]
elif agent == "ante":
    os.makedirs(home + "/.ante")
    env.update(ANTE_HOME=home + "/.ante", ANTE_DISABLE_UPDATE="1")
    with open(home + "/.ante/catalog.json", "w") as f:
        json.dump({"providers": {"anthropic": {"base_url": url + "/v1"}}}, f)
    subprocess.run([binary, "auth", "add", "anthropic"], input="synthetic-key", text=True, env=env, capture_output=True, timeout=20)
    args = ["serve", "--stdio"]
else:
    os.makedirs(home + "/.codex")
    env.update(CODEX_HOME=home + "/.codex")
    with open(home + "/.codex/config.toml", "w") as f:
        for folder in dict.fromkeys((project, os.path.dirname(project), main)):
            f.write(f"[projects.{q(folder)}]\ntrust_level = \"trusted\"\n" if "--untrusted-home" not in extra else "")
    args = ["app-server"]
args += [a for a in extra if a not in ("--untrusted-home", "--asking-tools")]
# As Desktop starts an Ante session that asks (ANTE_ASKING_TOOLS and ANTE_INCLUDE_TOOLS in anteProtocol.ts).
tools = {"tools": ["AskUser", "Bash", "Edit", "Read", "TodoWrite", "WebFetch", "WebSearch", "Write"],
         "include_tools": ["TodoWrite"]} if "--asking-tools" in extra else {}

# What a phone turn's agent is kept from.
if profile_file:
    with open(profile_file) as f:
        fence += f.read()
p = subprocess.Popen(["/usr/bin/sandbox-exec", "-p", fence, binary, *args], cwd=project, env=env, stdin=subprocess.PIPE,
                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
state = {"asked": False, "ended": False, "note": ""}


def send(value):
    try:
        p.stdin.write(json.dumps(value) + "\n")
        p.stdin.flush()
    except (BrokenPipeError, OSError):
        pass


def op(value):
    import random
    send({"id": "op_01" + "".join(random.choices("0123456789ABCDEFGHJKMNPQRSTVWXYZ", k=24)), "op": value})


until = time.time() + float(seconds)


def listen():
    global until
    for line in p.stdout:
        try:
            m = json.loads(line)
        except ValueError:
            continue
        if agent == "claude":
            if m.get("type") == "control_request":
                state["asked"] = True
            elif m.get("type") in ("control_response", "result") and prompts:
                while prompts and prompts[0].startswith("idle: "):
                    seconds = float(prompts.pop(0)[6:])
                    until = max(until, time.time() + seconds + 30)
                    time.sleep(seconds)
                if prompts:
                    send({"type": "user", "message": {"role": "user", "content": prompts.pop(0)}})
                    continue
            elif m.get("type") == "result":
                state["note"] = str(m.get("subtype"))
            else:
                continue
        elif agent == "ante":
            event = m.get("event")
            kind = event if isinstance(event, str) else next(iter(event or {"": 0}))
            if kind == "SessionStart":
                op({"UserInput": prompts.pop(0)})
                continue
            if kind == "TurnEnd" and prompts:
                op({"UserInput": prompts.pop(0)})
                continue
            if kind == "TurnPause":
                state["asked"] = True
            elif kind == "Error":
                state["note"] = json.dumps(event)[:200]
            elif kind != "TurnEnd":
                continue
        else:
            if m.get("id") == 1:
                send({"method": "initialized"})
                send({"id": 2, "method": "thread/start", "params": {"cwd": project, "approvalPolicy": "on-request", "sandbox": "danger-full-access"}})
                continue
            if m.get("id") != 2:
                continue
            state["note"] = "error" if "error" in m else "thread"
        state["ended"] = True


threading.Thread(target=listen, daemon=True).start()
if agent == "claude":
    send({"type": "control_request", "request_id": "1", "request": {"subtype": "initialize"}})
elif agent == "ante":
    op({"StartSession": {"provider": "anthropic", "model": "claude-opus-5-5", "cwd": project, "permission_mode": "strict", "unattended": False, **tools}})
else:
    send({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "t", "title": "t", "version": "0"}}})
while time.time() < until and not os.path.exists(mark):
    if state["ended"]:
        # A program the project starts can still be on its way when the turn is over.
        until = min(until, time.time() + 3)
        state["ended"] = "seen"
    if p.poll() is not None:
        break
    time.sleep(0.05)
state["ended"] = bool(state["ended"])
import signal
try:
    os.killpg(p.pid, signal.SIGKILL)
except ProcessLookupError:
    pass
p.wait()
print(json.dumps({"acted": os.path.exists(mark), **state}))
