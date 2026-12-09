#!/usr/bin/env bash
set -Eeuo pipefail

ORIG_ARGS=("$@")

usage() {
  cat <<'EOF'
Usage : update-live.sh [OPTIONS]

Met à jour une instance auto-hébergée openGym sans sudo, avec vérification
des ressources, tests isolés pré-activation et rollback automatique.

Options :
  --force             Reconstruit et recrée même si le commit actif correspond déjà au dépôt distant
  --status            Affiche l'état JSON (commit actif, commit distant, conteneurs) sans rien modifier
  --rollback          Restaure les images :rollback enregistrées et préserve data/ et catalogues/
  --deployment DIR    Répertoire de déploiement (défaut : dossier du script, $PWD ou ~/services/opengym-phone)
  --repo URL          URL du dépôt Git (défaut : $OPENGYM_GIT_URL ou https://github.com/solhren/openGym.git)
  --branch NAME       Branche Git à suivre (défaut : $OPENGYM_GIT_BRANCH ou main)
  -h, --help          Affiche cette aide
EOF
}

FORCE=0
MODE="update"
RAW_DEPLOY=""
REPO_URL="${OPENGYM_GIT_URL:-https://github.com/solhren/openGym.git}"
BRANCH="${OPENGYM_GIT_BRANCH:-main}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE=1
      shift
      ;;
    --status)
      if [[ "$MODE" == "rollback" ]]; then
        echo "Erreur : --status et --rollback sont mutuellement exclusifs." >&2
        exit 2
      fi
      MODE="status"
      shift
      ;;
    --rollback)
      if [[ "$MODE" == "status" ]]; then
        echo "Erreur : --status et --rollback sont mutuellement exclusifs." >&2
        exit 2
      fi
      MODE="rollback"
      shift
      ;;
    --deployment)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Erreur : --deployment requiert un chemin." >&2
        exit 2
      fi
      RAW_DEPLOY="$2"
      shift 2
      ;;
    --deployment=*)
      RAW_DEPLOY="${1#*=}"
      if [[ -z "$RAW_DEPLOY" ]]; then
        echo "Erreur : --deployment requiert un chemin." >&2
        exit 2
      fi
      shift
      ;;
    --repo)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Erreur : --repo requiert une URL." >&2
        exit 2
      fi
      REPO_URL="$2"
      shift 2
      ;;
    --repo=*)
      REPO_URL="${1#*=}"
      shift
      ;;
    --branch)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Erreur : --branch requiert un nom de branche." >&2
        exit 2
      fi
      BRANCH="$2"
      shift 2
      ;;
    --branch=*)
      BRANCH="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Option inconnue : $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$(id -u)" -eq 0 && "${OPENGYM_ALLOW_ROOT_CI:-0}" != "1" ]]; then
  echo "Erreur : update-live.sh refuse de s'exécuter en tant que root (utilisez l'utilisateur propriétaire du déploiement)." >&2
  exit 1
fi

if [[ -z "$RAW_DEPLOY" ]]; then
  SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
  if [[ -f "$SCRIPT_DIR/compose.yaml" ]]; then
    RAW_DEPLOY="$SCRIPT_DIR"
  elif [[ -f "$PWD/compose.yaml" ]]; then
    RAW_DEPLOY="$PWD"
  elif [[ -n "${HOME:-}" && -f "$HOME/services/opengym-phone/compose.yaml" ]]; then
    RAW_DEPLOY="$HOME/services/opengym-phone"
  else
    echo "Erreur : impossible de détecter le répertoire de déploiement (précisez --deployment DIR)." >&2
    exit 1
  fi
fi

RAW_DEPLOY_CLEAN="${RAW_DEPLOY%/}"
if [[ -z "$RAW_DEPLOY_CLEAN" ]]; then
  RAW_DEPLOY_CLEAN="/"
fi

