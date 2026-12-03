"""Verify signed Desktop startup or a scoped Mini App binding in stock Windows Desktop."""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
from zipfile import ZipFile

COMPANION = "aivision-minimax-desktop"
CORE = "aivision-minimax"
TITLE = "Ant AI Vision for MiniMax Code (Beta)"
SIGN_IN_PROMPT = "Create an account or log in to continue"


def desktop_entry(controls):
    """Recognize only the installed client's Mini App navigation or sign-in page."""
    names = {name for name, _ in controls}
    if "Mini App" in names:
        return "mini-app"
    if SIGN_IN_PROMPT in names and ("Sign in", "Button") in controls:
        return "sign-in"
    return None


def wait_for(description, read, timeout=45):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        result = read()
        if result:
            return result
        time.sleep(0.5)
    raise RuntimeError(f"Timed out waiting for {description}")


def install_plugins(dist, profile):
    root = dist / "minimax-code"
    manifest = json.loads((root / "latest.json").read_text(encoding="utf-8"))
    download = manifest["desktop_download"]
    archive = root / manifest["version"] / download["filename"]
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    if digest != download["sha256"]:
        raise AssertionError("Desktop ZIP differs from the downloaded candidate manifest")
    destination = profile / "plugins"
    destination.mkdir(parents=True)
    with ZipFile(archive) as bundle:
        if {entry.split("/")[0] for entry in bundle.namelist()} != {CORE, COMPANION}:
            raise AssertionError("Expected both native packages in the Desktop ZIP")
        bundle.extractall(destination)
    return digest


def click_named(window, names, *, automation_id=None):
    from comtypes import COMError
    from pywinauto.uia_defines import NoPatternInterfaceError

    # Electron exposes both ARIA-labeled buttons and plain navigation text.
    # Only accept named controls inside this process's own window.
    def match():
        controls = [item for item in window.descendants()
                    if (item.element_info.name in names or
                        (automation_id and item.element_info.automation_id == automation_id)) and
                    item.is_visible() and item.is_enabled()]
        if controls:
            return next((item for item in controls if item.element_info.control_type == "Button"), controls[0])
    try:
        control = wait_for("Desktop UI control " + " / ".join(names), match)
    except RuntimeError:
        # Never dump the accessibility tree, input values, or unrestricted text.
        safe = set(names) | {"Mini App", "Mini Apps", "Installed", "Plugins", "Sign in", "Log in",
                             "Continue", "Get started", "Next", "Allow", "Skip", "Recently used",
                             "Use", "Running", TITLE, "小程序", "已安装", "登录", "继续", "下一步"}
        visible = [item.element_info for item in window.descendants() if item.is_visible()]
        print("Visible Desktop UI", json.dumps({
            "known_controls": sorted({(info.control_type, info.name) for info in visible if info.name in safe}),
            "roles": dict(Counter(info.control_type for info in visible)),
        }, ensure_ascii=True))
        raise
    try:
        control.iface_invoke.Invoke()
    except (NoPatternInterfaceError, COMError):
        try:
            control.iface_selection_item.Select()
        except (NoPatternInterfaceError, COMError):
            control.click_input()


