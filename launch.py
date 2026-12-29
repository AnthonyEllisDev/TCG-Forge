#!/usr/bin/env python3
"""
TCG Forge - local launcher and workspace file server.

Runs entirely offline. No third-party dependencies: Python 3.8+ standard
library only. Serves the web UI on 127.0.0.1 and exposes a small REST API
that lets the browser app read and write real files in the workspace
folder (assets, templates, projects, exports).

Usage:
    python launch.py                     # start and open a browser
    python launch.py --port 7870
    python launch.py --no-browser
    python launch.py --workspace ~/cards # use a different workspace folder
"""

from __future__ import annotations

import argparse
import base64
import binascii
import ipaddress
import json
import mimetypes
import os
import posixpath
import re
import shutil
import socket
import stat
import sys
import tempfile
import threading
import time
import unicodedata
import webbrowser
from datetime import datetime, timezone
from http.server import HTTPServer, SimpleHTTPRequestHandler
from socketserver import ThreadingMixIn
from urllib.parse import urlparse, parse_qs, quote, unquote

APP_NAME = "TCG Forge"
APP_VERSION = "0.46.0"

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(ROOT, "web")

# Copies of unsaved work, one per open tab (web/js/core/recovery.js).
RECOVERY_DIR = ".recovery"

# Folders that make up a workspace. Created on first run.
ASSET_CATEGORIES = ["frames", "backgrounds", "icons", "art", "textures", "fonts"]
WORKSPACE_DIRS = (
    [os.path.join("assets", c) for c in ASSET_CATEGORIES]
    + ["templates", "projects", "exports", "batch", RECOVERY_DIR]
)

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".bmp"}
FONT_EXT = {".ttf", ".otf", ".woff", ".woff2"}
MAX_UPLOAD_BYTES = 64 * 1024 * 1024  # 64 MB per file
MAX_REQUEST_BYTES = MAX_UPLOAD_BYTES * 2  # base64 inflates a 64 MB upload

# Host names a browser may legitimately use to reach a loopback server. Any
# other name means the request arrived through a DNS record someone else
# controls, which is how a remote page gets to talk to a local port.
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}

mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("font/ttf", ".ttf")
mimetypes.add_type("font/otf", ".otf")
mimetypes.add_type("font/woff", ".woff")
mimetypes.add_type("font/woff2", ".woff2")

WORKSPACE = os.path.join(ROOT, "workspace")


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="seconds")


def ensure_workspace(path: str) -> None:
    for sub in WORKSPACE_DIRS:
        os.makedirs(os.path.join(path, sub), exist_ok=True)


def safe_join(rel: str) -> str:
    """Resolve a workspace-relative path, refusing anything that escapes it.

    `rel` is a path, not a URL: API query values are already decoded by
    parse_qs and JSON bodies were never encoded. Decoding here again turned a
    file named `100%41.json` into `100A.json`, so a file the server listed
    could not be read or trashed, and a write landed on a different file.
    Only the `/files/` route holds a URL path, and it decodes before calling.
    """
    if rel is not None and not isinstance(rel, str):
        # A list or a number from a hand-made request answered 500.
        raise ValueError("path must be text")
    rel = (rel or "").replace("\\", "/").lstrip("/")
    if not rel:
        raise ValueError("empty path")
    if ".." in rel.split("/"):
        raise ValueError("path traversal rejected")
    full = os.path.abspath(os.path.join(WORKSPACE, *rel.split("/")))
    root = os.path.abspath(WORKSPACE)
    # The root itself is not a file anyone may name. A write to "." used to put
    # its temporary file beside the workspace folder rather than inside it, and
    # a trash of "." tried to move the whole workspace into its own bin.
    if not full.startswith(root + os.sep):
        raise ValueError("path escapes workspace")
    return full


def is_workspace_frame(full: str) -> bool:
    """Whether `full` is one of the folders every workspace has, or the bin."""
    # Names are compared as the disk compares them: on Windows and macOS
    # "Exports" is the exports folder, and binning it took every export.
    def same(path):
        return os.path.normcase(path).replace("\\", "/")
    rel = same(rel_path(full))
    names = list(WORKSPACE_DIRS) + ["assets", ".trash"]
    if rel in {same(d) for d in names} or rel.startswith(same(".trash") + "/"):
        return True
    # A spelling the disk also takes (a trailing dot, a short name) is caught
    # by asking whether it is the same folder.
    if not os.path.lexists(full):
        return False
    for name in names:
        folder = os.path.join(WORKSPACE, name)
        try:
            if os.path.samefile(full, folder):
                return True
        except OSError:
            continue
    return False


