#!/usr/bin/env python3
"""Sync the committed code of this repo to the other mobius deployments in one shot.

Deployments
  yiteam  docker container mobius-system on 192.168.4.254 (ssh alias 4.254), repo /app, line yi-dev
  7254    host-level pm2 on 192.168.7.254 (ssh alias 7.254), repo ~/mobius, line main (GitHub unreachable there)
  github  remote `github` (ssh alias github-mobius): main, dev, and yi-dev when yiteam is synced

Steps per deployment
  preflight (clean tree on main, target resolvable, fast-forward possible)
  -> content checks on <remote HEAD>..target (English subjects, no AI trailers, identities,
     forbidden keywords, added-line scan) -> backup (refs bundle, untracked tar, sqlite online copy
     when the range has DDL) -> thin bundle over ssh, merge --ff-only -> untracked extension dirs
     (rsync, 7254 only by default) -> start.py --detach -> health git_commit == target
  -> push to github -> move local dev / yi-dev refs

Usage
  python3 deploy/sync-mobius.py                      # yiteam + 7254 + github, target = main
  python3 deploy/sync-mobius.py --to 7254            # one deployment only
  python3 deploy/sync-mobius.py --target <sha>       # pin the commit instead of main's tip
  python3 deploy/sync-mobius.py --no-deploy          # update the checkout but do not restart
  python3 deploy/sync-mobius.py --skip-checks        # emergency only

Exit code 0 only when every selected deployment ends with health == target (or --no-deploy and HEAD == target).
"""
import argparse
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STAMP = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
LOCAL_BACKUPS = os.path.expanduser("~/.mobius-backups")
SSH_BASE = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=yes"]

NAME_RE = re.compile(r"[一-鿿]")
AI_RE = re.compile(r"claude|anthropic|codex|openai|chatgpt|gpt-?[0-9]|copilot|gemini|co-authored-by|generated with|cursoragent", re.I)
AI_FALSE_POSITIVE_RE = re.compile(r"cursor catalog|cursor browse", re.I)
CHECK_DIR = os.path.expanduser("~/.config/git-sync-check")
KEYWORDS_FILE = os.path.join(CHECK_DIR, "keywords.txt")                  # must be absent everywhere, history included
KEYWORDS_FORWARD_FILE = os.path.join(CHECK_DIR, "keywords-forward.txt")  # must be absent in the tree and in outgoing commits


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
PATH_RE = re.compile(r"/home/(" + "|".join(re.escape(k) for k in KEYWORDS_FORWARD) + ")", re.I)
ALLOWED_EMAIL = "mobius_os@163.com"

SECRET_RE = re.compile(r"ghp_|gho_|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.|BEGIN [A-Z ]*PRIVATE KEY|passw(or)?d\s*[:=]", re.I)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]@(?!163\.com)[A-Za-z0-9.-]+\.(com|cn|org|net|io)")
LAN_IP_RE = re.compile(r"\b(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.")
NAMES_FILE = os.path.expanduser("~/.config/git-sync-check/names.txt")


# ---------- small helpers ----------
class Fail(Exception):
    pass


def run(cmd, stdin=None, check=True, timeout=900, cwd=ROOT, capture=True):
    """Run a local command and return stdout; raise Fail with stderr on error."""
    r = subprocess.run(cmd, input=stdin, capture_output=capture, text=True, cwd=cwd, timeout=timeout)
    if check and r.returncode != 0:
        raise Fail(f"command failed ({r.returncode}): {' '.join(cmd)[:200]}\n{(r.stderr or '')[-600:]}")
    return r.stdout if capture else ""


def git(*args, **kw):
    return run(["git", *args], **kw).strip()


def log(msg):
    print(msg, flush=True)


# ---------- deployment descriptors ----------
class Deployment:
    name = ""
    line = ""          # branch name on the deployment
    health_url = ""

    # every method below is overridden per deployment
    def sh(self, script, stdin=None, timeout=900, check=True):
        raise NotImplementedError

    def head(self):
        raise NotImplementedError

    def tracked_dirty(self):
        raise NotImplementedError


