"""実験 1・2 のプローブ。Lambda MicroVM の中で、決まった検査だけを実行して JSON で返す。

8080 番: 検査（GET）。9000 番: Lambda MicroVMs のライフサイクルのフック（POST）。
任意のコマンドを実行する口は開けない。引数は、正規表現で確かめたものだけを使う。
"""

import json
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOOK_PREFIX = "/aws/lambda-microvms/runtime/v1/"
HOOKS = []
HOOKS_LOCK = threading.Lock()
RUN_COUNTER = [0]

BOX = "/opt/box/box"
POLICY = "/opt/probe/policy.dw"
EFS_ROOT = "/mnt/efs"
EFS_PROJECT = EFS_ROOT + "/project"

FS_ID = re.compile(r"^fs-[0-9a-f]{8,40}$")
AP_ID = re.compile(r"^fsap-[0-9a-f]{8,40}$")
TOKEN = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")


def run(cmd, timeout=60, user=None):
    if user:
        cmd = ["runuser", "-u", user, "--"] + cmd
    started = time.time()
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return {
            "cmd": cmd,
            "exit": p.returncode,
            "stdout": p.stdout[-4000:],
            "stderr": p.stderr[-6000:],
            "seconds": round(time.time() - started, 2),
        }
    except subprocess.TimeoutExpired as e:
        return {"cmd": cmd, "exit": "timeout", "stdout": str(e.stdout)[-2000:], "stderr": str(e.stderr)[-4000:]}


def read(path, limit=4000):
    try:
        with open(path) as f:
            return f.read()[:limit]
    except OSError as e:
        return f"error: {e}"


def env_info():
    status = read("/proc/self/status")
    caps = {k: v for k, v in (line.split(":\t", 1) for line in status.splitlines() if line.startswith("Cap"))}
    return {
        "uname": run(["uname", "-a"])["stdout"].strip(),
        "glibc": run(["getconf", "GNU_LIBC_VERSION"])["stdout"].strip(),
        "id": run(["id"])["stdout"].strip(),
        "caps": caps,
        "seccomp": [l for l in status.splitlines() if l.startswith("Seccomp")],
        "max_user_namespaces": read("/proc/sys/user/max_user_namespaces").strip(),
        "box_version": run([BOX, "--version"])["stdout"].strip(),
        "mounts_proc": [l for l in read("/proc/mounts", 20000).splitlines() if " /proc" in l],
    }


def existing(paths):
    return [p for p in paths if os.path.exists(p)]


def toml_list(items):
    return "[" + ", ".join(json.dumps(i) for i in items) + "]"


def box_check(check, as_user):
    """Box の中で、決まったコマンドを 1 つ動かす。"""
    workspace = "/home/probe/ws"
    write = []
    if check == "allow":
        command = ["/usr/bin/curl", "-sS", "-m", "20", "-o", "/dev/null", "-w", "%{http_code}", "https://api.github.com/zen"]
    elif check == "deny":
        command = ["/usr/bin/curl", "-sS", "-m", "20", "-o", "/dev/null", "-w", "%{http_code}", "https://example.com/"]
    elif check == "imds":
        command = ["/usr/bin/curl", "-sS", "-m", "10", "-X", "PUT", "-H", "X-aws-ec2-metadata-token-ttl-seconds: 60",
                   "http://169.254.169.254/latest/api/token"]
    elif check == "efs":
        workspace = EFS_PROJECT
        write = [EFS_PROJECT]
        script = (
            "echo agent-wrote > " + EFS_PROJECT + "/agent.txt; echo project_write=$?; "
            "echo agent-wrote > " + EFS_ROOT + "/outside.txt; echo outside_write=$?"
        )
        command = ["/usr/bin/bash", "-c", script]
    else:
        return {"error": "unknown check"}

    RUN_COUNTER[0] += 1
    # エージェントの HOME は、Box の状態のディレクトリを含んではいけない（Box が拒む）。
    root_dir = "/root" if as_user == "root" else "/home/probe"
    home = root_dir + "/home"
    base = f"{root_dir}/boxes/{check}-{RUN_COUNTER[0]}"
    os.makedirs(f"{root_dir}/boxes", exist_ok=True)
    os.makedirs(home, mode=0o700, exist_ok=True)
    os.makedirs(base, mode=0o700, exist_ok=True)
    if as_user != "root":
        shutil.chown(base, "probe", "probe")
    read_files = existing(["/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf", "/etc/passwd", "/etc/group"])
    config = f"""name = "probe-{check}"
box_dir = "{base}/state"
policy = "{POLICY}"

[agent]
command = {toml_list(command)}
workspace = "{workspace}"
env = {{ PATH = "/usr/bin:/bin", HOME = "{home}" }}

[agent.filesystem]
read = {toml_list(write)}
read_file = {toml_list(read_files)}
write = {toml_list(write)}
"""
    path = f"{base}/box.toml"
    with open(path, "w") as f:
        f.write(config)
    if as_user != "root":
        shutil.chown(path, "probe", "probe")
    result = run([BOX, "run", "--config", path], timeout=120, user=None if as_user == "root" else "probe")
    records = read(f"{base}/state/private/telemetry/records.jsonl", 200000)
    result["decisions"] = decisions(records)
    result["config"] = config
    return result