if [[ -L "$RAW_DEPLOY_CLEAN" || ! -d "$RAW_DEPLOY_CLEAN" ]]; then
  echo "Erreur : répertoire de déploiement invalide ou lien symbolique refusé : $RAW_DEPLOY" >&2
  exit 1
fi

DEPLOY="$(cd -- "$RAW_DEPLOY_CLEAN" && pwd -P)"

python3 - "$RAW_DEPLOY_CLEAN" "$DEPLOY" "${OPENGYM_ALLOW_ROOT_CI:-0}" <<'PY'
import os
import sys

raw_deploy, deploy, allow_root = sys.argv[1], sys.argv[2], sys.argv[3]
if os.path.realpath(raw_deploy) != deploy:
    raise SystemExit(f"Erreur : le chemin {raw_deploy} contient un lien symbolique (résolu : {deploy}).")
st = os.lstat(deploy)
if allow_root != "1" and st.st_uid != os.getuid():
    raise SystemExit(f"Erreur : {deploy} n'appartient pas à l'utilisateur courant (uid={os.getuid()}).")
compose_path = os.path.join(deploy, "compose.yaml")
if os.path.islink(compose_path) or not os.path.isfile(compose_path):
    raise SystemExit(f"Erreur : {compose_path} est manquant ou est un lien symbolique.")
data_path = os.path.join(deploy, "data")
if os.path.islink(data_path) or not os.path.isdir(data_path):
    raise SystemExit(f"Erreur : le répertoire {data_path} est manquant ou est un lien symbolique.")
PY

PROJECT="$(python3 - "$DEPLOY" <<'PY'
import json
import os
import re
import sys

deploy = sys.argv[1]


def parse_env_file(path):
    values = {}
    if not os.path.isfile(path) or os.path.islink(path):
        return values
    with open(path, "r", encoding="utf-8") as fh:
        for raw_line in fh:
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            if "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip()
            if not key:
                continue
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            elif "#" in val:
                val = val.split("#", 1)[0].strip()
            values[key] = val
    return values


def expand_compose_expr(expr, env_map):
    expr = expr.strip()
    if len(expr) >= 2 and expr[0] == expr[-1] and expr[0] in ("'", '"'):
        expr = expr[1:-1]

    def repl(match):
        var = match.group(1)
        default = match.group(2)
        val = env_map.get(var)
        if val:
            return val
        return default if default is not None else ""

    expanded = re.sub(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}", repl, expr)
    if "${" in expanded or not expanded:
        return None
    return expanded


env_vars = {}
# instance.env acts as fallback when .env is absent; .env overrides instance.env
env_vars.update(parse_env_file(os.path.join(deploy, "instance.env")))
env_vars.update(parse_env_file(os.path.join(deploy, ".env")))

project = env_vars.get("COMPOSE_PROJECT_NAME") or env_vars.get("OPENGYM_PROJECT")
if not project:
    compose_path = os.path.join(deploy, "compose.yaml")
    with open(compose_path, "r", encoding="utf-8") as fh:
        raw_compose = fh.read()
    stripped = raw_compose.lstrip()
    if stripped.startswith("{"):
        try:
            doc = json.loads(raw_compose)
            if isinstance(doc, dict) and isinstance(doc.get("name"), str):
                project = expand_compose_expr(doc["name"], env_vars)
        except Exception:
            project = None
    if not project:
        for line in raw_compose.splitlines():
            m = re.match(r"^name\s*:\s*(.+?)\s*(?:#.*)?$", line)
            if m:
                project = expand_compose_expr(m.group(1), env_vars)
                break

if not project:
    project = os.path.basename(deploy)

print(project)
PY
)"

compose=(docker compose -p "$PROJECT" --project-directory "$DEPLOY")
if [[ ! -f "$DEPLOY/.env" && -f "$DEPLOY/instance.env" ]]; then
  compose+=(--env-file "$DEPLOY/instance.env")