class Yiteam(Deployment):
    name, line, health_url = "yiteam", "yi-dev", "http://127.0.0.1:33316/api/v2/health"
    ssh = SSH_BASE + ["4.254"]  # ssh alias: user and key come from ~/.ssh/config
    db_files = ["'/data/mobuis.db'", "'/data/agent-history-store.db'"]  # JS expressions evaluated on the remote
    node_modules = "'/app/mobius/node_modules/better-sqlite3'"

    def sh(self, script, stdin=None, timeout=900, check=True):
        # the script is passed as a bash -c argument and an optional payload travels over stdin
        cmd = self.ssh + ["docker exec -i mobius-system sh -c " + _q(script)]
        r = subprocess.run(cmd, input=stdin, capture_output=True, cwd=ROOT, timeout=timeout)
        if check and r.returncode != 0:
            raise Fail(f"[{self.name}] remote command failed: {script[:120]}\n{r.stderr.decode()[-500:]}")
        return r.stdout.decode()

    def head(self):
        return self.sh("cd /app && GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD").strip()

    def dirty_tracked(self):
        return _dirty_tracked(self, "cd /app")


class Host7254(Deployment):
    name, line, health_url = "7254", "main", "http://127.0.0.1:33316/api/v2/health"
    ssh = SSH_BASE + ["7.254"]
    repo = "~/mobius"
    db_files = ["process.env.HOME + '/mobius/host_data/data/mobuis.db'"]
    node_modules = "process.env.HOME + '/mobius/mobius/node_modules/better-sqlite3'"

    def sh(self, script, stdin=None, timeout=900, check=True):
        # non-interactive ssh shells do not load nvm from .bashrc, so node is put on PATH explicitly
        prelude = "NODE_BIN=$(dirname \"$(readlink /proc/$(pgrep -f 'PM2 v.*God' | head -1)/exe 2>/dev/null)\" 2>/dev/null); [ -x \"$NODE_BIN/node\" ] || NODE_BIN=$(ls -d $HOME/.nvm/versions/node/*/bin 2>/dev/null | tail -1); export PATH=\"$NODE_BIN:$PATH\"\n"
        r = subprocess.run(self.ssh + ["bash -c " + _q(prelude + script)], input=stdin, capture_output=True, cwd=ROOT, timeout=timeout)
        if check and r.returncode != 0:
            raise Fail(f"[{self.name}] remote command failed: {script[:120]}\n{r.stderr.decode()[-500:]}")
        return r.stdout.decode()

    def head(self):
        return self.sh(f"cd {self.repo} && GIT_OPTIONAL_LOCKS=0 git rev-parse HEAD").strip()

    def dirty_tracked(self):
        return _dirty_tracked(self, f"cd {self.repo}")


def _dirty_tracked(dep, repo_cmd):
    """Names of tracked files modified on the remote (untracked files are ignored)."""
    out = dep.sh(f"{repo_cmd} && GIT_OPTIONAL_LOCKS=0 git status --porcelain | grep -v '^??' | sed -E 's/^.. //' | sed -E 's/.* -> //' || true")
    return {l.strip() for l in out.splitlines() if l.strip()}


def _q(s):
    """Quote a string for a remote bash -c argument."""
    return "'" + s.replace("'", "'\"'\"'") + "'"


# ---------- preflight + checks ----------
def preflight(target_ref, allow_dirty):
    if git("branch", "--show-current") != "main":
        raise Fail("local checkout is not on main")
    dirty = git("status", "--porcelain")
    if dirty and not allow_dirty:
        raise Fail("working tree has uncommitted changes (they would not be synced, and a later deploy would bake them in):\n" + dirty)
    target = git("rev-parse", "--verify", target_ref + "^{commit}")
    return target


