#!/usr/bin/env python3
"""Sync the committed code of this repo to the other mobius deployments in one shot.

Deployments
  yiteam  docker container mobius-system on 192.168.4.254 (ssh alias 4.254), repo /app, line yi-dev
  7254    host-level pm2 on 192.168.7.254 (ssh alias 7.254), repo ~/mobius, line main (GitHub unreachable there)
  github  remote `github` (ssh alias github-mobius): main, dev, and yi-dev when yiteam is synced

Steps per deployment (yiteam and 7254 run in parallel)
  preflight -> content checks on <remote HEAD>..target (single-pass regex scans, history scan is
  incremental from the last checked tip) -> fast-forward through a thin bundle over ssh ->
  untracked extension directories (rsync, 7254 only; extension.json is never overwritten) ->
  pm2 reload (start.py --detach only when frontend, env or start scripts changed) -> health
  git_commit == target -> github push -> local dev / yi-dev refs

Usage
  python3 deploy/sync-mobius.py                                 # yiteam + 7254 + github, target = main
  python3 deploy/sync-mobius.py --to 7254 --ext ai-image-assistant  # one deployment, one extension
  python3 deploy/sync-mobius.py --full-deploy                   # force start.py --detach everywhere
  python3 deploy/sync-mobius.py --no-deploy                     # update checkouts only
  python3 deploy/sync-mobius.py --backup                        # also stream a full refs bundle to this machine

Exit code 0 only when every selected deployment ends with health == target (or --no-deploy and HEAD == target).
"""
import argparse
import datetime as dt
import json
import os
import re
import shlex
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STAMP = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
LOCAL_BACKUPS = os.path.expanduser("~/.mobius-backups")
CACHE_DIR = os.path.expanduser("~/.cache/mobius-sync")
CHECKED_TIP = os.path.join(CACHE_DIR, "checked-tip")
# one master connection per host is reused by every ssh and rsync call of the run (saves a handshake per command)
SSH_BASE = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=yes",
            "-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-o", "ControlPath=" + os.path.expanduser("~/.ssh/cm-%C")]

NAME_RE = re.compile("[一-鿿]")
AI_RE = re.compile("claude|anthropic|codex|openai|chatgpt|gpt-?[0-9]|copilot|gemini|co-authored-by|generated with|cursoragent", re.I)
AI_FALSE_POSITIVE_RE = re.compile("cursor catalog|cursor browse", re.I)
CHECK_DIR = os.path.expanduser("~/.config/git-sync-check")
KEYWORDS_FILE = os.path.join(CHECK_DIR, "keywords.txt")                  # must be absent everywhere, history included
KEYWORDS_FORWARD_FILE = os.path.join(CHECK_DIR, "keywords-forward.txt")  # must be absent in the tree and in new commits


def _read_list(path):
    if not os.path.exists(path):
        return []
    return [l.strip() for l in open(path, encoding="utf-8") if l.strip() and not l.startswith("#")]


KEYWORDS = _read_list(KEYWORDS_FILE)
KEYWORDS_FORWARD = KEYWORDS + _read_list(KEYWORDS_FORWARD_FILE)
if not KEYWORDS_FORWARD:
    sys.exit(f"no keywords configured in {KEYWORDS_FILE} / {KEYWORDS_FORWARD_FILE}")
KEYWORD_RE = re.compile("|".join(re.escape(k) for k in KEYWORDS), re.I)
KEYWORD_FORWARD_RE = re.compile("|".join(re.escape(k) for k in KEYWORDS_FORWARD), re.I)
PATH_RE = re.compile("/home/(" + "|".join(re.escape(k) for k in KEYWORDS_FORWARD) + ")", re.I)
ALLOWED_EMAIL = "mobius_os@163.com"
SECRET_RE = re.compile("ghp_|gho_|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\\.|BEGIN [A-Z ]*PRIVATE KEY|passw(or)?d\\s*[:=]", re.I)
EMAIL_RE = re.compile("[A-Za-z0-9._%+-]@(?!163\\.com)[A-Za-z0-9.-]+\\.(com|cn|org|net|io)")
LAN_IP_RE = re.compile("\\b(192\\.168|10\\.\\d+|172\\.(1[6-9]|2\\d|3[01]))\\.")
NAMES = _read_list(os.path.join(CHECK_DIR, "names.txt"))
# paths that need a full start.py run (frontend build, env wiring, process manager layout); anything else is a pm2 reload
FULL_DEPLOY_FILES = {"start.py", "boot_utils.py", ".env.default", "mobius/index.html", "mobius/package.json",
                     "mobius/ecosystem.config.js", "mobius/start_product.py", "mobius/tsconfig.backend.json"}
