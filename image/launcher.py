"""作業環境のランチャー。root で動く。

- 起動したらすぐ、利用者 dev として `code serve-web` を 8000 番の `/code/` で起動する（`/` は入口の案内ページが使う）。ビルドの ready のフックは、
  serve-web が応答するまで待つ。スナップショットには、動いている serve-web が入る。
- 9000 番で、Lambda MicroVMs のライフサイクルのフックを受ける。
  - run: runHookPayload の利用者名、ファイルシステム、アクセスポイントを受け取り、
    /etc/gekko16/session.json に書き、EFS を /workspace にマウントする。
  - resume: マウントが生きているかを確かめ、切れていればマウントし直す。
- 最初に、nftables で dev（人）から IMDS（実行ロールの資格情報）に届かなくする（実験 14）。
  dev（人）と、dev が起動するもの（Claude Code の本体、box run）は、資格情報を取れない。
  届いてしまう状態なら、VS Code を起動しない（AI を Box の外で動かせる状態のまま、使わせない）。
- 利用者 agent でしか動かせないコマンド（Box で Claude Code を動かす、GitHub のトークンを受け取る）を、
  Unix ソケット /run/gekko16/agent.sock で dev から受け付ける（実験 14）。Lambda MicroVMs は PID 1 に NoNewPrivs を付けるので、
  sudo（setuid）は動かない。root のランチャーが、決まったコマンドだけを agent で起動し、dev から受け取った標準入出力を渡す。
- Docker は入れない。rootless の Docker は NoNewPrivs のために動かず（newuidmap が効かない）、root の dockerd を
  docker グループで使わせると、dev が root になれるため（実験 14）。
- 任意のコマンドを実行する口は開けない。payload の値は、正規表現で確かめたものだけを使う。
"""

import json
import os
import re
import socket
import struct
import subprocess
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOOK_PREFIX = "/aws/lambda-microvms/runtime/v1/"
DEV_HOME = "/home/dev"
WORKSPACE = "/workspace"
SESSION = "/etc/gekko16/session.json"
VERSIONS = "/opt/gekko16/versions.env"

USER = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
FS_ID = re.compile(r"^fs-[0-9a-f]{8,40}$")
AP_ID = re.compile(r"^fsap-[0-9a-f]{8,40}$")
SUB = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
REGION = re.compile(r"^[a-z]{2}-[a-z]+-[0-9]$")

DEV_UID = 1000
AGENT_UID = 1001
AGENT_HOME = "/home/agent"
AGENT_DIR = "/run/gekko16"
AGENT_SOCKET = f"{AGENT_DIR}/agent.sock"
# dev が agent で動かせるコマンド。名前 → (パス, 引数を渡すか, 作業のフォルダを /workspace の中に限るか)
AGENT_COMMANDS = {
    "box-claude": ("/opt/gekko16/libexec/box-claude", True, True),
    "github-token": ("/opt/gekko16/libexec/gekko16-github-token", False, False),
}
MAX_REQUEST = 256 * 1024
MAX_ARGS = 256
SIGNALS = {"INT": 2, "TERM": 15, "HUP": 1, "WINCH": 28}
TERM_VALUE = re.compile(r"^[A-Za-z0-9._+-]{1,64}$")

IMDS = "169.254.169.254"
# dev（人）と、dev が起動するもの（Claude Code の本体、box run）から、IMDS に届かなくする（実験 14）。
# 止めるのは dev の番号だけにする。NoNewPrivs のため、dev は別の番号に変われない。
# root と agent だけを通す形にすると、Lambda の基盤の中継（MicroVM の中で別の番号で動き、IMDS のアドレスで基盤と連絡する）
# まで止まり、外からの通信が VS Code に届かなくなる（イメージ 18.0〜20.0）。
# カーネルに iptables の owner の拡張も reject の部品もないので、nftables の meta skuid と drop を使う。IPv6 の IMDS には、もともと届かない。
NFT_RULES = f"""table ip gekko16 {{
  chain out {{
    type filter hook output priority 0; policy accept;
    ip daddr {IMDS} meta skuid {DEV_UID} counter drop
  }}
}}
"""

STATE = {"serve_web": None, "mount": "none", "session": None}
LOCK = threading.Lock()


# VS Code を置くパス。入口の CloudFront は /code/* だけを MicroVM へ中継する
BASE_PATH = "/code"


def log(*args):
    print("launcher:", *args, flush=True)


def versions():
    out = {}
    with open(VERSIONS) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                out[k] = v
    return out


