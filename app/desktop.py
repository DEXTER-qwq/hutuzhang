"""Desktop launcher: local server + native macOS webview window with unified hidden titlebar."""

from __future__ import annotations

import os
import socket
import sys
import threading
import time

import uvicorn

from .main import app


def _free_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _get_ns_window(window):
    ns_win = getattr(window, "native", None)
    if ns_win is not None:
        return ns_win
    try:
        from webview.platforms.cocoa import BrowserView

        view = BrowserView.instances.get(getattr(window, "uid", None))
        return getattr(view, "window", None) if view else None
    except Exception:
        return None


def _apply_macos_unified_titlebar(window) -> None:
    """Hide native titlebar cleanly (clear pywebview's opaque gray titlebar background)
    while keeping the 3 macOS traffic lights fused into the sidebar top."""
    if sys.platform != "darwin":
        return

    def _configure() -> None:
        try:
            import AppKit

            ns_win = _get_ns_window(window)
            if ns_win is None:
                return

            ns_win.setStyleMask_(
                ns_win.styleMask() | AppKit.NSWindowStyleMaskFullSizeContentView
            )
            ns_win.setTitleVisibility_(AppKit.NSWindowTitleHidden)
            ns_win.setTitlebarAppearsTransparent_(True)
            ns_win.setMovableByWindowBackground_(False)

            # Remove macOS 11+ titlebar bottom hairline separator
            if hasattr(ns_win, "setTitlebarSeparatorStyle_"):
                ns_win.setTitlebarSeparatorStyle_(0)

            # Undo pywebview cocoa.py:710 which sets NSTitlebarContainerView background
            # to opaque NSColor.windowBackgroundColor() (the gray bar covering the topbar!).
            clear = AppKit.NSColor.clearColor()
            theme_frame = ns_win.contentView().superview()
            if theme_frame is not None:
                for sub in theme_frame.subviews():
                    cls_name = type(sub).__name__
                    if "Titlebar" in cls_name or sub is theme_frame.subviews().lastObject():
                        if hasattr(sub, "setBackgroundColor_"):
                            sub.setBackgroundColor_(clear)
                        if hasattr(sub, "setDrawsBackground_"):
                            sub.setDrawsBackground_(False)
                        if hasattr(sub, "layer") and sub.layer() is not None:
                            sub.layer().setBackgroundColor_(clear.CGColor())

            # Force contentView/WKWebView relayout into full window bounds
            ns_win.layoutIfNeeded()
        except Exception as exc:
            print(f"[desktop] unified titlebar skipped: {exc}")

    try:
        from PyObjCTools import AppHelper

        AppHelper.callAfter(_configure)
    except Exception:
        _configure()


class _DesktopAPI:
    def __init__(self) -> None:
        self.window = None

    def start_drag(self) -> None:
        """Invoke native macOS WindowServer drag (zero JS mousemove polling / zero jitter)."""
        if sys.platform != "darwin" or self.window is None:
            return

        def _drag() -> None:
            try:
                import AppKit

                ns_win = _get_ns_window(self.window)
                ev = AppKit.NSApp.currentEvent()
                if ns_win is None or ev is None:
                    return
                if ev.type() in (
                    AppKit.NSEventTypeLeftMouseDown,
                    AppKit.NSEventTypeLeftMouseDragged,
                ):
                    ns_win.performWindowDragWithEvent_(ev)
            except Exception:
                pass

        try:
            from PyObjCTools import AppHelper

            AppHelper.callAfter(_drag)
        except Exception:
            _drag()


def run() -> None:
    import webview  # imported late so --help / tests don't need a display

    port = int(os.environ.get("HUTUZHANG_PORT") or os.environ.get("JINGZHI_PORT") or _free_port())
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", access_log=False)
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    deadline = time.time() + 10
    while not server.started and time.time() < deadline:
        time.sleep(0.005)

    bridge = _DesktopAPI()
    url = f"http://127.0.0.1:{port}/?desktop=1"
    window = webview.create_window(
        "糊涂账",
        url,
        js_api=bridge,
        width=1280,
        height=860,
        min_size=(1024, 700),
        background_color="#F6F5F1",
        text_select=True,
        easy_drag=False,
    )
    bridge.window = window
    try:
        window.events.before_show += lambda: _apply_macos_unified_titlebar(window)
        window.events.shown += lambda: _apply_macos_unified_titlebar(window)
    except Exception:
        pass
    try:
        webview.start(_apply_macos_unified_titlebar, window)
    finally:
        server.should_exit = True


if __name__ == "__main__":
    run()