FULL_DEPLOY_PREFIXES = ("mobius/frontend/", "mobius/public/")


class Fail(Exception):
    pass


def run(cmd, stdin=None, check=True, timeout=900, cwd=ROOT):
    """Run a local command and return stdout; raise Fail with stderr on error."""
    r = subprocess.run(cmd, input=stdin, capture_output=True, cwd=cwd, timeout=timeout)
    if check and r.returncode != 0:
        raise Fail(f"command failed ({r.returncode}): {' '.join(cmd)[:200]}\n{(r.stderr or b'').decode(errors='replace')[-600:]}")
    return r.stdout.decode(errors="replace") if r.stdout else ""


def git(*args, **kw):
    return run(["git", *args], **kw).strip()


def is_ancestor(a, b):
    return subprocess.run(["git", "merge-base", "--is-ancestor", a, b], cwd=ROOT, capture_output=True).returncode == 0


def _q(s):
    """Quote a string for a remote bash -c argument."""
    return "'" + s.replace("'", "'\"'\"'") + "'"


# ---------- deployment descriptors ----------
class Deployment:
    name, line, health_url, repo, app_dir = "", "", "", "", ""

    def sh(self, script, stdin=None, timeout=900, check=True):
        raise NotImplementedError

    def head(self):
        return self.sh(f"cd {self.repo} && GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD").strip()

    def dirty_tracked(self):
        out = self.sh(f"cd {self.repo} && GIT_OPTIONAL_LOCKS=0 git status --porcelain | grep -v '^??' | sed -E 's/^.. //' | sed -E 's/.* -> //' || true")
        return {l.strip() for l in out.splitlines() if l.strip()}

    def health(self):
        try:
            return json.loads(self.sh(f"curl -s -m 5 {self.health_url} || true").strip() or "{}").get("git_commit_short", "")
        except Fail:
            return ""


class Yiteam(Deployment):
    name, line, health_url, repo, app_dir = "yiteam", "yi-dev", "http://127.0.0.1:33316/api/v2/health", "/app", "/app/mobius"
    ssh = SSH_BASE + ["4.254"]  # ssh alias: user and key come from ~/.ssh/config
    db_files = ["'/data/mobuis.db'", "'/data/agent-history-store.db'"]  # JS expressions evaluated on the remote
    node_modules = "'/app/mobius/node_modules/better-sqlite3'"
    pm2 = "npx --no-install pm2"

    def sh(self, script, stdin=None, timeout=900, check=True):
        cmd = self.ssh + ["docker exec -i mobius-system sh -c " + _q(script)]
        r = subprocess.run(cmd, input=stdin, capture_output=True, cwd=ROOT, timeout=timeout)
        if check and r.returncode != 0:
            raise Fail(f"[{self.name}] remote command failed: {script[:120]}\n{r.stderr.decode(errors='replace')[-500:]}")
        return r.stdout.decode(errors="replace")


class Host7254(Deployment):
    name, line, health_url, repo, app_dir = "7254", "main", "http://127.0.0.1:33316/api/v2/health", "~/mobius", "~/mobius/mobius"
    ssh = SSH_BASE + ["7.254"]
    db_files = ["process.env.HOME + '/mobius/host_data/data/mobuis.db'"]
    node_modules = "process.env.HOME + '/mobius/mobius/node_modules/better-sqlite3'"
    pm2 = "npx --no-install pm2"  # pm2 is a local dependency of the app; only node lives in the nvm bin dir

    def sh(self, script, stdin=None, timeout=900, check=True):
        # non-interactive ssh shells do not load nvm from .bashrc, so node is put on PATH explicitly
        prelude = "NODE_BIN=$(dirname \"$(readlink /proc/$(pgrep -f 'PM2 v.*God' | head -1)/exe 2>/dev/null)\" 2>/dev/null); [ -x \"$NODE_BIN/node\" ] || NODE_BIN=$(ls -d $HOME/.nvm/versions/node/*/bin 2>/dev/null | tail -1); export PATH=\"$NODE_BIN:$PATH\"\n"
        r = subprocess.run(self.ssh + ["bash -c " + _q(prelude + script)], input=stdin, capture_output=True, cwd=ROOT, timeout=timeout)
        if check and r.returncode != 0:
            raise Fail(f"[{self.name}] remote command failed: {script[:120]}\n{r.stderr.decode(errors='replace')[-500:]}")
        return r.stdout.decode(errors="replace")