def serve_web_cmd():
    commit = versions()["VSCODE_COMMIT"]
    return [
        "/usr/sbin/runuser", "-u", "dev", "--",
        "/opt/vscode/code", "serve-web",
        "--host", "0.0.0.0", "--port", "8000", "--server-base-path", BASE_PATH,
        "--without-connection-token", "--accept-server-license-terms", "--disable-telemetry",
        "--server-data-dir", f"{DEV_HOME}/.vscode-server",
        "--default-folder", WORKSPACE,
        "--commit-id", commit,
    ]


def serve_web_env():
    env = {
        "HOME": DEV_HOME,
        "USER": "dev",
        "PATH": "/opt/gekko16/bin:/usr/local/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "SHELL": "/usr/bin/bash",
        "VSCODE_CLI_DATA_DIR": f"{DEV_HOME}/.vscode-cli",
        # 拡張にログインの画面を出させない（拡張のコードが読む環境変数。公式の文書にはない）
        "CLAUDE_CODE_SKIP_AUTH_LOGIN": "1",
    }
    return env


def keep_serve_web():
    """serve-web を起動し、落ちたら起動し直す。"""
    while True:
        log("starting serve-web")
        p = subprocess.Popen(serve_web_cmd(), env=serve_web_env(), cwd=DEV_HOME)
        with LOCK:
            STATE["serve_web"] = p.pid
        code = p.wait()
        log(f"serve-web exited with {code}; restarting in 2s")
        time.sleep(2)


def block_imds():
    """dev から IMDS に届かなくし、届かないことを確かめる。dev から届かなければ True。"""
    p = subprocess.run(["nft", "-f", "-"], input=NFT_RULES, capture_output=True, text=True, timeout=30)
    if p.returncode != 0:
        log(f"imds: nft failed exit={p.returncode} {p.stderr[-500:]}")
        return False
    probe = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-m", "3", "-X", "PUT",
             f"http://{IMDS}/latest/api/token", "-H", "X-aws-ec2-metadata-token-ttl-seconds: 60"]
    dev = subprocess.run(["/usr/sbin/runuser", "-u", "dev", "--"] + probe, capture_output=True, text=True, timeout=30).stdout
    agent = subprocess.run(["/usr/sbin/runuser", "-u", "agent", "--"] + probe, capture_output=True, text=True, timeout=30).stdout
    # agent の結果は記録だけにする（イメージを作る間は、IMDS の応答が実行のときと違いうる）
    log(f"imds: dev={dev} agent={agent}")
    return dev == "000"


def log_privileges():
    """ランチャーの権限の印を記録する（実験 14 の調べ）。
    NoNewPrivs が 1 なら、ファイルの権限（setuid やファイルの capability）が効かず、sudo も newuidmap も動かない。"""
    try:
        with open("/proc/self/status") as f:
            marks = [l.strip() for l in f if l.startswith(("NoNewPrivs", "CapBnd", "CapEff", "Seccomp"))]
    except OSError as e:
        marks = [str(e)]
    log(f"privileges: {' '.join(marks)}")


WATCHDOG = "/usr/bin/amazon-efs-mount-watchdog"


