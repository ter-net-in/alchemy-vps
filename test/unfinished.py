"""Send headers and a part of the body. A refusal must arrive before the rest. The caller sets a, b (tokens) and held (their leases)."""
import json
import socket
import subprocess
import time
from pathlib import Path

MB = 1 << 20
path = "/builds/upload?stack=T&stage=a&upload=01234567-0123-0123-0123-012345678901&at=0"
theirs = path.replace("stack=T&stage=a", "stack=Other&stage=prod")
pid = subprocess.check_output("systemctl show avps-hostd -p MainPID --value".split()).decode().strip()


def rss():
    return int(Path("/proc", pid, "status").read_text().split("VmRSS:")[1].split()[0])


def begin(url=path, size=6 * MB, key=a, leases=held, method="PUT", body=b"x"):
    request = (f"{method} {url} HTTP/1.1\r\nHost: localhost\r\nX-Avps-Protocol: 2\r\n"
               f"X-Avps-Token: {key}\r\nX-Avps-Leases: {json.dumps(leases)}\r\n"
               f"Content-Length: {size}\r\nConnection: close\r\n\r\n")
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(5)
    s.connect("/run/avps/hostd.sock")
    s.sendall(request.encode() + body)
    return s


def whole(url, key, body):
    text = json.dumps(body).encode()
    return begin(url, len(text), key, method="POST", body=text)


def expect(s, status):
    with s:
        got = s.recv(4096).split()[1]
        assert int(got) == status, (got, status)


def reading(s):
    s.settimeout(0.5)
    try:
        raise AssertionError(("answered before the body was there", s.recv(200)))
    except socket.timeout:
        return s


# --- what a server refuses without reading
before = rss()
for _ in range(6):
    expect(begin(key=""), 403)
    expect(begin(size=60 * MB), 413)
expect(begin(key="c" * 64), 403)
expect(begin(leases=[]), 409)
expect(begin(url=path.replace("stage=a", "stage=b")), 403)
expect(begin("/apps/status", 100, "", method="POST"), 403)
expect(begin("/apps/status", 3 * MB, method="POST"), 413)
expect(begin("/sites/compare", 5 * MB, method="POST"), 413)
assert rss() - before < 24 * 1024, "buffered an unauthorized upload"

# One token uses up its bytes. That stops neither its lease from being renewed, nor anybody else.
opened = [reading(begin()) for _ in range(5)]
expect(begin(), 503)
expect(whole("/lease/renew", a, held[0]), 200)
expect(whole("/apps/status", b, {}), 200)
opened.append(reading(begin(theirs, key=b)))
for s in opened:
    s.close()
time.sleep(0.3)

# The same for the number of its requests.
opened = [begin("/apps/status", 100, method="POST") for _ in range(64)]
time.sleep(0.3)
expect(whole("/apps/status", a, {}), 503)
expect(whole("/apps/status", b, {}), 200)
for s in opened:
    s.close()
time.sleep(0.3)
expect(whole("/apps/status", a, {}), 200)
