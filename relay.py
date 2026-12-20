#!/usr/bin/env python3
"""Hellcat Drive — TV + phone-as-controller relay.

Serves the game over HTTP (no-cache) and pairs the TV browser with phone
browsers over a local WebSocket, so you can scan a QR code with your phone
and drive with it while the game plays on the TV.

    python3 relay.py                 # http://<lan-ip>:8123  +  ws://<lan-ip>:8124
    python3 relay.py --http 9000 --ws 9001

Then open the printed game URL on the TV (or the PC wired to the TV), press
the "Phone control" button in the game and scan the QR code with your phone
(both devices on the same Wi-Fi / LAN).
"""
import argparse
import asyncio
import io
import json
import os
import socket
import sys
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import parse_qs, quote

import websockets

try:
    import qrcode
except ImportError:  # the QR falls back to showing the URL as text
    qrcode = None

ROOT = os.path.dirname(os.path.abspath(__file__))
INFO = {"http": "", "ws": ""}  # filled in by main() — used for the QR payload


def lan_ip():
    """Best-effort LAN address (a connected UDP socket picks the right interface)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 53))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


# --------------------------------------------------------------------------- HTTP
class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def end_headers(self):
        # the game must never run from a stale cached copy
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        super().end_headers()

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/qr.png":
            qs = parse_qs(self.path.split("?", 1)[1]) if "?" in self.path else {}
            url = (qs.get("u") or [""])[0]
            if qrcode and url:
                buf = io.BytesIO()
                qrcode.make(url).save(buf, "PNG")
                data = buf.getvalue()
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self.send_error(404, "qrcode module missing or no url given")
            return
        super().do_GET()

    def log_message(self, *a):  # keep the console for the banner
        pass


# ----------------------------------------------------------------------- websocket
TVS, PHONES = set(), set()


async def _broadcast(clients, msg):
    raw = json.dumps(msg)
    for c in list(clients):
        try:
            await c.send(raw)
        except Exception:
            clients.discard(c)


async def ws_handler(ws):
    role = None
    try:
        async for raw in ws:
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            t = msg.get("t")
            if t == "hello":
                role = "tv" if msg.get("role") == "tv" else "phone"
                (TVS if role == "tv" else PHONES).add(ws)
                await ws.send(json.dumps({
                    "t": "info", "http": INFO["http"], "ws": INFO["ws"],
                    "tvs": len(TVS), "phones": len(PHONES),
                }))
                await _broadcast(TVS, {"t": "peers", "phones": len(PHONES), "tvs": len(TVS)})
                await _broadcast(PHONES, {"t": "peers", "phones": len(PHONES), "tvs": len(TVS)})
            elif role == "phone":
                await _broadcast(TVS, msg)      # controller -> game
            elif role == "tv":
                await _broadcast(PHONES, msg)   # telemetry -> phone
    except websockets.exceptions.ConnectionClosed:
        pass
    finally:
        if role:
            (TVS if role == "tv" else PHONES).discard(ws)
            await _broadcast(TVS, {"t": "peers", "phones": len(PHONES), "tvs": len(TVS)})
            await _broadcast(PHONES, {"t": "peers", "phones": len(PHONES), "tvs": len(TVS)})


# --------------------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description="Hellcat Drive TV + phone controller relay")
    ap.add_argument("--http", type=int, default=8123, help="HTTP port for the game (default 8123)")
    ap.add_argument("--ws", type=int, default=8124, help="WebSocket port for phone control (default 8124)")
    a = ap.parse_args()

    ip = lan_ip()
    INFO["http"] = f"http://{ip}:{a.http}"
    INFO["ws"] = f"ws://{ip}:{a.ws}"

    try:
        httpd = ThreadingHTTPServer(("0.0.0.0", a.http), Handler)
    except OSError as e:
        sys.exit(f"port {a.http} is busy ({e}) — stop the other server or pass --http <port>")
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    game = f"{INFO['http']}/index.html"
    print("=" * 62, flush=True)
    print("  Hellcat Drive — TV + phone controller", flush=True)
    print(f"  Game on the TV : {game}", flush=True)
    print(f"  Phone page     : {INFO['http']}/phone.html", flush=True)
    print("  Open the game on the TV, press the 'Phone control'", flush=True)
    print("  button and scan the QR code with your phone.", flush=True)
    print("  (both devices on the same Wi-Fi / LAN — Ctrl+C to stop)", flush=True)
    print("=" * 62, flush=True)

    async def run():
        async with websockets.serve(ws_handler, "0.0.0.0", a.ws, ping_interval=20):
            await asyncio.Future()

    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        print("\nrelay stopped")


if __name__ == "__main__":
    main()