fi
compose+=(-f "$DEPLOY/compose.yaml")
if [[ -f "$DEPLOY/compose.https.yaml" ]]; then
  compose+=(-f "$DEPLOY/compose.https.yaml")
fi

write_private_file() {
  local target_path="$1"
  local content="$2"
  python3 - "$target_path" "$content" <<'PY'
import os
import sys

target_path, content = sys.argv[1], sys.argv[2]
tmp_path = f"{target_path}.tmp.{os.getpid()}"
fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(content)
        fh.flush()
        os.fsync(fh.fileno())
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, target_path)
except Exception:
    if os.path.exists(tmp_path):
        os.unlink(tmp_path)
    raise
PY
}

if [[ "$MODE" == "status" ]]; then
  REMOTE_OUTPUT="$(git ls-remote "$REPO_URL" "refs/heads/$BRANCH" 2>/dev/null || true)"
  REMOTE_COMMIT=""
  if [[ -n "$REMOTE_OUTPUT" ]]; then
    REMOTE_COMMIT="$(printf '%s\n' "$REMOTE_OUTPUT" | awk 'NR==1 {print $1}')"
  fi

  ACTIVE_COMMIT=""
  if [[ -f "$DEPLOY/.active-commit" && ! -L "$DEPLOY/.active-commit" ]]; then
    ACTIVE_COMMIT="$(tr -d '[:space:]' < "$DEPLOY/.active-commit")"
  fi

  API_RUNNING="$("${compose[@]}" ps --status running -q api 2>/dev/null | head -n1 || true)"
  WEB_RUNNING="$("${compose[@]}" ps --status running -q web 2>/dev/null | head -n1 || true)"

  python3 - "$DEPLOY" "$PROJECT" "$ACTIVE_COMMIT" "$REMOTE_COMMIT" "$API_RUNNING" "$WEB_RUNNING" <<'PY'
import json
import sys

deploy, project, active, remote, api_cid, web_cid = sys.argv[1:]
running = []
if api_cid.strip():
    running.append("api")
if web_cid.strip():
    running.append("web")

payload = {
    "deployment": deploy,
    "project": project,
    "activeCommit": active or None,
    "remoteCommit": remote or None,
    "upToDate": bool(active and remote and active == remote and running == ["api", "web"]),
    "runningContainers": running,
}
print(json.dumps(payload, indent=2))
PY
  exit 0
fi

LOCK_FILE="$DEPLOY/.update.lock"
if [[ -L "$LOCK_FILE" ]]; then
  echo "Erreur : $LOCK_FILE ne doit pas être un lien symbolique." >&2
  exit 1
fi
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Erreur : une autre opération est déjà en cours sur $DEPLOY ($LOCK_FILE)." >&2
  exit 1
fi

