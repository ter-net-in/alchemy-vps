"""A read-only registry on the test VM. Serve one local image, with a made-up Basic login."""
import base64
import hashlib
import json
import ssl
import tarfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import copyfileobj

folder = Path("/opt/avps-test/registry")
auth = base64.b64encode(b"robot:fake-login-7931").decode()
config = {"auths": {"127.0.0.1:5001": {"auth": auth}}}
(folder / "config.json").write_text(json.dumps(config))
(folder / "config.json").chmod(0o600)
blobs = {}


def blob(data, media):
    digest = "sha256:" + hashlib.sha256(data).hexdigest()
    path = folder / digest
    path.write_bytes(data)
    descriptor = {"digest": digest, "mediaType": media, "size": len(data)}
    blobs[digest] = (path, media)
    return descriptor


with tarfile.open(folder / "image.tar") as archive:
    def read(name):
        return archive.extractfile(name).read()

    saved = json.loads(read("manifest.json"))[0]
    manifest = {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "config": blob(read(saved["Config"]), "application/vnd.oci.image.config.v1+json"), "layers": []}
    for layer in saved["Layers"]:
        data = read(layer)
        kind = "+gzip" if data.startswith(b"\x1f\x8b") else ""
        manifest["layers"].append(blob(data, "application/vnd.oci.image.layer.v1.tar" + kind))
    image = blob(json.dumps(manifest).encode(), manifest["mediaType"])["digest"]
    public = blob(json.dumps(manifest, sort_keys=True).encode(), manifest["mediaType"])["digest"]


class Registry(BaseHTTPRequestHandler):
    def do_GET(self):
        private = not self.path.startswith("/v2/public/")
        if not private and self.headers.get("Authorization"):
            (folder / "leaked").touch()
        if private and self.headers.get("Authorization") != "Basic " + auth:
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="test"')
            self.end_headers()
            return
        if private:
            (folder / "used").touch()
        if self.path == "/v2/":
            self.send_response(200)
            self.end_headers()
            return
        digest = self.path.split("/")[-1]
        if digest not in blobs:
            self.send_error(404, "fake-login-7931")
            return
        file, media = blobs[digest]
        self.send_response(200)
        self.send_header("Content-Type", media)
        self.send_header("Docker-Content-Digest", digest)
        self.send_header("Content-Length", str(file.stat().st_size))
        self.end_headers()
        if self.command == "GET":
            with file.open("rb") as f:
                copyfileobj(f, self.wfile)

    do_HEAD = do_GET


server = ThreadingHTTPServer(("127.0.0.1", 5001), Registry)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(folder / "cert.pem", folder / "key.pem")
server.socket = context.wrap_socket(server.socket, server_side=True)
(folder / "public").write_text(public)
(folder / "digest").write_text(image)
server.serve_forever()
