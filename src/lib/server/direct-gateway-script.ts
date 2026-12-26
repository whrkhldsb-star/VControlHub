export const DIRECT_GATEWAY_LINUX_FILE_PROTOCOL = "linux-file-v1";

export function pythonGatewaySource() {
  return String.raw`#!/usr/bin/env python3
import hmac
import hashlib
import os
import stat
import re
import threading
import time
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import unquote, urlsplit, parse_qs

ROOT = os.path.normpath(os.environ.get("DIRECT_ROOT", "/root"))
CANONICAL_ROOT = os.path.realpath(ROOT)
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
SECRET = os.environ.get("DIRECT_SECRET", "")
MAX_CONCURRENT_REQUESTS = 64
REQUEST_SEMAPHORE = threading.BoundedSemaphore(MAX_CONCURRENT_REQUESTS)

class Handler(SimpleHTTPRequestHandler):
    server_version = "VControlHubDirect/1.0"
    timeout = 30

    def handle(self):
        if not REQUEST_SEMAPHORE.acquire(blocking=False):
            try:
                self.wfile.write(b"HTTP/1.1 503 Service Unavailable\\r\\nContent-Length: 4\\r\\nConnection: close\\r\\n\\r\\nbusy")
                self.wfile.flush()
            except OSError:
                pass
            return
        try:
            super().handle()
        finally:
            REQUEST_SEMAPHORE.release()

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def _reject(self, code, message):
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(message.encode("utf-8"))

    def _validate(self):
        if not SECRET:
            return None, (500, "direct secret missing")
        parsed = urlsplit(self.path)
        if parsed.path == "/__vch_health":
            return None, None
        qs = parse_qs(parsed.query)
        expires = qs.get("expires", [""])[0]
        signature = qs.get("signature", [""])[0]
        try:
            expires_int = int(expires)
        except ValueError:
            return None, (403, "invalid expires")
        if expires_int < int(time.time()):
            return None, (403, "link expired")
        # The hub signs links for 24 hours at most (a day plus an hour for clock skew); a longer or endless expiry can
        # only come from someone who holds the signing secret.
        if expires_int > int(time.time()) + 90000:
            return None, (403, "invalid expires")
        relative = unquote(parsed.path)[1:]
        if any(part in ("", ".", "..") for part in relative.split("/")) or "\0" in relative:
            return None, (400, "invalid path")
        # Bind to the node's actual filesystem path, including its configured root.
        # Older gateways signed only the URL pathname and cannot accept this ticket.
        target = os.path.join(ROOT, relative)
        message = f"${DIRECT_GATEWAY_LINUX_FILE_PROTOCOL}\0{target}\0{expires}".encode("utf-8")
        if not re.fullmatch(r"[0-9a-fA-F]{64}", signature):
            return None, (403, "bad signature")
        expected = hmac.new(SECRET.encode("utf-8"), message, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, signature.lower()):
            return None, (403, "bad signature")
        return relative, None

    def _open_file(self, relative):
        parts = relative.split("/")
        parent = os.dup(ROOT_FD)
        try:
            for part in parts[:-1]:
                child = os.open(part, DIRECTORY_FLAGS, dir_fd=parent)
                os.close(parent)
                parent = child
            return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        finally:
            os.close(parent)

    def _serve(self, head):
        target, error = self._validate()
        if error:
            return self._reject(*error)
        if target is None:
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.end_headers()
            if not head:
                self.wfile.write(b"ok")
            return
        try:
            fd = self._open_file(target)
        except OSError:
            return self._reject(404, "not found")
        try:
            metadata = os.fstat(fd)
            # A parent may have been renamed during the walk. Verify the opened
            # inode still has the signed name and read only from this descriptor.
            try:
                actual = os.readlink(f"/proc/self/fd/{fd}")
            except OSError:
                return self._reject(404, "not found")
            if not stat.S_ISREG(metadata.st_mode) or actual != os.path.join(CANONICAL_ROOT, target):
                return self._reject(404, "not found")
            return self._send_file(target, fd, metadata, head)
        finally:
            os.close(fd)

    def _range_not_satisfiable(self, size):
        self.send_response(416)
        self.send_header("Content-Range", "bytes */" + str(size))
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _send_file(self, target, fd, metadata, head):
        size = metadata.st_size
        start, end, status = 0, size - 1, 200
        range_header = self.headers.get("Range")
        if range_header:
            match = re.match(r"^bytes=(\d*)-(\d*)$", range_header.strip())
            if not match or (match.group(1) == "" and match.group(2) == ""):
                return self._range_not_satisfiable(size)
            if match.group(1) == "":
                suffix = int(match.group(2))
                if suffix == 0 or size == 0:
                    return self._range_not_satisfiable(size)
                start = max(0, size - suffix)
            else:
                start = int(match.group(1))
                if match.group(2) != "":
                    end = min(int(match.group(2)), size - 1)
            if size == 0 or start > end or start >= size:
                return self._range_not_satisfiable(size)
            status = 206
        length = end - start + 1 if size > 0 else 0
        qs = parse_qs(urlsplit(self.path).query)
        download = qs.get("download", [""])[0] == "1"
        content_type = self.guess_type(target)
        ext = os.path.splitext(target)[1].lower()
        is_pdf = content_type.split(";", 1)[0].strip().lower() == "application/pdf"
        is_active_markup = ext in (".html", ".htm", ".xhtml", ".svg", ".xml")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("X-VCH-File-Access", "${DIRECT_GATEWAY_LINUX_FILE_PROTOCOL}")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if not is_pdf:
            self.send_header("Content-Security-Policy", "sandbox")
        if download or is_active_markup:
            self.send_header("Content-Disposition", "attachment")
        if status == 206:
            self.send_header("Content-Range", "bytes " + str(start) + "-" + str(end) + "/" + str(size))
        self.send_header("Last-Modified", self.date_time_string(metadata.st_mtime))
        self.end_headers()
        if head or length == 0:
            return
        os.lseek(fd, start, os.SEEK_SET)
        remaining = length
        while remaining > 0:
            chunk = os.read(fd, min(65536, remaining))
            if not chunk:
                break
            self.wfile.write(chunk)
            remaining -= len(chunk)

    def do_GET(self):
        return self._serve(False)

    def do_HEAD(self):
        # Headers only: answering HEAD through do_GET also sent the whole
        # file, and downloaders ask HEAD first.
        return self._serve(True)

if __name__ == "__main__":
    port = int(os.environ.get("DIRECT_PORT", "31888"))
    # 127.0.0.1 unless DIRECT_BIND=0.0.0.0 asks for every interface: reachable from this host only.
    bind = os.environ.get("DIRECT_BIND", "127.0.0.1")
    ROOT_FD = os.open(ROOT, DIRECTORY_FLAGS)
    ThreadingHTTPServer((bind, port), Handler).serve_forever()
`;
}