def rel_path(full: str) -> str:
    return os.path.relpath(full, WORKSPACE).replace(os.sep, "/")


def slugify(value: str, fallback: str = "untitled") -> str:
    """Mirror of the front end's slugify, so ids agree on both sides."""
    out = re.sub(r"[^a-z0-9]+", "-", str(value or "").strip().lower()).strip("-")
    return out or fallback


def safe_filename(name: str, folder: bool = False) -> str:
    if not isinstance(name, str):
        raise ValueError("file name must be text")
    name = unicodedata.normalize("NFC", os.path.basename(name or "").strip())
    # Letters, marks and digits of any script: a picture's file name becomes
    # its card's name, and "Éowyn" came back as "_owyn".
    name = "".join(c if c in "._ -()'&" or unicodedata.category(c)[0] in "LMN"
                   else "_" for c in name)
    bare = name.lstrip(".")
    if not folder and bare != name and bare and "." not in bare:
        # ".png" or "..png" is all extension; stripping the dots alone left
        # "png", a file the asset scan never lists. A folder has no extension
        # to keep, so ".cards" stays the folder "cards".
        bare = "untitled." + bare
    name = bare or "untitled"
    # Cut the stem, not the whole name: a long batch pattern otherwise lost its
    # ".png", and the "-2" that kept two cards apart along with it.
    stem, ext = os.path.splitext(name)
    if len(ext) > 16:
        stem, ext = name, ""
    stem = stem[: 120 - len(ext)]
    # Most file systems count bytes, up to 255, and unique_path() may add a few.
    while len((stem + ext).encode("utf-8")) > 240:
        stem = stem[:-1]
    return stem + ext


def unique_path(directory: str, filename: str) -> str:
    stem, ext = os.path.splitext(filename)
    candidate = os.path.join(directory, filename)
    n = 2
    while os.path.exists(candidate):
        candidate = os.path.join(directory, f"{stem}-{n}{ext}")
        n += 1
    return candidate


def scan_assets() -> dict:
    """Walk workspace/assets and return every usable file, grouped by category."""
    out = {}
    for category in ASSET_CATEGORIES:
        base = os.path.join(WORKSPACE, "assets", category)
        items = []
        if os.path.isdir(base):
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
                for fn in sorted(filenames):
                    if fn.startswith("."):
                        continue
                    ext = os.path.splitext(fn)[1].lower()
                    allowed = FONT_EXT if category == "fonts" else IMAGE_EXT
                    if ext not in allowed:
                        continue
                    full = os.path.join(dirpath, fn)
                    r = rel_path(full)
                    try:
                        st = os.stat(full)
                    except OSError:
                        continue
                    group = os.path.relpath(dirpath, base).replace(os.sep, "/")
                    items.append({
                        "name": os.path.splitext(fn)[0],
                        "file": fn,
                        "ext": ext.lstrip("."),
                        "path": r,
                        # A file dropped in by hand keeps its own name, and a
                        # "#" or "?" in it would end the address early.
                        "url": "/files/" + quote(r),
                        "group": "" if group == "." else group,
                        "size": st.st_size,
                        "modified": iso(st.st_mtime),
                    })
        out[category] = items
    return out


