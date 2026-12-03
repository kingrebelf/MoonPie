#!/usr/bin/env python3
"""Drive the interactive wizard through a pseudo-terminal and save a transcript.

Usage: drive-wizard.py <moonpie-setup> <data dir> <port> <transcript file>

It answers every prompt of `moonpie-setup --rehearsal` the way a person would (wait for the question, type the
answer), including the owner password, the two-factor code computed from the secret the wizard shows, and the
final "apply". Rehearsal mode loads nothing on a GPU. The transcript has colour codes removed and the API key,
the TOTP secret and the setup token replaced by placeholders.
"""
import base64, hashlib, hmac, os, pty, re, select, struct, sys, time, fcntl, termios, secrets

setup, home, port, transcript = sys.argv[1:5]
password = "pw-" + secrets.token_urlsafe(18)
ENTER, YES = "\r", "y"
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b[()][A-Z0-9]|\r")

def totp(secret: str) -> str:
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", int(time.time()) // 30), hashlib.sha1).digest()
    offset = digest[-1] & 15
    return f"{(struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1000000:06d}"

# (text to wait for, keys to send). A callable is given the output so far and returns the keys.
STEPS = [
    ("Data directory", ENTER),
    ("Who runs the server?", ENTER),
    ("Qwen3.8-27B (Standard)\n", None), ("Use the file found at", ENTER),
    ("Path of the GGUF file", ENTER),
    ("Vision projector", ENTER),
    ("MTP draft head", ENTER),
    ("Qwen3.8-27B OBLITERATED (Uncensored)\n", None), ("Use the file found at", ENTER),
    ("Path of the GGUF file", ENTER),
    ("Vision projector", ENTER),
    ("Add a model server that is already running", YES),
    ("Its base URL", "http://127.0.0.1:18500" + ENTER),
    ("Public model id for it", "small" + ENTER),
    ("Model name the upstream expects", "moonpie-dev" + ENTER),
    ("How many requests may it serve at once", "2" + ENTER),
    ("Its context window in tokens", "16384" + ENTER),
    ("Which of these do you want?", "aa" + ENTER),     # "a" ticks all, again unticks all: no generator
    ("Change any home GPU?", ENTER),
    ("Use these suggestions for qwen3.8-27b?", ENTER),
    ("Use these suggestions for qwen3.8-27b-uncensored?", ENTER),
    ("Who may connect directly?", ENTER),
    ("Port for the web UI and API", port + ENTER),
    ("Reach it from the internet", ENTER),
    ("Browser origins allowed", ENTER),
    ("Create the owner account", ENTER),
    ("Owner user name", ENTER),
    ("Owner password\n", ENTER),                       # "Type a password"
    ("Owner password (10 characters or more)", password + ENTER),
    ("Again", password + ENTER),
    ("Add a second factor", YES),
    ("Days a sign-in lasts", ENTER),
    ("Requests per minute per key", ENTER),
    ("Requests at once per key", ENTER),
    ("Store prompts and answers", ENTER),
    ("Apply this firewall profile", ENTER),
    ("Highest permission mode", ENTER),
    ("Set up outgoing mail now?", ENTER),
    ("Currency for cost figures", ENTER),
    ("Electricity price per kWh", ENTER),
    ("Install the root sensors helper", ENTER),
    ("Alert webhook URL", ENTER),
    ("Desktop app downloads", ENTER),                  # the GitHub release; without a token it builds here
    ("Install and enable moonpie-server.service", ENTER),
    ("Create a first API key?", ENTER),
    ("Name of the key", ENTER),
    ("Run a smoke test at the end", ENTER),
    ("Apply this setup?", ENTER),
    ("GitHub token with read access", ENTER),          # private repository: skip, so it builds the Linux packages
    ("The 6-digit code the app shows now", lambda text: totp(re.findall(r"(?<![A-Za-z0-9_])[A-Z2-7]{16,}(?![A-Za-z0-9_])", text)[-1]) + ENTER),
    ("Moon-Pie is set up.", None),
]

pid, fd = pty.fork()
if pid == 0:
    os.environ.update({"TERM": "xterm-256color", "COLUMNS": "150", "LINES": "50", "NO_COLOR": "1"})
    os.execv(setup, [setup, "--home", home, "--rehearsal"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 150, 0, 0))

raw, seen_upto, deadline = "", 0, time.time() + 420
def pump(timeout: float) -> bool:
    global raw
    ready, _, _ = select.select([fd], [], [], timeout)
    if not ready:
        return True
    try:
        chunk = os.read(fd, 65536)
    except OSError:
        return False
    if not chunk:
        return False
    raw += chunk.decode("utf-8", "replace")
    return True

status = "ok"
try:
  for wanted, keys in STEPS:
      while True:
          clean = ANSI.sub("", raw)
          found = clean.find(wanted.strip("\n"), seen_upto)
          if found >= 0:
              seen_upto = found + len(wanted.strip("\n"))
              break
          if time.time() > deadline or not pump(0.5):
              status = f"FAILED waiting for: {wanted!r}"
              break
      if status != "ok":
          break
      if keys is None:
          continue
      time.sleep(0.25)          # let the prompt finish drawing
      pump(0.05)
      text = keys(ANSI.sub("", raw)) if callable(keys) else keys
      for part in ([text[:-1], text[-1]] if len(text) > 1 else [text]):
          os.write(fd, part.encode())
          time.sleep(0.12)
except Exception as error:  # never leave the wizard running
  status = f"FAILED: {error!r}"

end = time.time() + 20
while time.time() < end and pump(0.5):
    pass
try:
    _, code = os.waitpid(pid, os.WNOHANG)
except ChildProcessError:
    code = 0
if status != "ok":
    try:
        os.kill(pid, 15)
    except ProcessLookupError:
        pass

clean = ANSI.sub("", raw)
# clack redraws a prompt on every key press; keep the last drawing of each consecutive duplicate block of lines.
lines, out = clean.split("\n"), []
for line in lines:
    if out and out[-1].rstrip() == line.rstrip():
        continue
    out.append(line.rstrip())
clean = "\n".join(out)
clean = re.sub(r"mp_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}", "mp_<id>_<redacted>", clean)
clean = re.sub(r"(?<![A-Za-z0-9_])[A-Z2-7]{16,}(?![A-Za-z0-9_])", "<TOTP secret redacted>", clean)
clean = re.sub(r"secret=[A-Z2-7]+", "secret=<redacted>", clean)
clean = clean.replace(password, "<password>")
# The QR code encodes the TOTP secret: keep one line saying it was shown.
kept, in_qr = [], False
for line in clean.split("\n"):
    blocks = sum(line.count(ch) for ch in "█▀▄")
    if blocks >= 12:
        if not in_qr:
            kept.append("│  [QR code shown here: 25 lines of block characters, removed from the transcript]")
        in_qr = True
        continue
    in_qr = False
    kept.append(line)
clean = "\n".join(kept).replace(home, "<data dir>")
with open(transcript, "w") as handle:
    handle.write(f"# moonpie-setup --home <temp dir> --rehearsal, driven through a pty by drive-wizard.py\n# result: {status}; exit status word: {code}\n\n{clean}\n")
print(status)
sys.exit(0 if status == "ok" else 1)
