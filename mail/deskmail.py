#!/usr/bin/env python3
"""deskmail: the portable mailbox core. Same folder format as tc, runs on Windows, Mac and Linux.

Model:  Claude Opus 5.5, 2026-11-21
Status: tested on Linux against vendored tc (tests/test_deskmail.py); Windows locking via msvcrt untested on a real Windows machine.

tc (vendor/tc) is the full mailbox: ssh route, shared group mailboxes, Codex route, health.
It needs Linux or WSL (fcntl, pwd, grp, resource, /proc). This file is the subset a session
needs everywhere: send, read, peek, wait, status, and a JSON summary for the Djinn Desk
server. It reads and writes the same layout, so both tools can share one mailbox on Linux:

  mail/to-<name>/NNNNNN-from-<sender>.md   unread; first line "# #N from A to B, <iso time>"
  mail/to-<name>/read/                     read, moved there by `read`
  mail/to-<name>/read/.read-times          one JSON line per message read
  mail/to-<name>/.wait.lock                held by `wait` while it runs: the proof of life
  mail/.seq                                message counter, guarded by a lock on itself
  mail/.box-<name>.lock                    the inbox lock for send and read
  status/<name>.md                         latest self-reported status

Proof of life is a held lock, checked by trying to take it. Taken means someone listens;
free means nobody does. The operating system drops the lock when the process dies, on every
OS, so a crashed listener never looks alive. This needs no /proc.

ROOT is DESK_MAIL_ROOT, else TC_ROOT, else ~/.djinn-desk/mailbox.

Usage:
  deskmail send --from A --to B "text"     (or text on stdin)
  deskmail read NAME | peek NAME
  deskmail wait NAME [--timeout SECONDS]   exit 0 mail, 2 timeout, 3 another wait holds the lock
  deskmail status [NAME TEXT]
  deskmail listening NAME                  exit 0 LIVE, 1 not
  deskmail summary [--json]                every inbox: unread, read, listener, last messages
  deskmail file NAME FILE                  move one unread message of NAME's inbox to read/ (the Desk
                                           files a decision card it answered); exit 1 if not there

@interacts  reads and writes files under ROOT only; prints to stdout and stderr.
@deps       Python 3.8+ standard library; fcntl on POSIX, msvcrt on Windows.
@complexity send and file O(1); read and peek O(m log m) for m messages in one inbox; summary
            O(N * m log m) over N inboxes and m file names each, reading only summary_last_n bodies per inbox
            (a shared tc root: about 120 inboxes, 15,000 messages).
@alloc      one message body at a time; summary holds every inbox's file names and summary_last_n bodies each.
"""
import argparse
import datetime
import json
import os
import re
import sys
import time
from pathlib import Path

CONFIG = {
    "poll_seconds": 5,            # same cadence as tc wait
    "default_timeout_s": 7200,
    "lock_retry_s": 0.05,
    "lock_wait_s": 10,
    "summary_last_n": 20,         # messages per inbox in the JSON summary
    "name_max": 64,
}
NAME_RE = re.compile(r"(?!-)[A-Za-z0-9._-]{1,%d}" % CONFIG["name_max"])
MSG_RE = re.compile(r"^(\d{6,})-from-(.+)\.md$")
EXIT_MAIL, EXIT_ERROR, EXIT_TIMEOUT, EXIT_BUSY = 0, 1, 2, 3

if os.name == "nt":
    import msvcrt

    def _try_lock(fh):
        """Take an exclusive lock on byte 0 without waiting. True if taken."""
        try:
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False

    def _unlock(fh):
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
else:
    import fcntl

    def _try_lock(fh):
        """Take an exclusive flock without waiting. True if taken."""
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False

    def _unlock(fh):
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)


def root():
    """The mailbox folder, from the environment or the default."""
    env = os.environ.get("DESK_MAIL_ROOT") or os.environ.get("TC_ROOT")
    if env is not None and not env.strip():
        raise SystemExit("deskmail: DESK_MAIL_ROOT or TC_ROOT is set but empty; refusing")
    return Path(env) if env else Path.home() / ".djinn-desk" / "mailbox"


def now_iso():
    return datetime.datetime.now().astimezone().isoformat(timespec="seconds")


def check_name(name):
    if not NAME_RE.fullmatch(name or "") or set(name) == {"."}:
        raise SystemExit(f"deskmail: bad mailbox name {name!r}: letters, digits, dot, dash, underscore; no leading dash")
    return name