def scan_json_dir(subdir: str, expect_format: str | None = None) -> list:
    base = os.path.join(WORKSPACE, subdir)
    results = []
    if not os.path.isdir(base):
        return results
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for fn in sorted(filenames):
            if not fn.lower().endswith(".json") or fn.startswith("."):
                continue
            full = os.path.join(dirpath, fn)
            try:
                st = os.stat(full)
            except OSError:
                continue  # deleted between the walk and the stat
            entry = {
                "path": rel_path(full),
                "file": fn,
                "name": os.path.splitext(fn)[0],
                "id": os.path.splitext(fn)[0],
                "modified": iso(st.st_mtime),
                "size": st.st_size,
            }
            try:
                with open(full, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                if isinstance(data, dict):
                    if expect_format and data.get("format") not in (None, expect_format):
                        continue
                    entry["name"] = data.get("name") or entry["name"]
                    # The browser matches this against project.templateId, which
                    # is a slug — never the display name.
                    entry["id"] = data.get("id") or slugify(entry["name"], entry["id"])
                    entry["description"] = data.get("description", "")
                    entry["author"] = data.get("author", "")
                    entry["tags"] = data.get("tags", [])
                    entry["card"] = data.get("card", {})
                    entry["fieldCount"] = len(data.get("fields", []) or [])
                    entry["thumbnail"] = data.get("thumbnail", "")
            except Exception as exc:  # corrupt file: still list it, flag the error
                entry["error"] = str(exc)
            results.append(entry)
    return results


# --------------------------------------------------------------------------
# request handler
# --------------------------------------------------------------------------

class ForgeHandler(SimpleHTTPRequestHandler):
    server_version = f"TCGForge/{APP_VERSION}"
    protocol_version = "HTTP/1.1"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB_DIR, **kwargs)

    # -- logging -----------------------------------------------------------
    def log_message(self, fmt, *args):
        if self.server.verbose:  # type: ignore[attr-defined]
            sys.stderr.write("  %s\n" % (fmt % args))

    def log_error(self, fmt, *args):
        sys.stderr.write("  ! %s\n" % (fmt % args))

    # -- plumbing ----------------------------------------------------------
    def _send_json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _error(self, message, status=400):
        self._send_json({"ok": False, "error": message}, status=status)

    def _read_body(self) -> dict:
        if self.headers.get("Transfer-Encoding"):
            # Chunked bodies are not decoded here, and a body left unread turns
            # the next request on this connection into nonsense.
            self.close_connection = True
            raise ValueError("send a Content-Length, not a chunked body")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.close_connection = True
            raise ValueError("Content-Length is not a number") from None
        if length <= 0:
            return {}
        if length > MAX_REQUEST_BYTES:
            # The body is refused unread, so the bytes still in flight would be
            # parsed as the next request on a keep-alive connection. Close it.
            self.close_connection = True
            raise ValueError("payload too large")
        raw = self.rfile.read(length)
        body = json.loads(raw.decode("utf-8"))
        if not isinstance(body, dict):
            raise ValueError("the request body must be a JSON object")
        return body

    # -- access control ----------------------------------------------------
    # Loopback is not a security boundary. Any web page in the browser can post
    # to 127.0.0.1, and a form-style content type needs no preflight, so without
    # these two checks a visited site could rewrite the whole workspace.

    def _host_name(self) -> str:
        host = (self.headers.get("Host") or "").strip()
        if host.startswith("["):                      # [::1]:7870
            return host[1:host.find("]")].lower() if "]" in host else ""
        return host.rsplit(":", 1)[0].lower() if ":" in host else host.lower()

    def _refuse(self):
        # The body of a refused POST is never read, so the socket cannot be
        # trusted to start at a request line again. Answer and hang up.
        self.close_connection = True
        return self._error("forbidden", 403)

    def _request_allowed(self) -> bool:
        allowed = getattr(self.server, "allowed_hosts", None)
        if allowed is not None and not host_allowed(self._host_name(), allowed,
                                                    getattr(self.server, "network", False)):
            # A name we do not serve under means the request arrived through
            # someone else's DNS record: that is a rebinding attack.
            return False
        origin = self.headers.get("Origin")
        if origin is None:
            return True                               # curl, CI, plain navigation
        host = (self.headers.get("Host") or "").strip()
        return origin.strip().lower() in (f"http://{host}".lower(),
                                          f"https://{host}".lower())

    def end_headers(self):
        # The app is local-only; these headers just keep dev reloads honest.
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    # -- routing -----------------------------------------------------------
    def do_GET(self):
        if not self._request_allowed():
            return self._refuse()
        return self._route_get()

    def _route_get(self):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        try:
            if path.startswith("/api/"):
                return self.handle_api_get(path[5:], query)
            if path.startswith("/files/"):
                return self.serve_workspace_file(path[len("/files/"):])
            if path == "/":
                self.path = "/index.html"
            if self.command == "HEAD":
                return super().do_HEAD()
            return super().do_GET()
        except ValueError as exc:
            return self._error(str(exc), 400)
        except FileNotFoundError:
            return self._error("not found", 404)
        except Exception as exc:  # noqa: BLE001
            return self._error(f"{type(exc).__name__}: {exc}", 500)

    def do_HEAD(self):
        # A HEAD is a GET without the body, so it answers to the same checks
        # -- and its refusal carries no body either.
        if not self._request_allowed():
            self.close_connection = True
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            return None
        # Routed like a GET -- the API and /files/ included, which the base
        # class would look for under web/ and answer 404 -- and every answer
        # below leaves out its body for a HEAD.
        return self._route_get()

    def do_POST(self):
        if not self._request_allowed():
            return self._refuse()
        parsed = urlparse(self.path)
        if not parsed.path.startswith("/api/"):
            # The body is not read, so it must not be parsed as the next request.
            self.close_connection = True
            return self._error("not found", 404)
        try:
            return self.handle_api_post(parsed.path[5:], self._read_body())
        except ValueError as exc:
            return self._error(str(exc), 400)
        except FileNotFoundError:
            return self._error("not found", 404)
        except Exception as exc:  # noqa: BLE001
            return self._error(f"{type(exc).__name__}: {exc}", 500)

    # -- GET endpoints -----------------------------------------------------
    def handle_api_get(self, route, query):
        if route == "status":
            return self._send_json({
                "ok": True,
                "app": APP_NAME,
                "version": APP_VERSION,
                "workspace": os.path.abspath(WORKSPACE),
                "categories": ASSET_CATEGORIES,
                "python": sys.version.split()[0],
                "time": iso(time.time()),
            })

        if route == "assets":
            return self._send_json({"ok": True, "assets": scan_assets()})

        if route == "templates":
            return self._send_json({
                "ok": True,
                "templates": scan_json_dir("templates", "tcgforge.template"),
            })

        if route == "projects":
            return self._send_json({
                "ok": True,
                "projects": scan_json_dir("projects", "tcgforge.project"),
            })

        if route == "read":
            rel = (query.get("path") or [""])[0]
            full = safe_join(rel)
            if not os.path.isfile(full):
                raise FileNotFoundError(rel)
            with open(full, "r", encoding="utf-8") as fh:
                return self._send_json({"ok": True, "path": rel_path(full),
                                        "content": fh.read()})

        if route == "list":
            rel = (query.get("path") or ["."])[0]
            full = WORKSPACE if rel.strip("/") in (".", "") else safe_join(rel)
            if not os.path.isdir(full):
                raise FileNotFoundError(rel)
            entries = []
            for name in sorted(os.listdir(full)):
                if name.startswith("."):
                    continue
                p = os.path.join(full, name)
                try:
                    st = os.stat(p)
                except OSError:
                    continue  # one file vanishing must not fail the listing
                is_dir = stat.S_ISDIR(st.st_mode)
                entries.append({
                    "name": name,
                    "path": rel_path(p),
                    "dir": is_dir,
                    "size": 0 if is_dir else st.st_size,
                    "modified": iso(st.st_mtime),
                })
            return self._send_json({"ok": True, "entries": entries})

        return self._error("unknown endpoint", 404)

    # -- POST endpoints ----------------------------------------------------
    def handle_api_post(self, route, body):
        if route == "write":
            rel = body.get("path") or ""
            content = body.get("content")
            if not isinstance(content, str):
                raise ValueError("content must be a string")
            full = safe_join(rel)
            # "notes.txt/" names a folder; joining dropped the slash and the
            # text landed in a file of that name instead.
            if rel.replace("\\", "/").endswith("/"):
                raise ValueError("path is a folder, not a file")
            if os.path.isdir(full):
                raise ValueError("path is a folder, not a file")
            # The bin is made on the first trash, so a fresh workspace has no
            # folder there yet: a file written in its place would turn every
            # later trash into a failure, and nothing could be deleted.
            if is_workspace_frame(full):
                raise ValueError("a workspace folder cannot be written as a file")
            make_folder(os.path.dirname(full))
            if body.get("backup") and os.path.exists(full):
                shutil.copy2(full, full + ".bak")
            # A temp file of its own, so two writes to one path at once cannot
            # rename or remove each other's.
            fd, tmp = tempfile.mkstemp(prefix=".write-", suffix=".tmp",
                                       dir=os.path.dirname(full))
            try:
                # newline="": the file gets exactly the text that was sent.
                # Text mode on Windows would turn every "\n" into "\r\n",
                # and a CSV's own "\r\n" into "\r\r\n" — a blank row
                # after every card in a spreadsheet.
                with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
                    fh.write(content)
                # mkstemp makes the file private; the user's file keeps the
                # permissions an ordinary write would have given it.
                os.chmod(tmp, stat.S_IMODE(os.stat(full).st_mode)
                         if os.path.exists(full) else 0o644)
                os.replace(tmp, full)
            finally:
                # Only reachable with the temp file still there if the write or
                # the rename failed; either way it is not the user's file.
                if os.path.exists(tmp):
                    os.remove(tmp)
            return self._send_json({"ok": True, "path": rel_path(full),
                                    "bytes": len(content.encode("utf-8"))})

        if route == "upload":
            category = body.get("category") or "art"
            if category not in ASSET_CATEGORIES:
                raise ValueError(f"unknown asset category: {category}")
            filename = safe_filename(body.get("filename") or "asset.png")
            data = decode_data_url(body.get("data") or "")
            if len(data) > MAX_UPLOAD_BYTES:
                raise ValueError("file exceeds the 64 MB upload limit")
            target_dir = os.path.join(WORKSPACE, "assets", category)
            subgroup = body.get("group")
            if subgroup:
                target_dir = os.path.join(target_dir, safe_filename(subgroup, folder=True))
            make_folder(target_dir)
            dest = unique_path(target_dir, filename)
            with open(dest, "wb") as fh:
                fh.write(data)
            r = rel_path(dest)
            return self._send_json({"ok": True, "path": r, "url": "/files/" + quote(r),
                                    "category": category})

        if route == "export":
            filename = safe_filename(body.get("filename") or "card.png")
            data = decode_data_url(body.get("data") or "")
            target_dir = os.path.join(WORKSPACE, "exports")
            folder = body.get("folder")
            if folder:
                target_dir = os.path.join(target_dir, safe_filename(folder, folder=True))
            make_folder(target_dir)
            # Batch runs overwrite deliberately; single exports never clobber.
            dest = (os.path.join(target_dir, filename) if body.get("overwrite")
                    else unique_path(target_dir, filename))
            # Overwriting a folder of that name would fail half-way as a 500.
            if os.path.isdir(dest):
                raise ValueError("a folder of that name is in the way")
            with open(dest, "wb") as fh:
                fh.write(data)
            r = rel_path(dest)
            return self._send_json({"ok": True, "path": r, "url": "/files/" + quote(r),
                                    "absolute": os.path.abspath(dest)})

        if route == "mkdir":
            full = safe_join(body.get("path") or "")
            make_folder(full)
            return self._send_json({"ok": True, "path": rel_path(full)})

        if route == "trash":
            # Nothing is ever hard-deleted; files move to workspace/.trash.
            full = safe_join(body.get("path") or "")
            # The folders a workspace is made of are not the user's to bin:
            # "exports" went to the trash whole, every export with it, and the
            # app expects them at start-up. The bin cannot go into itself.
            if is_workspace_frame(full):
                raise ValueError("a workspace folder itself cannot be trashed")
            if not os.path.exists(full):
                raise FileNotFoundError(body.get("path"))
            trash = os.path.join(WORKSPACE, ".trash", time.strftime("%Y%m%d"))
            try:
                os.makedirs(trash, exist_ok=True)
            except (FileExistsError, NotADirectoryError):
                # Something other than a folder holds the bin's name (put
                # there by hand, or by a server older than this one).
                raise ValueError("workspace/.trash is not a folder; move that "
                                 "file away to use the trash again")
            dest = unique_path(trash, os.path.basename(full))
            shutil.move(full, dest)
            return self._send_json({"ok": True, "trashed": rel_path(dest)})

        if route == "forget":
            # The one thing the server deletes outright: a copy of unsaved
            # work the editor kept, once it was saved, restored or refused.
            # Anything else is the user's and goes to the trash instead.
            full = safe_join(body.get("path") or "")
            kept = os.path.join(os.path.abspath(WORKSPACE), RECOVERY_DIR)
            if os.path.dirname(full) != kept or not full.endswith(".json"):
                raise ValueError("only a kept copy in .recovery can be forgotten")
            if not os.path.isfile(full):
                raise FileNotFoundError(body.get("path"))
            os.remove(full)
            return self._send_json({"ok": True, "forgotten": rel_path(full)})

        if route == "shutdown":
            threading.Timer(0.4, self.server.shutdown).start()  # type: ignore
            return self._send_json({"ok": True, "message": "server stopping"})

        return self._error("unknown endpoint", 404)

    # -- workspace static files -------------------------------------------
    def serve_workspace_file(self, rel):
        full = safe_join(posixpath.normpath(unquote(rel)))
        if not os.path.isfile(full):
            raise FileNotFoundError(rel)
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        size = os.path.getsize(full)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-cache")
        # Workspace files are pictures and data. An SVG from an asset pack can
        # carry a script; opened on its own it must not run as this origin,
        # where it could call the API.
        self.send_header("Content-Security-Policy", "sandbox")
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(full, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile)


