"""A tiny .env reader (standard library only). Values already in the environment always win."""
import os


def parse_env(text):
    """KEY=VALUE lines; blank lines, # comments and an optional `export ` prefix are ignored. Quoted values keep
    their content verbatim; unquoted values drop a trailing ` # comment`."""
    out = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or not key.replace("_", "").isalnum():
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            quote, value = value[0], value[1:-1]
            if quote == '"':
                value = value.replace("\\n", "\n")
        else:
            value = value.split(" #", 1)[0].rstrip()
        out[key] = value
    return out


def load_env(path):
    """Load path into os.environ without overriding what is already set. Returns the keys it set."""
    try:
        with open(path, encoding="utf-8") as f:
            values = parse_env(f.read())
    except OSError:
        return []
    added = [k for k in values if k not in os.environ]
    for k in added:
        os.environ[k] = values[k]
    return added


REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_repo_env():
    return load_env(os.environ.get("OVERTONE_ENV_FILE") or os.path.join(REPO_ROOT, ".env"))