def content_checks(base, target, deployment_name, skip):
    problems = []
    rng = f"{base}..{target}"
    subjects = git("log", "--format=%h%x09%s", rng).splitlines()
    bodies = git("log", "--format=%h%x09%s%x09%b", rng)
    identities = sorted(set(git("log", "--format=%an <%ae>", rng).splitlines()))
    diff = git("diff", rng)
    added = [l[1:] for l in diff.splitlines() if l.startswith("+") and not l.startswith("+++")]
    backend_diff = git("diff", rng, "--", "mobius/backend/repositories", "mobius/backend/db.ts", "mobius/backend/services", check=False)
    has_ddl = bool(re.search(r"ALTER TABLE|CREATE TABLE( IF NOT EXISTS)? ", "\n".join(l for l in backend_diff.splitlines() if l.startswith("+")), re.I))
    if not skip:
        for line in subjects:
            h, s = line.split("\t", 1)
            if NAME_RE.search(s):
                problems.append(f"CJK in subject {h}: {s}")
        for line in bodies.splitlines():
            if AI_RE.search(line) and not AI_FALSE_POSITIVE_RE.search(line):
                problems.append(f"AI tool reference in message: {line[:120]}")
        for ident in identities:
            email = ident.split("<")[-1].rstrip(">")
            if email != ALLOWED_EMAIL:
                problems.append(f"unexpected identity: {ident}")
        for h in git("log", "--format=%h", rng).splitlines():
            if KEYWORD_FORWARD_RE.search(git("log", "-1", "--format=%B", h)):
                problems.append(f"forbidden keyword in message {h}")
        added_text = "\n".join(added)
        for label, rx in (("local home path", PATH_RE),
                          ("other e-mail", EMAIL_RE), ("secret-like token", SECRET_RE), ("LAN IP", LAN_IP_RE)):
            hits = [l for l in added if rx.search(l) and not (label == "secret-like token" and l.strip() == 'password: ""')]
            if hits:
                problems.append(f"{label} in added lines: {hits[0][:100]}")
        if KEYWORD_FORWARD_RE.search(added_text):
            problems.append("forbidden keyword in added lines")
        if os.path.exists(NAMES_FILE):
            names = [l.strip() for l in open(NAMES_FILE, encoding="utf-8") if l.strip()]
            for l in added:
                if any(n.lower() in l.lower() for n in names):
                    problems.append(f"listed personal name in added lines: {l[:100]}")
                    break
        tree_hits = git("grep", "-i", "-l", "-E", "|".join(KEYWORDS_FORWARD), target, "--", ".", check=False)
        msg_hits = 0
        for h in git("log", "--format=%h", target).splitlines():
            if KEYWORD_RE.search(git("log", "-1", "--format=%B", h)):
                msg_hits += 1
        if tree_hits.strip() or msg_hits:
            problems.append(f"forbidden keyword present in the target tree ({len(tree_hits.splitlines())} files) or messages ({msg_hits})")
        if git("log", "-i", "--grep=co-authored-by", "--format=%h", target):
            problems.append("Co-Authored-By trailer present in target history")
    log(f"  range {rng}: {len(subjects)} commits, {git('diff', '--shortstat', rng) or 'no changes'}, DDL={'yes' if has_ddl else 'no'}")
    if problems:
        raise Fail(f"[{deployment_name}] content check failed:\n  - " + "\n  - ".join(problems))
    return has_ddl


