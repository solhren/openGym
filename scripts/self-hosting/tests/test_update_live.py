import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import textwrap
import unittest


REPO_ROOT = Path(__file__).resolve().parents[3]
SOURCE_SCRIPT = REPO_ROOT / "scripts/self-hosting/update-live.sh"


FAKE_DOCKER_PY = textwrap.dedent(r"""
#!/usr/bin/env python3
import hashlib
import json
import os
import re
import sys

STATE_PATH = os.environ["FAKE_DOCKER_STATE"]


def load_state():
    with open(STATE_PATH, "r", encoding="utf-8") as fh:
        return json.load(fh)


def save_state(state):
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, indent=2)
    os.replace(tmp, STATE_PATH)


def record_call(state, argv):
    state.setdefault("calls", []).append(argv)


def parse_simple_compose(path):
    with open(path, "r", encoding="utf-8") as fh:
        lines = fh.readlines()
    doc = {"services": {}}
    section = None
    service = None
    sub = None
    for raw in lines:
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        stripped = raw.strip()
        if indent == 0:
            service = None
            sub = None
            if stripped.startswith("name:"):
                doc["name"] = stripped.split(":", 1)[1].strip()
            elif stripped == "services:":
                section = "services"
            else:
                section = None
        elif section == "services":
            if indent == 2 and stripped.endswith(":"):
                service = stripped[:-1]
                doc["services"].setdefault(service, {})
                sub = None
            elif service and indent == 4 and ":" in stripped:
                k, v = stripped.split(":", 1)
                k, v = k.strip(), v.strip()
                if v:
                    doc["services"][service][k] = v
                    sub = None
                else:
                    doc["services"][service].setdefault(k, {})
                    sub = k
            elif service and sub and indent == 6 and ":" in stripped:
                k, v = stripped.split(":", 1)
                k, v = k.strip(), v.strip()
                if v:
                    doc["services"][service][sub][k] = v
                else:
                    doc["services"][service][sub].setdefault(k, {})
            elif service and sub == "build" and indent == 8 and ":" in stripped:
                k, v = stripped.split(":", 1)
                doc["services"][service]["build"].setdefault("args", {})[k.strip()] = v.strip()
    return doc


def merge_compose(files):
    merged = {"name": "opengym-selfhost", "services": {}}
    for path in files:
        doc = parse_simple_compose(path)
        if "name" in doc:
            merged["name"] = doc["name"]
        for svc, svc_cfg in doc.get("services", {}).items():
            target = merged["services"].setdefault(svc, {})
            for k, v in svc_cfg.items():
                if isinstance(v, dict) and isinstance(target.get(k), dict):
                    target[k].update(v)
                else:
                    target[k] = v
    return merged


def resolve_image_id(state, ref):
    images = state.get("images", {})
    if ref in images:
        return images[ref]
    if ref in images.values():
        return ref
    return None


def main():
    argv = sys.argv[1:]
    state = load_state()
    record_call(state, argv)

    if not argv:
        save_state(state)
        sys.exit(1)

    cmd = argv[0]

    if cmd == "compose":
        project = None
        files = []
        i = 1
        while i < len(argv):
            tok = argv[i]
            if tok in ("-p", "--project-name"):
                project = argv[i + 1]
                i += 2
            elif tok == "--project-directory":
                i += 2
            elif tok == "--env-file":
                i += 2
            elif tok == "-f":
                files.append(argv[i + 1])
                i += 2
            else:
                break
        subcmd = argv[i] if i < len(argv) else ""
        rest = argv[i + 1:]

        if subcmd == "config":
            merged = merge_compose(files)
            if "--quiet" in rest:
                save_state(state)
                sys.exit(0)
            if "--format" in rest and "json" in rest:
                save_state(state)
                print(json.dumps(merged))
                sys.exit(0)
            save_state(state)
            sys.exit(0)

        if subcmd == "ps":
            status_running = False
            service = None
            j = 0
            while j < len(rest):
                if rest[j] == "--status":
                    status_running = rest[j + 1] == "running"
                    j += 2
                elif rest[j] == "-q":
                    j += 1
                elif rest[j].startswith("-"):
                    j += 1
                else:
                    service = rest[j]
                    j += 1
            proj_containers = state.get("containers", {}).get(project, {})
            services = [service] if service else list(proj_containers.keys())
            for svc in services:
                info = proj_containers.get(svc)
                if not info:
                    continue
                if status_running and not info.get("running", False):
                    continue
                print(info["id"])
            save_state(state)
            sys.exit(0)

        if subcmd == "up":
            fail_marker = state.get("fail_up_on_file")
            if fail_marker and any(os.path.basename(f) == fail_marker for f in files):
                save_state(state)
                sys.stderr.write("simulated compose up failure\n")
                sys.exit(1)

            merged = merge_compose(files)
            proj_containers = state.setdefault("containers", {}).setdefault(project, {})
            for svc in ("api", "web"):
                if svc in rest or True:
                    img_ref = (merged.get("services", {}).get(svc) or {}).get("image")
                    if img_ref:
                        img_id = resolve_image_id(state, img_ref)
                        if not img_id:
                            save_state(state)
                            sys.stderr.write(f"missing image {img_ref}\n")
                            sys.exit(1)
                        c = proj_containers.setdefault(svc, {"id": f"{project}-{svc}-cid", "mounts": []})
                        c["image"] = img_id
                        c["imageTag"] = img_ref
                        c["running"] = True
            save_state(state)
            sys.exit(0)

    if cmd == "inspect":
        fmt = None
        target = argv[-1]
        if "--format" in argv:
            fmt = argv[argv.index("--format") + 1]
        found = None
        for proj_containers in state.get("containers", {}).values():
            for svc, info in proj_containers.items():
                if target == info["id"] or target == info.get("name"):
                    found = info
                    break
        if not found:
            save_state(state)
            sys.stderr.write(f"No such container: {target}\n")
            sys.exit(1)
        save_state(state)
        if fmt == "{{.Id}}":
            print(found["id"])
        else:
            print(json.dumps([{"Id": found["id"], "Image": found["image"], "Mounts": found.get("mounts", [])}]))
        sys.exit(0)

    if cmd == "image":
        sub = argv[1] if len(argv) > 1 else ""
        if sub == "inspect":
            fmt = None
            if "--format" in argv:
                fmt = argv[argv.index("--format") + 1]
            ref = argv[-1]
            img_id = resolve_image_id(state, ref)
            if not img_id:
                save_state(state)
                sys.stderr.write(f"No such image: {ref}\n")
                sys.exit(1)
            save_state(state)
            if fmt == "{{.Id}}":
                print(img_id)
            else:
                print(json.dumps([{"Id": img_id}]))
            sys.exit(0)

        if sub == "tag":
            src, dst = argv[2], argv[3]
            img_id = resolve_image_id(state, src)
            if not img_id:
                save_state(state)
                sys.stderr.write(f"No such source image: {src}\n")
                sys.exit(1)
            state.setdefault("images", {})[dst] = img_id
            save_state(state)
            sys.exit(0)

        if sub == "ls":
            repo_filter = None
            for tok in reversed(argv[2:]):
                if not tok.startswith("-") and "{{" not in tok:
                    repo_filter = tok
                    break
            for tag in sorted(state.get("images", {}).keys()):
                if ":" not in tag:
                    continue
                repo, _ = tag.split(":", 1)
                if repo_filter is None or repo == repo_filter:
                    print(tag)
            save_state(state)
            sys.exit(0)

        if sub == "rm":
            ref = argv[-1]
            state.get("images", {}).pop(ref, None)
            save_state(state)
            sys.exit(0)

    if cmd == "build":
        tag = None
        target = None
        build_args = {}
        i = 1
        while i < len(argv):
            if argv[i] == "-t":
                tag = argv[i + 1]
                i += 2
            elif argv[i] == "--target":
                target = argv[i + 1]
                i += 2
            elif argv[i] == "--build-arg":
                k, v = argv[i + 1].split("=", 1)
                build_args[k] = v
                i += 2
            elif argv[i] == "-f":
                i += 2
            else:
                i += 1
        seq = state.get("build_seq", 0) + 1
        state["build_seq"] = seq
        img_id = "sha256:" + hashlib.sha256(f"{tag}:{seq}".encode()).hexdigest()
        state.setdefault("images", {})[tag] = img_id
        state.setdefault("built", {})[tag] = {"id": img_id, "target": target, "args": build_args}
        save_state(state)
        sys.exit(0)

    if cmd == "run":
        save_state(state)
        sys.exit(0)

    save_state(state)
    sys.stderr.write(f"Unhandled fake docker command: {argv}\n")
    sys.exit(1)


if __name__ == "__main__":
    main()
""").lstrip()


class UpdateLiveTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

        self.remote_repo = self.root / "remote-repo"
        self.deploy = self.root / "deploy"
        self.bin_dir = self.root / "bin"
        self.state_file = self.root / "docker-state.json"

        self.bin_dir.mkdir(mode=0o755)
        self.docker_shim = self.bin_dir / "docker"
        self.docker_shim.write_text(FAKE_DOCKER_PY, encoding="utf-8")
        self.docker_shim.chmod(0o755)

        self._init_remote_repo()
        self._init_deployment(with_catalogue=True)

    def _git(self, repo, *args):
        return subprocess.check_output(
            ["git", "-C", str(repo), *args],
            text=True,
        ).strip()

    def _init_remote_repo(self):
        self.remote_repo.mkdir()
        subprocess.run(["git", "init", "-b", "main", str(self.remote_repo)], check=True, stdout=subprocess.DEVNULL)
        subprocess.run(["git", "-C", str(self.remote_repo), "config", "user.email", "ci@example.com"], check=True)
        subprocess.run(["git", "-C", str(self.remote_repo), "config", "user.name", "CI"], check=True)

        (self.remote_repo / "api").mkdir()
        (self.remote_repo / "api/package.json").write_text(
            json.dumps({"name": "gym-api", "version": "1.4.5"}),
            encoding="utf-8",
        )
        (self.remote_repo / "deploy/self-hosting").mkdir(parents=True)
        (self.remote_repo / "deploy/self-hosting/Dockerfile.api").write_text("FROM node:22-alpine\n", encoding="utf-8")
        (self.remote_repo / "deploy/self-hosting/Dockerfile.web").write_text("FROM node:22-alpine\n", encoding="utf-8")
        (self.remote_repo / "scripts/self-hosting").mkdir(parents=True)
        shutil.copyfile(SOURCE_SCRIPT, self.remote_repo / "scripts/self-hosting/update-live.sh")
        (self.remote_repo / "scripts/self-hosting/update-live.sh").chmod(0o755)

        subprocess.run(["git", "-C", str(self.remote_repo), "add", "."], check=True)
        subprocess.run(["git", "-C", str(self.remote_repo), "commit", "-m", "initial"], check=True, stdout=subprocess.DEVNULL)
        self.commit1 = self._git(self.remote_repo, "rev-parse", "HEAD")

    def _init_deployment(self, with_catalogue=True):
        self.deploy.mkdir(mode=0o755)
        (self.deploy / "data").mkdir(mode=0o700)
        (self.deploy / "data/db.json").write_text('{"users": [{"id": 1}]}', encoding="utf-8")

        if with_catalogue:
            (self.deploy / "catalogues").mkdir(mode=0o755)
            (self.deploy / "catalogues/registry.json").write_text('{"format": "opengym-public-catalogue-registry", "version": 1, "catalogues": []}', encoding="utf-8")
            (self.deploy / "catalogues/off-fr-sqlite.json").write_text('{"id": "off-fr"}', encoding="utf-8")

        (self.deploy / "instance.env").write_text(
            "OPENGYM_PROJECT=opengym-phone\nOPENGYM_RELEASE=v1.4.4\n",
            encoding="utf-8",
        )
        (self.deploy / "compose.yaml").write_text(
            textwrap.dedent("""
            name: opengym-phone
            services:
              api:
                image: opengym-selfhost-api:v1.4.4
                build:
                  args:
                    NODE_IMAGE: node:22-alpine
              web:
                image: opengym-selfhost-web:v1.4.4
                build:
                  args:
                    NODE_IMAGE: node:22-alpine
                    NGINX_IMAGE: nginxinc/nginx-unprivileged:alpine
            """).lstrip(),
            encoding="utf-8",
        )

        self.deploy_script = self.deploy / "update.sh"
        shutil.copyfile(SOURCE_SCRIPT, self.deploy_script)
        self.deploy_script.chmod(0o755)

        self.initial_api_id = "sha256:" + "1" * 64
        self.initial_web_id = "sha256:" + "2" * 64
        state = {
            "build_seq": 0,
            "calls": [],
            "built": {},
            "images": {
                "opengym-selfhost-api:v1.4.4": self.initial_api_id,
                "opengym-selfhost-web:v1.4.4": self.initial_web_id,
            },
            "containers": {
                "opengym-phone": {
                    "api": {
                        "id": "cid-api-initial",
                        "name": "opengym-phone-api-1",
                        "image": self.initial_api_id,
                        "running": True,
                        "mounts": [{"Source": str(self.deploy / "data"), "Destination": "/data", "RW": True}],
                    },
                    "web": {
                        "id": "cid-web-initial",
                        "name": "opengym-phone-web-1",
                        "image": self.initial_web_id,
                        "running": True,
                        "mounts": [],
                    },
                }
            },
        }
        self.state_file.write_text(json.dumps(state), encoding="utf-8")

    def _read_docker_state(self):
        return json.loads(self.state_file.read_text(encoding="utf-8"))

    def _write_docker_state(self, state):
        self.state_file.write_text(json.dumps(state), encoding="utf-8")

    def _clear_docker_calls(self):
        state = self._read_docker_state()
        state["calls"] = []
        self._write_docker_state(state)

    def _run_updater(self, *extra_args, script=None, check=True):
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env['PATH']}"
        env["FAKE_DOCKER_STATE"] = str(self.state_file)
        env["OPENGYM_MIN_DISK_BYTES"] = "1048576"
        env["OPENGYM_MIN_MEM_BYTES"] = "1048576"
        if os.geteuid() == 0:
            env["OPENGYM_ALLOW_ROOT_CI"] = "1"
        else:
            env.pop("OPENGYM_ALLOW_ROOT_CI", None)
        env.pop("OPENGYM_SELF_UPDATED", None)

        cmd = [
            str(script or self.deploy_script),
            "--deployment", str(self.deploy),
            "--repo", str(self.remote_repo),
            "--branch", "main",
            *extra_args,
        ]
        res = subprocess.run(cmd, env=env, text=True, capture_output=True)
        if check and res.returncode != 0:
            self.fail(f"Updater failed ({res.returncode}):\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        return res

    def _commit_remote_change(self, message, modifier):
        modifier(self.remote_repo)
        subprocess.run(["git", "-C", str(self.remote_repo), "add", "."], check=True)
        subprocess.run(["git", "-C", str(self.remote_repo), "commit", "-m", message], check=True, stdout=subprocess.DEVNULL)
        return self._git(self.remote_repo, "rev-parse", "HEAD")

    def test_01_initial_catalogue_update_smoke_rollback_archive_and_activate(self):
        res = self._run_updater()
        self.assertIn("openGym mis à jour : v1.4.5", res.stdout)

        short1 = self.commit1[:8]
        state = self._read_docker_state()

        api_tag = f"opengym-selfhost-api:live-{short1}"
        web_tag = f"opengym-selfhost-web:live-{short1}"
        self.assertEqual(state["built"][api_tag]["target"], "catalogue")
        self.assertEqual(state["built"][web_tag]["args"]["NGINX_CONFIG"], "nginx.catalogue.conf")
        self.assertEqual(state["built"][web_tag]["args"]["APP_BUILD"], f"v1.4.5-{short1}")

        # Verify :rollback archived original images
        self.assertEqual(state["images"]["opengym-selfhost-api:rollback"], self.initial_api_id)
        self.assertEqual(state["images"]["opengym-selfhost-web:rollback"], self.initial_web_id)
        rb_meta = json.loads((self.deploy / ".rollback-images.json").read_text(encoding="utf-8"))
        self.assertEqual(rb_meta["api"]["imageId"], self.initial_api_id)
        self.assertEqual(rb_meta["web"]["imageId"], self.initial_web_id)
        self.assertEqual(stat.S_IMODE((self.deploy / ".rollback-images.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.deploy / "compose.rollback.yaml").stat().st_mode), 0o600)

        # Verify isolated smoke tests ran with --network none --read-only and NEVER mounted /data
        run_calls = [c for c in state["calls"] if c and c[0] == "run"]
        self.assertEqual(len(run_calls), 3)
        for call in run_calls:
            self.assertIn("--network", call)
            self.assertEqual(call[call.index("--network") + 1], "none")
            self.assertIn("--read-only", call)
            self.assertFalse(any("/data" in tok for tok in call), f"/data must never be mounted in smoke tests: {call}")
        self.assertTrue(any("catalog-retail.js" in " ".join(c) for c in run_calls))
        self.assertTrue(any("retail-smoke.mjs" in " ".join(c) and f"{self.deploy}/catalogues:/catalogues:ro" in c for c in run_calls))
        self.assertTrue(any("/.well-known/oauth-" in " ".join(c) for c in run_calls))

        # Verify activation & .active-commit
        self.assertEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), self.commit1)
        self.assertEqual(stat.S_IMODE((self.deploy / ".active-commit").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.deploy / "compose.active-release.yaml").stat().st_mode), 0o600)
        self.assertEqual(state["containers"]["opengym-phone"]["api"]["image"], state["images"][api_tag])
        self.assertEqual(state["containers"]["opengym-phone"]["web"]["image"], state["images"][web_tag])

    def test_02_noop_when_up_to_date_and_force_rebuilds_preserving_rollback(self):
        self._run_updater()
        self._clear_docker_calls()

        res_noop = self._run_updater()
        self.assertIn("déjà à jour", res_noop.stdout)
        state = self._read_docker_state()
        self.assertFalse(any(c[0] == "build" for c in state["calls"]))
        self.assertFalse(any(c[0] == "compose" and "up" in c for c in state["calls"]))

        self._clear_docker_calls()
        res_force = self._run_updater("--force")
        self.assertIn("openGym mis à jour", res_force.stdout)
        state = self._read_docker_state()
        self.assertEqual(sum(1 for c in state["calls"] if c[0] == "build"), 2)
        # :rollback must still point to the pre-update images, not overwritten by live-<sha>
        self.assertEqual(state["images"]["opengym-selfhost-api:rollback"], self.initial_api_id)
        self.assertEqual(state["images"]["opengym-selfhost-web:rollback"], self.initial_web_id)

    def test_03_status_reports_commits_without_mutating(self):
        self._run_updater()
        self._clear_docker_calls()

        res1 = self._run_updater("--status")
        payload1 = json.loads(res1.stdout)
        self.assertEqual(payload1["activeCommit"], self.commit1)
        self.assertEqual(payload1["remoteCommit"], self.commit1)
        self.assertTrue(payload1["upToDate"])
        self.assertEqual(payload1["deployment"], str(self.deploy))
        self.assertEqual(payload1["project"], "opengym-phone")
        self.assertEqual(payload1["runningContainers"], ["api", "web"])

        commit2 = self._commit_remote_change(
            "bump version",
            lambda r: (r / "api/package.json").write_text(json.dumps({"name": "gym-api", "version": "1.4.6"})),
        )
        self._clear_docker_calls()
        res2 = self._run_updater("--status")
        payload2 = json.loads(res2.stdout)
        self.assertEqual(payload2["activeCommit"], self.commit1)
        self.assertEqual(payload2["remoteCommit"], commit2)
        self.assertFalse(payload2["upToDate"])

        state = self._read_docker_state()
        self.assertFalse(any(c[0] in ("build", "run") for c in state["calls"]))
        self.assertFalse(any(c[0] == "compose" and "up" in c for c in state["calls"]))
        self.assertEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), self.commit1)

    def test_04_self_update_reexecutes_new_script_to_completion(self):
        self._run_updater()

        def add_marker(repo):
            script_path = repo / "scripts/self-hosting/update-live.sh"
            text = script_path.read_text(encoding="utf-8")
            text = text.replace(
                'echo "✓ openGym mis à jour : v${PKG_VER} (${SHORT_SHA})"',
                'echo "SELF_UPDATE_MARKER_OK"\necho "✓ openGym mis à jour : v${PKG_VER} (${SHORT_SHA})"',
            )
            script_path.write_text(text, encoding="utf-8")
            script_path.chmod(0o755)
            (repo / "api/package.json").write_text(json.dumps({"name": "gym-api", "version": "1.4.7"}), encoding="utf-8")

        commit2 = self._commit_remote_change("self update", add_marker)
        res = self._run_updater()
        self.assertIn("SELF_UPDATE_MARKER_OK", res.stdout)
        self.assertIn("v1.4.7", res.stdout)
        self.assertIn("SELF_UPDATE_MARKER_OK", self.deploy_script.read_text(encoding="utf-8"))
        self.assertEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), commit2)

    def test_05_failed_activation_triggers_automatic_rollback(self):
        self._run_updater()
        short1 = self.commit1[:8]
        live1_api_id = self._read_docker_state()["images"][f"opengym-selfhost-api:live-{short1}"]
        live1_web_id = self._read_docker_state()["images"][f"opengym-selfhost-web:live-{short1}"]

        commit2 = self._commit_remote_change(
            "bad release",
            lambda r: (r / "api/package.json").write_text(json.dumps({"name": "gym-api", "version": "1.4.8"})),
        )

        state = self._read_docker_state()
        state["fail_up_on_file"] = "compose.active-release.yaml"
        self._write_docker_state(state)

        res = self._run_updater(check=False)
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("rollback automatique", res.stderr)

        after = self._read_docker_state()
        self.assertEqual(after["containers"]["opengym-phone"]["api"]["image"], live1_api_id)
        self.assertEqual(after["containers"]["opengym-phone"]["web"]["image"], live1_web_id)
        self.assertEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), self.commit1)
        self.assertNotEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), commit2)
        self.assertIn(":rollback", (self.deploy / "compose.active-release.yaml").read_text(encoding="utf-8"))

    def test_06_explicit_rollback_restores_images_and_preserves_data(self):
        self._run_updater()
        short1 = self.commit1[:8]
        live1_api_id = self._read_docker_state()["images"][f"opengym-selfhost-api:live-{short1}"]
        live1_web_id = self._read_docker_state()["images"][f"opengym-selfhost-web:live-{short1}"]

        commit2 = self._commit_remote_change(
            "second release",
            lambda r: (r / "api/package.json").write_text(json.dumps({"name": "gym-api", "version": "1.5.0"})),
        )
        self._run_updater()
        self.assertEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), commit2)

        sentinel_db = '{"users": [{"id": 1, "keep": true}]}'
        (self.deploy / "data/db.json").write_text(sentinel_db, encoding="utf-8")

        self._clear_docker_calls()
        res = self._run_updater("--rollback")
        self.assertIn("Rollback effectué", res.stdout)

        state = self._read_docker_state()
        self.assertEqual(state["containers"]["opengym-phone"]["api"]["image"], live1_api_id)
        self.assertEqual(state["containers"]["opengym-phone"]["web"]["image"], live1_web_id)
        self.assertEqual((self.deploy / ".active-commit").read_text(encoding="utf-8").strip(), self.commit1)
        self.assertIn(":rollback", (self.deploy / "compose.active-release.yaml").read_text(encoding="utf-8"))
        self.assertEqual((self.deploy / "data/db.json").read_text(encoding="utf-8"), sentinel_db)
        self.assertTrue((self.deploy / "catalogues/registry.json").exists())

        up_calls = [c for c in state["calls"] if c[0] == "compose" and "up" in c]
        self.assertEqual(len(up_calls), 1)
        self.assertIn("--no-build", up_calls[0])
        self.assertIn("--force-recreate", up_calls[0])
        self.assertIn("--wait", up_calls[0])
        self.assertIn("180", up_calls[0])

    def test_07_default_profile_without_catalogue_and_safety_checks(self):
        shutil.rmtree(self.deploy / "catalogues")
        self._run_updater()
        state = self._read_docker_state()
        short1 = self.commit1[:8]
        self.assertEqual(state["built"][f"opengym-selfhost-api:live-{short1}"]["target"], "default")
        self.assertEqual(state["built"][f"opengym-selfhost-web:live-{short1}"]["args"]["NGINX_CONFIG"], "nginx.conf")
        run_calls = [c for c in state["calls"] if c and c[0] == "run"]
        self.assertEqual(len(run_calls), 2)

        symlink_deploy = self.root / "deploy-link"
        symlink_deploy.symlink_to(self.deploy)
        res_sym = subprocess.run(
            [str(SOURCE_SCRIPT), "--deployment", str(symlink_deploy)],
            text=True,
            capture_output=True,
        )
        self.assertNotEqual(res_sym.returncode, 0)


if __name__ == "__main__":
    unittest.main()