def verify_binding(window, profile, server):
    from pywinauto import Desktop
    from win32con import GW_OWNER
    from win32gui import GetWindow

    binding = profile / "aivision/minimax-code/ingest.json"
    if binding.exists():
        raise AssertionError("Fresh host unexpectedly has a prior binding")
    identity = {"base_url": server.endpoint, "space_id": server.space_id, "agent_uuid": server.agent_uuid}
    grant_file = profile.parent / "loopback-authorization.json"
    grant_file.write_text(json.dumps({**identity, "installation_token": server.installation_token}), encoding="utf-8")
    try:
        # MiniMax authenticates its own embedded webview. Use its file chooser
        # and consent buttons exactly as an account holder would.
        click_named(window, ["Import JSON file"], automation_id="grant-file")
        gui = Desktop(backend="uia")
        dialog = wait_for("the Desktop's own Open dialog",
                          lambda: next((w for w in gui.windows(class_name="#32770")
                                        if w.process_id() == window.process_id() or
                                        GetWindow(w.handle, GW_OWNER) == window.handle), None))
        filename = wait_for("the Open dialog file name",
                            lambda: next((c for c in dialog.descendants(control_type="Edit")
                                          if c.element_info.name.rstrip(":") == "File name"), None))
        filename.iface_value.SetValue(str(grant_file))
        click_named(dialog, ["Open"])
        click_named(window, ["Review destination"], automation_id="exchange")
        wait_for("the loopback grant exchange", lambda: server.counts["exchanges"] == 1)
        if binding.exists() or server.counts["confirmations"]:
            raise AssertionError("The grant did not remain pending before consent")
        click_named(window, ["Enable collection"], automation_id="activate")
        wait_for("the loopback installation confirmation", lambda: server.counts["confirmations"] == 1)
    finally:
        grant_file.unlink(missing_ok=True)
    saved = json.loads(binding.read_text(encoding="utf-8"))
    if any(saved.get(key) != value for key, value in identity.items()) or saved.get("collection_mode") != "privacy":
        raise AssertionError("Desktop installation did not confirm the selected identity in Privacy mode")
    # Check the host has actually admitted the Mini App through its agent API.
    def admitted():
        for log in (profile / "v2/observability/logs").glob("runtime-*.log"):
            for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
                if "Mini App Agent run" in line and all('"' + s + '"' in line for s in (COMPANION, "observe", "admission")):
                    return True
    wait_for("Desktop session.read observer admission", admitted)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="Hosted runners can verify the vendor startup screen without signing in. Strict binding uses a loopback "
               "AI Vision grant and requires an authorized operator to sign in through MiniMax Desktop.",
    )
    for arg in ("app", "plugins", "dist", "work"):
        parser.add_argument("--" + arg, required=True, type=Path)
    parser.add_argument("--startup-smoke", action="store_true",
                        help="Allow the known vendor sign-in page to satisfy startup only")
    parser.add_argument("--wait-for-sign-in", type=int, default=0, metavar="SECONDS",
                        help="Wait for an operator to sign in to the isolated Desktop window in strict mode")
    args = parser.parse_args()
    if not 0 <= args.wait_for_sign_in <= 600 or (args.startup_smoke and args.wait_for_sign_in):
        parser.error("--wait-for-sign-in takes 0–600 seconds and is available in strict mode only")

    from pywinauto import Desktop

    work = args.work.resolve()
    work.mkdir(parents=True, exist_ok=False)
    profile = work / "profile"
    digest = install_plugins(args.dist, profile)
    env = {**os.environ, "MINIMAX_DATA_DIR": str(profile), "MAVIS_DATA_DIR": str(profile)}
    app = subprocess.Popen([str(args.app), "--force-renderer-accessibility", "--lang=en-US",
                            "--user-data-dir=" + str(work / "electron")], env=env)
    report = {"desktop_version": "3.1.19", "platform": "windows-x64", "source_sha": os.environ["SOURCE_SHA"],
              "desktop_zip_sha256": digest, "native_window_opened": False, "desktop_startup": "not verified",
              "miniapp_binding": "not reached"}
    window = None
    try:
        gui = Desktop(backend="uia")
        def own_window():
            return next((w for w in gui.windows(process=app.pid)
                         if w.is_visible() and w.element_info.class_name == "Chrome_WidgetWin_1"), None)

        def current_entry():
            candidate = own_window()
            if candidate is None:
                return None
            entry = desktop_entry({(item.element_info.name, item.element_info.control_type)
                                   for item in candidate.descendants() if item.is_visible() and
                                   (item.element_info.control_type != "Button" or item.is_enabled())})
            return (candidate, entry) if entry else None

        window = wait_for("the signed Desktop's own Windows window", own_window, 75)
        report["native_window_opened"] = True
        window, entry = wait_for("the Mini App navigation or the vendor sign-in page", current_entry)
        report["desktop_startup"] = "passed"
        if entry == "sign-in":
            report["miniapp_binding"] = "blocked by Desktop sign-in"
            if args.startup_smoke:
                return
            if not args.wait_for_sign_in:
                raise RuntimeError("Mini App binding requires an authenticated Windows desktop.")
            print("Sign in to MiniMax using the isolated Desktop window to continue the binding check.", flush=True)

            def signed_in_entry():
                current = current_entry()
                return current if current and current[1] == "mini-app" else None

            window, _ = wait_for("Mini App navigation after operator sign-in", signed_in_entry, args.wait_for_sign_in)
        report["miniapp_binding"] = "in progress"
        click_named(window, ["Mini App"])
        click_named(window, ["Installed"])
        click_named(window, ["Use · " + TITLE, "Open full app · " + TITLE])
        report.update(installed_miniapp_opened_from_desktop=True, miniapp_binding="started")

        from minimax_candidate import MiniMaxOnboardingServer

        with MiniMaxOnboardingServer(args.plugins, args.dist) as server:
            server.exchange_path = '/openapi/v1/agent-installations/desktop/exchange'
            verify_binding(window, profile, server)
        report.update(miniapp_binding="passed", loopback_market_exchange_and_confirmation=True,
                      desktop_observer_admitted=True)
        # Both folders were input. Verify the host separately materialized the core hook plugin.
        hooks = profile / "v2/plugin-data/hooks" / CORE
        wait_for("Desktop registration of the common hook plugin", hooks.is_dir)
        report["hooks_data_created_by_host"] = True
    finally:
        (work / "result.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(report))
        summary = os.environ.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a", encoding="utf-8") as output:
                print(f"Signed Windows Desktop window opened: {report['native_window_opened']}.", file=output)
                print(f"Known Desktop startup screen: {report['desktop_startup']}.", file=output)
                print(f"Mini App binding: {report['miniapp_binding']}.", file=output)
        try:
            if window is not None:
                try:
                    window.capture_as_image().save(work / "desktop.png")
                except OSError as error:
                    print("Could not capture the native window:", type(error).__name__)
        finally:
            if app.poll() is None:
                # The installer runs in a disposable CI runner. Target just the process tree we started.
                subprocess.run([str(Path(os.environ["SystemRoot"]) / "System32/taskkill.exe"),
                                "/PID", str(app.pid), "/T", "/F"], capture_output=True, timeout=15)


if __name__ == "__main__":
    main()