# ---------- remote operations ----------
def backup_remote(dep, has_ddl, local_dir):
    os.makedirs(local_dir, exist_ok=True)
    bundle_remote = f"/tmp/sync-backup-{STAMP}.bundle" if dep.name == "yiteam" else f"$HOME/mobius-backup-{STAMP}/all-refs.bundle"
    mkdir = "mkdir -p $HOME/mobius-backup-%s && " % STAMP if dep.name != "yiteam" else ""
    repo_cmd = "cd /app" if dep.name == "yiteam" else f"cd {dep.repo}"
    dep.sh(f"set -e; {mkdir}{repo_cmd} && git bundle create {bundle_remote} --all >/dev/null 2>&1 && git bundle verify {bundle_remote} >/dev/null 2>&1")
    with open(os.path.join(local_dir, "all-refs.bundle"), "wb") as f:
        f.write(_binary(dep, f"cat {bundle_remote}"))
    if dep.name == "yiteam":
        # untracked files on yiteam are deploy scratch dirs; keep a tar copy anyway
        tar_remote = f"/tmp/sync-untracked-{STAMP}.tar"
        dep.sh(f"set -e; cd /app && GIT_OPTIONAL_LOCKS=0 git ls-files --others --exclude-standard -z | xargs -0 tar cf {tar_remote}")
        with open(os.path.join(local_dir, "untracked.tar"), "wb") as f:
            f.write(_binary(dep, f"cat {tar_remote}"))
    if has_ddl:
        db_backup_script = _db_backup_script(dep)
        script_remote = f"/tmp/sync-db-backup-{STAMP}.js"
        dep.sh(f"cat > {script_remote}", stdin=db_backup_script.encode())
        dep.sh(f"cd {'/app/mobius' if dep.name == 'yiteam' else dep.repo + '/mobius'} && node {script_remote}")
    log(f"  backup: {local_dir} (bundle{' + untracked tar' if dep.name == 'yiteam' else ''}{', sqlite online copies' if has_ddl else ''})")


def _binary(dep, cat_cmd):
    """Stream a remote file to bytes."""
    if dep.name == "yiteam":
        cmd = dep.ssh + ["docker exec mobius-system cat " + cat_cmd.split(" ", 1)[1]]
    else:
        cmd = dep.ssh + [cat_cmd]
    r = subprocess.run(cmd, capture_output=True, cwd=ROOT, timeout=900)
    if r.returncode != 0:
        raise Fail(f"[{dep.name}] could not stream {cat_cmd}")
    return r.stdout


def _db_backup_script(dep):
    files = ", ".join(f"['{p}', '{p}.sync-backup-{STAMP}']" for p in dep.db_files)
    return (
        "const D = require(" + dep.node_modules + ");\n"
        "const fs = require('fs');\n"
        f"const pairs = [{files}];\n"
        "(async () => { for (const [src, dst] of pairs) { if (!fs.existsSync(src)) { console.log('skip', src); continue; }\n"
        "  await new D(src, { readonly: true }).backup(dst); const c = new D(dst, { readonly: true }).pragma('quick_check', { simple: true });\n"
        "  console.log(dst, 'quick_check:', c); if (c !== 'ok') process.exit(1); } })().catch((e) => { console.error('backup failed', e.message); process.exit(1); });\n"
    )


def ship_code(dep, target, remote_head):
    ship_branch = "sync-ship"
    bundle = f"/tmp/sync-{dep.name}-{STAMP}.bundle"
    git("branch", "-f", ship_branch, target)
    try:
        run(["git", "bundle", "create", bundle, ship_branch, "--not", remote_head])
    finally:
        git("branch", "-D", ship_branch)
    remote_bundle = f"/tmp/sync-{STAMP}.bundle"
    with open(bundle, "rb") as f:
        dep.sh(f"cat > {remote_bundle}", stdin=f.read())
    os.remove(bundle)
    repo_cmd = "cd /app" if dep.name == "yiteam" else f"cd {dep.repo}"
    tracking = f"git update-ref refs/remotes/origin/main {target}" if dep.name == "7254" else "true"
    out = dep.sh(
        f"set -e; {repo_cmd}; git bundle verify {remote_bundle} >/dev/null 2>&1; "
        f"git fetch -q {remote_bundle} refs/heads/{ship_branch}:refs/heads/sync-in; "
        f"[ \"$(git merge-base --is-ancestor HEAD sync-in && echo yes)\" = yes ] || {{ echo 'not a fast-forward'; exit 4; }}; "
        f"merge_out=$(git merge --ff-only sync-in 2>&1) || {{ echo \"$merge_out\" | tail -3; exit 5; }}; echo \"$merge_out\" | tail -1; "
        f"git branch -D sync-in >/dev/null; git branch -f dev {target}; {tracking}; "
        f"echo \"HEAD=$(git rev-parse --short HEAD)\"; rm -f {remote_bundle}"
    )
    log("  " + out.strip().replace("\n", "\n  "))