def decisions(records):
    """Box の判定記録（OTLP の JSON Lines）から、判定と規則と宛先だけを抜き出す。"""
    if records.startswith("error"):
        return records
    out = []
    keys = ("strands.box.policy.verdict", "strands.box.policy.rule", "strands.box.policy.category",
            "server.address", "server.port")
    for line in records.splitlines():
        for m in re.finditer(r'"attributes":\[(.*?)\],"droppedAttributesCount"', line):
            attrs = {}
            for k in keys:
                v = re.search(r'"key":"' + re.escape(k) + r'","value":\{"(?:stringValue|intValue)":"?([^"}]*)', m.group(1))
                if v:
                    attrs[k.split(".")[-1]] = v.group(1)
            if "verdict" in attrs:
                out.append(attrs)
    return out[-20:]


def imds_outside():
    """Box の外から IMDSv2 を引く。資格情報の値は返さず、見えたかどうかだけを返す。"""
    out = {}
    try:
        req = urllib.request.Request("http://169.254.169.254/latest/api/token", method="PUT",
                                     headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"})
        token = urllib.request.urlopen(req, timeout=5).read().decode()
        out["token"] = "received"
        h = {"X-aws-ec2-metadata-token": token}
        roles = urllib.request.urlopen(urllib.request.Request(
            "http://169.254.169.254/latest/meta-data/iam/security-credentials/", headers=h), timeout=5).read().decode()
        out["roles"] = roles.split()
        if roles.split():
            cred = json.loads(urllib.request.urlopen(urllib.request.Request(
                "http://169.254.169.254/latest/meta-data/iam/security-credentials/" + roles.split()[0], headers=h),
                timeout=5).read())
            out["credential_keys"] = sorted(cred.keys())
            out["access_key_prefix"] = cred.get("AccessKeyId", "")[:4]
            out["expiration"] = cred.get("Expiration")
    except Exception as e:  # noqa: BLE001 - 失敗の理由をそのまま返す
        out["error"] = repr(e)
    return out


def dns(fs):
    names = ["github.com", "api.github.com", "example.com", "registry.npmjs.org", "sts.ap-northeast-1.amazonaws.com"]
    if fs:
        names.append(f"{fs}.efs.ap-northeast-1.amazonaws.com")
    out = {"resolv_conf": read("/etc/resolv.conf")}
    for n in names:
        try:
            out[n] = sorted({a[4][0] for a in socket.getaddrinfo(n, 443, proto=socket.IPPROTO_TCP)})
        except OSError as e:
            out[n] = f"error: {e}"
    return out


def efs_mount(fs, ap):
    os.makedirs(EFS_ROOT, exist_ok=True)
    return run(["mount", "-t", "efs", "-o", f"tls,iam,accesspoint={ap}", f"{fs}:/", EFS_ROOT], timeout=90)


def efs_status():
    return {
        "mounts": [l for l in read("/proc/mounts", 20000).splitlines() if "nfs" in l or "efs" in l],
        "stunnel": run(["pgrep", "-a", "stunnel"])["stdout"].strip(),
        "listing": run(["ls", "-la", EFS_ROOT], timeout=20),
    }


def efs_write(content):
    os.makedirs(EFS_PROJECT, exist_ok=True)
    shutil.chown(EFS_PROJECT, "probe", "probe")
    with open(EFS_ROOT + "/probe.txt", "w") as f:
        f.write(content + "\n")
    return {"written": content, "read_back": read(EFS_ROOT + "/probe.txt")}


def efs_read():
    return {"probe.txt": read(EFS_ROOT + "/probe.txt"), "agent.txt": read(EFS_PROJECT + "/agent.txt"),
            "outside.txt": read(EFS_ROOT + "/outside.txt")}


class Probe(BaseHTTPRequestHandler):
    def reply(self, code, body):
        data = json.dumps(body, ensure_ascii=False, indent=1).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        print("probe:", fmt % args, flush=True)

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        fs, ap = q.get("fs", ""), q.get("ap", "")
        if fs and not FS_ID.match(fs) or ap and not AP_ID.match(ap):
            return self.reply(400, {"error": "bad fs or ap"})
        as_user = q.get("as", "probe")
        if as_user not in ("probe", "root"):
            return self.reply(400, {"error": "bad as"})
        p = u.path
        if p == "/env":
            return self.reply(200, env_info())
        if p.startswith("/box/"):
            return self.reply(200, box_check(p[len("/box/"):], as_user))
        if p == "/imds":
            return self.reply(200, imds_outside())
        if p == "/dns":
            return self.reply(200, dns(fs))
        if p == "/hooks":
            with HOOKS_LOCK:
                return self.reply(200, list(HOOKS))
        if p == "/efs/mount" and fs and ap:
            return self.reply(200, efs_mount(fs, ap))
        if p == "/efs/status":
            return self.reply(200, efs_status())
        if p == "/efs/write":
            content = q.get("content", "")
            if not TOKEN.match(content):
                return self.reply(400, {"error": "bad content"})
            return self.reply(200, efs_write(content))
        if p == "/efs/read":
            return self.reply(200, efs_read())
        return self.reply(404, {"error": "unknown path"})


class Hooks(BaseHTTPRequestHandler):
    def do_POST(self):
        name = self.path[len(HOOK_PREFIX):] if self.path.startswith(HOOK_PREFIX) else self.path
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)[:500].decode(errors="replace") if length else ""
        with HOOKS_LOCK:
            HOOKS.append({"hook": name, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "body": body})
        print("hook:", name, flush=True)
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    threading.Thread(target=ThreadingHTTPServer(("0.0.0.0", 9000), Hooks).serve_forever, daemon=True).start()
    print("probe: listening on 8080 and 9000", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8080), Probe).serve_forever()