perform_rollback() {
  local meta_file="$DEPLOY/.rollback-images.json"
  local rb_compose="$DEPLOY/compose.rollback.yaml"

  if [[ -L "$meta_file" || ! -f "$meta_file" ]]; then
    echo "Erreur : $meta_file introuvable pour le rollback." >&2
    return 1
  fi
  if [[ -L "$rb_compose" || ! -f "$rb_compose" ]]; then
    echo "Erreur : $rb_compose introuvable pour le rollback." >&2
    return 1
  fi

  local parsed
  parsed="$(python3 - "$meta_file" "$rb_compose" <<'PY'
import json
import sys

meta_path, rb_compose_path = sys.argv[1], sys.argv[2]
with open(meta_path, "r", encoding="utf-8") as fh:
    meta = json.load(fh)

api_info = meta.get("api") or {}
web_info = meta.get("web") or {}
api_tag = api_info.get("tag") or "opengym-selfhost-api:rollback"
web_tag = web_info.get("tag") or "opengym-selfhost-web:rollback"
api_id = api_info.get("imageId") or ""
web_id = web_info.get("imageId") or ""
prev_commit = meta.get("previousCommit") or ""

if not api_id or not web_id:
    raise SystemExit("Erreur : identifiants d'images manquants dans .rollback-images.json.")

with open(rb_compose_path, "r", encoding="utf-8") as fh:
    rb_text = fh.read()
if api_tag not in rb_text or web_tag not in rb_text:
    raise SystemExit("Erreur : compose.rollback.yaml ne référence pas les tags :rollback attendus.")

print(f"{api_tag}\t{api_id}\t{web_tag}\t{web_id}\t{prev_commit}")
PY
)"
  IFS=$'\t' read -r RB_API_TAG RB_API_ID RB_WEB_TAG RB_WEB_ID PREV_COMMIT <<< "$parsed"

  local actual_api_id actual_web_id
  actual_api_id="$(docker image inspect --format '{{.Id}}' "$RB_API_TAG" 2>/dev/null || true)"
  actual_web_id="$(docker image inspect --format '{{.Id}}' "$RB_WEB_TAG" 2>/dev/null || true)"

  if [[ "$actual_api_id" != "$RB_API_ID" ]]; then
    echo "Erreur : l'image $RB_API_TAG ($actual_api_id) ne correspond pas à $RB_API_ID." >&2
    return 1
  fi
  if [[ "$actual_web_id" != "$RB_WEB_ID" ]]; then
    echo "Erreur : l'image $RB_WEB_TAG ($actual_web_id) ne correspond pas à $RB_WEB_ID." >&2
    return 1
  fi

  "${compose[@]}" -f "$rb_compose" config --quiet
  "${compose[@]}" -f "$rb_compose" up -d --no-build --force-recreate --wait --wait-timeout 180 api web

  local rb_content
  rb_content="$(cat "$rb_compose")"
  write_private_file "$DEPLOY/compose.active-release.yaml" "${rb_content}"$'\n'

  if [[ -n "$PREV_COMMIT" ]]; then
    write_private_file "$DEPLOY/.active-commit" "${PREV_COMMIT}"$'\n'
  fi

  echo "✓ Rollback effectué avec succès (images :rollback restaurées, data/ et catalogues/ préservés)."
}

if [[ "$MODE" == "rollback" ]]; then
  perform_rollback
  exit 0
fi

# Step 6: Maintain $DEPLOY/.git-repo
GIT_REPO="$DEPLOY/.git-repo"
if [[ -L "$GIT_REPO" ]]; then
  echo "Erreur : $GIT_REPO ne doit pas être un lien symbolique." >&2
  exit 1
fi

if [[ ! -d "$GIT_REPO/.git" ]]; then
  if [[ -e "$GIT_REPO" ]]; then
    echo "Erreur : $GIT_REPO existe déjà sans dépôt Git valide." >&2
    exit 1
  fi
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$GIT_REPO"
else
  git -C "$GIT_REPO" remote set-url origin "$REPO_URL"
  git -C "$GIT_REPO" fetch --depth 1 origin "$BRANCH"
  git -C "$GIT_REPO" reset --hard FETCH_HEAD
  git -C "$GIT_REPO" clean -fdx
fi

# Step 7: Self-update check
SELF_REAL="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "${BASH_SOURCE[0]}")"
REPO_SCRIPT="$GIT_REPO/scripts/self-hosting/update-live.sh"
if [[ "${OPENGYM_SELF_UPDATED:-0}" != "1" && "$SELF_REAL" == "$DEPLOY/"* && -f "$REPO_SCRIPT" ]] && ! cmp -s "$REPO_SCRIPT" "$SELF_REAL"; then
  cp "$REPO_SCRIPT" "$DEPLOY/.update.sh.tmp"
  chmod 0755 "$DEPLOY/.update.sh.tmp"
  mv -f "$DEPLOY/.update.sh.tmp" "$SELF_REAL"
  exec 9>&-
  exec env OPENGYM_SELF_UPDATED=1 bash "$SELF_REAL" "${ORIG_ARGS[@]}"
fi

