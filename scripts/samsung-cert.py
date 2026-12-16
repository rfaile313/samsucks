#!/usr/bin/env python3
"""Create a Samsung TV author + distributor certificate from the command line.

Tizen 7+ TVs (2023 models, and older ones updated to Tizen 7+) reject plain Tizen
certificates. This does what Tizen's Certificate Manager does, without the GUI:

  1. Samsung account sign-in in the browser (callback on http://localhost:4794)
  2. Author CSR      -> https://svdca.samsungqbe.com/apis/v3/authors
  3. Distributor CSR -> https://svdca.samsungqbe.com/apis/v3/distributors
     (Public privilege, bound to the TV's DUID)
  4. Bundle both into ~/SamsungCertificate/<profile>/{author,distributor}.p12

Samsung's CA certificates are read from the Certificate Manager jar in Tizen Studio.

usage: samsung-cert.py <profile> <DUID> <password> <tizen-studio-dir>
"""
import glob, http.server, json, os, subprocess, sys, tempfile, urllib.error
import urllib.parse, urllib.request, uuid, webbrowser, zipfile

PROFILE, DUID, PW, TIZEN_STUDIO = sys.argv[1:5]
OUT = os.path.expanduser(f"~/SamsungCertificate/{PROFILE}")
REDIRECT = "http://localhost:4794/signin/callback"
LOGIN = ("https://account.samsung.com/mobile/account/check.do?serviceID=v285zxnl3h"
         "&actionID=StartOAuth2&accessToken=Y&redirect_uri=" + REDIRECT)
CA = "https://svdca.samsungqbe.com/apis/v3/"


def sh(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def ca_file(name, tmp):
    jars = glob.glob(f"{TIZEN_STUDIO}/**/org.tizen.common.cert_*.jar", recursive=True)
    if not jars:
        sys.exit(f"Samsung certificate extension not found in {TIZEN_STUDIO}")
    with zipfile.ZipFile(sorted(jars)[-1]) as z:
        path = os.path.join(tmp, name)
        with open(path, "wb") as f:
            f.write(z.read("res/ca/" + name))
    return path


# --- 1. Samsung account sign-in ------------------------------------------------
auth = {}

class Callback(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        try:
            auth.update(json.loads(urllib.parse.parse_qs(body)["code"][0]))
            msg = "Signed in. You can close this tab and go back to the terminal."
        except Exception:
            msg = "Sign-in failed: unexpected response from Samsung."
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        self.wfile.write(msg.encode())

    def log_message(self, *a):
        pass

server = http.server.HTTPServer(("127.0.0.1", 4794), Callback)
print("  Sign in with your Samsung account in the browser.")
print("  If no browser opens, visit:\n    " + LOGIN, flush=True)
webbrowser.open(LOGIN)
while "access_token" not in auth:
    server.handle_request()
server.server_close()
TOKEN, USER, EMAIL = auth["access_token"], auth["userId"], auth.get("inputEmailID", "")

# --- 2. keys + CSRs -----------------------------------------------------------
os.makedirs(OUT, exist_ok=True)
os.chdir(OUT)
tmp = tempfile.mkdtemp()
sh("openssl", "genrsa", "-out", f"{tmp}/author.key", "2048")
sh("openssl", "req", "-new", "-key", f"{tmp}/author.key", "-out", f"{tmp}/author.csr",
   "-subj", f"/CN={PROFILE}")
with open(f"{tmp}/distributor.cnf", "w") as f:
    f.write(f"""[req]
distinguished_name = dn
req_extensions = ext
prompt = no
[dn]
CN = TizenSDK
emailAddress = {EMAIL}
[ext]
subjectAltName = URI:URN:tizen:packageid=,URI:URN:tizen:deviceid={DUID}
""")
sh("openssl", "genrsa", "-out", f"{tmp}/distributor.key", "2048")
sh("openssl", "req", "-new", "-key", f"{tmp}/distributor.key", "-out", f"{tmp}/distributor.csr",
   "-config", f"{tmp}/distributor.cnf", "-sha512")


# --- 3. have Samsung sign them -----------------------------------------------
def sign(kind, extra):
    boundary = uuid.uuid4().hex
    fields = {"access_token": TOKEN, "user_id": USER, "platform": "VD", **extra}
    body = b"".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
        for k, v in fields.items())
    with open(f"{tmp}/{kind}.csr", "rb") as f:
        body += (f'--{boundary}\r\nContent-Disposition: form-data; name="csr"; filename="{kind}.csr"\r\n'
                 f'Content-Type: application/octet-stream\r\n\r\n').encode() + f.read() + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    req = urllib.request.Request(CA + kind + "s", data=body, method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            crt = r.read().decode()
    except urllib.error.HTTPError as e:
        sys.exit(f"Samsung refused the {kind} certificate (HTTP {e.code}): {e.read().decode(errors='replace')}")
    if "BEGIN CERTIFICATE" not in crt:
        sys.exit(f"Unexpected response for the {kind} certificate:\n{crt[:500]}")
    with open(f"{tmp}/{kind}.crt", "w") as f:
        f.write(crt)

sign("author", {})
sign("distributor", {"privilege_level": "Public", "developer_type": "Individual"})

# --- 4. PKCS#12, with 3DES/SHA1 so Tizen Studio's Java can read it --------------
legacy = ["-keypbe", "PBE-SHA1-3DES", "-certpbe", "PBE-SHA1-3DES", "-macalg", "sha1"]
for kind, chain in (("author", "vd_tizen_dev_author_ca.cer"), ("distributor", "vd_tizen_dev_public2.crt")):
    sh("openssl", "pkcs12", "-export", "-out", f"{kind}.p12", "-inkey", f"{tmp}/{kind}.key",
       "-in", f"{tmp}/{kind}.crt", "-certfile", ca_file(chain, tmp),
       "-name", "usercertificate", "-passout", f"pass:{PW}", *legacy)
for f in os.listdir(tmp):
    os.remove(os.path.join(tmp, f))
os.rmdir(tmp)
print(f"  Certificates saved in {OUT}", flush=True)