class Lock:
    """An exclusive lock on a file, held for a with-block. Waits up to lock_wait_s."""

    def __init__(self, path, wait=True):
        self.path, self.wait, self.fh = Path(path), wait, None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(self.path, "a+b")
        if os.name == "nt" and self.path.stat().st_size == 0:
            self.fh.write(b"\0")
            self.fh.flush()
        deadline = time.monotonic() + (CONFIG["lock_wait_s"] if self.wait else 0)
        while not _try_lock(self.fh):
            if time.monotonic() >= deadline:
                self.fh.close()
                self.fh = None
                return None
            time.sleep(CONFIG["lock_retry_s"])
        return self

    def __exit__(self, *exc):
        if self.fh:
            _unlock(self.fh)
            self.fh.close()


def inbox(name):
    return root() / "mail" / f"to-{name}"


def unread(name):
    box = inbox(name)
    if not box.is_dir():
        return []
    return sorted(p for p in box.iterdir() if p.is_file() and MSG_RE.match(p.name))


def send(sender, to, text):
    """Write one message; returns its path."""
    check_name(sender), check_name(to)
    if not text.strip():
        raise SystemExit("tc send: empty message")
    mail = root() / "mail"
    seq = mail / ".seq"
    with Lock(seq) as held:
        if held is None:
            raise SystemExit("deskmail: the message counter is busy; nothing was written. Try again.")
        held.fh.seek(0)
        raw = held.fh.read().decode("ascii", "ignore").strip().strip("\0")
        n = int(raw) + 1 if raw.isdigit() else 1
        held.fh.seek(0)
        held.fh.truncate()
        held.fh.write(str(n).encode())
        held.fh.flush()
    box = inbox(to)
    with Lock(mail / f".box-{to}.lock") as held:
        if held is None:
            raise SystemExit(f"deskmail: inbox {to} is busy; nothing was written. Try again.")
        box.mkdir(parents=True, exist_ok=True)
        final = box / f"{n:06d}-from-{sender}.md"
        tmp = box / f".{final.name}.tmp"
        tmp.write_text(f"# #{n} from {sender} to {to}, {now_iso()}\n\n{text.rstrip()}\n", encoding="utf-8")
        os.replace(tmp, final)
    return final