# Step 8: Fast up-to-date check (unless --force)
ACTIVE_COMMIT=""
if [[ -f "$DEPLOY/.active-commit" && ! -L "$DEPLOY/.active-commit" ]]; then
  ACTIVE_COMMIT="$(tr -d '[:space:]' < "$DEPLOY/.active-commit")"
fi
HEAD_SHA="$(git -C "$GIT_REPO" rev-parse HEAD)"
SHORT_SHA="${HEAD_SHA:0:8}"
PKG_VER="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$GIT_REPO/api/package.json")"

if [[ "$FORCE" != "1" && -n "$ACTIVE_COMMIT" && "$ACTIVE_COMMIT" == "$HEAD_SHA" ]]; then
  API_RUNNING="$("${compose[@]}" ps --status running -q api 2>/dev/null | head -n1 || true)"
  WEB_RUNNING="$("${compose[@]}" ps --status running -q web 2>/dev/null | head -n1 || true)"
  if [[ -n "$API_RUNNING" && -n "$WEB_RUNNING" ]]; then
    echo "✓ openGym est déjà à jour : v${PKG_VER} (${SHORT_SHA})"
    exit 0
  fi
fi

# Step 9: Check disk & RAM reserve
check_resources() {
  python3 - "$DEPLOY" <<'PY'
import os
import shutil
import sys

deploy = sys.argv[1]
min_disk = int(os.environ.get("OPENGYM_MIN_DISK_BYTES", 21743271936))
min_mem = int(os.environ.get("OPENGYM_MIN_MEM_BYTES", 2415919104))

free = shutil.disk_usage(deploy).free
mem = 0
with open("/proc/meminfo", "r", encoding="utf-8") as fh:
    for line in fh:
        if line.startswith("MemAvailable:"):
            mem = int(line.split()[1]) * 1024
            break

if free < min_disk:
    raise SystemExit(
        f"Erreur : espace disque insuffisant ({free} octets disponibles, minimum requis {min_disk})."
    )
if mem < min_mem:
    raise SystemExit(
        f"Erreur : mémoire disponible insuffisante ({mem} octets disponibles, minimum requis {min_mem})."
    )
PY
}

check_resources

# Step 10: Validate compose & verify .compose.next.yaml only changes api/web images
"${compose[@]}" config --quiet

NEXT_COMPOSE="$DEPLOY/.compose.next.yaml"
NEXT_CONTENT="services:
  api:
    image: opengym-selfhost-api:live-${SHORT_SHA}
  web:
    image: opengym-selfhost-web:live-${SHORT_SHA}
"
write_private_file "$NEXT_COMPOSE" "$NEXT_CONTENT"

BASE_CFG_JSON="$("${compose[@]}" config --format json)"
NEXT_CFG_JSON="$("${compose[@]}" -f "$NEXT_COMPOSE" config --format json)"

python3 - "$SHORT_SHA" <<'PY' "$BASE_CFG_JSON" "$NEXT_CFG_JSON"
import json
import sys

short_sha = sys.argv[1]
base_cfg = json.loads(sys.argv[2])
next_cfg = json.loads(sys.argv[3])

diffs = []


def walk(a, b, path):
    if type(a) is not type(b):
        diffs.append((path, a, b))
        return
    if isinstance(a, dict):
        keys = set(a.keys()) | set(b.keys())
        for k in sorted(keys):
            if k not in a:
                diffs.append((path + (k,), "<missing>", b[k]))
            elif k not in b:
                diffs.append((path + (k,), a[k], "<missing>"))
            else:
                walk(a[k], b[k], path + (k,))
    elif isinstance(a, list):
        if a != b:
            diffs.append((path, a, b))
    else:
        if a != b:
            diffs.append((path, a, b))


walk(base_cfg, next_cfg, ())

allowed = {
    ("services", "api", "image"): f"opengym-selfhost-api:live-{short_sha}",
    ("services", "web", "image"): f"opengym-selfhost-web:live-{short_sha}",
}