def decode_data_url(value: str) -> bytes:
    if not isinstance(value, str):
        raise ValueError("data must be text")
    if not value:
        raise ValueError("no data provided")
    if value.startswith("data:"):
        head, _, payload = value.partition(",")
        if ";base64" not in head:
            raise ValueError("only base64 data URLs are supported")
        value = payload
    # Without validation, characters outside base64 are dropped silently, so a
    # damaged body decoded to nothing and was written -- over an existing card
    # image, in a batch run -- as an empty file that reported success.
    try:
        data = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("the data is not valid base64") from None
    if not data:
        raise ValueError("no data provided")
    return data


def make_folder(full: str) -> None:
    """Create a folder inside the workspace, refusing when a file is in the way."""
    try:
        os.makedirs(full, exist_ok=True)
    except (FileExistsError, NotADirectoryError):
        raise ValueError(f"a file is in the way of the folder {rel_path(full)}") from None


def host_allowed(name: str, allowed: frozenset, network: bool) -> bool:
    """Whether a request's Host names this server rather than someone's DNS."""
    if name in allowed:
        return True
    if not network:
        return False
    # Serving the network means being reached by address. An address cannot be
    # rebound — only a name can be pointed somewhere new — so any is fine.
    try:
        ipaddress.ip_address(name)
        return True
    except ValueError:
        return False