def sync_extensions(dep, ext_names, allow_create=False, include_config=False):
    """rsync untracked extension directories (7254 only); a directory missing on the target is created only when explicitly requested.

    extension.json is deployment configuration (open/guest policy, RSI issue and session ids, model wiring) and is
    never overwritten unless --include-ext-config is given; a difference is only reported."""
    synced = []
    absent = []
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
        rs = ["rsync", "-rlpt", "--itemize-changes", "--exclude", "node_modules", "--exclude", ".git", "--exclude", ".deploy*", "--exclude", "*.log"]
        if not include_config:
            rs += ["--exclude", "extension.json"]
            cfg = run(["rsync", "-rlpt", "--dry-run", "--itemize-changes", "-e", " ".join(SSH_BASE), os.path.join(local, "extension.json"), f"7.254:{remote_dir}/extension.json"]).splitlines()
            if any("extension.json" in l for l in cfg):
                log(f"  extension {name}: extension.json differs (deployment config: left alone on {dep.name})")
        rscmd = rs + ["-e", " ".join(SSH_BASE)]
        dry = run(rscmd + ["--dry-run", local + "/", f"7.254:{remote_dir}/"]).splitlines()
        changes = [l for l in dry if not l.startswith(".d") and l.strip()]
        if not changes:
            log(f"  extension {name}: up to date")
            continue
        if existed:
            dep.sh(f"set -e; B=$HOME/mobius-backup-{STAMP}; mkdir -p $B; tar cf $B/ext-{name}-before.tar -C {dep.repo}/mobius/extension {name}")
        run(rscmd + [local + "/", f"7.254:{remote_dir}/"])
        if existed:
            log(f"  extension {name}: {len(changes)} file(s) updated: " + ", ".join(l.split()[-1] for l in changes[:6]))
        else:
            log(f"  extension {name}: created ({len(changes)} files)")
        synced.append(name)
    if absent:
        log(f"  extensions not present on {dep.name} (left alone): {', '.join(absent)}")
    return synced


def deploy_and_verify(dep, target, do_deploy):
    if do_deploy:
        if dep.name == "yiteam":
            dep.sh("cd /app && python3 start.py --detach 2>&1 | grep -E 'online|errored|stopped|failed' | head -5", timeout=1200)
        else:
            dep.sh(f"cd {dep.repo} && python3 start.py --detach 2>&1 | grep -E 'online|errored|stopped|failed' | head -5", timeout=1200)
    want = target[:7]  # health reports a 7-character git_commit_short
    deadline = time.time() + 180
    health = ""
    while time.time() < deadline:
        health = dep.sh(f"curl -s {dep.health_url} || true").strip()
        try:
            got = json.loads(health).get("git_commit_short", "")
        except Exception:
            got = ""
        if got and target.startswith(got) and len(got) >= 7:
            asset = dep.sh("curl -s http://127.0.0.1:33316/ | grep -oE 'index-[A-Za-z0-9_-]+\\.js' | head -1 || true").strip()
            log(f"  health: git_commit_short={got}, asset {asset or 'n/a'}")
            return True
        if not do_deploy:
            log(f"  health still reports {got or 'n/a'} (checkout updated, service not restarted)")
            return True
        time.sleep(5)
    raise Fail(f"[{dep.name}] health never reported {want}: {health[:160]}")


def push_github(target, with_yi_dev):
    heads = dict(l.split()[::-1] for l in run(["git", "ls-remote", "--heads", "github", "main", "dev", "yi-dev"]).splitlines() if l.strip())
    specs = []
    for ref in (["main", "dev"] + (["yi-dev"] if with_yi_dev else [])):
        expected = heads.get("refs/heads/" + ref, "")
        specs.append(f"--force-with-lease={ref}:{expected}" if expected else ref)
        specs.append(f"{target}:refs/heads/{ref}")
    out = run(["git", "push", "github", *specs])
    log("  " + " ".join(l.strip() for l in out.splitlines() if "->" in l))