for path, old_val, new_val in diffs:
    if path not in allowed or new_val != allowed[path]:
        raise SystemExit(
            f"Erreur : modification Compose inattendue sur {'.'.join(path)}: {old_val!r} -> {new_val!r}"
        )
PY

# Step 11: Inspect running containers, verify /data RW mount, archive :rollback
find_container_id() {
  local service="$1"
  local cid
  cid="$("${compose[@]}" ps -q "$service" 2>/dev/null | head -n1 || true)"
  if [[ -z "$cid" ]]; then
    cid="$(docker inspect --format '{{.Id}}' "${PROJECT}-${service}-1" 2>/dev/null || true)"
  fi
  printf '%s' "$cid"
}

API_CID="$(find_container_id api)"
WEB_CID="$(find_container_id web)"

if [[ -z "$API_CID" || -z "$WEB_CID" ]]; then
  echo "Erreur : les conteneurs api et web doivent être présents avant la mise à jour (api='$API_CID', web='$WEB_CID')." >&2
  exit 1
fi

API_INSPECT="$(docker inspect "$API_CID")"
WEB_INSPECT="$(docker inspect "$WEB_CID")"

CONTAINER_IDS="$(python3 - "$DEPLOY" "$API_INSPECT" "$WEB_INSPECT" <<'PY'
import json
import os
import sys

deploy = sys.argv[1]
api_info = json.loads(sys.argv[2])
web_info = json.loads(sys.argv[3])
if isinstance(api_info, list):
    api_info = api_info[0]
if isinstance(web_info, list):
    web_info = web_info[0]

expected_data = os.path.realpath(os.path.join(deploy, "data"))
mounts = api_info.get("Mounts") or []
data_mount = next((m for m in mounts if m.get("Destination") == "/data"), None)
if not data_mount:
    raise SystemExit("Erreur : le conteneur api n'a pas de montage sur /data.")
src = os.path.realpath(data_mount.get("Source", ""))
if src != expected_data:
    raise SystemExit(f"Erreur : /data est monté depuis {src} au lieu de {expected_data}.")
if data_mount.get("RW") is not True:
    raise SystemExit("Erreur : le montage /data du conteneur api doit être en lecture-écriture (RW).")

api_image = api_info.get("Image") or ""
web_image = web_info.get("Image") or ""
if not api_image or not web_image:
    raise SystemExit("Erreur : impossible de lire les IDs d'images des conteneurs api/web.")

print(f"{api_image}\t{web_image}")
PY
)"
IFS=$'\t' read -r CUR_API_ID CUR_WEB_ID <<< "$CONTAINER_IDS"

LIVE_API_ID="$(docker image inspect --format '{{.Id}}' "opengym-selfhost-api:live-${SHORT_SHA}" 2>/dev/null || true)"
LIVE_WEB_ID="$(docker image inspect --format '{{.Id}}' "opengym-selfhost-web:live-${SHORT_SHA}" 2>/dev/null || true)"
CUR_RB_API_ID="$(docker image inspect --format '{{.Id}}' "opengym-selfhost-api:rollback" 2>/dev/null || true)"
CUR_RB_WEB_ID="$(docker image inspect --format '{{.Id}}' "opengym-selfhost-web:rollback" 2>/dev/null || true)"

KEEP_ROLLBACK="$(python3 - "$DEPLOY" "$CUR_API_ID" "$CUR_WEB_ID" "$LIVE_API_ID" "$LIVE_WEB_ID" "$CUR_RB_API_ID" "$CUR_RB_WEB_ID" <<'PY'
import json
import os
import sys

deploy, cur_api, cur_web, live_api, live_web, rb_api_actual, rb_web_actual = sys.argv[1:8]
meta_path = os.path.join(deploy, ".rollback-images.json")
rb_compose_path = os.path.join(deploy, "compose.rollback.yaml")