# ---------- preflight + checks (single git invocation per scan) ----------
def preflight(target_ref, allow_dirty):
    if git("branch", "--show-current") != "main":
        raise Fail("local checkout is not on main")
    dirty = git("status", "--porcelain")
    if dirty and not allow_dirty:
        raise Fail("working tree has uncommitted changes (they would not be synced, and a later deploy would bake them in):\n" + dirty)
    return git("rev-parse", "--verify", target_ref + "^{commit}")


def scan_history(target, problems):
    """Message scan of the whole history, incremental from the last tip that passed."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    prev = open(CHECKED_TIP, encoding="utf-8").read().strip() if os.path.exists(CHECKED_TIP) else ""
    incremental = bool(prev) and is_ancestor(prev, target)
    rng = f"{prev}..{target}" if incremental else target
    text = git("log", "--format=%x00%h%x00%B", rng)
    strict_hits, forward_hits, trailers, pending = [], [], [], 0
    for chunk in text.split("\0"):
        if not chunk.strip():
            continue
        h, _, body = chunk.partition("\0")
        h = h.strip()
        if KEYWORD_RE.search(body):
            strict_hits.append(h)
        elif KEYWORD_FORWARD_RE.search(body):
            if incremental:
                forward_hits.append(h)   # a new commit must not add a forward-only keyword
            else:
                pending += 1              # historical footprint, reported but not blocking
        if re.search("co-authored-by", body, re.I):
            trailers.append(h)
    if strict_hits:
        problems.append(f"forbidden keyword in commit messages: {strict_hits[:5]}")
    if forward_hits:
        problems.append(f"forward-only keyword in new commit messages: {forward_hits[:5]}")
    if trailers:
        problems.append(f"Co-Authored-By trailer in history: {trailers[:5]}")
    if pending:
        return f"note: {pending} historical messages still carry a forward-only keyword (history rewrite pending)"
    return ""


def content_checks(base, target, skip):
    """Checks on the outgoing range plus the target tree and history; returns (has_ddl, note, files)."""
    problems, note = [], ""
    rng = f"{base}..{target}"
    files = git("diff", "--name-only", rng).splitlines()
    has_ddl = False
    if not skip:
        records = [r for r in git("log", "--format=%x00%h%x09%an%x09%ae%x09%s%x09%b", rng).split("\0") if r.strip()]
        for record in records:
            parts = record.lstrip("\n").split("\t", 4)
            if len(parts) < 4:
                continue
            h, an, ae, s = parts[:4]
            body = parts[4] if len(parts) > 4 else ""
            if NAME_RE.search(s):
                problems.append(f"CJK in subject {h}: {s}")
            if AI_RE.search(s + body) and not AI_FALSE_POSITIVE_RE.search(s + body):
                problems.append(f"AI tool reference in message {h}: {s[:100]}")
            if ae != ALLOWED_EMAIL:
                problems.append(f"unexpected identity in {h}: {an} <{ae}>")
        # this checker necessarily spells out the patterns it looks for, so its own source is left out of the added-line scan
        added = [l[1:] for l in git("diff", rng, "--", ".", ":(exclude)deploy/sync-mobius.py").splitlines() if l.startswith("+") and not l.startswith("+++")]
        added_text = "\n".join(added)
        for label, rx in (("local home path", PATH_RE), ("other e-mail", EMAIL_RE), ("secret-like token", SECRET_RE), ("LAN IP", LAN_IP_RE), ("forbidden keyword", KEYWORD_FORWARD_RE)):
            hits = [l for l in added if rx.search(l) and not (label == "secret-like token" and l.strip() == 'password: ""')]
            if hits:
                problems.append(f"{label} in added lines: {hits[0][:100]}")
        if NAMES:
            lowered = added_text.lower()
            for n in NAMES:
                if n.lower() in lowered:
                    problems.append(f"listed personal name in added lines ({n[:3]}...)")
                    break
        tree_hits = git("grep", "-i", "-l", "-E", "|".join(KEYWORDS_FORWARD), target, "--", ".", check=False).splitlines()
        if tree_hits:
            problems.append(f"forbidden keyword present in the target tree: {tree_hits[:3]}")
        note = scan_history(target, problems)
        backend = "\n".join(l for l in git("diff", rng, "--", "mobius/backend/repositories", "mobius/backend/db.ts", "mobius/backend/services", check=False).splitlines() if l.startswith("+"))
        has_ddl = bool(re.search("ALTER TABLE|CREATE TABLE( IF NOT EXISTS)? ", backend, re.I))
    log(f"range {rng}: {len(git('log', '--format=%h', rng).splitlines())} commits, {git('diff', '--shortstat', rng) or 'no changes'}, DDL={'yes' if has_ddl else 'no'}")
    if problems:
        raise Fail("content check failed:\n  - " + "\n  - ".join(problems))
    if not skip:
        os.makedirs(CACHE_DIR, exist_ok=True)
        with open(CHECKED_TIP, "w", encoding="utf-8") as f:
            f.write(target + "\n")
    return has_ddl, files


# ---------- remote operations ----------
def db_backup(dep):
    """Online sqlite copies on the remote (only needed when the range changes schema)."""
    files = ", ".join(f"[{p}, {p}.sync-backup-{STAMP}]" for p in dep.db_files)
    script = ("const D = require(" + dep.node_modules + ");\nconst fs = require('fs');\n"
              f"const pairs = [{files}];\n"
              "(async () => { for (const [src, dst] of pairs) { if (!fs.existsSync(src)) { console.log('skip', src); continue; }\n"
              "  await new D(src, { readonly: true }).backup(dst); const c = new D(dst, { readonly: true }).pragma('quick_check', { simple: true });\n"
              "  console.log(dst, 'quick_check:', c); if (c !== 'ok') process.exit(1); } })().catch((e) => { console.error('backup failed', e.message); process.exit(1); });\n")
    remote = f"/tmp/sync-db-backup-{dep.name}-{STAMP}.js"
    dep.sh(f"cat > {remote}", stdin=script.encode())
    out = dep.sh(f"cd {dep.app_dir} && node {remote} && rm -f {remote}")
    log("  db backup: " + " | ".join(l.strip() for l in out.splitlines() if l.strip()))


def full_backup(dep, local_dir):
    """Full refs bundle kept on the remote and streamed to this machine (only with --backup)."""
    os.makedirs(local_dir, exist_ok=True)
    remote = f"/tmp/sync-backup-{STAMP}.bundle" if dep.name == "yiteam" else f"$HOME/mobius-backup-{STAMP}/all-refs.bundle"
    mkdir = "" if dep.name == "yiteam" else f"mkdir -p $HOME/mobius-backup-{STAMP} && "
    dep.sh(f"set -e; {mkdir}cd {dep.repo} && git bundle create {remote} --all >/dev/null 2>&1 && git bundle verify {remote} >/dev/null 2>&1")
    cat = dep.ssh + (["docker exec mobius-system cat " + remote] if dep.name == "yiteam" else [f"cat {remote}"])
    data = subprocess.run(cat, capture_output=True, cwd=ROOT, timeout=900).stdout
    with open(os.path.join(local_dir, "all-refs.bundle"), "wb") as f:
        f.write(data)
    log(f"  backup: {local_dir}/all-refs.bundle ({len(data) // 1024} KB)")


def ship_code(dep, target, remote_head):
    """Thin bundle over ssh, then a fast-forward on the remote."""
    ship_branch = f"sync-ship-{dep.name}"
    bundle = f"/tmp/sync-{dep.name}-{STAMP}.bundle"
    git("branch", "-f", ship_branch, target)
    try:
        run(["git", "bundle", "create", bundle, ship_branch, "--not", remote_head])
    finally:
        git("branch", "-D", ship_branch)
    remote_bundle = f"/tmp/sync-{dep.name}-{STAMP}.bundle"
    with open(bundle, "rb") as f:
        dep.sh(f"cat > {remote_bundle}", stdin=f.read())
    os.remove(bundle)
    tracking = f"git update-ref refs/remotes/origin/main {target};" if dep.name == "7254" else ":"
    out = dep.sh(
        f"set -e; cd {dep.repo}; git bundle verify {remote_bundle} >/dev/null 2>&1; "
        f"git fetch -q {remote_bundle} refs/heads/{ship_branch}:refs/heads/{ship_branch}; "
        f"[ \"$(git merge-base --is-ancestor HEAD {ship_branch} && echo yes)\" = yes ] || {{ echo 'not a fast-forward'; exit 4; }}; "
        f"merge_out=$(git merge --ff-only {ship_branch} 2>&1) || {{ echo \"$merge_out\" | tail -3; exit 5; }}; echo \"$merge_out\" | tail -1; "
        f"git branch -D {ship_branch} >/dev/null; git branch -f dev {target}; {tracking} echo \"HEAD=$(git rev-parse --short HEAD)\"; rm -f {remote_bundle}"
    )
    return out.strip().replace("\n", " | ")


def sync_extensions(dep, ext_names, allow_create, include_config):
    """rsync untracked extension directories; a directory missing on the target is created only when explicitly requested.

    extension.json is deployment configuration (open/guest policy, RSI issue and session ids, model wiring) and is
    never overwritten unless --include-ext-config is given; a difference is only reported."""
    synced = []
    absent = []
    excludes = ["--exclude", "node_modules", "--exclude", ".git", "--exclude", ".deploy*", "--exclude", "*.log"]
    for name in ext_names:
        local = os.path.join(ROOT, "mobius", "extension", name)
        if not os.path.isdir(local):
            log(f"  extension {name}: not present locally, skipped")
            continue
        remote_dir = f"{dep.repo}/mobius/extension/{name}"
        existed = dep.sh(f"test -d {remote_dir} && echo yes || echo no").strip() == "yes"
        if not existed and not allow_create:
            absent.append(name)
            continue
        rs = ["rsync", "-rlpt", "--itemize-changes", *excludes]
        if not include_config:
            rs += ["--exclude", "extension.json"]
            cfg = run(["rsync", "-rlpt", "--dry-run", "--itemize-changes", "-e", " ".join(SSH_BASE), os.path.join(local, "extension.json"), f"7.254:{remote_dir}/extension.json"]).splitlines()
            if any("extension.json" in l for l in cfg):
                log(f"  extension {name}: extension.json differs (deployment config: left alone on {dep.name})")
        if existed:
            dep.sh(f"set -e; B=$HOME/mobius-backup-{STAMP}; mkdir -p $B; tar cf $B/ext-{name}-before.tar -C {dep.repo}/mobius/extension {name}")
        out = run(rs + ["-e", " ".join(SSH_BASE), local + "/", f"7.254:{remote_dir}/"]).splitlines()
        changes = [l for l in out if not l.startswith(".d") and l.strip() and not l.startswith("sending")]
        if not changes:
            log(f"  extension {name}: up to date")
            continue
        log(f"  extension {name}: {'created, ' if not existed else ''}{len(changes)} file(s)" + (" updated" if existed else "") + ": " + ", ".join(l.split()[-1] for l in changes[:5]))
        synced.append(name)
    if absent:
        log(f"  extensions not present on {dep.name} (left alone): {', '.join(absent)}")
    return synced


def deploy(dep, target, files, force_full):
    """pm2 reload for code-only changes, start.py --detach when the build or wiring changed."""
    if force_full or any(f in FULL_DEPLOY_FILES or f.startswith(FULL_DEPLOY_PREFIXES) for f in files):
        log("deploy: start.py --detach (frontend/env/start scripts in range)")
        # the remote keeps the exit code and prints the tail of its own log, so a failed start is reported immediately
        dep.sh(f"cd {dep.repo} && python3 start.py --detach >/tmp/sync-start-{STAMP}.log 2>&1; rc=$?; grep -E 'online|errored|stopped|failed|Error' /tmp/sync-start-{STAMP}.log | head -4; exit $rc", timeout=1200)
        return "full"
    log("deploy: pm2 reload (code-only change)")
    out = dep.sh(f"cd {dep.app_dir} && {dep.pm2} reload mobius-system mobius-system-tokenproxy 2>&1 || {{ cd {dep.app_dir} && {dep.pm2} reload mobius-system mobius-system-tokenproxy 2>&1; exit 1; }}")
    summary = " | ".join(l.strip() for l in out.splitlines() if "online" in l or "errored" in l or "stopped" in l)
    if summary:
        log("  " + summary[:400])
    return "reload"


def verify(dep, target, timeout=180):
    deadline = time.time() + timeout
    got = ""
    while time.time() < deadline:
        got = dep.health()
        if got and target.startswith(got) and len(got) >= 7:
            return got
        time.sleep(2)
    raise Fail(f"health never reported {target[:7]} (last: {got or 'n/a'})")


def sync_deployment(dep, target, args):
    """Everything done on one deployment; log lines land in the worker buffer set by the caller."""
    started = time.time()
    remote_head = dep.head()
    if remote_head == target:
        log(f"already at {target[:8]}")
        running = dep.health()
        if args.no_deploy:
            pass
        elif not running.startswith(target[:7]):
            # checkout is current but the service still runs an older commit: restart for the files between them
            running_full = git("rev-parse", "--verify", "--quiet", running + "^{commit}", check=False).strip() if len(running) >= 7 else ""
            files = git("diff", "--name-only", running_full, target).splitlines() if running_full and is_ancestor(running_full, target) else []
            log(f"service runs {running or 'n/a'}; restarting for {len(files) or 'unknown count of'} changed file(s)")
            deploy(dep, target, files, not files)
    else:
        if subprocess.run(["git", "cat-file", "-e", remote_head], cwd=ROOT, capture_output=True).returncode != 0:
            raise Fail(f"remote HEAD {remote_head[:8]} is unknown locally; fetch it first (this is a merge, not a sync)")
        if not is_ancestor(remote_head, target):
            raise Fail(f"remote HEAD {remote_head[:8]} is not an ancestor of the target; this is a merge, not a sync")
        has_ddl, files = content_checks(remote_head, target, args.skip_checks)
        dirty = dep.dirty_tracked()
        clash = sorted(dirty & set(files))
        if clash:
            # the backend rewrites tracked manifests at runtime; when the remote's edit is byte-identical to what the
            # incoming commit contains, dropping it is lossless and lets the fast-forward proceed
            identical = all(dep.sh(f"cd {dep.repo} && git hash-object {shlex.quote(f)}").strip() == git("rev-parse", f"{target}:{f}", check=False).strip() for f in clash)
            if not identical:
                raise Fail("tracked files modified on the remote would be overwritten by the sync; commit or stash them there first: " + ", ".join(clash[:8]))
            dep.sh(f"cd {dep.repo} && git checkout -- " + " ".join(shlex.quote(f) for f in clash))
            log(f"remote runtime edits to {len(clash)} file(s) are identical to the target; dropped before the fast-forward")
        if has_ddl:
            db_backup(dep)
        if args.backup:
            full_backup(dep, os.path.join(LOCAL_BACKUPS, f"{dep.name}-{STAMP}"))
        log(f"prev HEAD {remote_head[:8]} -> " + ship_code(dep, target, remote_head))
        if not args.no_deploy:
            deploy(dep, target, files, args.full_deploy)
    if dep.name == "7254" and not args.no_ext:
        ext_names = args.ext if args.ext is not None else untracked_extension_names()
        sync_extensions(dep, ext_names, allow_create=args.ext is not None, include_config=args.include_ext_config)
    if remote_head == target and args.no_deploy:
        pass
    elif args.no_deploy:
        log(f"checkout updated, service not restarted (health {dep.health() or 'n/a'})")
    else:
        log(f"health: git_commit_short={verify(dep, target)}")
    log(f"{dep.name}: done in {time.time() - started:.0f}s")
    return "ok"


def push_github(target, with_yi_dev):
    heads = dict(l.split()[::-1] for l in run(["git", "ls-remote", "--heads", "github", "main", "dev", "yi-dev"]).splitlines() if l.strip())
    specs = []
    for ref in ["main", "dev"] + (["yi-dev"] if with_yi_dev else []):
        expected = heads.get("refs/heads/" + ref, "")
        if expected == target:
            continue
        specs += [f"--force-with-lease={ref}:{expected}" if expected else ref, f"{target}:refs/heads/{ref}"]
    if not specs:
        log("  github: already at target")
        return
    run(["git", "push", "github", *specs])
    log(f"github: pushed {target[:8]} to " + ", ".join(spec.split(":refs/heads/")[1] for spec in specs if ":refs/heads/" in spec))


def untracked_extension_names():
    names = []
    ext_root = os.path.join(ROOT, "mobius", "extension")
    tracked = set(git("ls-files", "mobius/extension").splitlines())
    for name in sorted(os.listdir(ext_root)) if os.path.isdir(ext_root) else []:
        if os.path.isdir(os.path.join(ext_root, name)) and not any(f.startswith(f"mobius/extension/{name}/") for f in tracked):
            names.append(name)
    return names


OUT = threading.local()


def log(msg):
    """Print, or append to the current worker thread's buffer when running deployments in parallel."""
    lines = getattr(OUT, "lines", None)
    if lines is None:
        print(msg, flush=True)
    else:
        lines.append("  " + msg)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--to", default="yiteam,7254,github", help="comma separated: yiteam,7254,github")
    ap.add_argument("--target", default="main", help="commit / ref to sync (default: main)")
    ap.add_argument("--ext", action="append", default=None, help="untracked extension dir to rsync to 7254 (repeatable; default: every untracked dir present on both sides)")
    ap.add_argument("--no-ext", action="store_true", help="do not touch untracked extension dirs")
    ap.add_argument("--include-ext-config", action="store_true", help="also overwrite extension.json of synced extensions (deployment config; off by default)")
    ap.add_argument("--no-deploy", action="store_true", help="update checkouts only, do not restart")
    ap.add_argument("--full-deploy", action="store_true", help="force start.py --detach on every deployment")
    ap.add_argument("--backup", action="store_true", help="also stream a full refs bundle of each remote to this machine")
    ap.add_argument("--skip-checks", action="store_true", help="skip the commit content checks")
    ap.add_argument("--allow-dirty", action="store_true", help="allow uncommitted local changes (they are not synced)")
    args = ap.parse_args()
    selected = [t.strip() for t in args.to.split(",") if t.strip()]
    unknown = [t for t in selected if t not in ("yiteam", "7254", "github")]
    if unknown:
        sys.exit(f"unknown target(s): {unknown}")

    t0 = time.time()
    target = preflight(args.target, args.allow_dirty)
    log(f"target {target[:8]} ({git('log', '-1', '--format=%s', target)})")
    results = {}

    deps = [Yiteam() if n == "yiteam" else Host7254() for n in selected if n != "github"]
    outputs = {d.name: [] for d in deps}

    def worker(dep):
        OUT.lines = outputs[dep.name]
        try:
            return dep.name, sync_deployment(dep, target, args), None
        except Fail as e:
            return dep.name, "FAILED", str(e)
        except Exception as e:  # any other failure is reported per deployment instead of aborting the run
            return dep.name, "FAILED", f"{type(e).__name__}: {e}"

    if deps:
        with ThreadPoolExecutor(max_workers=len(deps)) as pool:
            outcomes = list(pool.map(worker, deps))
        for name, status, error in outcomes:
            log(f"== {name} ==")
            for line in outputs[name]:
                log(line)
            if error:
                log(f"  FAILED: {error}")
            results[name] = status
    if "github" in selected:
        log("== github ==")
        try:
            push_github(target, with_yi_dev=results.get("yiteam") == "ok")
            git("branch", "-f", "dev", target)
            if results.get("yiteam") == "ok":
                run(["git", "update-ref", "refs/heads/yi-dev", target], check=False)
            results["github"] = "pushed"
        except Fail as e:
            log(f"  FAILED: {e}")
            results["github"] = "FAILED"
    log(f"== summary ({time.time() - t0:.0f}s) ==")
    for k, v in results.items():
        log(f"  {k:8s} {v}")
    sys.exit(0 if all(v != "FAILED" for v in results.values()) else 1)


if __name__ == "__main__":
    main()