def untracked_extension_names():
    names = []
    ext_root = os.path.join(ROOT, "mobius", "extension")
    for name in sorted(os.listdir(ext_root)) if os.path.isdir(ext_root) else []:
        if os.path.isdir(os.path.join(ext_root, name)) and not git("ls-files", os.path.join("mobius", "extension", name)):
            names.append(name)
    return names


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--to", default="yiteam,7254,github", help="comma separated: yiteam,7254,github")
    ap.add_argument("--target", default="main", help="commit / ref to sync (default: main)")
    ap.add_argument("--ext", action="append", default=None, help="untracked extension dir to rsync to 7254 (repeatable; default: every untracked dir present on both sides)")
    ap.add_argument("--no-ext", action="store_true", help="do not touch untracked extension dirs")
    ap.add_argument("--include-ext-config", action="store_true", help="also overwrite extension.json of synced extensions (deployment config; off by default)")
    ap.add_argument("--no-deploy", action="store_true", help="update checkouts only, do not run start.py")
    ap.add_argument("--skip-checks", action="store_true", help="skip the commit content checks")
    ap.add_argument("--allow-dirty", action="store_true", help="allow uncommitted local changes (they are not synced)")
    args = ap.parse_args()
    selected = [t.strip() for t in args.to.split(",") if t.strip()]
    unknown = [t for t in selected if t not in ("yiteam", "7254", "github")]
    if unknown:
        sys.exit(f"unknown target(s): {unknown}")
    if shutil.which("rsync") is None and "7254" in selected and not args.no_ext:
        sys.exit("rsync is required for --ext syncing on 7254")

    target = preflight(args.target, args.allow_dirty)
    log(f"target {target[:8]} ({git('log', '-1', '--format=%s', target)})")
    results = {}
    ext_names = args.ext if args.ext is not None else untracked_extension_names()
    yiteam_done = False
    for name in selected:
        log(f"== {name} ==")
        try:
            if name == "github":
                push_github(target, with_yi_dev=yiteam_done)
                git("branch", "-f", "dev", target)
                if yiteam_done:
                    run(["git", "update-ref", "refs/heads/yi-dev", target], check=False)
                results[name] = "pushed"
                continue
            dep = Yiteam() if name == "yiteam" else Host7254()
            remote_head = dep.head()
            if remote_head == target:
                log(f"  already at {target[:8]}")
            else:
                if subprocess.run(["git", "cat-file", "-e", remote_head], cwd=ROOT).returncode != 0:
                    raise Fail(f"remote HEAD {remote_head[:8]} is unknown locally; fetch it first (this is a merge, not a sync)")
                if subprocess.run(["git", "merge-base", "--is-ancestor", remote_head, target], cwd=ROOT).returncode != 0:
                    raise Fail(f"remote HEAD {remote_head[:8]} is not an ancestor of the target; this is a merge, not a sync")
                has_ddl = content_checks(remote_head, target, name, args.skip_checks)
                dirty = dep.dirty_tracked()
                incoming = set(git("diff", "--name-only", remote_head, target).splitlines())
                clash = sorted(dirty & incoming)
                if clash:
                    raise Fail("tracked files modified on the remote would be overwritten by the sync; commit or stash them there first: " + ", ".join(clash[:8]))
                if dirty:
                    log(f"  remote has {len(dirty)} tracked modification(s) outside the sync range (left alone)")
                backup_remote(dep, has_ddl, os.path.join(LOCAL_BACKUPS, f"{name}-{STAMP}"))
                ship_code(dep, target, remote_head)
            if name == "7254" and not args.no_ext:
                sync_extensions(dep, ext_names, allow_create=args.ext is not None, include_config=args.include_ext_config)
            results[name] = "ok" if deploy_and_verify(dep, target, not args.no_deploy) else "ok (no deploy)"
            if name == "yiteam":
                yiteam_done = True
        except Fail as e:
            log(f"  FAILED: {e}")
            results[name] = "FAILED"
    log("== summary ==")
    for k, v in results.items():
        log(f"  {k:8s} {v}")
    sys.exit(0 if all(v != "FAILED" for v in results.values()) else 1)


if __name__ == "__main__":
    main()