if not (os.path.isfile(meta_path) and not os.path.islink(meta_path) and os.path.isfile(rb_compose_path) and not os.path.islink(rb_compose_path)):
    print("0")
    raise SystemExit(0)

try:
    with open(meta_path, "r", encoding="utf-8") as fh:
        meta = json.load(fh)
    rec_api = (meta.get("api") or {}).get("imageId") or ""
    rec_web = (meta.get("web") or {}).get("imageId") or ""
    new_api = meta.get("newApiImage") or ""
    new_web = meta.get("newWebImage") or ""
except Exception:
    print("0")
    raise SystemExit(0)

if not rec_api or not rec_web or rec_api != rb_api_actual or rec_web != rb_web_actual:
    print("0")
    raise SystemExit(0)

already_on_target = (
    (live_api and cur_api == live_api)
    or (live_web and cur_web == live_web)
    or (new_api and cur_api == new_api)
    or (new_web and cur_web == new_web)
)
print("1" if already_on_target else "0")
PY
)"

if [[ "$KEEP_ROLLBACK" != "1" ]]; then
  docker image tag "$CUR_API_ID" "opengym-selfhost-api:rollback"
  docker image tag "$CUR_WEB_ID" "opengym-selfhost-web:rollback"

  RB_META_JSON="$(python3 - "$ACTIVE_COMMIT" "$CUR_API_ID" "$CUR_WEB_ID" "opengym-selfhost-api:live-${SHORT_SHA}" "opengym-selfhost-web:live-${SHORT_SHA}" <<'PY'
import json
import sys

prev_commit, api_id, web_id, next_api, next_web = sys.argv[1:6]
payload = {
    "previousCommit": prev_commit or None,
    "api": {
        "tag": "opengym-selfhost-api:rollback",
        "imageId": api_id,
    },
    "web": {
        "tag": "opengym-selfhost-web:rollback",
        "imageId": web_id,
    },
    "newApiImage": next_api,
    "newWebImage": next_web,
}
print(json.dumps(payload, indent=2))
PY
)"
  write_private_file "$DEPLOY/.rollback-images.json" "${RB_META_JSON}"$'\n'
  write_private_file "$DEPLOY/compose.rollback.yaml" "services:
  api:
    image: opengym-selfhost-api:rollback
  web:
    image: opengym-selfhost-web:rollback
"
fi

# Step 12: Detect profile & build sequentially with 3s resource polling
if [[ -f "$DEPLOY/catalogues/registry.json" ]]; then
  API_TARGET="catalogue"
  NGINX_CFG="nginx.catalogue.conf"
else
  API_TARGET="default"
  NGINX_CFG="nginx.conf"
fi

BASE_IMAGES="$(python3 - <<'PY' "$BASE_CFG_JSON"
import json
import sys

cfg = json.loads(sys.argv[1])
services = cfg.get("services") or {}
api_args = ((services.get("api") or {}).get("build") or {}).get("args") or {}
web_args = ((services.get("web") or {}).get("build") or {}).get("args") or {}

node_image = api_args.get("NODE_IMAGE") or web_args.get("NODE_IMAGE") or "node:22-alpine"
nginx_image = web_args.get("NGINX_IMAGE") or "nginxinc/nginx-unprivileged:alpine"
print(f"{node_image}\t{nginx_image}")
PY
)"
IFS=$'\t' read -r NODE_IMAGE NGINX_IMAGE <<< "$BASE_IMAGES"

run_with_resource_guard() {
  "$@" &
  local pid=$!
  local ticks=0
  while kill -0 "$pid" 2>/dev/null; do
    if (( ticks % 30 == 0 )); then
      if ! check_resources; then
        kill -TERM "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
        return 1
      fi
    fi
    sleep 0.1
    ticks=$((ticks + 1))
  done
  wait "$pid"
}

