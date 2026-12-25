#!/bin/bash
# Does the limit in the CI key (src/cli/ci.ts) hold in other versions of OpenSSH? Each line must say: hostd: yes | other:  | port:
# limactl shell avps2 -- sudo bash -s < test/sshd-versions.sh
for img in debian:12 debian:13 ubuntu:22.04 ubuntu:26.04; do
docker run --rm -i $img bash -s <<'I' 2>&1 | tail -4
export DEBIAN_FRONTEND=noninteractive; (apt-get update && apt-get install -y openssh-server openssh-client curl python3) >/dev/null 2>&1 || echo "no install"
mkdir -p /run/sshd /run/avps; . /etc/os-release; echo "$PRETTY_NAME $(ssh -V 2>&1)"
cat > /s.py <<'P'
import socket,os,sys,threading
def go(p):
    s=socket.socket(socket.AF_UNIX); s.bind(p); os.chmod(p,0o666); s.listen()
    while 1:
        c,_=s.accept(); c.recv(999); c.sendall(b"HTTP/1.0 200 OK\r\n\r\nyes"); c.close()
threading.Thread(target=go,args=("/run/other.sock",)).start(); go("/run/avps/hostd.sock")
P
python3 /s.py & sleep .5
useradd -M -d /k -s /bin/sh ci; usermod -p '*' ci; mkdir -p /k/.ssh; ssh-keygen -q -t ed25519 -N '' -f /key
echo "restrict,port-forwarding,permitopen=\"[/run/avps/hostd.sock]:*\",permitlisten=\"localhost:1\",command=\"cat\" $(cat /key.pub)" > /k/.ssh/authorized_keys
ssh-keygen -A >/dev/null; /usr/sbin/sshd -p 2222
sleep 5 | ssh -i /key -o StrictHostKeyChecking=no -p 2222 -L /tmp/a:/run/avps/hostd.sock -L /tmp/b:/run/other.sock -L 9999:127.0.0.1:2222 ci@127.0.0.1 cat 2>/dev/null & sleep 1.5
echo "hostd: $(curl -s -m1 --unix-socket /tmp/a http://x/) | other: $(curl -s -m1 --unix-socket /tmp/b http://x/) | port: $(curl -s -m1 --http0.9 http://127.0.0.1:9999/)"
kill %1
I
done