def keep_watchdog():
    """efs-utils の watchdog を起動し、落ちたら起動し直す（実験 12）。
    mount.efs は、PID 1 の名前で init の仕組みを見分けて watchdog を起動する。PID 1 はこのランチャー（python3）なので、
    自分では起動しない。watchdog は、EFS の IAM 認証の証明書を、資格情報の期限の前に作り直す。
    資格情報は、プロファイル gekko16-efs（/root/.aws/config）から読むので、HOME を root に固定する。"""
    if not os.path.exists(WATCHDOG):
        log(f"watchdog: {WATCHDOG} がない")
        return
    env = dict(os.environ, HOME="/root")
    while True:
        started = time.time()
        p = subprocess.Popen([WATCHDOG], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
        log(f"watchdog: started pid={p.pid}")
        code = p.wait()
        log(f"watchdog: exited with {code} after {time.time() - started:.1f}s")
        time.sleep(10)


def serve_web_ready(timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:8000{BASE_PATH}/", timeout=3) as r:
                if r.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(1)
    return False


def is_mounted():
    try:
        with open("/proc/mounts") as f:
            return any(line.split()[1] == WORKSPACE and line.split()[2].startswith("nfs") for line in f)
    except OSError:
        return False


MOUNT_ATTEMPTS = 3


def mount_efs(fs, ap):
    with LOCK:
        STATE["mount"] = "mounting"
    # 資格情報は、プロファイル gekko16-efs（仲介が返すマウント用の資格情報）から読む（実験 12）。
    # efs-utils と efs-proxy は ~/.aws/config を読むので、HOME を root に固定する。
    # 起動の直後は、ワーカーが MicroVM の記録を書く前で、仲介が断ることがある（実験 13）。仲介も待つが、ここでも 3 回まで試す
    env = dict(os.environ, HOME="/root")
    ok = False
    for attempt in range(1, MOUNT_ATTEMPTS + 1):
        started = time.time()
        p = subprocess.run(
            ["mount", "-t", "efs", "-o", f"tls,iam,awsprofile=gekko16-efs,accesspoint={ap}", f"{fs}:/", WORKSPACE],
            capture_output=True, text=True, timeout=120, env=env,
        )
        ok = p.returncode == 0 and is_mounted()
        log(f"mount {fs} {ap}: attempt={attempt} exit={p.returncode} mounted={ok} seconds={time.time() - started:.1f}")
        if p.stderr:
            log("mount stderr:", p.stderr[-2000:])
        if ok:
            break
        time.sleep(5)
    with LOCK:
        STATE["mount"] = "mounted" if ok else "failed"


BOX_LOG_GROUP = "/gekko16/box"


def ensure_box_log_stream(stream, region):
    """Box の判定記録のストリーム（名前は <利用者名>/<Cognito の sub>）を作る。実行ロールは全員で共有なので、CDK では作らない。
    sub を入れるのは、同じ名前で登録し直した人の記録を、前の人の記録と混ぜないため（実験 13）。"""
    p = subprocess.run(
        ["aws", "logs", "create-log-stream", "--region", region, "--log-group-name", BOX_LOG_GROUP, "--log-stream-name", stream],
        capture_output=True, text=True, timeout=30,
    )
    exists = "ResourceAlreadyExistsException" in (p.stderr or "")
    log(f"box log stream {stream}: exit={p.returncode} exists={exists}")


def check_mount():
    """resume のあと。マウントが応答するかを確かめ、だめならマウントし直す。"""
    with LOCK:
        session = STATE["session"]
    if not session:
        return
    alive = False
    if is_mounted():
        try:
            subprocess.run(["stat", "-t", WORKSPACE], capture_output=True, timeout=10, check=True)
            alive = True
        except Exception:
            alive = False
    log(f"resume: mount alive={alive}")
    if not alive:
        subprocess.run(["umount", "-f", "-l", WORKSPACE], capture_output=True, timeout=30)
        mount_efs(session["fileSystemId"], session["accessPointId"])


def parse_payload(body):
    """run のフックの本文から、runHookPayload を取り出す。届く形が文書で確かめられないので、両方を受ける。"""
    try:
        doc = json.loads(body or "{}")
    except ValueError:
        return None, [], None
    keys = sorted(doc.keys()) if isinstance(doc, dict) else []
    payload = None
    if isinstance(doc, dict):
        for k in ("runHookPayload", "payload"):
            if k in doc:
                payload = doc[k]
                break
        if payload is None and "user" in doc:
            payload = doc
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except ValueError:
            payload = None
    return (payload if isinstance(payload, dict) else None), keys, doc.get("microvmId") if isinstance(doc, dict) else None


def on_run(body):
    payload, keys, microvm_id = parse_payload(body)
    log(f"run: body keys={keys}")
    if not payload:
        log("run: no runHookPayload; EFS is not mounted")
        return
    user, fs, ap = payload.get("user", ""), payload.get("fileSystemId", ""), payload.get("accessPointId", "")
    sub = payload.get("sub", "")
    region = payload.get("region", "ap-northeast-1")
    if not (USER.match(user) and SUB.match(sub) and FS_ID.match(fs) and AP_ID.match(ap) and REGION.match(region)):
        log("run: payload rejected (format)")
        return
    session = {
        "user": user,
        "sub": sub,
        "region": region,
        "microvmId": microvm_id,
        "fileSystemId": fs,
        "accessPointId": ap,
    }
    os.makedirs("/etc/gekko16", exist_ok=True)
    tmp = SESSION + ".tmp"
    with open(tmp, "w") as f:
        json.dump(session, f)
    os.chmod(tmp, 0o644)
    os.replace(tmp, SESSION)
    with LOCK:
        STATE["session"] = session
    log(f"run: user={user} fs={fs} ap={ap}")
    threading.Thread(target=mount_efs, args=(fs, ap), daemon=True).start()
    threading.Thread(target=ensure_box_log_stream, args=(f"{user}/{sub}", region), daemon=True).start()


def under_workspace(path):
    real = os.path.realpath(path)
    return real == WORKSPACE or real.startswith(WORKSPACE + "/")


def agent_request(conn):
    """1 件の依頼を読む。本文（JSON）と、dev の標準入出力の 3 つの fd を受け取る。"""
    data, fds = b"", []
    while not data.endswith(b"\n"):
        msg, got, _flags, _addr = socket.recv_fds(conn, 65536, 3)
        fds += got
        if not msg:
            break
        data += msg
        if len(data) > MAX_REQUEST:
            raise ValueError("too large")
    return json.loads(data), fds


def run_agent(conn):
    """dev の依頼で、決まったコマンドを agent として起動し、終わったら終了コードを返す。
    dev が接続を切ったら（拡張が Claude Code を止めたなど）、起動したプロセスのグループを止める。"""
    fds, child = [], None
    try:
        _pid, uid, _gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
        req, fds = agent_request(conn)
        name = req.get("cmd")
        if uid != DEV_UID or name not in AGENT_COMMANDS or len(fds) != 3:
            raise ValueError(f"rejected uid={uid} cmd={name} fds={len(fds)}")
        path, takes_args, needs_workspace = AGENT_COMMANDS[name]
        args = req.get("args") or []
        if not takes_args:
            args = []
        if not (isinstance(args, list) and len(args) <= MAX_ARGS and all(isinstance(a, str) and "\0" not in a for a in args)):
            raise ValueError("bad args")
        cwd = req.get("cwd") or ""
        if needs_workspace:
            if not (isinstance(cwd, str) and under_workspace(cwd)):
                raise ValueError("cwd outside /workspace")
            cwd = os.path.realpath(cwd)
        else:
            cwd = AGENT_HOME
        env = {"HOME": AGENT_HOME, "USER": "agent", "LOGNAME": "agent", "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}
        term = req.get("term")
        if isinstance(term, str) and TERM_VALUE.match(term):
            env["TERM"] = term
        child = subprocess.Popen(
            [path] + args, stdin=fds[0], stdout=fds[1], stderr=fds[2], cwd=cwd, env=env,
            user=AGENT_UID, group=AGENT_UID, extra_groups=[DEV_UID], start_new_session=True, close_fds=True,
        )
        for fd in fds:
            os.close(fd)
        fds = []
        log(f"agent: {name} pid={child.pid} args={len(args)}")
        conn.settimeout(0.5)
        while child.poll() is None:
            try:
                line = conn.recv(64)
            except socket.timeout:
                continue
            if not line:
                os.killpg(child.pid, 15)
                try:
                    child.wait(5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, 9)
                break
            for word in line.decode(errors="replace").split():
                if word in SIGNALS:
                    os.killpg(child.pid, SIGNALS[word])
        code = child.wait()
        log(f"agent: {name} pid={child.pid} exit={code}")
        conn.sendall((json.dumps({"exit": code}) + "\n").encode())
    except Exception as e:
        log(f"agent: {type(e).__name__} {str(e)[:200]}")
        try:
            conn.sendall((json.dumps({"exit": 126, "error": "この依頼は受け付けない"}) + "\n").encode())
        except OSError:
            pass
    finally:
        for fd in fds:
            os.close(fd)
        conn.close()


def serve_agent():
    """dev から agent のコマンドを受け付ける Unix ソケット。ソケットは root:dev の 0660（dev のグループだけがつなげる）。
    つないだ相手の uid も、SO_PEERCRED で確かめる。"""
    os.makedirs(AGENT_DIR, exist_ok=True)
    os.chmod(AGENT_DIR, 0o755)
    try:
        os.unlink(AGENT_SOCKET)
    except FileNotFoundError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(AGENT_SOCKET)
    os.chown(AGENT_SOCKET, 0, DEV_UID)
    os.chmod(AGENT_SOCKET, 0o660)
    srv.listen(16)
    log(f"agent socket on {AGENT_SOCKET}")
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=run_agent, args=(conn,), daemon=True).start()


class Hooks(BaseHTTPRequestHandler):
    def do_POST(self):
        name = self.path[len(HOOK_PREFIX):] if self.path.startswith(HOOK_PREFIX) else self.path
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length).decode(errors="replace") if length else ""
        log(f"hook {name}")
        status = 200
        if name == "ready":
            status = 200 if serve_web_ready(240) else 500
            log(f"ready: serve-web {'answers' if status == 200 else 'did not answer'}")
        elif name == "run":
            on_run(body)
        elif name == "resume":
            threading.Thread(target=check_mount, daemon=True).start()
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    # Lambda が渡す PATH には /usr/sbin がない（runuser と mount の補助が見つからない）
    os.environ["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    if block_imds():
        log_privileges()
        threading.Thread(target=keep_serve_web, daemon=True).start()
        threading.Thread(target=serve_agent, daemon=True).start()
    else:
        # dev が資格情報を取れる状態なので、VS Code も Docker も起動しない。ready のフックが失敗し、イメージは作られない
        log("imds: dev can still reach IMDS; not starting serve-web")
    threading.Thread(target=keep_watchdog, daemon=True).start()
    log("hooks on 9000")
    ThreadingHTTPServer(("0.0.0.0", 9000), Hooks).serve_forever()