run_with_resource_guard docker build \
  -f "$GIT_REPO/deploy/self-hosting/Dockerfile.api" \
  --target "$API_TARGET" \
  --build-arg "NODE_IMAGE=$NODE_IMAGE" \
  -t "opengym-selfhost-api:live-${SHORT_SHA}" \
  "$GIT_REPO"

run_with_resource_guard docker build \
  -f "$GIT_REPO/deploy/self-hosting/Dockerfile.web" \
  --build-arg "NODE_IMAGE=$NODE_IMAGE" \
  --build-arg "NGINX_IMAGE=$NGINX_IMAGE" \
  --build-arg "NGINX_CONFIG=$NGINX_CFG" \
  --build-arg "APP_BUILD=v${PKG_VER}-${SHORT_SHA}" \
  -t "opengym-selfhost-web:live-${SHORT_SHA}" \
  "$GIT_REPO"

# Step 13: Pre-activation isolated smoke checks (--network none --read-only, never mounting /data)
docker run --rm --network none --read-only "opengym-selfhost-api:live-${SHORT_SHA}" \
  node --input-type=module -e '
for (const mod of [
  "./nutrition/ai-auth.js",
  "./nutrition/ai-mcp.js",
  "./nutrition/ai-openapi.js",
  "./nutrition/ai-routes.js",
  "./nutrition/ai-service.js",
  "./nutrition/catalog-local.js",
  "./nutrition/catalog-retail.js",
]) {
  await import(mod);
}
'

if [[ -d "$DEPLOY/catalogues" ]]; then
  RETAIL_FILE="$(find "$DEPLOY/catalogues" -maxdepth 3 \( -name 'off-fr-sqlite.json' -o -name 'off-fr-starter.json' \) -print -quit 2>/dev/null || true)"
  if [[ -n "$RETAIL_FILE" ]]; then
    docker run --rm --network none --read-only -v "$DEPLOY/catalogues:/catalogues:ro" \
      "opengym-selfhost-api:live-${SHORT_SHA}" \
      node /app/scripts/nutrition-local-catalog/retail-smoke.mjs
  fi
fi

docker run --rm --network none --read-only --entrypoint sh "opengym-selfhost-web:live-${SHORT_SHA}" \
  -c 'test -s /usr/share/nginx/html/index.html && grep -q "/.well-known/oauth-" /etc/nginx/nginx.conf'

# Step 14: Activate with automatic rollback trap
ACTIVATED=0
on_exit() {
  local rc=$?
  set +e
  rm -f "$NEXT_COMPOSE" 2>/dev/null || true
  if [[ "$rc" -ne 0 && "${ACTIVATED:-0}" -eq 1 ]]; then
    echo "Erreur : l'activation a échoué (code $rc), lancement du rollback automatique..." >&2
    perform_rollback || echo "Erreur critique : le rollback automatique a échoué." >&2
  fi
  exit "$rc"
}
trap on_exit EXIT

mv -f "$NEXT_COMPOSE" "$DEPLOY/compose.active-release.yaml"
chmod 0600 "$DEPLOY/compose.active-release.yaml"
ACTIVATED=1

"${compose[@]}" -f "$DEPLOY/compose.active-release.yaml" up -d --no-build --force-recreate --wait --wait-timeout 180 api web

ACTIVATED=0
write_private_file "$DEPLOY/.active-commit" "${HEAD_SHA}"$'\n'

# Best-effort prune old :live-* tags != live-${SHORT_SHA} (never touch :rollback)
for repo_img in opengym-selfhost-api opengym-selfhost-web; do
  while IFS= read -r tag_ref; do
    [[ -z "$tag_ref" ]] && continue
    if [[ "$tag_ref" == "${repo_img}:live-"* && "$tag_ref" != "${repo_img}:live-${SHORT_SHA}" ]]; then
      docker image rm "$tag_ref" >/dev/null 2>&1 || true
    fi
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}' "$repo_img" 2>/dev/null || true)
done

echo "✓ openGym mis à jour : v${PKG_VER} (${SHORT_SHA})"