def machine_names() -> set:
    """The names other machines on the network are likely to use for this one."""
    names = set()
    try:
        host = socket.gethostname().strip().lower()
    except OSError:
        return names
    if host:
        names |= {host, f"{host}.local"}
    return names


class ThreadingHTTPServerV6(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    verbose = False
    allowed_hosts = frozenset()
    network = False


# --------------------------------------------------------------------------
# entry point
# --------------------------------------------------------------------------

def find_free_port(host: str, preferred: int, attempts: int = 20) -> int:
    for offset in range(attempts):
        port = preferred + offset
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((host, port))
                return port
            except OSError:
                continue
    raise SystemExit(f"No free port found in range {preferred}-{preferred + attempts}")


def main(argv=None):
    global WORKSPACE

    parser = argparse.ArgumentParser(description=f"{APP_NAME} launcher")
    parser.add_argument("--port", type=int, default=7870,
                        help="port to listen on (default: 7870)")
    parser.add_argument("--host", default="127.0.0.1",
                        help="interface to bind (default: 127.0.0.1, local only)")
    parser.add_argument("--allow-host", action="append", default=[], metavar="NAME",
                        help="with --host, another name the server may be reached "
                             "by (repeatable)")
    parser.add_argument("--workspace", default=WORKSPACE,
                        help="workspace folder holding assets/templates/projects")
    parser.add_argument("--no-browser", action="store_true",
                        help="do not open a browser window on start")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    args = parser.parse_args(argv)

    WORKSPACE = os.path.abspath(os.path.expanduser(args.workspace))
    ensure_workspace(WORKSPACE)

    if not os.path.isfile(os.path.join(WEB_DIR, "index.html")):
        raise SystemExit(f"web/index.html not found under {WEB_DIR}")

    port = find_free_port(args.host, args.port)
    httpd = ThreadingHTTPServerV6((args.host, port), ForgeHandler)
    httpd.verbose = args.verbose
    # Binding somewhere other than loopback is a deliberate choice to serve the
    # network: it may then be reached by address, by this machine's own name
    # and by any --allow-host name — but still not by a name nobody gave it,
    # which is what a rebinding page arrives under.
    bound = args.host.strip().lower()
    names = LOOPBACK_HOSTS | {bound} | {n.strip().lower() for n in args.allow_host if n.strip()}
    httpd.network = bound not in LOOPBACK_HOSTS
    if httpd.network:
        names |= machine_names()
    httpd.allowed_hosts = frozenset(names)
    url = f"http://{args.host}:{port}/"

    print(f"\n  {APP_NAME} {APP_VERSION}")
    print(f"  workspace : {WORKSPACE}")
    print(f"  running   : {url}")
    print("  offline   : no network access required\n")
    print("  Press Ctrl+C to stop.\n")

    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  Shutting down.")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
