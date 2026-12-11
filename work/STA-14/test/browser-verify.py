import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
EVIDENCE = ROOT / "evidence"
EVIDENCE.mkdir(exist_ok=True)


def wait_for_health(url: str, timeout: float = 8.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.15)
    raise RuntimeError(f"Server did not become healthy at {url}")


def find_browser_executable() -> str | None:
    for p in [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ]:
        if os.path.exists(p):
            return p
    return None


def verify_live(browser, base_url: str) -> None:
    errors = []

    for label, vp in [("desktop", {"width": 1280, "height": 800}), ("mobile", {"width": 375, "height": 812})]:
        context = browser.new_context(viewport=vp)
        page = context.new_page()
        page.on("pageerror", lambda err: errors.append(f"{label} pageerror: {err}"))
        page.on("console", lambda msg: errors.append(f"{label} console.{msg.type}: {msg.text}") if msg.type == "error" else None)

        page.goto(base_url, wait_until="networkidle")
        page.wait_for_function("document.querySelector('#connPill')?.textContent === 'Live'", timeout=8000)

        overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
        assert not overflow, f"{label} viewport has horizontal overflow"

        body_text = page.locator("main").inner_text()
        for expected in ["1. Needs you", "2. Who's on what", "3. Recently finished", "Marley", "Rook", "Codex", "Gravity", "STA-1", "STA-9"]:
            assert expected in body_text, f"{label} missing expected text: {expected}"

        assert "claim-response" not in body_text.lower()
        assert "bearer " not in body_text.lower()

        # Expand All open cards on mobile too
        page.locator("#queueDetails summary").click()
        queue_text = page.locator("#queueList").inner_text()
        assert "STA-14" in queue_text, f"{label} open queue missing STA-14"

        page.screenshot(path=str(EVIDENCE / f"live-{label}.png"), full_page=True)
        context.close()

    assert not errors, f"Browser errors in live verification: {errors}"


def verify_offline(browser) -> None:
    # Start a separate ephemeral server pointed at a dead Paperclip port
    proc = subprocess.Popen(
        ["node", str(ROOT / "server.mjs"), "--port", "3219", "--api-base", "http://127.0.0.1:39999/api"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        wait_for_health("http://127.0.0.1:3219/health")
        context = browser.new_context(viewport={"width": 375, "height": 812})
        page = context.new_page()
        page.goto("http://127.0.0.1:3219/", wait_until="domcontentloaded")
        page.wait_for_function("document.querySelector('#connPill')?.textContent === 'Paperclip offline'", timeout=8000)
        banner_text = page.locator("#errorBanner").inner_text()
        assert "Cannot load live board from Paperclip" in banner_text, f"Unexpected offline banner: {banner_text}"
        overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
        assert not overflow, "offline mobile viewport has horizontal overflow"
        page.screenshot(path=str(EVIDENCE / "offline-mobile.png"), full_page=True)
        context.close()
    finally:
        proc.terminate()
        proc.wait(timeout=5)


def main() -> int:
    live_url = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3210"
    wait_for_health(f"{live_url.rstrip('/')}/health")
    exe = find_browser_executable()
    with sync_playwright() as p:
        launch_kwargs = {"headless": True}
        if exe:
            launch_kwargs["executable_path"] = exe
        browser = p.chromium.launch(**launch_kwargs)
        try:
            verify_live(browser, live_url)
            verify_offline(browser)
        finally:
            browser.close()
    print("PLAYWRIGHT_VERIFY_OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