def read(name, move=True):
    """Print every unread message; with move, file each under read/ and record the time."""
    check_name(name)
    box = inbox(name)
    out = []
    with Lock(root() / "mail" / f".box-{name}.lock") as held:
        if held is None:
            raise SystemExit(f"deskmail: inbox {name} is busy. Try again.")
        for p in unread(name):
            out.append(p.read_text(encoding="utf-8"))
            if move:
                (box / "read").mkdir(exist_ok=True)
                os.replace(p, box / "read" / p.name)
                m = MSG_RE.match(p.name)
                with open(box / "read" / ".read-times", "a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"name": p.name, "number": int(m.group(1)), "read": now_iso()}) + "\n")
    return out


def file_one(name, file_name):
    """Move one unread message to read/ under the inbox lock and record its read time. Returns its new path.

    Only a plain message name in NAME's own inbox is accepted, so a path cannot reach another folder.
    """
    check_name(name)
    if not MSG_RE.fullmatch(file_name or "") or "/" in file_name or "\\" in file_name:
        raise SystemExit(f"deskmail: {file_name!r} is not a message name (NNNNNN-from-NAME.md)")
    box = inbox(name)
    with Lock(root() / "mail" / f".box-{name}.lock") as held:
        if held is None:
            raise SystemExit(f"deskmail: inbox {name} is busy. Try again.")
        src = box / file_name
        if not src.is_file():
            raise SystemExit(f"deskmail: no unread message {file_name} in {name}")
        (box / "read").mkdir(exist_ok=True)
        dest = box / "read" / file_name
        os.replace(src, dest)
        m = MSG_RE.match(file_name)
        with open(box / "read" / ".read-times", "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"name": file_name, "number": int(m.group(1)), "read": now_iso()}) + "\n")
    return dest


def listening(name):
    """True when some process holds this name's wait lock."""
    lock = inbox(name) / ".wait.lock"
    if not lock.exists():
        return False
    with Lock(lock, wait=False) as held:
        return held is None


def wait(name, timeout_s):
    """Hold the wait lock and poll until mail lands. Returns an exit code."""
    check_name(name)
    box = inbox(name)
    box.mkdir(parents=True, exist_ok=True)
    with Lock(box / ".wait.lock", wait=False) as held:
        if held is None:
            print(f"BUSY: another wait already listens for {name}. Start none.", file=sys.stderr)
            return EXIT_BUSY
        deadline = time.monotonic() + timeout_s
        while True:
            n = len(unread(name))
            if n:
                (box / ".wait.exit").write_text(f"mail {now_iso()}\n", encoding="utf-8")
                print(f"MAIL: {n} unread for {name}. Run: tc read {name}")
                return EXIT_MAIL
            if time.monotonic() >= deadline:
                (box / ".wait.exit").write_text(f"timeout {now_iso()}\n", encoding="utf-8")
                print(f"TIMEOUT: no mail for {name} in {timeout_s:g}s. Re-arm: tc wait {name}")
                return EXIT_TIMEOUT
            time.sleep(min(CONFIG["poll_seconds"], max(0.0, deadline - time.monotonic())))


def post_status(name, text):
    check_name(name)
    d = root() / "status"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{name}.md").write_text(f"## {name} status, {now_iso()}\n\n{text.rstrip()}\n", encoding="utf-8")


def names():
    mail = root() / "mail"
    found = {p.name[3:] for p in mail.glob("to-*") if p.is_dir()} if mail.is_dir() else set()
    status = root() / "status"
    if status.is_dir():
        found |= {p.stem for p in status.glob("*.md")}
    return sorted(n for n in found if NAME_RE.fullmatch(n))


def _message(p, state):
    head, _, body = p.read_text(encoding="utf-8").partition("\n")
    m = MSG_RE.match(p.name)
    return {"file": p.name, "number": int(m.group(1)), "from": m.group(2), "state": state,
            "header": head.lstrip("# ").strip(), "body": body.strip()}


def summary():
    """Every inbox as plain data for the Desk server."""
    out = []
    for name in names():
        box = inbox(name)
        rd = sorted(p for p in (box / "read").glob("*.md") if MSG_RE.match(p.name)) if (box / "read").is_dir() else []
        un = unread(name)
        # Pick the newest by the number in the file name, then read only those: reading every body to keep the last
        # summary_last_n took 4.8 s over a 15,000-message mail root (2026-12-10).
        both = [(p, "read") for p in rd] + [(p, "unread") for p in un]
        both.sort(key=lambda x: int(MSG_RE.match(x[0].name).group(1)))
        last = [_message(p, state) for p, state in both[-CONFIG["summary_last_n"]:]]
        st = root() / "status" / f"{name}.md"
        out.append({"name": name, "unread": len(un), "read": len(rd), "listening": listening(name),
                    "status": st.read_text(encoding="utf-8").strip() if st.exists() else None,
                    "messages": last[-CONFIG["summary_last_n"]:]})
    return {"root": str(root()), "time": now_iso(), "inboxes": out}


def main(argv=None):
    ap = argparse.ArgumentParser(prog="deskmail", description="portable file mailbox (tc format)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("send")
    s.add_argument("--from", dest="sender", required=True)
    s.add_argument("--to", required=True)
    s.add_argument("text", nargs="?")
    for c in ("read", "peek", "listening"):
        sub.add_parser(c).add_argument("name")
    w = sub.add_parser("wait")
    w.add_argument("name")
    w.add_argument("--timeout", type=float, default=CONFIG["default_timeout_s"])
    w.add_argument("--keepalive", action="store_true", help="accepted for tc compatibility; no effect")
    st = sub.add_parser("status")
    st.add_argument("name", nargs="?")
    st.add_argument("text", nargs="?")
    fl = sub.add_parser("file")
    fl.add_argument("name")
    fl.add_argument("file")
    sm = sub.add_parser("summary")
    sm.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    if a.cmd == "send":
        text = a.text if a.text is not None else sys.stdin.read()
        p = send(a.sender, a.to, text)
        print(f"sent to {a.to}: {p}")
    elif a.cmd in ("read", "peek"):
        msgs = read(a.name, move=a.cmd == "read")
        if a.cmd == "peek":
            print(f"{len(msgs)} unread for {a.name}")
        else:
            print("\n---\n".join(msgs) + ("\n---" if msgs else f"no unread mail for {a.name}"))
    elif a.cmd == "wait":
        return wait(a.name, a.timeout)
    elif a.cmd == "listening":
        live = listening(check_name(a.name))
        print(f"{a.name}: {'LIVE (lock held)' if live else 'NOT LISTENING'}")
        return 0 if live else 1
    elif a.cmd == "status":
        if a.name and a.text:
            post_status(a.name, a.text)
            print(f"status posted for {a.name}")
        else:
            for n in names():
                p = root() / "status" / f"{n}.md"
                if p.exists():
                    print(p.read_text(encoding="utf-8"))
    elif a.cmd == "file":
        print(f"filed {file_one(a.name, a.file)}")
    elif a.cmd == "summary":
        data = summary()
        if a.json:
            print(json.dumps(data, indent=1))
        else:
            for b in data["inboxes"]:
                print(f"{b['name']}: {b['unread']} unread, {b['read']} read, {'LIVE' if b['listening'] else 'not listening'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
